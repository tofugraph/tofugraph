// HTTP client for a Tofugraph server, and how the CLI finds the server, the
// API key and the state to work on.

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DEFAULT_WORKSPACE, type StateRef, validRef } from "../lib/names";

export interface Conflict {
  address: string;
  tx_id: string;
  reason: string;
  label?: string;
}

function conflictLine(c: Conflict): string {
  const who = c.label ? `${c.label} (transaction ${c.tx_id})` : `transaction ${c.tx_id}`;
  return c.reason === "open" ? `${c.address}: reserved by ${who}` : `${c.address}: changed by ${who}`;
}

/** An error response from the server. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly conflicts: Conflict[] = [],
    /** For a refused change to a transaction an apply started: "apply", or "state" once the apply wrote state. */
    readonly applied: string | null = null,
  ) {
    super(conflicts.length ? `${message}${conflicts.map((c) => `\n  ${conflictLine(c)}`).join("")}` : message);
  }
}

/** A user error: printed without a stack trace. */
export class UsageError extends Error {}

export class Client {
  constructor(
    readonly url: string,
    readonly key: string,
  ) {}

  async request(method: string, path: string, body?: string | Uint8Array<ArrayBuffer> | null, headers: Record<string, string> = {}): Promise<Response> {
    const res = await fetch(this.url + path, {
      method,
      body: body ?? null,
      headers: { authorization: "Basic " + Buffer.from(`tofugraph:${this.key}`).toString("base64"), ...headers },
    });
    if (res.status >= 300) {
      const text = await res.text();
      let e: { error?: string; conflicts?: Conflict[]; applied?: unknown } = {};
      try {
        e = JSON.parse(text) as typeof e;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, e.error || `${res.status} ${res.statusText}`, e.conflicts ?? [], typeof e.applied === "string" ? e.applied : null);
    }
    return res;
  }

  /** Sends a JSON request and returns the decoded JSON response. */
  async json<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body === undefined ? null : JSON.stringify(body), body === undefined ? {} : { "content-type": "application/json" });
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async text(method: string, path: string, body?: string | Uint8Array<ArrayBuffer>): Promise<string> {
    return (await this.request(method, path, body)).text();
  }
}

export function statePath(r: StateRef): string {
  return `/${encodeURIComponent(r.tenant)}/${encodeURIComponent(r.state)}/${encodeURIComponent(r.workspace)}`;
}

export function apiStatePath(r: StateRef): string {
  return "/api/v1/states" + statePath(r);
}

/** Parses TENANT/STATE[/WORKSPACE], or STATE alone when TOFUGRAPH_TENANT is set. */
export function parseStateName(s: string, env = process.env): StateRef {
  const parts = s.replace(/^\/+|\/+$/g, "").split("/");
  let r: StateRef;
  if (parts.length === 1) {
    const tenant = env.TOFUGRAPH_TENANT ?? "";
    if (!tenant) throw new UsageError(`state "${s}": give TENANT/STATE[/WORKSPACE], or set TOFUGRAPH_TENANT`);
    r = { tenant, state: parts[0]!, workspace: DEFAULT_WORKSPACE };
  } else if (parts.length === 2 || parts.length === 3) {
    r = { tenant: parts[0]!, state: parts[1]!, workspace: parts[2] ?? DEFAULT_WORKSPACE };
  } else {
    throw new UsageError(`state "${s}": give TENANT/STATE[/WORKSPACE]`);
  }
  if (!validRef(r)) throw new UsageError(`state "${s}": names are 1 to 128 letters, digits, '.', '-' and '_'`);
  return r;
}

