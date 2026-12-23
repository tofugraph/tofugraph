// Reading, writing, diffing and merging OpenTofu and Terraform state files
// (format version 4).
//
// Parsing is lossless: numbers that a JavaScript number cannot hold
// exactly are kept as raw JSON text, and fields this module does not know
// about are kept and written back unchanged.

export const SUPPORTED_VERSION = 4;

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json } | RawJson;
/** A number kept as its JSON source text (see JSON.rawJSON). */
export type RawJson = { readonly rawJSON: string };

export type JsonObject = { [k: string]: Json };

export interface Output {
  value: Json;
  type?: Json;
  sensitive?: boolean;
  [k: string]: unknown;
}

export interface Instance {
  index_key?: Json;
  status?: string;
  deposed?: string;
  /** Set instead of the resource's when the provider has for_each: see entryProvider. */
  provider?: string;
  schema_version?: number;
  attributes?: Json;
  sensitive_attributes?: Json;
  private?: string;
  dependencies?: string[];
  [k: string]: unknown;
}

export interface Resource {
  module?: string;
  mode: "managed" | "data";
  type: string;
  name: string;
  each?: string;
  provider?: string;
  instances: Instance[];
  [k: string]: unknown;
}

export interface State {
  version: number;
  terraform_version: string;
  serial: number;
  lineage: string;
  outputs: Record<string, Output>;
  resources: Resource[];
  [k: string]: unknown;
}

export class StateError extends Error {}

const rawJSON = (JSON as unknown as { rawJSON(s: string): RawJson }).rawJSON;
const isRawJSON = (JSON as unknown as { isRawJSON(v: unknown): boolean }).isRawJSON;

/** Parses JSON, keeping numbers that would lose precision as raw text. */
export function parseJson(text: string): Json {
  return JSON.parse(text, function (this: unknown, _key: string, value: unknown, ctx?: { source?: string }) {
    if (typeof value === "number" && ctx?.source !== undefined && String(value) !== ctx.source) {
      return rawJSON(ctx.source);
    }
    return value;
  } as (key: string, value: unknown) => unknown) as Json;
}

/** Parses and validates a version 4 state file. */
export function parseState(text: string): State {
  let v: Json;
  try {
    v = parseJson(text);
  } catch (e) {
    throw new StateError(`invalid JSON: ${(e as Error).message}`);
  }
  if (v === null || typeof v !== "object" || Array.isArray(v) || isRawJSON(v)) {
    throw new StateError("a state file must be a JSON object");
  }
  const s = v as JsonObject;
  if (s.version === undefined) throw new StateError("missing version field");
  if (s.version !== SUPPORTED_VERSION) {
    throw new StateError(`unsupported state format version ${JSON.stringify(s.version)}`);
  }
  if (typeof s.lineage !== "string" || s.lineage === "") throw new StateError("missing lineage");
  if (typeof s.serial !== "number" || s.serial < 0) throw new StateError("serial must be a non-negative number");
  if (s.outputs === undefined || s.outputs === null) s.outputs = {};
  // A number written so that it is kept as its source text, such as 1e2, is an object to JavaScript: it is not one here.
  if (typeof s.outputs !== "object" || Array.isArray(s.outputs) || isRawJSON(s.outputs)) throw new StateError("outputs must be an object");
  for (const [name, o] of Object.entries(s.outputs as JsonObject)) {
    if (o === null || typeof o !== "object" || Array.isArray(o) || isRawJSON(o)) throw new StateError(`output ${JSON.stringify(name)} is not an object`);
  }
  if (s.resources === undefined || s.resources === null) s.resources = [];
  if (!Array.isArray(s.resources)) throw new StateError("resources must be a list");
  if (typeof s.terraform_version !== "string") s.terraform_version = String(s.terraform_version ?? "");
  const state = s as unknown as State;
  const seen = new Set<string>();
  state.resources.forEach((r, i) => {
    if (r === null || typeof r !== "object" || Array.isArray(r) || isRawJSON(r)) throw new StateError(`resource ${i} is not an object`);
    if (r.mode !== "managed" && r.mode !== "data") {
      throw new StateError(`resource ${resourceAddress(r)}: invalid mode ${JSON.stringify(r.mode)}`);
    }
    if (!r.type || !r.name) throw new StateError(`resource ${i}: missing type or name`);
    if (r.instances === undefined || r.instances === null) r.instances = [];
    if (!Array.isArray(r.instances)) throw new StateError(`resource ${resourceAddress(r)}: instances must be a list`);
    r.instances.forEach((inst, j) => {
      if (inst === null || typeof inst !== "object" || Array.isArray(inst) || isRawJSON(inst)) throw new StateError(`resource ${resourceAddress(r)}: instance ${j} is not an object`);
    });
    for (const inst of r.instances) {
      const k = instanceKey(r, inst);
      if (seen.has(k)) throw new StateError(`duplicate instance ${k}`);
      seen.add(k);
    }
  });
  return state;
}

