import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { compileFilter, type Digest, maskSecrets, maskSensitive, MASKED, recordsProviderSecrets, type SearchItem } from "../../src/lib/search";
import { HttpError } from "../../src/lib/http";
import { allows } from "../../src/lib/roles";
import { globMatch, parseRef } from "../../src/lib/names";

const item = (attrs: Record<string, unknown>, extra: Partial<SearchItem> = {}): SearchItem =>
  ({
    tenant: "acme",
    state: "net",
    workspace: "default",
    key: "aws_instance.web[0]",
    address: "aws_instance.web[0]",
    resource: "aws_instance.web",
    module: "",
    mode: "managed",
    type: "aws_instance",
    name: "web",
    provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
    index: 0,
    deposed: "",
    status: "",
    attrs,
    dependencies: [],
    ...extra,
  }) as SearchItem;

describe("compileFilter", () => {
  it("matches on fields and attributes", () => {
    const f = compileFilter('type == "aws_instance" && attrs.instance_type == "t3.micro" && attrs.tags.env.startsWith("prod")')!;
    expect(f(item({ instance_type: "t3.micro", tags: { env: "production" } }))).toBe(true);
    expect(f(item({ instance_type: "t3.large", tags: { env: "production" } }))).toBe(false);
  });

  it("treats evaluation errors as no match", () => {
    const f = compileFilter("attrs.missing.deeper == 1")!;
    expect(f(item({}))).toBe(false);
    expect(compileFilter('has(attrs.tags) && size(attrs.tags) > 0')!(item({ tags: { a: 1 } }))).toBe(true);
  });

  it("compares ints and doubles", () => {
    expect(compileFilter("attrs.n == 3")!(item({ n: 3 }))).toBe(true);
  });

  it("rejects bad expressions with 400", () => {
    expect(() => compileFilter("type ==")).toThrow(HttpError);
    expect(compileFilter("  ")).toBeNull();
  });
});

describe("maskSensitive", () => {
  it("masks recorded paths", () => {
    const attrs = { password: "s3cret", nested: { list: ["a", "b"] }, open: "x" };
    const paths = [
      [{ type: "get_attr", value: "password" }],
      [
        { type: "get_attr", value: "nested" },
        { type: "get_attr", value: "list" },
        { type: "index", value: { value: 1, type: "number" } },
      ],
    ];
    expect(maskSensitive(attrs, paths)).toEqual({ password: MASKED, nested: { list: ["a", MASKED] }, open: "x" });
  });

  it("never follows or writes inherited keys", () => {
    const step = (value: unknown) => ({ type: "get_attr", value });
    const attrs = JSON.parse('{"a": {"b": 1}, "__proto__": {"x": "kept"}, "list": [1, 2]}') as Record<string, unknown>;
    const paths = [
      [step("__proto__"), step("toString")],
      [step("constructor"), step("prototype"), step("toString")],
      [step("a"), step("__proto__"), step("valueOf")],
      [step("list"), step("length")],
      [step("list"), { type: "index", value: { value: -1, type: "number" } }],
      [step("a"), step("hasOwnProperty")],
      [null, step("a")],
      [step("a"), null],
      [step({ nested: true })],
      [step("__proto__"), step("x")],
    ];
    const out = maskSensitive(attrs, paths) as Record<string, unknown>;
    expect(({} as { toString: unknown }).toString).toBe(Object.prototype.toString);
    expect(Object.prototype.valueOf).toBeTypeOf("function");
    expect(Object.hasOwn(Object.prototype, "x")).toBe(false);
    expect(Array.prototype.length).toBe(0);
    // A key named "__proto__" in the state is an own key like any other, and is masked as one.
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect((Object.getOwnPropertyDescriptor(out, "__proto__")!.value as Record<string, unknown>).x).toBe(MASKED);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out.a).toEqual({ b: 1 });
    expect(out.list).toEqual([1, 2]);
  });
});

