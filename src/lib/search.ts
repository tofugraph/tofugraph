// Resource search: CEL filters and masking of sensitive values.

import { celEnv, isCelError, parse, plan } from "@bufbuild/cel";
import { strings } from "@bufbuild/cel/ext";
import { base64, fromBase64, toHex } from "./encoding";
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

/**
 * Terraform and OpenTofu record in a state which attributes of a resource the provider's schema marks as sensitive only
 * since 1.8. Before that they recorded only what the configuration marked, so a generated password was in the state with
 * nothing to say that it is one.
 */
export function recordsProviderSecrets(version: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)(-?)/.exec(version);
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major !== 1) return major > 1;
  return minor > 8 || (minor === 8 && !(patch === 0 && m[4] === "-"));
}

/** Names that say that a value is a secret, as whole words of a name in snake_case. */
const SECRET_NAME =
  /(?:^|_)(?:pass|password|passwd|passphrase|secret|token|credential|kubeconfig|kube_config|connection_string|apikey|(?:private|api|access|secret|client|shared|account|signing|encryption|master)_key)s?(?:_|$)/;

function namesSecret(name: string): boolean {
  return SECRET_NAME.test(
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .toLowerCase(),
  );
}

/** Masks, in place, every value under a name that says it is a secret. Null, true and false tell nothing and stay. */
function maskNamed(v: unknown): void {
  if (v === null || typeof v !== "object") return;
  for (const k of Object.keys(v)) {
    const child = (v as Record<string, unknown>)[k];
    if (child === null || typeof child === "boolean") continue;
    if (!Array.isArray(v) && namesSecret(k)) Object.defineProperty(v, k, { value: MASKED, writable: true, enumerable: true, configurable: true });
    else maskNamed(child);
  }
}

/** A shorter secret is only looked for as a whole value, not inside others, where it would be found by chance. */
const MIN_EMBEDDED = 4;

/** Text that may have a hash in it: 128 bits or more in hexadecimal, or in base64 with its padding. */
const HASH_LIKE = /[0-9a-f]{32}|[A-Za-z0-9+/]{22}=/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HASHES = ["MD5", "SHA-1", "SHA-256", "SHA-512"] as const;

/**
 * How much work the search for copies in one instance may be, in characters compared, about 0.2 seconds. An instance
 * with thousands of secrets among thousands of values takes more, and is masked as a whole instead.
 */
const MAX_COPY_WORK = 2e8;
/** What starting a comparison, and hashing one secret, cost in the same unit. */
const COMPARISON_WORK = 64;
const HASHING_WORK = 80_000;

