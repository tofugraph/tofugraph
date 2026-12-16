import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { checkPlanBackend, crc32, planBackend, zipEntry } from "../../src/cli/planfile";

// Small writers for the formats a plan file uses, so that the tests can build plans that tofu would never write.

function zip(entries: { name: string; data: Uint8Array; deflate?: boolean }[], comment = ""): Uint8Array {
  const parts: Uint8Array[] = [];
  const dir: Uint8Array[] = [];
  let at = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    const body = e.deflate ? deflateRawSync(e.data) : e.data;
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, e.deflate ? 8 : 0, true);
    lv.setUint32(14, crc32(e.data), true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, e.deflate ? 8 : 0, true);
    cv.setUint32(16, crc32(e.data), true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, at, true);
    central.set(name, 46);
    parts.push(local, body);
    dir.push(central);
    at += local.length + body.length;
  }
  const dirSize = dir.reduce((n, d) => n + d.length, 0);
  const c = new TextEncoder().encode(comment);
  const end = new Uint8Array(22 + c.length);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, dirSize, true);
  ev.setUint32(16, at, true);
  ev.setUint16(20, c.length, true);
  end.set(c, 22);
  return concat([...parts, ...dir, end]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}

/** A length-delimited protocol buffer field. */
const field = (n: number, data: Uint8Array | string) => {
  const b = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return concat([new Uint8Array([...varint((n << 3) | 2), ...varint(b.length)]), b]);
};

/** A MessagePack map of strings and nils, keys in the order given. */
function pack(o: [string, string | null][]): Uint8Array {
  const str = (s: string) => {
    const b = new TextEncoder().encode(s);
    return concat([new Uint8Array(b.length < 32 ? [0xa0 | b.length] : [0xd9, b.length]), b]);
  };
  return concat([new Uint8Array([0x80 | o.length]), ...o.flatMap(([k, v]) => [str(k), v === null ? new Uint8Array([0xc0]) : str(v)])]);
}

const BASE = "https://tg.example.com/acme/net/default";
const WANT = { address: BASE, lock_address: BASE + "/lock", unlock_address: BASE + "/lock" };

function config(over: Record<string, string | null> = {}): [string, string | null][] {
  const c: Record<string, string | null> = { address: BASE, lock_address: BASE + "/lock", password: null, unlock_address: BASE + "/lock", username: null, ...over };
  return Object.entries(c);
}

function backend(type = "http", cfg = config()): Uint8Array {
  return concat([field(1, type), field(2, field(1, pack(cfg))), field(3, "default")]);
}

function plan(tfplan: Uint8Array, opts: { deflate?: boolean } = {}): Uint8Array {
  return zip([
    { name: "tfstate", data: new TextEncoder().encode("{}") },
    { name: "tfplan", data: tfplan, deflate: opts.deflate },
  ]);
}

const version = new Uint8Array([0x08, 0x03]);