/** The backend that init recorded in the working directory's data directory, if any. */
export function backendConfig(dir: string, env = process.env): { type: string; address: string; lock_address: string; unlock_address: string } {
  let dataDir = env.TF_DATA_DIR || ".terraform";
  if (!isAbsolute(dataDir)) dataDir = join(dir, dataDir);
  try {
    const cfg = JSON.parse(readFileSync(join(dataDir, "terraform.tfstate"), "utf8")) as {
      backend?: { type?: string; config?: { address?: string | null; lock_address?: string | null; unlock_address?: string | null } };
    };
    const c = cfg.backend?.config;
    return { type: cfg.backend?.type ?? "", address: c?.address ?? "", lock_address: c?.lock_address ?? "", unlock_address: c?.unlock_address ?? "" };
  } catch {
    return { type: "", address: "", lock_address: "", unlock_address: "" };
  }
}

/**
 * Returns the http backend address configured for a working directory:
 * the address recorded by init, or TF_HTTP_ADDRESS.
 */
export function backendAddress(dir: string, env = process.env): { address: string; hasPassword: boolean } {
  let address = "";
  let hasPassword = false;
  let dataDir = env.TF_DATA_DIR || ".terraform";
  if (!isAbsolute(dataDir)) dataDir = join(dir, dataDir);
  const file = join(dataDir, "terraform.tfstate");
  if (existsSync(file)) {
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as { backend?: { type?: string; config?: { address?: string | null; password?: string | null } } };
      if (cfg.backend?.type === "http") {
        address = cfg.backend.config?.address ?? "";
        hasPassword = !!cfg.backend.config?.password;
      }
    } catch {
      /* ignore an unreadable file */
    }
  }
  if (!address) address = env.TF_HTTP_ADDRESS ?? "";
  return { address, hasPassword };
}

/**
 * Parses a backend address of the form BASE/TENANT/STATE[/WORKSPACE]. When
 * base is empty, the address's origin is the base.
 */
export function stateFromAddress(addr: string, base: string): { ref: StateRef; base: string } | null {
  let u: URL;
  try {
    u = new URL(addr);
  } catch {
    return null;
  }
  const b = base || u.origin;
  const trimmed = addr.split("?")[0]!.replace(/\/+$/, "");
  if (!trimmed.startsWith(b + "/")) return null;
  const parts = trimmed.slice(b.length + 1).split("/").map(decodeURIComponent);
  if (parts.length < 2 || parts.length > 3) return null;
  const ref = { tenant: parts[0]!, state: parts[1]!, workspace: parts[2] ?? DEFAULT_WORKSPACE };
  return validRef(ref) ? { ref, base: b } : null;
}

export interface Connection {
  client: Client;
  state: StateRef | null;
}

/**
 * Builds a client from the environment. The state comes from --state,
 * TOFUGRAPH_STATE, or the working directory's backend address.
 */
export function connect(stateFlag: string | undefined, needState: boolean, env = process.env, dir = "."): Connection {
  let base = (env.TOFUGRAPH_URL ?? "").replace(/\/+$/, "");
  let key = env.TOFUGRAPH_API_KEY ?? "";
  if (!key) key = (env.TF_HTTP_PASSWORD ?? "").split("#")[0]!;
  let state: StateRef | null = null;
  const name = stateFlag || env.TOFUGRAPH_STATE || "";
  if (name) {
    state = parseStateName(name, env);
  } else {
    const { address } = backendAddress(dir, env);
    const found = address ? stateFromAddress(address, base) : null;
    if (found) {
      state = found.ref;
      base ||= found.base;
    }
  }
  if (!base) throw new UsageError("set TOFUGRAPH_URL to the server's URL");
  if (!key) throw new UsageError("set TOFUGRAPH_API_KEY to an API key");
  if (needState && !state) {
    throw new UsageError("no state selected: use --state TENANT/STATE[/WORKSPACE], set TOFUGRAPH_STATE, or run in a directory whose http backend points at Tofugraph");
  }
  return { client: new Client(base, key), state };
}

/** Returns the tenant to use: --tenant, TOFUGRAPH_TENANT, or the selected state's tenant. */
export function tenantOf(flag: string | undefined, conn: Connection, env = process.env): string {
  const t = flag || env.TOFUGRAPH_TENANT || conn.state?.tenant;
  if (!t) throw new UsageError("no tenant selected: use --tenant NAME or set TOFUGRAPH_TENANT");
  return t;
}
