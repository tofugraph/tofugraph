// Reads the backend that a saved plan file names.
//
// A saved plan carries the backend configuration it was made with, and
// "apply PLANFILE" uses that configuration instead of the working
// directory's. The plan of a pull request is made by a run that executes the
// pull request's code, so before an apply run hands its token to OpenTofu or
// Terraform, it checks that the plan's backend is the run's own state.
//
// A plan file is a zip archive whose "tfplan" entry is a protocol buffer
// (planfile.proto in OpenTofu and Terraform). Field 13 of the plan is the
// backend: its type (1), its configuration (2, a value whose field 1 is the
// configuration object in MessagePack) and its workspace (3). Field 29, which
// newer Terraform versions use for a state store, must be absent. Anything
// this reader cannot read with certainty, such as an entry named twice, is
// refused rather than guessed at.

import { inflateRawSync } from "node:zlib";

const MAX_ENTRY = 64 * 1024 * 1024;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** CRC-32 as zip uses it. */
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Returns the contents of the zip entry called name. Takes only the layout that Go's archive/zip writes, which is
 * what OpenTofu and Terraform use, and refuses anything that another zip reader could read differently: a comment
 * or other bytes after the directory, bytes between the directory and its end record, zip64, entries named twice.
 */
export function zipEntry(zip: Uint8Array, name: string): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const fail = (why: string): never => {
    throw new Error(`the plan file is not a plan this version can check (${why})`);
  };
  // The end of central directory record ends the file, with no comment. Go's reader takes the last record it finds,
  // and this one is the last there can be.
  const end = zip.length - 22;
  if (end < 0 || v.getUint32(end, true) !== 0x06054b50) fail("no zip directory at the end of the file");
  if (v.getUint16(end + 20, true) !== 0) fail("zip comment");
  if (v.getUint16(end + 4, true) !== 0 || v.getUint16(end + 6, true) !== 0) fail("multi-disk zip");
  const count = v.getUint16(end + 10, true);
  const dirSize = v.getUint32(end + 12, true);
  const dirAt = v.getUint32(end + 16, true);
  if (count === 0xffff || dirSize === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) fail("zip64");
  if (end >= 20 && v.getUint32(end - 20, true) === 0x07064b50) fail("zip64");
  // The directory ends where the end record starts, so that no reader looks for it, or for more entries, elsewhere.
  if (v.getUint16(end + 8, true) !== count || dirAt + dirSize !== end) fail("bad zip directory");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const seen = new Set<string>();
  let found: { method: number; crc: number; size: number; raw: number; offset: number } | null = null;
  let p = dirAt;
  for (let n = 0; n < count; n++) {
    if (p + 46 > end || v.getUint32(p, true) !== 0x02014b50) fail("bad zip entry");
    const nameLen = v.getUint16(p + 28, true);
    const next = p + 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (next > end) fail("bad zip entry");
    const entry = decoder.decode(zip.subarray(p + 46, p + 46 + nameLen));
    if (seen.has(entry)) fail(`${entry} appears twice`);
    seen.add(entry);
    if (entry === name) {
      if (v.getUint16(p + 8, true) & 1) fail("encrypted entry");
      found = {
        method: v.getUint16(p + 10, true),
        crc: v.getUint32(p + 16, true),
        size: v.getUint32(p + 24, true),
        raw: v.getUint32(p + 20, true),
        offset: v.getUint32(p + 42, true),
      };
    }
    p = next;
  }
  if (p !== dirAt + dirSize) fail("bad zip directory");
  if (!found) fail(`no ${name} entry`);
  const f = found!;
  if (f.size > MAX_ENTRY || f.raw === 0xffffffff || f.offset === 0xffffffff) fail(`${name} is too large`);
  if (f.offset + 30 > dirAt || v.getUint32(f.offset, true) !== 0x04034b50) fail("bad local header");
  const data = f.offset + 30 + v.getUint16(f.offset + 26, true) + v.getUint16(f.offset + 28, true);
  if (data + f.raw > dirAt) fail("bad local header");
  const raw = zip.subarray(data, data + f.raw);
  let out: Uint8Array;
  if (f.method === 0) out = raw;
  else if (f.method === 8) {
    try {
      out = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
    } catch {
      return fail(`${name} does not inflate`);
    }
  } else return fail(`compression method ${f.method}`);
  if (out.length !== f.size) fail(`${name} has the wrong size`);
  if (crc32(out) !== f.crc) fail(`${name} has the wrong checksum`);
  return out;
}

