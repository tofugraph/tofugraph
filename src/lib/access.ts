// Which permission each operation on a state needs. The Worker checks it
// against the caller's key before it calls a state object, and the state
// object checks it again against the operation it actually runs, so a
// request that reaches a different operation than the Worker saw is refused.

import { HttpError } from "./http";
import type { Permission } from "./roles";

/** A path segment, once decoded: letters, digits, '.', '-' and '_', and not "." or "..". */
const SEGMENT = /^[A-Za-z0-9._-]{1,256}$/;

/** Decodes and checks one path segment. Anything else, including an encoded '/', '?' or '#', is a 400. */
export function pathSegment(raw: string): string {
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "the path has malformed percent-encoding");
  }
  if (!SEGMENT.test(s) || s === "." || s === "..") throw new HttpError(400, "path segments must be letters, digits, '.', '-' and '_'");
  return s;
}

/** Splits a path (without its leading prefix) into checked segments. A single trailing slash is allowed. */
export function pathSegments(path: string): string[] {
  const raw = path.split("/");
  if (raw.length > 1 && raw[raw.length - 1] === "") raw.pop();
  if (raw.length === 1 && raw[0] === "") return [];
  return raw.map(pathSegment);
}

/**
 * A state object names an action that belongs in the tenant's audit log in
 * this response header: deleting or pruning the state, changing its
 * retention, releasing another key's lock, and aborting another key's
 * transaction. The Worker records the action for the key that asked and
 * removes the header. The orchestrator's own calls are not recorded.
 */
export const AUDIT_HEADER = "x-tg-audit";

export function auditHeader(action: string, detail: string): string {
  return encodeURIComponent(JSON.stringify({ action, detail: detail.slice(0, 1000) }));
}

export function readAuditHeader(v: string): { action: string; detail: string } | null {
  try {
    const a = JSON.parse(decodeURIComponent(v)) as { action?: unknown; detail?: unknown };
    return typeof a.action === "string" && typeof a.detail === "string" ? { action: a.action, detail: a.detail } : null;
  } catch {
    return null;
  }
}

/** A transaction id, as sent after the # of a KEY#TXID password. */
const TX_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function validTxId(s: string): boolean {
  return TX_ID.test(s);
}

/** HTTP backend operations of a state object. */
export type BackendOp = "get" | "put" | "delete" | "lock" | "unlock" | "getlock";

/**
 * The permission a backend operation needs, or null when it does not exist.
 * Inside a transaction (password KEY#TXID) a write needs only the plan
 * permission, and a state cannot be deleted.
 */
export function backendPermission(op: string, inTransaction: boolean): Permission | null {
  switch (op) {
    case "get":
    case "getlock":
      return "read";
    case "lock":
    case "unlock":
      return "plan";
    case "put":
      return inTransaction ? "plan" : "apply";
    case "delete":
      return inTransaction ? null : "admin";
  }
  return null;
}

/** The methods the state object accepts for a backend operation. The Worker sends every write as POST. */
export function backendMethods(op: BackendOp): readonly string[] {
  return op === "get" || op === "getlock" ? ["GET", "HEAD"] : ["POST"];
}

/** The operations of a state's REST API. */
export type StateOp =
  | "meta"
  | "revisions"
  | "revision"
  | "outputs"
  | "resources"
  | "summary"
  | "diff"
  | "blast-radius"
  | "lock"
  | "retention.get"
  | "retention.set"
  | "prune"
  | "tx.list"
  | "tx.begin"
  | "tx.get"
  | "tx.plan.get"
  | "tx.plan.put"
  | "tx.intent"
  | "tx.commit"
  | "tx.abort"
  | "tx.state"
  | "tx.freeze"
  | "tx.applying";

/** A route: method, path pattern ("*" matches one segment), operation and the permission it needs. */
type Route = readonly [method: string, pattern: readonly string[], op: StateOp, perm: Permission];

const ROUTES: readonly Route[] = [
  ["GET", ["meta"], "meta", "read"],
  ["GET", ["revisions"], "revisions", "read"],
  ["GET", ["revisions", "*"], "revision", "read"],
  ["GET", ["outputs"], "outputs", "read"],
  ["GET", ["resources"], "resources", "read"],
  ["GET", ["summary"], "summary", "read"],
  ["GET", ["diff"], "diff", "read"],
  ["GET", ["blast-radius"], "blast-radius", "read"],
  ["GET", ["lock"], "lock", "read"],
  ["GET", ["retention"], "retention.get", "read"],
  ["PUT", ["retention"], "retention.set", "admin"],
  ["POST", ["prune"], "prune", "admin"],
  ["GET", ["transactions"], "tx.list", "read"],
  ["POST", ["transactions"], "tx.begin", "plan"],
  ["GET", ["transactions", "*"], "tx.get", "read"],
  // A saved plan file and a transaction's pending state hold secrets, so reading them needs the plan permission too.
  ["GET", ["transactions", "*", "plan"], "tx.plan.get", "plan"],
  ["PUT", ["transactions", "*", "plan"], "tx.plan.put", "plan"],
  ["GET", ["transactions", "*", "state"], "tx.state", "plan"],
  ["PUT", ["transactions", "*", "intent"], "tx.intent", "plan"],
  ["POST", ["transactions", "*", "abort"], "tx.abort", "plan"],
  // Only the orchestrator freezes a plan, when its plan run reports.
  ["POST", ["transactions", "*", "freeze"], "tx.freeze", "admin"],
  ["POST", ["transactions", "*", "applying"], "tx.applying", "apply"],
  ["POST", ["transactions", "*", "commit"], "tx.commit", "apply"],
];

/** Operations that reveal sensitive values when asked to with show_sensitive=true. */
const REVEALS: ReadonlySet<StateOp> = new Set(["outputs", "resources"]);

/**
 * Matches a request to a state's REST API against the routes. path is the
 * part after /states/{t}/{s}/{w}, e.g. ["transactions", "ID", "commit"],
 * and must match a route exactly. The Worker checks the permission and the
 * state object dispatches on the operation, so both act on the same one.
 * Returns null for a request that matches no route.
 */
export function stateRoute(method: string, path: readonly string[], query: URLSearchParams): { op: StateOp; perm: Permission } | null {
  const r = ROUTES.find(([m, pat]) => m === method && pat.length === path.length && pat.every((s, i) => s === "*" || s === path[i]));
  if (!r) return null;
  let perm = r[3];
  // The first value counts, as URLSearchParams.get returns it.
  if (REVEALS.has(r[2]) && query.get("show_sensitive") === "true" && perm === "read") perm = "apply";
  return { op: r[2], perm };
}