describe("maskSecrets", () => {
  const step = (value: unknown) => ({ type: "get_attr", value });
  const at = (value: number) => ({ type: "index", value: { value, type: "number" } });
  // Node has no MD5 in crypto.subtle, Workers do.
  const digest: Digest = async (algorithm, data) => new Uint8Array(createHash(algorithm.replace("-", "")).update(data).digest()).buffer;
  const show = (attrs: unknown, paths: unknown = [], type = "app", version = "1.11.0", mode = "managed") => maskSecrets(attrs, paths, { mode, type }, version, digest);

  it("trusts only versions that record what providers mark as sensitive", async () => {
    for (const v of ["1.8.0", "1.8.1-rc1", "1.8.5", "1.10.0", "1.11.0-dev", "2.0.0"]) expect(recordsProviderSecrets(v), v).toBe(true);
    for (const v of ["", "0.15.5", "1.5.7", "1.7.10", "1.8.0-beta1", "1.8", "x1.9.0", "latest", "0.99.0"]) expect(recordsProviderSecrets(v), v).toBe(false);
    expect(await show({ a: 1 }, [], "app", "1.7.5")).toBe(MASKED);
    expect(await show({ a: 1 })).toEqual({ a: 1 });
  });

  it("masks the closest value when a path cannot be followed", async () => {
    const attrs = { a: { b: [1, { c: "s" }], open: 2 }, n: null };
    expect(await show(attrs, [[step("a"), step("b"), at(1), step("c")]])).toEqual({ a: { b: [1, { c: MASKED }], open: 2 }, n: null });
    expect(await show(attrs, [[step("a"), step("b"), at(7), step("c")]])).toEqual({ a: { b: MASKED, open: 2 }, n: null });
    expect(await show(attrs, [[step("a"), null]])).toEqual({ a: MASKED, n: null });
    expect(await show(attrs, [[step("n"), step("x")]])).toEqual({ a: attrs.a, n: MASKED });
    expect(await show(attrs, [[step("gone")]])).toBe(MASKED);
    expect(await show(attrs, [[]])).toBe(MASKED);
    // A path into a value that another path masked already.
    expect(await show(attrs, [[step("a")], [step("a"), step("b")]])).toEqual({ a: MASKED, n: null });
    for (const paths of ["x", {}, 1, true, [null], ["x"], [{}]]) expect(await show(attrs, paths), JSON.stringify(paths)).toBe(MASKED);
    expect(await show(attrs, null)).toEqual(attrs);
    expect(attrs.a.b[1]).toEqual({ c: "s" });
  });

  it("never follows or writes inherited keys", async () => {
    for (const path of [["__proto__", "toString"], ["constructor", "prototype", "toString"], ["a", "__proto__", "valueOf"]]) await show({ a: { b: 1 } }, [path.map(step)]);
    await show(JSON.parse('{"__proto__": {"password": "x"}, "password": "y"}'), [[step("password")]]);
    expect(Object.prototype.toString).toBeTypeOf("function");
    expect(Object.prototype.valueOf).toBeTypeOf("function");
    expect(Object.hasOwn(Object.prototype, "password")).toBe(false);
    expect(({} as { password?: unknown }).password).toBeUndefined();
  });

  it("masks copies of a marked value", async () => {
    expect(await show({ a: "s3cret", b: ["s3cret", "x s3cret y", "s3cre"], c: { d: "s3cret" } }, [[step("a")]])).toEqual({ a: MASKED, b: [MASKED, MASKED, "s3cre"], c: { d: MASKED } });
    // Short values are matched only as a whole, and an empty one not at all.
    expect(await show({ a: "ab", b: "ab", c: "cab" }, [[step("a")]])).toEqual({ a: MASKED, b: MASKED, c: "cab" });
    expect(await show({ a: "", b: "", c: "x" }, [[step("a")]])).toEqual({ a: MASKED, b: "", c: "x" });
    expect(await show({ a: { pin: 123456 }, b: 123456, c: "pin 123456", d: 7 }, [[step("a")]])).toEqual({ a: MASKED, b: MASKED, c: MASKED, d: 7 });
  });

  it("masks what its name says is a secret", async () => {
    for (const k of ["password", "db_password", "adminPassword", "PASSWD", "secret_string", "client-secret", "auth_tokens", "private_key_pem", "apiKey", "accessKey", "account_key", "kubeConfig", "kube_config_raw", "connection_strings", "credentials"]) {
      expect(await show({ [k]: "x", n: 1 }), k).toEqual({ [k]: MASKED, n: 1 });
    }
    for (const k of ["public_key", "key", "key_name", "kms_key_id", "compass", "tokenizer", "secretary", "bypass"]) expect(await show({ [k]: "x" }), k).toEqual({ [k]: "x" });
    expect(await show({ password: null, token: false })).toEqual({ password: null, token: false });
    // All of a resource whose type is a secret, unless the state records which of its attributes are.
    expect(await show({ result: "x" }, [], "random_password")).toBe(MASKED);
    expect(await show({ result: "x", length: 3 }, [[step("result")]], "random_password")).toEqual({ result: MASKED, length: 3 });
  });

  it("masks all of a data source", async () => {
    expect(await show({ value: "x" }, [], "aws_ssm_parameter", "1.11.0", "data")).toBe(MASKED);
    expect(await show({ value: "x", name: "y" }, [[step("value")]], "aws_ssm_parameter", "1.11.0", "data")).toBe(MASKED);
    expect(await show({ value: "x" }, [], "app", "1.11.0", "other")).toBe(MASKED);
  });

  it("masks plain hashes of a marked value", async () => {
    const h = (algorithm: string, encoding: "hex" | "base64", of = "s3cret") => createHash(algorithm).update(of).digest(encoding);
    const attrs: Record<string, string> = { content: "s3cret", other: h("sha256", "hex", "else") };
    const expected: Record<string, string> = { content: MASKED, other: attrs.other! };
    for (const a of ["md5", "sha1", "sha256", "sha512"]) {
      for (const e of ["hex", "base64"] as const) {
        attrs[`${a}_${e}`] = h(a, e);
        attrs[`${a}_${e}_in_text`] = `"${a}:${h(a, e)}"`;
        expected[`${a}_${e}`] = expected[`${a}_${e}_in_text`] = MASKED;
      }
    }
    expect(await show(attrs, [[step("content")]])).toEqual(expected);
    // One in base64 is enough to look for them all.
    expect(await show({ content: "s3cret", sum: h("sha256", "base64") }, [[step("content")]])).toEqual({ content: MASKED, sum: MASKED });
    // Of what a value in base64 decodes to.
    const encoded = Buffer.from("s3cret").toString("base64");
    const sums = { md5: h("md5", "hex"), sum: h("sha512", "base64"), own: h("sha1", "hex", encoded) };
    expect(await show({ content_base64: encoded, ...sums }, [[step("content_base64")]])).toEqual({ content_base64: MASKED, md5: MASKED, sum: MASKED, own: MASKED });
    // Also when the base64 has line breaks, as many programs write it.
    const long = "s3cret ".repeat(20);
    const lines = (end: string) => Buffer.from(long).toString("base64").replace(/.{76}/g, `$&${end}`) + end;
    for (const end of ["\n", "\r\n"]) {
      const attrs = { content_base64: lines(end), id: h("sha1", "hex", long), sum: h("sha256", "base64", long), own: h("md5", "hex", lines(end)) };
      expect(await show(attrs, [[step("content_base64")]])).toEqual({ content_base64: MASKED, id: MASKED, sum: MASKED, own: MASKED });
    }
    // A value that is only like base64 is not decoded, and does no harm.
    for (const v of ["s3cretsab", "pa$$", "ab=c", "\n\r\n", "===="]) {
      expect(await show({ v, id: h("sha1", "hex", v), other: h("sha1", "hex", "else") }, [[step("v")]]), JSON.stringify(v)).toEqual({ v: MASKED, id: MASKED, other: h("sha1", "hex", "else") });
    }
    // Of a short one too.
    expect(await show({ pin: "12", id: h("sha1", "hex", "12") }, [[step("pin")]])).toEqual({ pin: MASKED, id: MASKED });
  });

  it("masks an instance as a whole when looking for copies would take too long", async () => {
    const many = (n: number) => ({ marked: Array.from({ length: n }, (_, i) => `secret-${i}`), open: Array.from({ length: n }, (_, i) => `open-${i}`) });
    const small = many(500);
    expect(await show(small, [[step("marked")]])).toEqual({ marked: MASKED, open: small.open });
    const start = performance.now();
    expect(await show(many(20_000), [[step("marked")]])).toBe(MASKED);
    expect(await show({ ...many(20_000), hash: "0".repeat(32) }, [[step("marked")]])).toBe(MASKED);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("roles and names", () => {
  it("orders roles", () => {
    expect(allows("querier", "query")).toBe(true);
    expect(allows("querier", "read")).toBe(false);
    expect(allows("viewer", "query")).toBe(true);
    expect(allows("viewer", "read")).toBe(true);
    expect(allows("viewer", "plan")).toBe(false);
    expect(allows("planner", "plan")).toBe(true);
    expect(allows("planner", "apply")).toBe(false);
    expect(allows("applier", "apply")).toBe(true);
    expect(allows("applier", "admin")).toBe(false);
    expect(allows("admin", "admin")).toBe(true);
  });

  it("parses refs and globs", () => {
    expect(parseRef("acme/net")).toEqual({ tenant: "acme", state: "net", workspace: "default" });
    expect(parseRef("api/net")).toBeNull();
    expect(parseRef("acme/lock")).toBeNull();
    expect(globMatch("prod-*", "prod-net")).toBe(true);
    expect(globMatch("prod-*", "staging-net")).toBe(false);
    expect(globMatch("a.b", "aXb")).toBe(false);
  });
});
