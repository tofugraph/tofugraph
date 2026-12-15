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

/**
 * The permission a request to a state's REST API needs. path is the part
 * after /states/{t}/{s}/{w}, e.g. ["transactions", "ID", "commit"].
 */
export function statePermission(method: string, path: readonly string[], query: URLSearchParams): Permission {
  const [a, b, c] = path;
  let perm: Permission;
  if (a === "transactions" && b && c === "plan" && path.length === 3) {
    // Saved plan files hold secrets, so reading one needs the plan permission too.
    perm = "plan";
  } else if (method === "GET" || method === "HEAD") {
    perm = "read";
  } else if (a === "transactions" && c === "commit") {
    perm = "apply";
  } else if (a === "transactions") {
    perm = "plan";
  } else {
    perm = "admin"; // retention, prune
  }
  if (query.get("show_sensitive") === "true" && (perm === "read" || perm === "plan")) perm = "apply";
  return perm;
}
