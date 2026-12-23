// What a commit keeps when transactions overlap: changes outside a plan never
// replace an instance another transaction reserved, two transactions that began
// on an empty state can both commit, and a deleted state starts afresh. And what
// retention may delete: never a revision inside the tenant's keep_days.

import { createHash } from "node:crypto";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI, run } from "./harness";
import { ROOT_KEY, startServer } from "./server";

interface Res {
  status: number;
  text: string;
  json: any;
}

function stateFile(serial: number, values: Record<string, string>, lineage = "L") {
  return {
    version: 4,
    terraform_version: "1.13.11",
    serial,
    lineage,
    outputs: {},
    resources: Object.entries(values).map(([name, v]) => ({
      mode: "managed",
      type: "terraform_data",
      name,
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { input: v } }],
    })),
  };
}

/** The input of every terraform_data instance in a state file, by name. */
function values(state: any): Record<string, string> {
  return Object.fromEntries((state.resources as any[]).map((r) => [r.name, r.instances[0].attributes.input]));
}

describe("state integrity", () => {
  let mf: Miniflare;
  let url = "";
  let key = "";

  async function call(method: string, path: string, body?: unknown, auth = key): Promise<Res> {
    const r = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${auth}` },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, text, json };
  }

  const S = (state: string, rest = "") => `/api/v1/states/acme/${state}/default${rest}`;

  /** Opens a transaction on a state and reserves the given resources. */
  async function begin(state: string, names: string[] | null): Promise<string> {
    const t = await call("POST", S(state, "/transactions"), {});
    expect(t.status, t.text).toBe(201);
    if (names) {
      const r = await call("PUT", S(state, `/transactions/${t.json.id}/intent`), { addresses: names.map((n) => `terraform_data.${n}`) });
      expect(r.status, r.text).toBe(200);
    }
    return t.json.id;
  }

  /** Writes a transaction's state through the backend, as tofu does during an apply. */
  async function write(state: string, tx: string, file: unknown): Promise<void> {
    const r = await call("POST", `/acme/${state}`, file, `${key}#${tx}`);
    expect(r.status, r.text).toBe(200);
  }

  const commit = (state: string, tx: string) => call("POST", S(state, `/transactions/${tx}/commit`), {});
  const head = async (state: string) => values((await call("GET", `/acme/${state}`)).json);

  beforeAll(async () => {
    ({ mf, url } = await startServer());
    expect((await fetch(url + "/api/v1/tenants", { method: "POST", headers: { authorization: `Bearer ${ROOT_KEY}` }, body: JSON.stringify({ name: "acme" }) })).status).toBe(201);
    key = (await call("POST", "/api/v1/tenants/acme/keys", { name: "ops", role: "admin" }, ROOT_KEY)).json.secret;
  });

  afterAll(() => mf?.dispose());

  it("keeps a reserved instance when another commit drifted it, with nothing committed in between", async () => {
    expect((await call("POST", "/acme/fast", stateFile(1, { a: "a1", b: "b1" }))).status).toBe(200);
    const t1 = await begin("fast", ["a"]);
    const t2 = await begin("fast", ["b"]);
    // t2's refresh saw a different a, which t1 is about to change.
    await write("fast", t2, stateFile(2, { a: "drift", b: "b2" }));
    const c2 = await commit("fast", t2);
    expect(c2.status, c2.text).toBe(200);
    expect(await head("fast")).toEqual({ a: "a1", b: "b2" });
    expect((await call("GET", S("fast", `/transactions/${t2}`))).text).toContain(`(transaction ${t1}) changed outside the plan (refresh drift) but are reserved by open transactions`);
    await write("fast", t1, stateFile(2, { a: "a2", b: "b1" }));
    const c1 = await commit("fast", t1);
    expect(c1.status, c1.text).toBe(200);
    expect(await head("fast")).toEqual({ a: "a2", b: "b2" });
  });

  it("keeps a reserved instance when another commit drifted it, after other commits", async () => {
    expect((await call("POST", "/acme/merged", stateFile(1, { a: "a1", b: "b1", c: "c1" }))).status).toBe(200);
    const t1 = await begin("merged", ["a"]);
    const t2 = await begin("merged", ["b"]);
    const t3 = await begin("merged", ["c"]);
    await write("merged", t3, stateFile(2, { a: "a1", b: "b1", c: "c2" }));
    expect((await commit("merged", t3)).status).toBe(200);
    await write("merged", t2, stateFile(2, { a: "drift", b: "b2", c: "c1" }));
    const c2 = await commit("merged", t2);
    expect(c2.status, c2.text).toBe(200);
    expect(await head("merged")).toEqual({ a: "a1", b: "b2", c: "c2" });
    await write("merged", t1, stateFile(2, { a: "a2", b: "b1", c: "c1" }));
    const c1 = await commit("merged", t1);
    expect(c1.status, c1.text).toBe(200);
    expect(await head("merged")).toEqual({ a: "a2", b: "b2", c: "c2" });
  });

  it("refuses a transaction without an intent that changes a reserved instance", async () => {
    expect((await call("POST", "/acme/open", stateFile(1, { a: "a1", b: "b1" }))).status).toBe(200);
    const t1 = await begin("open", ["a"]);
    const t2 = await begin("open", null);
    await write("open", t2, stateFile(2, { a: "mine", b: "b2" }));
    const c2 = await commit("open", t2);
    expect(c2.status, c2.text).toBe(409);
    expect(c2.json.conflicts).toEqual([{ address: "terraform_data.a", tx_id: t1, reason: "open" }]);
    expect(await head("open")).toEqual({ a: "a1", b: "b1" });
  });

  it("commits two transactions that both began on an empty state", async () => {
    const t1 = await begin("empty", ["a"]);
    const t2 = await begin("empty", ["b"]);
    // Each run made up its own lineage, as tofu does for a new state.
    await write("empty", t1, stateFile(1, { a: "a1" }, "first"));
    await write("empty", t2, stateFile(1, { b: "b1" }, "second"));
    expect((await commit("empty", t1)).status).toBe(200);
    const c2 = await commit("empty", t2);
    expect(c2.status, c2.text).toBe(200);
    const state = (await call("GET", "/acme/empty")).json;
    expect(values(state)).toEqual({ a: "a1", b: "b1" });
    expect(state.lineage).toBe("first");
    expect(state.serial).toBe(2);
    // Both keep the revision they began on, an empty state, in their history.
    for (const t of [t1, t2]) expect((await call("GET", S("empty", `/transactions/${t}`))).json.base_revision).toBe(0);
  });

  it("starts and commits the apply of the second of two plans made on an empty state", async () => {
    const t1 = await begin("empty-apply", ["a"]);
    const t2 = await begin("empty-apply", ["b"]);
    expect((await call("POST", S("empty-apply", `/transactions/${t1}/applying`), {})).status).toBe(200);
    await write("empty-apply", t1, stateFile(1, { a: "a1" }, "first"));
    expect((await commit("empty-apply", t1)).status).toBe(200);
    // The second plan's apply makes up a lineage of its own, as tofu does for a new state, and takes the first one's.
    const applying = await call("POST", S("empty-apply", `/transactions/${t2}/applying`), {});
    expect(applying.status, applying.text).toBe(200);
    await write("empty-apply", t2, stateFile(1, { b: "b1" }, "second"));
    const c2 = await commit("empty-apply", t2);
    expect(c2.status, c2.text).toBe(200);
    const state = (await call("GET", "/acme/empty-apply")).json;
    expect(values(state)).toEqual({ a: "a1", b: "b1" });
    expect(state.lineage).toBe("first");
  });

  it("refuses a commit that changes the provider of instances another transaction holds", async () => {
    const P = 'provider["terraform.io/builtin/terraform"]';
    const file = (serial: number, provider: string, xs: string[]) => ({
      version: 4,
      terraform_version: "1.13.11",
      serial,
      lineage: "L",
      outputs: {},
      resources: [{ mode: "managed", type: "terraform_data", name: "x", provider, each: "list", instances: xs.map((v, i) => ({ index_key: i, schema_version: 0, attributes: { input: v } })) }],
    });
    const xs = async () => ((await call("GET", "/acme/shared")).json.resources[0] as { provider: string; instances: { attributes: { input: string } }[] });
    expect((await call("POST", "/acme/shared", file(1, P, ["x0", "x1", "x2"]))).status).toBe(200);
    const a = await begin("shared", ["x[0]"]);
    const b = await begin("shared", ["x[1]"]);
    // b's apply moved the whole resource to another provider configuration; x[0] is a's.
    await write("shared", b, file(2, `${P}.other`, ["x0", "x1b", "x2"]));
    const cb = await commit("shared", b);
    expect(cb.status, cb.text).toBe(409);
    expect(cb.json.conflicts).toEqual([{ address: "terraform_data.x[0]", tx_id: a, reason: "open" }]);
    expect((await xs()).provider).toBe(P);
    // Without a holder, the siblings follow: x[0] and x[2] are refresh drift the commit keeps.
    for (const t of [a, b]) expect((await call("POST", S("shared", `/transactions/${t}/abort`), { discard_state: true })).status).toBe(200);
    const b2 = await begin("shared", ["x[1]"]);
    await write("shared", b2, file(2, `${P}.other`, ["x0", "x1b", "x2"]));
    const ok = await commit("shared", b2);
    expect(ok.status, ok.text).toBe(200);
    const after = await xs();
    expect(after.provider).toBe(`${P}.other`);
    expect(after.instances.map((i) => i.attributes.input)).toEqual(["x0", "x1b", "x2"]);
  });

  describe("a provider with for_each, which the state names on each instance", () => {
    const by = (key?: string, alias = "by") => `provider["registry.opentofu.org/hashicorp/null"].${alias}` + (key === undefined ? "" : `["${key}"]`);
    /** null_resource.x with an instance per entry of xs, its provider on the instances, or on the resource when one is given. */
    const file = (serial: number, xs: Record<string, string>, provider: ((key: string) => string) | string = by) => ({
      version: 4,
      terraform_version: "1.13.11",
      serial,
      lineage: "L",
      outputs: {},
      resources: [
        {
          mode: "managed",
          type: "null_resource",
          name: "x",
          ...(typeof provider === "string" ? { provider } : {}),
          instances: Object.entries(xs).map(([k, v]) => ({
            index_key: k,
            ...(typeof provider === "string" ? {} : { provider: provider(k) }),
            schema_version: 0,
            attributes: { id: v },
          })),
        },
      ],
    });
    const x = (key: string) => `null_resource.x["${key}"]`;
    const open = async (state: string, keys: string[]) => {
      const id = (await call("POST", S(state, "/transactions"), {})).json.id as string;
      expect((await call("PUT", S(state, `/transactions/${id}/intent`), { addresses: keys.map(x) })).status).toBe(200);
      return id;
    };
    /** The id and provider of each instance in the head, which must name each provider once, as OpenTofu needs. */
    const read = async (state: string) => {
      const r = (await call("GET", `/acme/${state}`)).json.resources[0];
      for (const i of r.instances) expect("provider" in i).toBe(!("provider" in r));
      return Object.fromEntries(r.instances.map((i: any) => [i.index_key, [i.attributes.id, i.provider ?? r.provider]]));
    };

    it("is stored as written and found by search", async () => {
      const first = JSON.stringify(file(1, { a: "a1", b: "b1" }));
      const w = await call("POST", "/acme/by", first);
      expect(w.status, w.text).toBe(200);
      expect((await call("GET", "/acme/by")).text).toBe(first);
      expect((await call("POST", "/acme/by", file(2, { b: "b2", c: "c1" }))).status).toBe(200);

      const found = async (q: string) => (await call("GET", S("by", `/resources?${q}`))).json.resources.map((r: any) => [r.address, r.provider]);
      expect(await found("")).toEqual([[x("b"), by("b")], [x("c"), by("c")]]);
      expect(await found(`provider=${encodeURIComponent(by("c"))}`)).toEqual([[x("c"), by("c")]]);
      expect(await found(`where=${encodeURIComponent(`provider.startsWith(${JSON.stringify(by())})`)}`)).toHaveLength(2);
      const summary = await call("GET", "/api/v1/tenants/acme/resources/summary?state=by");
      expect(summary.json.by_provider).toEqual({ [by("b")]: 1, [by("c")]: 1 });
      expect((await call("GET", S("by", "/diff?from=1&to=2"))).json.changes).toEqual([
        { key: x("a"), action: "delete" },
        { key: x("b"), action: "update" },
        { key: x("c"), action: "create" },
      ]);
    });

    it("is merged instance by instance", async () => {
      expect((await call("POST", "/acme/by2", file(1, { a: "a1", b: "b1" }))).status).toBe(200);
      const [t1, t2] = [await open("by2", ["a"]), await open("by2", ["b", "c"])];
      await write("by2", t1, file(2, { a: "a2", b: "b1" }));
      await write("by2", t2, file(2, { a: "a1", b: "b2", c: "c1" }));
      for (const t of [t1, t2]) expect((await commit("by2", t)).status).toBe(200);
      expect(await read("by2")).toEqual({ a: ["a2", by("a")], b: ["b2", by("b")], c: ["c1", by("c")] });
    });

    it("is merged when only one side names the provider on the instances", async () => {
      expect((await call("POST", "/acme/by3", file(1, { a: "a1", b: "b1" }, by()))).status).toBe(200);
      const [t1, t2, t3] = [await open("by3", ["a"]), await open("by3", ["b"]), await open("by3", ["c"])];
      // Adding c with a provider that has a key moves the provider of a and b from the resource to them; it stays the same.
      await write("by3", t3, file(2, { a: "a1", b: "b1", c: "c1" }, (k) => (k === "c" ? by("c") : by())));
      await write("by3", t1, file(2, { a: "a2", b: "b1" }, by()));
      await write("by3", t2, file(2, { a: "a1", b: "b2" }, (k) => (k === "b" ? by("b") : by())));
      for (const t of [t3, t1, t2]) {
        const c = await commit("by3", t);
        expect(c.status, c.text).toBe(200);
      }
      expect(await read("by3")).toEqual({ a: ["a2", by()], b: ["b2", by("b")], c: ["c1", by("c")] });
      const changed = async (n: number) => (await call("GET", S("by3", `/diff?from=${n - 1}&to=${n}`))).json.changes.map((c: any) => c.key);
      expect([await changed(2), await changed(3), await changed(4)]).toEqual([[x("c")], [x("a")], [x("b")]]);
    });

    it("cannot be moved to another provider configuration while another transaction holds an instance", async () => {
      expect((await call("POST", "/acme/by4", file(1, { a: "a1", b: "b1" }))).status).toBe(200);
      const [t1, t2] = [await open("by4", ["a"]), await open("by4", ["b"])];
      await write("by4", t2, file(2, { a: "a1", b: "b2" }, (k) => by(k, "other")));
      const c = await commit("by4", t2);
      expect(c.status, c.text).toBe(409);
      expect(c.json.conflicts).toEqual([{ address: x("a"), tx_id: t1, reason: "open" }]);
      expect((await call("POST", S("by4", `/transactions/${t1}/abort`), {})).status).toBe(200);
      expect((await commit("by4", t2)).status).toBe(200);
      expect(await read("by4")).toEqual({ a: ["a1", by("a", "other")], b: ["b2", by("b", "other")] });
    });
  });

  it("commits a merge that only fits the limit because it is written as compactly as OpenTofu sends it", async () => {
    // A long list, which takes several times the room, more than the limit, when each value is on an indented line of its own.
    const wide = Array.from({ length: 700_000 }, () => 1);
    const big = (serial: number, a: string, b: string) => {
      const f = stateFile(serial, { a, b });
      f.resources[0]!.instances[0]!.attributes = { input: a, wide } as never;
      return f;
    };
    expect((await call("POST", "/acme/compact", big(1, "a1", "b1"))).status).toBe(200);
    const [t1, t2] = [await begin("compact", ["a"]), await begin("compact", ["b"])];
    await write("compact", t1, big(2, "a2", "b1"));
    await write("compact", t2, big(2, "a1", "b2 <&>"));
    for (const t of [t1, t2]) {
      const c = await commit("compact", t);
      expect(c.status, c.text).toBe(200);
    }
    const merged = await call("GET", "/acme/compact");
    expect(values(merged.json)).toEqual({ a: "a2", b: "b2 <&>" });
    expect(merged.text).toContain("b2 \\u003c\\u0026\\u003e");
    expect(merged.text.length).toBeLessThan(1_500_000);
  });

  it("still refuses two first transactions that created the same instance", async () => {
    const t1 = await begin("same", ["a"]);
    const t2 = await begin("same", null);
    await write("same", t1, stateFile(1, { a: "one" }, "first"));
    await write("same", t2, stateFile(1, { a: "two" }, "second"));
    expect((await commit("same", t1)).status).toBe(200);
    const c2 = await commit("same", t2);
    expect(c2.status, c2.text).toBe(409);
    expect(c2.json.conflicts).toEqual([{ address: "terraform_data.a", tx_id: t1, reason: "committed" }]);
  });

  it("starts a deleted state afresh and refuses transactions from before the delete", async () => {
    expect((await call("POST", "/acme/gone", stateFile(1, { a: "a1", b: "b1" }))).status).toBe(200);
    const before = await begin("gone", ["b"]);
    expect((await call("DELETE", "/acme/gone")).status).toBe(200);
    // A transaction on the deleted state can plan any address the old state had, also one an older one reserved.
    const fresh = await begin("gone", ["b"]);
    expect((await call("POST", S("gone", `/transactions/${fresh}/abort`), {})).status).toBe(200);
    // The older transaction cannot reserve anything any more.
    const late0 = await call("PUT", S("gone", `/transactions/${before}/intent`), { addresses: ["terraform_data.a"] });
    expect(late0.status, late0.text).toBe(409);
    expect(late0.json.error).toContain("deleted after this transaction began");
    const after = await begin("gone", ["a"]);
    await write("gone", after, stateFile(1, { a: "new" }));
    const c = await commit("gone", after);
    expect(c.status, c.text).toBe(200);
    expect(await head("gone")).toEqual({ a: "new" });
    // The state exists again, with the same lineage, but the older transaction must not merge into it.
    await write("gone", before, stateFile(2, { a: "a1", b: "b2" }));
    const applying = await call("POST", S("gone", `/transactions/${before}/applying`), {});
    expect(applying.status, applying.text).toBe(409);
    const late = await commit("gone", before);
    expect(late.status, late.text).toBe(409);
    expect(late.json.error).toContain("deleted after this transaction began");
    expect(await head("gone")).toEqual({ a: "new" });
    // Nor does a transaction that began on the empty state before it was first written.
    const early = await begin("gone2", ["a"]);
    expect((await call("POST", "/acme/gone2", stateFile(1, { a: "a1" }))).status).toBe(200);
    expect((await call("DELETE", "/acme/gone2")).status).toBe(200);
    expect((await call("POST", "/acme/gone2", stateFile(1, { b: "b1" }))).status).toBe(200);
    await write("gone2", early, stateFile(1, { a: "mine" }));
    const c2 = await commit("gone2", early);
    expect(c2.status, c2.text).toBe(409);
    expect(await head("gone2")).toEqual({ b: "b1" });
  });
});