type Field = { field: number; wire: number; bytes?: Uint8Array; value?: bigint };

/** Splits a protocol buffer message into its fields, in order. */
function protoFields(b: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): bigint => {
    let r = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (i >= b.length) throw new Error("the plan file is not a plan this version can check (truncated)");
      const x = b[i++]!;
      r |= BigInt(x & 0x7f) << shift;
      if (!(x & 0x80)) return r;
    }
    throw new Error("the plan file is not a plan this version can check (bad varint)");
  };
  while (i < b.length) {
    const key = varint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) out.push({ field, wire, value: varint() });
    else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (i + n > b.length) throw new Error("the plan file is not a plan this version can check (truncated)");
      out.push({ field, wire, bytes: b.subarray(i, i + n) });
      i += n;
    } else if (wire === 2) {
      const n = Number(varint());
      if (i + n > b.length) throw new Error("the plan file is not a plan this version can check (truncated)");
      out.push({ field, wire, bytes: b.subarray(i, i + n) });
      i += n;
    } else throw new Error(`the plan file is not a plan this version can check (wire type ${wire})`);
  }
  return out;
}

/** The one length-delimited field numbered n, or undefined; a field that appears twice is refused, since it would be merged. */
function single(fields: Field[], n: number, what: string): Uint8Array | undefined {
  const all = fields.filter((f) => f.field === n);
  if (all.length > 1) throw new Error(`the plan file names its ${what} more than once`);
  if (all.length && all[0]!.wire !== 2) throw new Error(`the plan file's ${what} is malformed`);
  return all[0]?.bytes;
}

/** Decodes the MessagePack subset that cty uses for a configuration object: maps, strings, nil, booleans, numbers, arrays. */
export function msgpack(b: Uint8Array): unknown {
  let i = 0;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const need = (n: number) => {
    if (i + n > b.length) throw new Error("the plan file's backend configuration is truncated");
  };
  const str = (n: number) => {
    need(n);
    const s = decoder.decode(b.subarray(i, i + n));
    i += n;
    return s;
  };
  const map = (n: number) => {
    const o: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (let k = 0; k < n; k++) {
      const key = value();
      if (typeof key !== "string") throw new Error("the plan file's backend configuration has a key that is not a string");
      if (Object.prototype.hasOwnProperty.call(o, key)) throw new Error(`the plan file's backend configuration names ${key} twice`);
      o[key] = value();
    }
    return o;
  };
  const arr = (n: number) => Array.from({ length: n }, () => value());
  const value = (): unknown => {
    need(1);
    const t = b[i++]!;
    if (t <= 0x7f) return t;
    if (t >= 0xe0) return t - 0x100;
    if ((t & 0xf0) === 0x80) return map(t & 0x0f);
    if ((t & 0xf0) === 0x90) return arr(t & 0x0f);
    if ((t & 0xe0) === 0xa0) return str(t & 0x1f);
    const u = (n: 1 | 2 | 4) => {
      need(n);
      const x = n === 1 ? v.getUint8(i) : n === 2 ? v.getUint16(i) : v.getUint32(i);
      i += n;
      return x;
    };
    switch (t) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xd9:
        return str(u(1));
      case 0xda:
        return str(u(2));
      case 0xdb:
        return str(u(4));
      case 0xde:
        return map(u(2));
      case 0xdf:
        return map(u(4));
      case 0xdc:
        return arr(u(2));
      case 0xdd:
        return arr(u(4));
      case 0xcc:
        return u(1);
      case 0xcd:
        return u(2);
      case 0xce:
        return u(4);
      case 0xcf: {
        need(8);
        const x = v.getBigUint64(i);
        i += 8;
        return Number(x);
      }
      case 0xd0: {
        need(1);
        return v.getInt8(i++);
      }
      case 0xd1: {
        need(2);
        const x = v.getInt16(i);
        i += 2;
        return x;
      }
      case 0xd2: {
        need(4);
        const x = v.getInt32(i);
        i += 4;
        return x;
      }
      case 0xd3: {
        need(8);
        const x = v.getBigInt64(i);
        i += 8;
        return Number(x);
      }
      case 0xca: {
        need(4);
        const x = v.getFloat32(i);
        i += 4;
        return x;
      }
      case 0xcb: {
        need(8);
        const x = v.getFloat64(i);
        i += 8;
        return x;
      }
      default:
        // Extension types mark unknown values, which a saved plan's backend never has.
        throw new Error(`the plan file's backend configuration has a value this version cannot read (type 0x${t.toString(16)})`);
    }
  };
  const out = value();
  if (i !== b.length) throw new Error("the plan file's backend configuration has trailing data");
  return out;
}