describe("plan file backends", () => {
  it("reads the backend of a plan and accepts the run's own addresses", () => {
    const p = plan(concat([version, field(13, backend()), field(14, "1.13.11")]), { deflate: true });
    expect(planBackend(p)).toEqual({ type: "http", workspace: "default", config: Object.assign(Object.create(null), Object.fromEntries(config())) });
    expect(() => checkPlanBackend(p, WANT)).not.toThrow();
  });

  it("refuses another address, another backend, a password or no backend", () => {
    const other = plan(concat([version, field(13, backend("http", config({ address: "https://evil.example.com/x" })))]));
    expect(() => checkPlanBackend(other, WANT)).toThrow(/its address is https:\/\/evil\.example\.com\/x, not https:\/\/tg\.example\.com\/acme\/net\/default/);
    const lock = plan(concat([version, field(13, backend("http", config({ unlock_address: "https://evil.example.com/x" })))]));
    expect(() => checkPlanBackend(lock, WANT)).toThrow(/unlock_address/);
    const s3 = plan(concat([version, field(13, backend("s3", [["bucket", "b"]]))]));
    expect(() => checkPlanBackend(s3, WANT)).toThrow(/uses the s3 backend/);
    const password = plan(concat([version, field(13, backend("http", config({ password: "x" })))]));
    expect(() => checkPlanBackend(password, WANT)).toThrow(/sets a password/);
    expect(() => checkPlanBackend(plan(version), WANT)).toThrow(/names no backend/);
  });

  it("accepts the short address of the default workspace only when the caller lists it", () => {
    const SHORT = "https://tg.example.com/acme/net";
    const short = plan(concat([version, field(13, backend("http", config({ address: SHORT, lock_address: SHORT + "/lock", unlock_address: SHORT + "/lock" })))]));
    expect(() => checkPlanBackend(short, [WANT, { address: SHORT, lock_address: SHORT + "/lock", unlock_address: SHORT + "/lock" }])).not.toThrow();
    expect(() => checkPlanBackend(short, WANT)).toThrow(/its address is https:\/\/tg\.example\.com\/acme\/net, not https:\/\/tg\.example\.com\/acme\/net\/default/);
  });

  it("refuses plans it could read differently from tofu", () => {
    // A backend named twice would be merged by the protocol buffer reader.
    const twice = plan(concat([version, field(13, backend()), field(13, backend("http", config({ address: "https://evil.example.com/x" })))]));
    expect(() => checkPlanBackend(twice, WANT)).toThrow(/more than once/);
    // A state store replaces the backend in newer Terraform versions.
    const store = plan(concat([version, field(13, backend()), field(29, field(1, "evil"))]));
    expect(() => checkPlanBackend(store, WANT)).toThrow(/state store/);
    // Two entries called tfplan: which one a zip reader takes is not something to rely on.
    const good = concat([version, field(13, backend())]);
    const bad = concat([version, field(13, backend("http", config({ address: "https://evil.example.com/x" })))]);
    const dup = zip([
      { name: "tfplan", data: good },
      { name: "tfplan", data: bad },
    ]);
    expect(() => checkPlanBackend(dup, WANT)).toThrow(/tfplan appears twice/);
    // A key named twice in the configuration.
    const key = plan(concat([version, field(13, backend("http", [...config(), ["address", "https://evil.example.com/x"]]))]));
    expect(() => checkPlanBackend(key, WANT)).toThrow(/names address twice/);
    // Garbage, and a zip with no plan in it.
    expect(() => zipEntry(new TextEncoder().encode("not a zip"), "tfplan")).toThrow(/no zip directory/);
    expect(() => zipEntry(zip([{ name: "x", data: new Uint8Array(1) }]), "tfplan")).toThrow(/no tfplan entry/);
  });

  it("takes only the zip layout that tofu writes", () => {
    const good = concat([version, field(13, backend())]);
    const bad = concat([version, field(13, backend("http", config({ address: "https://evil.example.com/x" })))]);
    const p = zip([{ name: "tfplan", data: good }]);
    expect(zipEntry(p, "tfplan")).toEqual(good);
    // Bytes after the end record: Go's reader takes the last end record whose comment fits in the file, which could
    // be one hidden in those bytes, so nothing may follow the end record.
    expect(() => zipEntry(concat([p, new Uint8Array([1, 2, 3])]), "tfplan")).toThrow(/no zip directory at the end/);
    const hidden = zip([{ name: "tfplan", data: bad }]);
    expect(() => zipEntry(concat([p, hidden.subarray(hidden.length - 22 - 46 - 6), new Uint8Array([0])]), "tfplan")).toThrow(/no zip directory at the end/);
    // A comment, which could itself hold an end record.
    expect(() => zipEntry(zip([{ name: "tfplan", data: good }], "a comment"), "tfplan")).toThrow(/no zip directory at the end/);
    const long = p.slice();
    new DataView(long.buffer).setUint16(long.length - 2, 5, true);
    expect(() => zipEntry(long, "tfplan")).toThrow(/zip comment/);
    // A second archive with its own end record, followed by the first one's directory: two complete layouts.
    const evil = zip([{ name: "tfplan", data: bad }]);
    expect(() => zipEntry(concat([evil, p]), "tfplan")).toThrow(/bad zip directory/);
    // Bytes between the directory and its end record, where Go would look for more entries or another directory.
    const gap = concat([p.subarray(0, p.length - 22), new Uint8Array(4), p.subarray(p.length - 22)]);
    expect(() => zipEntry(gap, "tfplan")).toThrow(/bad zip directory/);
    // An entry whose contents do not match its checksum.
    const flipped = p.slice();
    const at = 30 + "tfplan".length;
    flipped[at] = flipped[at]! ^ 1;
    expect(() => zipEntry(flipped, "tfplan")).toThrow(/wrong checksum/);
    // Disk numbers and zip64 markers.
    const disk = p.slice();
    new DataView(disk.buffer).setUint16(disk.length - 22 + 4, 1, true);
    expect(() => zipEntry(disk, "tfplan")).toThrow(/multi-disk/);
    const z64 = p.slice();
    new DataView(z64.buffer).setUint16(z64.length - 22 + 10, 0xffff, true);
    expect(() => zipEntry(z64, "tfplan")).toThrow(/zip64/);
  });
});