const ESCAPES: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029" };
const NEEDS_ESCAPE = /[<>&\u2028\u2029]/;
/** Escapes JSON text. Outside strings, JSON has none of these characters. */
const escapeJson = (json: string): string => json.replace(/[<>&\u2028\u2029]/g, (c) => ESCAPES[c]!);

/**
 * Writes a state the way OpenTofu sends it to a backend: compact, with the characters Go's JSON encoder escapes
 * escaped, and a final newline. So a merged state is as large as the same state written by the next apply.
 */
export function encodeState(s: State): string {
  // Each string is escaped on its own, so that memory never holds a large state twice.
  const text = JSON.stringify(s, (_, v: unknown) => (typeof v === "string" && NEEDS_ESCAPE.test(v) ? rawJSON(escapeJson(JSON.stringify(v))) : v));
  // Only an object's key can still need it.
  return (NEEDS_ESCAPE.test(text) ? escapeJson(text) : text) + "\n";
}

/** The resource address, such as module.vpc.aws_subnet.a or data.aws_ami.ubuntu. */
export function resourceAddress(r: Pick<Resource, "module" | "mode" | "type" | "name">): string {
  let a = r.module ? r.module + "." : "";
  if (r.mode === "data") a += "data.";
  return a + r.type + "." + r.name;
}

/** The instance address, such as aws_subnet.a[0] or aws_subnet.b["web"]. */
export function instanceAddress(r: Resource, inst: Instance): string {
  const a = resourceAddress(r);
  const k = inst.index_key;
  if (k === undefined || k === null) return a;
  return `${a}[${JSON.stringify(k)}]`;
}

/** Identifies an instance object: its address, plus the deposed key for deposed objects. */
export function instanceKey(r: Resource, inst: Instance): string {
  const a = instanceAddress(r, inst);
  return inst.deposed ? `${a} (deposed ${inst.deposed})` : a;
}

/** The address part of an instance key, without the deposed suffix. */
export function keyAddress(key: string): string {
  const i = key.indexOf(" (deposed ");
  return i >= 0 ? key.slice(0, i) : key;
}

export interface Entry {
  resource: Resource;
  instance: Instance;
}

/** Every instance in the state, keyed by instanceKey. */
export function instances(s: State | null | undefined): Map<string, Entry> {
  const m = new Map<string, Entry>();
  if (!s) return m;
  for (const r of s.resources) for (const inst of r.instances) m.set(instanceKey(r, inst), { resource: r, instance: inst });
  return m;
}

/** JSON with object keys sorted and no whitespace, for comparisons and hashing. */
export function canonical(v: Json | undefined): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (isRawJSON(v)) return (v as RawJson).rawJSON;
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const keys = Object.keys(v).filter((k) => (v as JsonObject)[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical((v as JsonObject)[k])).join(",") + "}";
}

/**
 * The provider of an instance, or "" when the state names none. OpenTofu writes it on the resource, unless the
 * provider has for_each: then it is on each instance, with the provider's instance key at its end, and not on the resource.
 */
export function entryProvider(e: Entry): string {
  for (const p of [e.instance.provider, e.resource.provider]) if (typeof p === "string" && p !== "") return p;
  return "";
}