export interface PlanBackend {
  type: string;
  config: Record<string, unknown>;
  workspace: string;
}

/** Returns the backend a saved plan file names. */
export function planBackend(planFile: Uint8Array): PlanBackend {
  const plan = protoFields(zipEntry(planFile, "tfplan"));
  if (plan.some((f) => f.field === 29)) throw new Error("the plan uses a state store instead of a backend");
  const be = single(plan, 13, "backend");
  if (!be) throw new Error("the plan file names no backend");
  const fields = protoFields(be);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const type = single(fields, 1, "backend type");
  const workspace = single(fields, 3, "workspace");
  const cfg = single(fields, 2, "backend configuration");
  if (!cfg) throw new Error("the plan file's backend has no configuration");
  const dv = protoFields(cfg);
  if (dv.some((f) => f.field !== 1)) throw new Error("the plan file's backend configuration is not MessagePack");
  const mp = single(dv, 1, "backend configuration");
  if (!mp) throw new Error("the plan file's backend has no configuration");
  const config = msgpack(mp);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("the plan file's backend configuration is not an object");
  return { type: type ? decoder.decode(type) : "", config: config as Record<string, unknown>, workspace: workspace ? decoder.decode(workspace) : "" };
}

type Addresses = { address: string; lock_address: string; unlock_address: string };

/**
 * Checks that a saved plan's backend is the http backend at exactly the given addresses, with no password, headers
 * or switched-off certificate checks of its own. want may list several spellings of the same state's addresses,
 * such as with and without the default workspace; each address must be one of them. An address the plan leaves out
 * is read from the environment when the plan is applied: fromEnv gives the addresses the environment will hold then.
 * Throws an error that says what differs.
 */
export function checkPlanBackend(planFile: Uint8Array, want: Addresses | Addresses[], fromEnv?: Addresses): void {
  const wants = Array.isArray(want) ? want : [want];
  const be = planBackend(planFile);
  const problems: string[] = [];
  if (be.type !== "http") problems.push(`it uses the ${be.type || "unnamed"} backend`);
  else {
    for (const k of ["address", "lock_address", "unlock_address"] as const) {
      const set = be.config[k];
      const got = set === null || set === undefined ? fromEnv?.[k] : set;
      if (!wants.some((w) => w[k] === got)) problems.push(`its ${k} is ${typeof got === "string" ? got : "not set"}, not ${wants.map((w) => w[k]).join(" or ")}`);
    }
    if (be.config.password !== null && be.config.password !== undefined) problems.push("it sets a password");
    const headers = be.config.headers;
    if (headers !== null && headers !== undefined && (typeof headers !== "object" || Object.keys(headers).length)) problems.push("it sets headers");
    if (be.config.skip_cert_verification === true) problems.push("it skips certificate verification");
  }
  if (be.workspace && be.workspace !== "default") problems.push(`its workspace is ${be.workspace}`);
  if (problems.length) throw new Error(`the plan's backend is not this run's state: ${problems.join("; ")}`);
}
