// The Worker: authenticates requests and routes them to Durable Objects.

import type { Env } from "./env";
import { sha256Hex, timingSafeEqual } from "./lib/crypto";
import { error, HttpError, intParam, json } from "./lib/http";
import { DEFAULT_WORKSPACE, globMatch, validRef, validTenant, type StateRef } from "./lib/names";
import { allows, type Permission, type Principal } from "./lib/roles";
import type { SearchItem } from "./lib/search";

export { StateDO } from "./do/state";
export { TenantDO } from "./do/tenant";
export { RootDO } from "./do/root";

declare const __VERSION__: string;
const VERSION = __VERSION__;

// ---- authentication --------------------------------------------------------

interface Credentials {
  secret: string;
  txId: string | null;
}

/**
 * Reads the API key from the basic-auth password (what the HTTP backend
 * sends) or an "Authorization: Bearer" header. A secret of the form
 * KEY#TXID also names a transaction: reads and writes then go to that
 * transaction instead of the live state.
 */
function credentials(req: Request): Credentials | null {
  const h = req.headers.get("authorization") ?? "";
  let secret = "";
  if (h.startsWith("Basic ")) {
    try {
      const dec = atob(h.slice(6).trim());
      secret = dec.slice(dec.indexOf(":") + 1);
    } catch {
      return null;
    }
  } else if (h.startsWith("Bearer ")) {
    secret = h.slice(7).trim();
  }
  if (!secret) return null;
  const i = secret.indexOf("#");
  return i >= 0 ? { secret: secret.slice(0, i), txId: secret.slice(i + 1) || null } : { secret, txId: null };
}

const cache = new Map<string, { p: Principal | null; exp: number }>();
const CACHE_MS = 60_000;

async function authenticate(env: Env, secret: string): Promise<Principal | null> {
  const hash = await sha256Hex(secret);
  const hit = cache.get(hash);
  if (hit && hit.exp > Date.now()) return hit.p;
  let p: Principal | null = null;
  if (secret.startsWith("tga_")) {
    if (env.TOFUGRAPH_ROOT_KEY_SHA256 && timingSafeEqual(hash, env.TOFUGRAPH_ROOT_KEY_SHA256.trim().toLowerCase())) {
      p = { id: "root", name: "root", tenant: "*", role: "admin" };
    } else {
      p = await env.ROOT.getByName("root").authenticate(hash);
    }
  } else if (secret.startsWith("tgk_") && secret.length > 4 + 1 + 1 + 43) {
    const tenant = secret.slice(4, -44);
    if (secret[secret.length - 44] === "_" && validTenant(tenant)) p = await env.TENANT.getByName(tenant).authenticate(hash);
  }
  if (cache.size > 10_000) cache.clear();
  cache.set(hash, { p, exp: Date.now() + CACHE_MS });
  return p;
}

function canReach(p: Principal, tenant: string, state?: string): boolean {
  if (p.tenant !== "*" && p.tenant !== tenant) return false;
  if (state !== undefined && p.states && !p.states.some((g) => globMatch(g, state))) return false;
  return true;
}

function need(p: Principal, perm: Permission, tenant: string, state?: string): void {
  if (!canReach(p, tenant, state)) throw new HttpError(403, `this API key cannot access ${state ? `state ${tenant}/${state}` : `tenant ${tenant}`}`);
  if (!allows(p.role, perm)) throw new HttpError(403, `this API key's role (${p.role}) does not allow this`);
}

function needRootAdmin(p: Principal): void {
  if (p.tenant !== "*" || p.role !== "admin") throw new HttpError(403, "this endpoint needs an admin key for all tenants");
}

async function tenantExists(env: Env, p: Principal, tenant: string): Promise<void> {
  // Tenant keys prove the tenant exists; admin keys can name any tenant.
  if (p.tenant === "*" && !(await env.TENANT.getByName(tenant).exists())) throw new HttpError(404, `no such tenant ${tenant}`);
}

function actorOf(p: Principal): string {
  return p.id === "root" ? "root" : `${p.name} (${p.id})`;
}

