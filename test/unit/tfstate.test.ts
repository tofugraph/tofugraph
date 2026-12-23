import { describe, expect, it } from "vitest";
import { applyInstances, diff, edges, encodeState, entryFingerprint, entryProvider, instanceKey, instances, mergeOutputs, parseState, StateError, type State } from "../../src/lib/tfstate";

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

  it("rejects a number written as 1e2 where an object belongs", () => {
    // Such a number is kept as its source text, in an object; it must not pass for an instance, resource or output.
    const empty = state([{ ...res("a", {}), instances: [] }]);
    expect(() => parseState(empty.replace('"instances":[]', '"instances":[1e2]'))).toThrow("resource terraform_data.a: instance 0 is not an object");
    expect(() => parseState(state([]).replace('"resources":[]', '"resources":[1e2]'))).toThrow("resource 0 is not an object");
    // Instances that are not a list are refused, not read as none, which would delete the resource's instances.
    for (const bad of ["1e2", "7", '"x"', "{}"]) {
      expect(() => parseState(empty.replace('"instances":[]', `"instances":${bad}`))).toThrow("resource terraform_data.a: instances must be a list");
    }
    expect(parseState(empty.replace('"instances":[]', '"instances":null')).resources[0]!.instances).toEqual([]);
    expect(() => parseState(state([]).replace('"outputs":{}', '"outputs":1e2'))).toThrow("outputs must be an object");
    expect(() => parseState(state([]).replace('"outputs":{}', '"outputs":{"o":1e2}'))).toThrow('output "o" is not an object');
    // As a value, it is kept as written.
    expect(encodeState(parseState(state([res("a", { n: 1 })]).replace('"n":1', '"n":1e2')))).toContain('"n":1e2');
  });
});