describe("retention floor", () => {
  let mf: Miniflare;
  let url = "";
  let key = "";

  async function call(method: string, path: string, body?: unknown): Promise<Res> {
    const r = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${key}` },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, text, json };
  }

  const R = "/api/v1/states/acme/r/default/retention";
  const P = "/api/v1/states/acme/r/default/prune";
  const tg = (...args: string[]) => run("node", [CLI, ...args], "/tmp", { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: key });

  beforeAll(async () => {
    ({ mf, url } = await startServer());
    key = ROOT_KEY;
    expect((await call("POST", "/api/v1/tenants", { name: "acme" })).status).toBe(201);
    expect((await call("PUT", "/api/v1/tenants/acme/retention", { keep_days: 90, keep_versions: 100, max_days: 360 })).status).toBe(200);
    key = (await call("POST", "/api/v1/tenants/acme/keys", { name: "ops", role: "admin" })).json.secret;
    expect((await call("POST", "/acme/r", stateFile(1, { a: "a1" }))).status).toBe(200);
  });

  afterAll(() => mf?.dispose());

  it("refuses a state override below the tenant's keep_days", async () => {
    for (const body of [{ max_days: 30 }, { keep_days: 30 }, { keep_days: 30, max_days: 400 }]) {
      const r = await call("PUT", R, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error).toContain("the tenant's keep_days (90)");
    }
    expect((await call("PUT", R, { keep_days: 120, max_days: 100 })).status).toBe(400);
    expect((await call("PUT", R, { max_days: 30, keepdays: 400 })).json.error).toContain("unknown policy fields: keepdays");
    // A number out of range is refused, not passed on as null.
    for (const path of [R, P, "/api/v1/tenants/acme/retention"]) {
      const big = await call(path === P ? "POST" : "PUT", path, '{"keep_days":1e400}');
      expect(big.status, path).toBe(400);
      expect(big.json.error).toContain("out of range");
    }
    expect((await call("GET", R)).json.policy).toBeNull();
  });

  it("sets only the fields given, and the others follow the tenant", async () => {
    const r = await call("PUT", R, { keep_days: null, keep_versions: 10, max_days: null });
    expect(r.status, r.text).toBe(200);
    expect(r.json.policy).toEqual({ keep_versions: 10 });
    // The CLI sends only the options given.
    const set = await tg("retention", "set", "--state", "acme/r", "--max-days", "400");
    expect(set.code, set.stderr).toBe(0);
    expect((await call("GET", R)).json.policy).toEqual({ max_days: 400 });
    const low = await tg("retention", "set", "--state", "acme/r", "--max-days", "30");
    expect(low.code).toBe(1);
    expect(low.stderr).toContain("the tenant's keep_days (90)");
    expect((await tg("retention", "set", "--state", "acme/r")).stderr).toContain("give --keep-days");
    expect((await call("GET", R)).json.policy).toEqual({ max_days: 400 });
  });

  it("validates a prune and keeps the tenant's floor", async () => {
    for (const body of [{ keep_versions: "all", max_days: -5 }, { keep_days: 1 }, { max_days: 30 }, { keepdays: 1 }, [1], "x"]) {
      const r = await call("POST", P, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    // With no body, or only some fields, it applies the state's policy with those fields replaced.
    const now = await call("POST", P);
    expect(now.status, now.text).toBe(200);
    expect(now.json).toEqual({ policy: { keep_days: 90, keep_versions: 100, max_days: 400 }, deleted: [] });
    const some = await call("POST", P, { keep_versions: 5 });
    expect(some.json.policy).toEqual({ keep_days: 90, keep_versions: 5, max_days: 400 });
  });

  it("keeps a state's keep_days when the tenant's max_days is lower", async () => {
    const admin = key;
    key = ROOT_KEY;
    expect((await call("PUT", "/api/v1/tenants/acme/retention", {})).status).toBe(200);
    key = admin;
    expect((await call("PUT", R, { keep_days: 90 })).status).toBe(200);
    key = ROOT_KEY;
    expect((await call("PUT", "/api/v1/tenants/acme/retention", { max_days: 30 })).status).toBe(200);
    key = admin;
    // The daily prune uses the same policy as this one: keep_days 90 wins over the tenant's max_days 30.
    const now = await call("POST", P);
    expect(now.status, now.text).toBe(200);
    expect(now.json.policy).toEqual({ keep_days: 90, max_days: 90 });
    const low = await call("POST", P, { max_days: 30 });
    expect(low.status).toBe(400);
    expect(low.json.error).toContain("max_days must not be less than keep_days (90)");
    // A body that is not JSON does not clear the override.
    const blank = await call("PUT", R, "   ");
    expect(blank.status).toBe(400);
    expect((await call("GET", R)).json.policy).toEqual({ keep_days: 90 });
    key = ROOT_KEY;
    expect((await call("PUT", "/api/v1/tenants/acme/retention", { keep_days: 90, keep_versions: 100, max_days: 360 })).status).toBe(200);
  });

  it("refuses unknown fields in the tenant policy", async () => {
    key = ROOT_KEY;
    const r = await call("PUT", "/api/v1/tenants/acme/retention", { keep_days: 90, maxdays: 360 });
    expect(r.status).toBe(400);
    expect((await call("GET", "/api/v1/tenants/acme/retention")).json.policy).toEqual({ keep_days: 90, keep_versions: 100, max_days: 360 });
  });
});

describe("sizes", () => {
  let mf: Miniflare;
  let url = "";
  const auth = { authorization: `Bearer ${ROOT_KEY}` };

  beforeAll(async () => {
    ({ mf, url } = await startServer());
    expect((await fetch(url + "/api/v1/tenants", { method: "POST", headers: auth, body: JSON.stringify({ name: "acme" }) })).status).toBe(201);
    expect((await fetch(`${url}/acme/big`, { method: "POST", headers: auth, body: JSON.stringify(stateFile(1, { a: "a1" })) })).status).toBe(200);
  });

  afterAll(() => mf?.dispose());

  it("stores a plan of several chunks and sends it back whole", async () => {
    const t = (await (await fetch(`${url}/api/v1/states/acme/big/default/transactions`, { method: "POST", headers: auth, body: "{}" })).json()) as { id: string };
    const plan = new Uint8Array(2.5 * 1024 * 1024 + 7);
    for (let i = 0; i < plan.length; i += 65536) crypto.getRandomValues(plan.subarray(i, Math.min(i + 65536, plan.length)));
    const put = await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}/plan`, { method: "PUT", headers: auth, body: plan });
    expect(put.status, await put.clone().text()).toBe(200);
    const sha = createHash("sha256").update(plan).digest("hex");
    expect(((await put.json()) as { plan_sha256: string }).plan_sha256).toBe(sha);
    const got = new Uint8Array(await (await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}/plan`, { headers: auth })).arrayBuffer());
    expect(got.length).toBe(plan.length);
    expect(createHash("sha256").update(got).digest("hex")).toBe(sha);
    // An empty plan is refused and leaves the saved one.
    expect((await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}/plan`, { method: "PUT", headers: auth, body: "" })).status).toBe(400);
    expect((await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}`, { headers: auth }).then((r) => r.json()) as { plan_sha256: string }).plan_sha256).toBe(sha);
  });

  it("refuses a plan over 64 MiB, even without a declared length", async () => {
    const t = (await (await fetch(`${url}/api/v1/states/acme/big/default/transactions`, { method: "POST", headers: auth, body: "{}" })).json()) as { id: string };
    let sent = 0;
    const piece = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent > 65 * 1024 * 1024) return ctl.close();
        sent += piece.length;
        ctl.enqueue(piece);
      },
    });
    const put = await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}/plan`, { method: "PUT", headers: auth, body, duplex: "half" } as RequestInit);
    expect(put.status).toBe(413);
    expect((await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}/plan`, { headers: auth })).status).toBe(404);
    // With a declared length just over the limit, the body is read so that the client gets the answer.
    const declared = await fetch(`${url}/api/v1/states/acme/big/default/transactions/${t.id}/plan`, { method: "PUT", headers: auth, body: new Uint8Array(65 * 1024 * 1024) }).then(
      async (r) => ({ status: r.status, text: await r.text() }),
      (e: Error) => ({ status: 0, text: `the request failed: ${e.message}` }),
    );
    expect(declared.status, declared.text).toBe(413);
    expect(declared.text).toContain("limited to 67108864 bytes");
  });

  it("refuses states over 8 MiB, reading the body so that the client gets the answer", async () => {
    // The payload is spread over instances of 1 MiB, so that no single instance is too large for a row: only the
    // limit on the whole state can refuse it.
    const spread = (bytes: number) => stateFile(2, Object.fromEntries(Array.from({ length: Math.ceil(bytes / (1024 * 1024)) }, (_, i) => [`a${i}`, "x".repeat(1024 * 1024)])));
    // A transport failure, such as the server cutting the upload off, is reported as such rather than as a status.
    const send = async (body: BodyInit, chunked = false) => {
      try {
        const r = await fetch(`${url}/acme/big`, { method: "POST", headers: auth, body, ...(chunked ? { duplex: "half" } : {}) } as RequestInit);
        return { status: r.status, text: await r.text() };
      } catch (e) {
        return { status: 0, text: `the request failed: ${(e as Error).message}` };
      }
    };
    // Well over the limit, so that a server answering before the body is sent would cut the upload off.
    for (const size of [8 * 1024 * 1024, 24 * 1024 * 1024]) {
      const r = await send(JSON.stringify(spread(size)));
      expect(r.status, r.text).toBe(413);
      expect(r.text).toContain("state is larger than 8388608 bytes");
    }
    // Without a declared length too.
    const chunked = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(JSON.stringify(spread(12 * 1024 * 1024))));
        ctl.close();
      },
    });
    const r = await send(chunked, true);
    expect(r.status, r.text).toBe(413);
    expect(r.text).toContain("state is larger than 8388608 bytes");
    const ok = await send(JSON.stringify(spread(7 * 1024 * 1024)));
    expect(ok.status, ok.text).toBe(200);
  });
});
