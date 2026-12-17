// Resource search: CEL filters and masking of sensitive values.

import { celEnv, isCelError, parse, plan } from "@bufbuild/cel";
import { strings } from "@bufbuild/cel/ext";
import { HttpError } from "./http";

export const MAX_EXPRESSION_LENGTH = 4096;
export const MASKED = "(sensitive)";

/** One resource instance as returned by search and seen by filters. */
export interface SearchItem {
  tenant: string;
  state: string;
  workspace: string;
  key: string;
  address: string;
  resource: string;
  module: string;
  mode: string;
  type: string;
  name: string;
  provider: string;
  index: unknown;
  deposed: string;
  status: string;
  attrs: unknown;
  dependencies: string[];
}

const env = celEnv({ funcs: strings });

/**
 * Compiles a CEL filter. The variables are the fields of SearchItem. An
 * empty expression matches everything (null is returned). Evaluation
 * errors, such as a missing attribute, count as no match.
 */
export function compileFilter(expr: string): ((item: SearchItem) => boolean) | null {
  if (expr.trim() === "") return null;
  if (expr.length > MAX_EXPRESSION_LENGTH) throw new HttpError(400, `invalid filter: longer than ${MAX_EXPRESSION_LENGTH} characters`);
  let run: (ctx: Record<string, unknown>) => unknown;
  try {
    run = plan(env, parse(expr)) as unknown as (ctx: Record<string, unknown>) => unknown;
  } catch (e) {
    throw new HttpError(400, `invalid filter: ${(e as Error).message}`);
  }
  return (item) => {
    try {
      const r = run(item as unknown as Record<string, unknown>);
      return !isCelError(r) && r === true;
    } catch {
      return false;
    }
  };
}

type PathStep = { type?: string; value?: unknown };

/**
 * Replaces the values at the sensitive attribute paths recorded in the state
 * (lists of get_attr and index steps) with "(sensitive)".
 */
export function maskSensitive(attrs: unknown, paths: unknown): unknown {
  if (!Array.isArray(paths) || paths.length === 0) return attrs;
  const out = structuredClone(attrs);
  for (const p of paths) {
    if (!Array.isArray(p) || p.length === 0) continue;
    mask(out, p as PathStep[]);
  }
  return out;
}

function mask(root: unknown, path: PathStep[]): void {
  let cur = root as Record<string, unknown> | unknown[] | null;
  for (let i = 0; i < path.length; i++) {
    if (cur === null || typeof cur !== "object") return;
    // The paths come from an uploaded state: a step may be anything, and a key may name a property every object
    // inherits, such as "__proto__" or "constructor". Only the value's own keys and indexes are followed, so that
    // masking never reaches, or writes to, a prototype shared with the rest of the isolate.
    const step = path[i] as unknown;
    if (step === null || typeof step !== "object") return;
    // Index steps carry a typed value: {"value": 0, "type": "number"}.
    const v = (step as PathStep).value;
    const k = v !== null && typeof v === "object" && "value" in v ? (v as { value: unknown }).value : v;
    if (typeof k !== "string" && typeof k !== "number") return;
    const key = Array.isArray(cur) ? (typeof k === "number" ? k : Number(k)) : String(k);
    if (Array.isArray(cur) && !(Number.isInteger(key) && (key as number) >= 0)) return;
    if (!Object.hasOwn(cur, key)) return;
    if (i === path.length - 1) Object.defineProperty(cur, key, { value: MASKED, writable: true, enumerable: true, configurable: true });
    else cur = (cur as Record<string | number, unknown>)[key] as typeof cur;
  }
}