describe("encodeState", () => {
  it("writes a state the way OpenTofu sends it: compact, with <, > and & escaped, and a final newline", () => {
    const text = state([res("a", { v: "<a href='x'>\u2028 & \"\\u003c\" é" })], { o: { value: "<&>", type: "string" } });
    const out = encodeState(parseState(text));
    expect(out).toBe(text.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026").replaceAll("\u2028", "\\u2028") + "\n");
    expect(JSON.parse(out)).toEqual(JSON.parse(text));
    // Also in the names of attributes, beside numbers kept as written.
    const names = state([res("a", { tags: { "<a&b>": "<1>", n: 1 } })]).replace('"n":1', '"n":1.50');
    expect(encodeState(parseState(names))).toBe(names.replace("<a&b>", "\\u003ca\\u0026b\\u003e").replace("<1>", "\\u003c1\\u003e") + "\n");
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

/** The provider configuration "by" of a provider with for_each, or its instance with that key. */
const by = (key?: string, alias = "by") => `provider["registry.opentofu.org/hashicorp/null"].${alias}` + (key === undefined ? "" : `["${key}"]`);

/** A resource with for_each whose instances have the given providers, written as OpenTofu does: on each instance when one of them has a key, else on the resource. */
function each(providers: Record<string, string>, v = "1") {
  const keyed = Object.values(providers).some((p) => p.endsWith('"]') && p.includes("]."));
  return {
    mode: "managed",
    type: "null_resource",
    name: "x",
    ...(keyed ? {} : { provider: Object.values(providers)[0] }),
    instances: Object.entries(providers).map(([k, p]) => ({ index_key: k, ...(keyed ? { provider: p } : {}), schema_version: 0, attributes: { id: k + v } })),
  };
}

const providers = (s: State) => Object.fromEntries([...instances(s)].map(([k, e]) => [k, entryProvider(e)]));

describe("providers", () => {
  it("are read from the instance, else from the resource", () => {
    expect(providers(parseState(state([each({ a: by("a"), b: by() }), res("r", {})])))).toEqual({
      'null_resource.x["a"]': by("a"),
      'null_resource.x["b"]': by(),
      "terraform_data.r": 'provider["terraform.io/builtin/terraform"]',
    });
    // OpenTofu warns about a state that names both, and takes the instance's.
    expect(providers(parseState(state([{ ...each({ a: by("a") }), provider: by() }])))).toEqual({ 'null_resource.x["a"]': by("a") });
    const none = parseState(state([{ ...res("r", {}), provider: undefined }]));
    expect(providers(none)).toEqual({ "terraform_data.r": "" });
  });

  it("count as a change when they differ, not when they are only written in the other place", () => {
    const onResource = parseState(state([each({ a: by() })]));
    // OpenTofu names the provider of "a" on the instance once another instance of the resource has a keyed one.
    const onInstance = parseState(state([each({ a: by(), b: by("b") })]));
    expect(diff(onResource, onInstance)).toEqual([{ key: 'null_resource.x["b"]', action: "create" }]);
    expect(diff(onInstance, parseState(state([each({ a: by("a"), b: by("b") })])))).toEqual([{ key: 'null_resource.x["a"]', action: "update" }]);
  });

  it("leave the fingerprint of an instance that names none as stored before", () => {
    const [e] = instances(parseState(state([res("a", { v: 1 })]))).values();
    expect(entryFingerprint(e!)).toBe('{"each":null,"instance":{"attributes":{"v":1},"schema_version":0},"provider":"provider[\\"terraform.io/builtin/terraform\\"]"}');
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

  it("replaces each instance once when a key is given twice, and keeps resource order", () => {
    const theirs = parseState(state([res("a", { v: "theirs" }), res("b", { v: "theirs" })]));
    const ours = parseState(state([res("a", { v: "ours" }), res("b", { v: "ours" })]));
    const merged = applyInstances(theirs, ours, ["terraform_data.b", "terraform_data.b"]);
    expect(merged.resources.map((r) => r.name)).toEqual(["a", "b"]);
    expect(merged.resources[1]!.instances).toHaveLength(1);
    expect((merged.resources[1]!.instances[0]!.attributes as { v: string }).v).toBe("ours");
  });

  /** Whether OpenTofu reads the state: each instance has one provider, and those of a resource differ only in their key. */
  function readable(s: State): void {
    for (const r of s.resources) {
      for (const i of r.instances) expect([r.provider, i.provider].filter((p) => p !== undefined)).toHaveLength(1);
      expect(new Set(r.instances.map((i) => (i.provider ?? r.provider)!.replace(/(\]\.\w+)\[.*$/, "$1"))).size).toBe(1);
    }
  }
  const [xa, xb, xc] = ["a", "b", "c"].map((k) => `null_resource.x["${k}"]`) as [string, string, string];

  it("merges instances that name their own providers", () => {
    const theirs = parseState(state([each({ a: by("a"), b: by("b") }, "theirs")]));
    const ours = parseState(state([each({ a: by("a"), b: by("b"), c: by("c") }, "ours")]));
    const merged = applyInstances(theirs, ours, [xb, xc]);
    readable(merged);
    expect(providers(merged)).toEqual({ [xa]: by("a"), [xb]: by("b"), [xc]: by("c") });
    expect(merged.resources[0]!.instances.map((i) => (i.attributes as { id: string }).id)).toEqual(["atheirs", "bours", "cours"]);
  });

  it("merges a resource whose provider is on the resource on one side and on the instances on the other", () => {
    const onResource = () => parseState(state([each({ a: by(), b: by() })]));
    const onInstances = () => parseState(state([each({ a: by("a"), b: by("b") })]));
    for (const [theirs, ours, a, b] of [
      [onResource(), onInstances(), by(), by("b")],
      [onInstances(), onResource(), by("a"), by()],
    ] as const) {
      const before = encodeState(theirs);
      const merged = applyInstances(theirs, ours, [xb]);
      readable(merged);
      expect(providers(merged)).toEqual({ [xa]: a, [xb]: b });
      // The states merged are left as they were.
      expect(encodeState(theirs)).toBe(before);
      // Taking every instance takes the form too.
      expect(applyInstances(theirs, ours, [xa, xb]).resources).toEqual(ours.resources);
    }
  });

  it("changes the instances left when the resource moves to another provider configuration, which its instances share", () => {
    const theirs = parseState(state([each({ a: by("a"), b: by("b") })]));
    for (const p of [by("b", "other"), by(undefined, "other")]) {
      const merged = applyInstances(theirs, parseState(state([each({ a: p, b: p })])), [xb]);
      readable(merged);
      expect(diff(theirs, merged).map((c) => c.key)).toEqual([xa, xb]);
    }
    // A key is not part of the configuration, whatever it holds.
    const odd = parseState(state([each({ a: by('].other[\\"x'), b: by("b") })]));
    expect(diff(odd, applyInstances(odd, theirs, [xb]))).toEqual([]);
  });

  it("merges large states in linear time", () => {
    const n = 20_000;
    const many = (v: string) => {
      const r = res("many", {});
      r.instances = Array.from({ length: n }, (_, i) => ({ schema_version: 0, attributes: { v }, index_key: i }));
      return parseState(state([r]));
    };
    const theirs = many("theirs");
    const ours = many("ours");
    // In reverse order, so that each key is found at the far end of what is left.
    const keys = [...instances(ours).keys()].reverse();
    const t0 = performance.now();
    const merged = applyInstances(theirs, ours, keys);
    // The quadratic merge took minutes at this size.
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(merged.resources[0]!.instances).toHaveLength(n);
    expect(merged.resources[0]!.instances[0]!.index_key).toBe(n - 1);
    expect(merged.resources[0]!.instances.every((i) => (i.attributes as { v: string }).v === "ours")).toBe(true);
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