/** The provider configuration an entryProvider belongs to: the same without the instance key. */
function providerConfig(provider: string): string {
  return /^((?:module\.[^."[\]]+\.)*provider\["[^"]*"\](?:\.[^."[\]]+)?)\[/.exec(provider)?.[1] ?? provider;
}

/** The canonical text of an instance together with the resource fields that belong to it. Where the provider is written makes no difference. */
export function entryFingerprint(e: Entry): string {
  const { provider: _, ...instance } = e.instance;
  return canonical({ provider: entryProvider(e), each: e.resource.each ?? null, instance: instance as Json });
}

export type Action = "create" | "update" | "delete";
export interface Change {
  key: string;
  action: Action;
}

/** The instances created, updated or deleted between a and b, sorted by key. */
export function diff(a: State | null | undefined, b: State | null | undefined): Change[] {
  const ea = instances(a);
  const eb = instances(b);
  const out: Change[] = [];
  for (const [k, vb] of eb) {
    const va = ea.get(k);
    if (!va) out.push({ key: k, action: "create" });
    else if (entryFingerprint(va) !== entryFingerprint(vb)) out.push({ key: k, action: "update" });
  }
  for (const k of ea.keys()) if (!eb.has(k)) out.push({ key: k, action: "delete" });
  return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

export interface Edge {
  from: string;
  to: string;
}

/** Resource-level dependency edges recorded in the state, sorted and unique. */
export function edges(s: State): Edge[] {
  const seen = new Set<string>();
  const out: Edge[] = [];
  for (const r of s.resources) {
    const from = resourceAddress(r);
    for (const inst of r.instances) {
      for (const to of inst.dependencies ?? []) {
        const k = from + "\n" + to;
        if (!seen.has(k)) {
          seen.add(k);
          out.push({ from, to });
        }
      }
    }
  }
  return out.sort((x, y) => (x.from === y.from ? cmp(x.to, y.to) : cmp(x.from, y.from)));
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Returns a copy of dst in which every instance named in keys is replaced by
 * its version in src, added if dst lacks it, or removed if src lacks it.
 * Resources left with no instances are dropped. dst may be null, meaning an
 * empty state with src's header.
 */
export function applyInstances(dst: State | null, src: State, keys: string[]): State {
  const out: State = dst
    ? { ...dst, outputs: { ...dst.outputs }, resources: dst.resources.map((r) => ({ ...r, instances: [...r.instances] })) }
    : { version: src.version, terraform_version: src.terraform_version, serial: src.serial, lineage: src.lineage, outputs: {}, resources: [] };
  const srcEntries = instances(src);
  const wanted = new Set(keys);
  // One pass over the instances and a map of the resources keep this linear in the size of the state.
  const byAddress = new Map<string, Resource>();
  for (const r of out.resources) {
    r.instances = r.instances.filter((i) => !wanted.has(instanceKey(r, i)));
    const a = resourceAddress(r);
    if (!byAddress.has(a)) byAddress.set(a, r);
  }
  const taken = new Map<Resource, Entry[]>();
  for (const key of wanted) {
    const e = srcEntries.get(key);
    if (!e) continue;
    let r = byAddress.get(resourceAddress(e.resource));
    if (!r) {
      r = { ...e.resource, instances: [] };
      out.resources.push(r);
      byAddress.set(resourceAddress(r), r);
    }
    const entries = taken.get(r);
    if (entries) entries.push(e);
    else taken.set(r, [e]);
  }
  for (const [r, entries] of taken) addInstances(r, entries);
  out.resources = out.resources.filter((r) => r.instances.length > 0);
  return out;
}

/** Adds instances of another version of a resource to r. Resource-level fields follow that version, so they may change for the instances r has. */
function addInstances(r: Resource, taken: Entry[]): void {
  const from = taken[taken.length - 1]!;
  if (from.resource.each === undefined) delete r.each;
  else r.each = from.resource.each;
  const named = (i: Instance) => i.provider !== undefined;
  if (!r.instances.some(named) && !taken.some((e) => named(e.instance))) {
    r.provider = from.resource.provider;
    r.instances = [...r.instances, ...taken.map((e) => e.instance)];
    return;
  }
  // OpenTofu refuses a state in which only some of a resource's instances have a provider, or in which their providers
  // differ in more than the key: each instance names its own here, and one left with another configuration takes the new one.
  const config = providerConfig(entryProvider(from));
  const left = r.instances.map((instance) => {
    const provider = entryProvider({ resource: r, instance });
    return { ...instance, provider: providerConfig(provider) === config ? provider : config };
  });
  delete r.provider;
  r.instances = [...left, ...taken.map((e) => ({ ...e.instance, provider: entryProvider(e) }))];
}

/**
 * Three-way merge of root outputs: outputs that changed between base and
 * ours take our version (or are removed); all others keep theirs.
 */
export function mergeOutputs(base: State | null, ours: State, theirs: State | null): Record<string, Output> {
  const b = base?.outputs ?? {};
  const o = ours.outputs ?? {};
  // Output names are chosen by the configuration, "__proto__" among them: a dictionary without a prototype keeps each
  // name as its own key, and only own keys count.
  const out: Record<string, Output> = Object.assign(Object.create(null) as Record<string, Output>, theirs?.outputs ?? {});
  for (const name of new Set([...Object.keys(b), ...Object.keys(o)])) {
    const inBase = Object.hasOwn(b, name);
    const inOurs = Object.hasOwn(o, name);
    if (inBase === inOurs && (!inOurs || canonical(b[name] as Json) === canonical(o[name] as Json))) continue;
    if (inOurs) out[name] = o[name]!;
    else delete out[name];
  }
  return out;
}

/** Converts parsed JSON (which may hold raw numbers) to plain values. */
export function plain(v: Json | undefined): unknown {
  if (v === undefined || v === null || typeof v !== "object") return v ?? null;
  if (isRawJSON(v)) return Number((v as RawJson).rawJSON);
  if (Array.isArray(v)) return v.map(plain);
  const o: Record<string, unknown> = {};
  // Defined, not assigned, so that a key named "__proto__" stays a key.
  for (const [k, x] of Object.entries(v)) Object.defineProperty(o, k, { value: plain(x as Json), enumerable: true, writable: true, configurable: true });
  return o;
}
