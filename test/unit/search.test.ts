import { describe, expect, it } from "vitest";
import { compileFilter, maskSensitive, MASKED, type SearchItem } from "../../src/lib/search";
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

describe("roles and names", () => {
  it("orders roles", () => {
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