export type Digest = (algorithm: string, data: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;
const subtleDigest: Digest = (algorithm, data) => crypto.subtle.digest(algorithm, data);

/** Adds the strings and numbers in v to into, as text. */
function collect(v: unknown, into: Set<string>): void {
  if (typeof v === "string" || typeof v === "number") {
    if (v !== "" && v !== MASKED) into.add(String(v));
  } else if (v !== null && typeof v === "object") for (const x of Object.values(v)) collect(x, into);
}

/**
 * Masks every value in attrs that is one of the secrets, and all text that has one in it, as it is, as JSON escapes it
 * or as a plain hash of it or of the bytes it is the base64 of, which would confirm a guess. Changes attrs in place and
 * returns it.
 */
async function maskCopies(attrs: unknown, secrets: ReadonlySet<string>, digest: Digest): Promise<unknown> {
  let work = MAX_COPY_WORK;
  const needles = new Set<string>();
  for (const s of secrets) if (s.length >= MIN_EMBEDDED) needles.add(s).add(JSON.stringify(s).slice(1, -1));
  if (HASH_LIKE.test(JSON.stringify(attrs))) {
    work -= secrets.size * HASHING_WORK;
    if (work < 0) return MASKED;
    const enc = new TextEncoder();
    for (const s of secrets) {
      const forms = [enc.encode(s)];
      // Decoders of base64 skip line breaks, which many programs put in when they encode.
      const joined = s.replace(/[\r\n]/g, "");
      if (joined.length % 4 === 0 && BASE64.test(joined)) forms.push(fromBase64(joined));
      for (const h of await Promise.all(forms.flatMap((f) => HASHES.map((a) => digest(a, f))))) {
        const bytes = new Uint8Array(h);
        needles.add(toHex(bytes)).add(base64(bytes));
      }
    }
  }
  const embedded = [...needles];
  const walk = (v: unknown): unknown => {
    if (typeof v === "string" || typeof v === "number") {
      const s = String(v);
      work -= embedded.length * (COMPARISON_WORK + s.length);
      return work < 0 || secrets.has(s) || embedded.some((x) => s.includes(x)) ? MASKED : v;
    }
    if (v === null || typeof v !== "object") return v;
    for (const [k, x] of Object.entries(v)) Object.defineProperty(v, k, { value: walk(x), writable: true, enumerable: true, configurable: true });
    return v;
  };
  const out = walk(attrs);
  return work < 0 ? MASKED : out;
}

/**
 * Masks an instance's attributes for a caller that must never see a secret. Besides the paths the state records as
 * sensitive, this masks:
 *
 * - everything, when the state was written by a version that does not record what providers mark as sensitive, or when
 *   what is recorded cannot be read;
 * - everything of a data source. OpenTofu does not record which of its attributes the provider marks as sensitive, a
 *   state does not say which tool wrote it, and terraform_remote_state has another state's sensitive outputs unmarked
 *   with either tool;
 * - the closest value that can be reached, when a recorded path cannot be followed to its end;
 * - copies and plain hashes of a recorded value elsewhere in the instance: a provider can return what it was given in
 *   another attribute, as terraform_data does, and nothing marks that one;
 * - values whose names say they are secrets, and all of a resource whose type says so while nothing is recorded for it:
 *   an instance can be carried over unchanged from an older version's state into a newer one's, still without its marks.
 */
export async function maskSecrets(
  attrs: unknown,
  paths: unknown,
  { mode, type }: { mode: string; type: string },
  version: string,
  digest: Digest = subtleDigest,
): Promise<unknown> {
  if (mode !== "managed" || !recordsProviderSecrets(version)) return MASKED;
  if (paths !== null && paths !== undefined && !Array.isArray(paths)) return MASKED;
  const recorded = (paths ?? []) as unknown[];
  if (recorded.length === 0 && namesSecret(type)) return MASKED;
  // Held in an object, so that a path that leads nowhere can mask the attributes as a whole.
  const box = { attrs: structuredClone(attrs) };
  const secrets = new Set<string>();
  for (const p of recorded) {
    if (!Array.isArray(p)) return MASKED;
    mask(box, [{ value: "attrs" }, ...(p as PathStep[])], true, (v) => collect(v, secrets));
  }
  if (secrets.size) box.attrs = await maskCopies(box.attrs, secrets, digest);
  maskNamed(box.attrs);
  return box.attrs;
}

/**
 * Masks the value at path, in place. A path that cannot be followed masks nothing, or with closest the last value on
 * it that can be reached. masked is called with each value that is replaced.
 */
function mask(root: unknown, path: PathStep[], closest = false, masked?: (v: unknown) => void): void {
  let cur = root as Record<string, unknown> | unknown[] | null;
  let reached: (() => void) | null = null;
  for (let i = 0; i < path.length; i++) {
    const key = ownKey(cur, path[i]);
    if (key === null) {
      if (closest) reached?.();
      return;
    }
    const at = cur as Record<string | number, unknown>;
    reached = () => {
      masked?.(at[key]);
      Object.defineProperty(at, key, { value: MASKED, writable: true, enumerable: true, configurable: true });
    };
    if (i === path.length - 1) reached();
    else cur = at[key] as typeof cur;
  }
}

/**
 * The key or index of v that a path step names, or null when v has none such. The paths come from an uploaded state:
 * a step may be anything, and a key may name a property every object inherits, such as "__proto__" or "constructor".
 * Only the value's own keys and indexes are followed, so that masking never reaches, or writes to, a prototype shared
 * with the rest of the isolate.
 */
function ownKey(v: unknown, step: unknown): string | number | null {
  if (v === null || typeof v !== "object" || step === null || typeof step !== "object") return null;
  // Index steps carry a typed value: {"value": 0, "type": "number"}.
  const w = (step as PathStep).value;
  const k = w !== null && typeof w === "object" && "value" in w ? (w as { value: unknown }).value : w;
  if (typeof k !== "string" && typeof k !== "number") return null;
  const key = Array.isArray(v) ? (typeof k === "number" ? k : Number(k)) : String(k);
  if (Array.isArray(v) && !(Number.isInteger(key) && (key as number) >= 0)) return null;
  return Object.hasOwn(v, key) ? key : null;
}
