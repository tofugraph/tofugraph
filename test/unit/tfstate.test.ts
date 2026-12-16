import { describe, expect, it } from "vitest";
import { applyInstances, diff, edges, encodeState, instanceKey, instances, mergeOutputs, parseState, StateError, type State } from "../../src/lib/tfstate";

function state(resources: unknown[], outputs: Record<string, unknown> = {}, serial = 1): string {
  return JSON.stringify({ version: 4, terraform_version: "1.13.11", serial, lineage: "l-1", outputs, resources });
}

const res = (name: string, attrs: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  mode: "managed",
  type: "terraform_data",
  name,
  provider: 'provider["terraform.io/builtin/terraform"]',
  instances: [{ schema_version: 0, attributes: attrs, ...extra }],
});

describe("parseState", () => {
  it("keeps large and formatted numbers exactly", () => {
    const text = state([res("a", { big: 1, price: 1.5 })]).replace('"big":1', '"big":12345678901234567890').replace("1.5", "1.50");
    const s = parseState(text);
    const out = encodeState(s);
    expect(out).toContain("12345678901234567890");
    expect(out).toContain("1.50");
  });

  it("rejects other versions, missing lineage and duplicate instances", () => {
    expect(() => parseState(JSON.stringify({ version: 3, serial: 1, lineage: "x", resources: [] }))).toThrow(StateError);
    expect(() => parseState(JSON.stringify({ version: 4, serial: 1, resources: [] }))).toThrow(StateError);
    const dup = { ...res("a", {}), instances: [{ attributes: {} }, { attributes: {} }] };
    expect(() => parseState(state([dup]))).toThrow(StateError);
  });
});

describe("instance keys", () => {
  it("includes module, index and deposed key", () => {
    const s = parseState(
      state([
        { ...res("a", {}), module: "module.net", each: "map", instances: [{ index_key: "x", attributes: {} }] },
        { ...res("b", {}), instances: [{ attributes: {} }, { deposed: "abc123", attributes: {} }] },
      ]),
    );
    expect([...instances(s).keys()].sort()).toEqual(['module.net.terraform_data.a["x"]', "terraform_data.b", "terraform_data.b (deposed abc123)"]);
    const r = s.resources[0]!;
    expect(instanceKey(r, r.instances[0]!)).toBe('module.net.terraform_data.a["x"]');
  });
});

describe("diff", () => {
  it("lists creates, updates and deletes", () => {
    const a = parseState(state([res("a", { v: 1 }), res("b", { v: 1 })]));
    const b = parseState(state([res("a", { v: 2 }), res("c", { v: 1 })]));
    expect(diff(a, b)).toEqual([
      { key: "terraform_data.a", action: "update" },
      { key: "terraform_data.b", action: "delete" },
      { key: "terraform_data.c", action: "create" },
    ]);
    expect(diff(a, a)).toEqual([]);
  });
});

describe("edges", () => {
  it("follows dependencies between resources", () => {
    const s = parseState(state([res("a", {}), res("b", {}, { dependencies: ["terraform_data.a"] })]));
    expect(edges(s)).toEqual([{ from: "terraform_data.b", to: "terraform_data.a" }]);
  });
});

describe("merging", () => {
  it("replaces only the given instances", () => {
    const theirs = parseState(state([res("a", { v: "theirs" }), res("b", { v: "theirs" })]));
    const ours = parseState(state([res("a", { v: "ours" }), res("b", { v: "stale" }), res("c", { v: "new" })]));
    const merged = applyInstances(theirs, ours, ["terraform_data.a", "terraform_data.c"]);
    const m = instances(merged);
    expect((m.get("terraform_data.a")!.instance.attributes as { v: string }).v).toBe("ours");
    expect((m.get("terraform_data.b")!.instance.attributes as { v: string }).v).toBe("theirs");
    expect(m.has("terraform_data.c")).toBe(true);
    const removed = applyInstances(theirs, parseState(state([res("b", {})])), ["terraform_data.a"]);
    expect(instances(removed).has("terraform_data.a")).toBe(false);
  });

  it("merges outputs three ways", () => {
    const o = (v: string) => ({ value: v, type: "string" });
    const base = parseState(state([], { x: o("1"), y: o("1"), z: o("1") }));
    const ours = parseState(state([], { x: o("2"), y: o("1") })); // changed x, removed z
    const theirs = parseState(state([], { x: o("1"), y: o("3"), z: o("1"), w: o("1") }));
    expect(Object.keys(mergeOutputs(base, ours, theirs)).sort()).toEqual(["w", "x", "y"]);
    const merged = mergeOutputs(base, ours, theirs) as Record<string, { value: string }>;
    expect(merged.x!.value).toBe("2");
    expect(merged.y!.value).toBe("3");
  });

  it("keeps an output named __proto__ when it merges outputs", () => {
    const named = JSON.parse('{"__proto__": {"value": "p", "type": "string"}}') as Record<string, { value: string; type: string }>;
    const merged = mergeOutputs(null, parseState(state([], named)), parseState(state([], { x: { value: "1", type: "string" } })));
    expect(Object.keys(merged).sort()).toEqual(["__proto__", "x"]);
    expect(JSON.stringify(merged)).toContain('"__proto__":{"value":"p"');
    // A base without it does not count it as there.
    const again = mergeOutputs(parseState(state([], {})), parseState(state([], named)), parseState(state([], {})));
    expect(Object.keys(again)).toEqual(["__proto__"]);
    // Not even when its body matches what the base inherits under that name.
    const bare = JSON.parse('{"__proto__": {}}') as Record<string, { value: string; type: string }>;
    expect(Object.keys(mergeOutputs(parseState(state([], {})), parseState(state([], bare)), parseState(state([], {}))))).toEqual(["__proto__"]);
  });
});

export type { State };