// ---- entry point -------------------------------------------------------------

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/healthz") return json({ status: "ok", version: VERSION });
      const creds = credentials(req);
      if (!creds) return unauthorized("an API key is required");
      const p = await authenticate(env, creds.secret);
      if (!p) return unauthorized("invalid API key");
      if (url.pathname.startsWith("/api/v1/")) return await api(req, url, env, p);
      return await backend(req, url, env, p, creds.txId);
    } catch (e) {
      if (e instanceof HttpError) return error(e.status, e.message, e.extra);
      console.error(e);
      return error(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;

function unauthorized(msg: string): Response {
  return error(401, msg, {});
}

// ---- HTTP backend ------------------------------------------------------------

/** Parses /{tenant}/{state}[/{workspace}][/lock]. */
function parseBackendPath(path: string): { ref: StateRef; lock: boolean } | null {
  const segs = path.replace(/^\/+|\/+$/g, "").split("/");
  let lock = false;
  if (segs.length > 2 && segs[segs.length - 1] === "lock") {
    lock = true;
    segs.pop();
  }
  if (segs.length < 2 || segs.length > 3) return null;
  const ref = { tenant: segs[0]!, state: segs[1]!, workspace: segs[2] ?? DEFAULT_WORKSPACE };
  return validRef(ref) ? { ref, lock } : null;
}

async function backend(req: Request, url: URL, env: Env, p: Principal, txId: string | null): Promise<Response> {
  const parsed = parseBackendPath(url.pathname);
  if (!parsed) return error(404, "expected /{tenant}/{state}[/{workspace}][/lock] with names of letters, digits, '.', '-' and '_'");
  const { ref, lock } = parsed;
  const m = req.method;
  let op: string;
  let perm: Permission;
  if (lock) {
    if (m === "LOCK" || m === "POST" || m === "PUT") [op, perm] = ["lock", "plan"];
    else if (m === "UNLOCK" || m === "DELETE") [op, perm] = ["unlock", "plan"];
    else if (m === "GET") [op, perm] = ["getlock", "read"];
    else return error(405, "method not allowed", {});
  } else {
    if (m === "GET" || m === "HEAD") [op, perm] = ["get", "read"];
    else if (m === "POST" || m === "PUT") [op, perm] = ["put", txId ? "plan" : "apply"];
    else if (m === "DELETE" && !txId) [op, perm] = ["delete", "admin"];
    else return error(405, "method not allowed", {});
  }
  need(p, perm, ref.tenant, ref.state);
  if (perm !== "read") await tenantExists(env, p, ref.tenant);
  const target = new URL(`https://state/backend/${op}`);
  for (const [k, v] of url.searchParams) target.searchParams.set(k, v);
  const headers = new Headers(req.headers);
  headers.delete("authorization");
  headers.set("x-tg-ref", JSON.stringify(ref));
  headers.set("x-tg-actor", actorOf(p));
  if (txId) headers.set("x-tg-tx", txId);
  return stateStub(env, ref).fetch(new Request(target, { method: m === "HEAD" ? "HEAD" : m === "GET" ? "GET" : "POST", headers, body: m === "GET" || m === "HEAD" ? null : req.body }));
}

function stateStub(env: Env, ref: StateRef) {
  return env.STATE.getByName(`${ref.tenant}/${ref.state}/${ref.workspace}`);
}

async function stateApi(env: Env, ref: StateRef, p: Principal, method: string, path: string, query: URLSearchParams, body?: unknown): Promise<Response> {
  const target = new URL(`https://state/api/${path}`);
  for (const [k, v] of query) target.searchParams.set(k, v);
  return stateStub(env, ref).fetch(
    new Request(target, {
      method,
      headers: { "x-tg-ref": JSON.stringify(ref), "x-tg-actor": actorOf(p), "content-type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );
}

// ---- REST API ---------------------------------------------------------------

async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

async function api(req: Request, url: URL, env: Env, p: Principal): Promise<Response> {
  const parts = url.pathname.slice("/api/v1/".length).split("/").filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  const q = url.searchParams;
  const root = env.ROOT.getByName("root");
  const actor = actorOf(p);

  if (parts[0] === "whoami" && m === "GET") return json({ id: p.id, name: p.name, tenant: p.tenant, role: p.role, states: p.states ?? null });

  // Tenants and admin keys.
  if (parts[0] === "tenants" && parts.length === 1) {
    if (m === "GET") {
      if (p.tenant !== "*") return json({ tenants: [{ name: p.tenant }] });
      return json({ tenants: await root.listTenants() });
    }
    if (m === "POST") {
      needRootAdmin(p);
      const body = await readJson<{ name?: string }>(req);
      const r = await root.createTenant(String(body.name ?? ""), actor);
      return "error" in r ? error(r.status, r.error) : json(r, 201);
    }
  }
  if (parts[0] === "admin-keys") {
    needRootAdmin(p);
    if (parts.length === 1 && m === "GET") return json({ keys: await root.listAdminKeys() });
    if (parts.length === 1 && m === "POST") {
      const body = await readJson<{ name?: string }>(req);
      const r = await root.createAdminKey(String(body.name ?? ""), actor);
      return "error" in r ? error(400, r.error) : json(r, 201);
    }
    if (parts.length === 2 && m === "DELETE") {
      cache.clear();
      return (await root.deleteAdminKey(parts[1]!)) ? new Response(null, { status: 204 }) : error(404, "no such key");
    }
  }

  // Per-tenant endpoints.
  if (parts[0] === "tenants" && parts.length >= 3) {
    const tenant = parts[1]!;
    if (!validTenant(tenant)) return error(404, "no such tenant");
    const t = env.TENANT.getByName(tenant);
    const what = parts[2];
    if (what === "keys") {
      need(p, "admin", tenant);
      await tenantExists(env, p, tenant);
      if (parts.length === 3 && m === "GET") return json({ keys: await t.listKeys() });
      if (parts.length === 3 && m === "POST") {
        const body = await readJson<{ name?: string; role?: string; states?: string[] | null }>(req);
        const r = await t.createKey(String(body.name ?? ""), String(body.role ?? ""), body.states ?? null, actor);
        return "error" in r ? error(400, r.error) : json(r, 201);
      }
      if (parts.length === 4 && m === "DELETE") {
        cache.clear();
        return (await t.deleteKey(parts[3]!, actor)) ? new Response(null, { status: 204 }) : error(404, "no such key");
      }
    }
    if (what === "retention") {
      if (m === "GET") {
        need(p, "read", tenant);
        return json({ policy: await t.retention() });
      }
      if (m === "PUT") {
        need(p, "admin", tenant);
        await tenantExists(env, p, tenant);
        const r = await t.setRetention(await readJson(req), actor);
        return "error" in r ? error(400, r.error) : json(r);
      }
    }
    if (what === "states" && parts.length === 3 && m === "GET") {
      need(p, "read", tenant);
      const states = (await t.listStates(q.get("deleted") === "true")).filter((s) => canReach(p, tenant, s.state));
      return json({ states });
    }
    if (what === "audit" && m === "GET") {
      need(p, "admin", tenant);
      return json(await t.listAudit(Math.min(intParam(q.get("limit"), "limit", 100)!, 1000), intParam(q.get("before"), "before")));
    }
    if (what === "resources" && parts.length === 3 && m === "GET") {
      need(p, "read", tenant);
      if (q.get("show_sensitive") === "true") need(p, "apply", tenant);
      return json(await tenantSearch(env, p, tenant, q));
    }
    if (what === "resources" && parts[3] === "summary" && m === "GET") {
      need(p, "read", tenant);
      return json(await tenantSummary(env, p, tenant, q));
    }
  }

  // Per-state endpoints: /api/v1/states/{tenant}/{state}/{workspace}/...
  if (parts[0] === "states" && parts.length >= 4) {
    const ref = { tenant: parts[1]!, state: parts[2]!, workspace: parts[3]! };
    if (!validRef(ref)) return error(404, "no such state");
    const rest = parts.slice(4);
    let perm: Permission = "read";
    if (m !== "GET") {
      const [a, , c] = rest;
      if (a === "transactions" && c === "commit") perm = "apply";
      else if (a === "transactions") perm = "plan";
      else perm = "admin"; // retention, prune
    }
    if (q.get("show_sensitive") === "true") perm = perm === "admin" ? "admin" : "apply";
    need(p, perm, ref.tenant, ref.state);
    if (perm !== "read") await tenantExists(env, p, ref.tenant);
    const body = m === "GET" ? undefined : await req.json().catch(() => ({}));
    return stateApi(env, ref, p, m, (rest.length ? rest : ["meta"]).join("/"), q, body);
  }

  return error(404, "not found");
}

// ---- tenant-wide search ------------------------------------------------------

const FANOUT = 6;
const MAX_STATES_PER_PAGE = 40;

/**
 * Searches every state of a tenant the key can reach. The cursor is
 * "state/workspace" plus, when a state was cut short, a newline and the
 * last instance key returned from it.
 */
async function tenantSearch(env: Env, p: Principal, tenant: string, q: URLSearchParams) {
  const limit = Math.min(intParam(q.get("limit"), "limit", 100)!, 1000);
  const stateGlob = q.get("state");
  const ws = q.get("workspace");
  let states = (await env.TENANT.getByName(tenant).listStates()).filter(
    (s) => canReach(p, tenant, s.state) && (!stateGlob || globMatch(stateGlob, s.state)) && (!ws || s.workspace === ws),
  );
  const cursor = q.get("cursor");
  let resumeKey: string | null = null;
  if (cursor) {
    const [sw, key] = cursor.split("\n");
    const i = states.findIndex((s) => `${s.state}/${s.workspace}` === sw);
    if (i < 0) throw new HttpError(400, "invalid cursor");
    states = states.slice(i);
    resumeKey = key ?? null;
  }
  const candidates = states;
  states = states.slice(0, MAX_STATES_PER_PAGE);
  const out: SearchItem[] = [];
  let next: string | undefined;
  for (let i = 0; i < states.length && out.length < limit; i += FANOUT) {
    const batch = states.slice(i, i + FANOUT);
    const results = await Promise.all(
      batch.map(async (s, j) => {
        const sq = new URLSearchParams(q);
        sq.delete("cursor");
        sq.delete("state");
        sq.delete("workspace");
        sq.set("limit", String(limit));
        if (i + j === 0 && resumeKey) sq.set("after", resumeKey);
        const r = await stateApi(env, { tenant, state: s.state, workspace: s.workspace }, p, "GET", "resources", sq);
        if (!r.ok) throw new HttpError(r.status, ((await r.json()) as { error: string }).error);
        return (await r.json()) as { resources: SearchItem[]; next?: string };
      }),
    );
    for (let j = 0; j < results.length; j++) {
      const s = batch[j]!;
      const r = results[j]!;
      const room = limit - out.length;
      if (room <= 0) {
        next ??= `${s.state}/${s.workspace}`;
        break;
      }
      if (r.resources.length > room) {
        out.push(...r.resources.slice(0, room));
        next = `${s.state}/${s.workspace}\n${r.resources[room - 1]!.key}`;
        break;
      }
      out.push(...r.resources);
      if (r.next && out.length >= limit) {
        next = `${s.state}/${s.workspace}\n${r.next}`;
        break;
      }
    }
    if (next) break;
  }
  if (!next && states.length < candidates.length) {
    // The page covered as many states as it may; continue with the next one.
    const after = candidates[states.length]!;
    next = `${after.state}/${after.workspace}`;
  }
  return next ? { resources: out, next } : { resources: out };
}

async function tenantSummary(env: Env, p: Principal, tenant: string, q: URLSearchParams) {
  const stateGlob = q.get("state");
  const states = (await env.TENANT.getByName(tenant).listStates()).filter((s) => canReach(p, tenant, s.state) && (!stateGlob || globMatch(stateGlob, s.state)));
  const total = { instances: 0, by_type: {} as Record<string, number>, by_module: {} as Record<string, number>, by_provider: {} as Record<string, number>, by_state: {} as Record<string, number> };
  for (let i = 0; i < states.length; i += FANOUT) {
    const batch = states.slice(i, i + FANOUT);
    const rs = await Promise.all(
      batch.map(async (s) => {
        const r = await stateApi(env, { tenant, state: s.state, workspace: s.workspace }, p, "GET", "summary", new URLSearchParams());
        return { s, sum: (await r.json()) as { instances: number; by_type: Record<string, number>; by_module: Record<string, number>; by_provider: Record<string, number> } };
      }),
    );
    for (const { s, sum } of rs) {
      total.instances += sum.instances;
      total.by_state[`${s.state}/${s.workspace}`] = sum.instances;
      for (const k of ["by_type", "by_module", "by_provider"] as const) for (const [n, c] of Object.entries(sum[k])) total[k][n] = (total[k][n] ?? 0) + c;
    }
  }
  return total;
}

