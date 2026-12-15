// Searching a whole tenant page by page returns every resource exactly once,
// whatever the page size, and globs stay within their limits.

import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

function stateFile(names: string[]) {
  return {
    version: 4,
    terraform_version: "1.13.11",
    serial: 1,
    lineage: "L",
    outputs: {},
    resources: names.map((name) => ({
      mode: "managed",
      type: "terraform_data",
      name,
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { input: name } }],
    })),
  };
}

describe("tenant search paging", () => {
  let mf: Miniflare;
  let url = "";
  const expected: string[] = [];

  const get = async (path: string) => {
    const r = await fetch(url + path, { headers: { authorization: `Bearer ${ROOT_KEY}` } });
    expect(r.status, await r.clone().text()).toBe(200);
    return (await r.json()) as { resources: { state: string; address: string }[]; next?: string };
  };

  beforeAll(async () => {
    ({ mf, url } = await startServer());
    expect((await fetch(url + "/api/v1/tenants", { method: "POST", headers: { authorization: `Bearer ${ROOT_KEY}` }, body: JSON.stringify({ name: "acme" }) })).status).toBe(201);
    // Eight states with one resource each, then one with three. Six states are read at a time.
    const sizes = [1, 1, 1, 1, 1, 1, 1, 1, 3];
    for (const [i, n] of sizes.entries()) {
      const names = Array.from({ length: n }, (_, k) => `r${k}`);
      const r = await fetch(`${url}/acme/s${i}`, { method: "POST", headers: { authorization: `Bearer ${ROOT_KEY}` }, body: JSON.stringify(stateFile(names)) });
      expect(r.status).toBe(200);
      for (const name of names) expected.push(`s${i} terraform_data.${name}`);
    }
  });

  afterAll(() => mf?.dispose());

  it.each([1, 2, 3, 5, 6, 7, 11, 12, 100])("returns every resource once with limit %i", async (limit) => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await get(`/api/v1/tenants/acme/resources?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(r.resources.length).toBeLessThanOrEqual(limit);
      seen.push(...r.resources.map((x) => `${x.state} ${x.address}`));
      cursor = r.next;
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(seen.sort()).toEqual([...expected].sort());
  });

  it("matches long address globs, with brackets as plain characters", async () => {
    const auth = { authorization: `Bearer ${ROOT_KEY}` };
    const long = "a_resource_name_that_is_long_enough_to_pass_fifty_bytes";
    const state = {
      ...stateFile([long]),
      resources: [
        ...stateFile([long]).resources,
        { mode: "managed", type: "terraform_data", name: "web", provider: 'provider["terraform.io/builtin/terraform"]', instances: [0, 1].map((i) => ({ index_key: i, schema_version: 0, attributes: { input: String(i) } })) },
      ],
    };
    expect((await fetch(`${url}/acme/globs`, { method: "POST", headers: auth, body: JSON.stringify(state) })).status).toBe(200);
    const search = async (glob: string) => {
      const r = await fetch(`${url}/api/v1/states/acme/globs/default/resources?address=${encodeURIComponent(glob)}`, { headers: auth });
      expect(r.status, await r.clone().text()).toBe(200);
      return ((await r.json()) as { resources: { address: string }[] }).resources.map((x) => x.address).sort();
    };
    expect(Buffer.byteLength(`terraform_data.${long}*`)).toBeGreaterThan(50);
    expect(await search(`terraform_data.${long}*`)).toEqual([`terraform_data.${long}`]);
    expect(await search("terraform_data.web[0]")).toEqual(["terraform_data.web[0]"]);
    expect(await search("terraform_data.web[*]")).toEqual(["terraform_data.web[0]", "terraform_data.web[1]"]);
    expect(await search("terraform_data.web[01]")).toEqual([]);
    expect(await search("*.web?0?")).toEqual(["terraform_data.web[0]"]);
  });

  it("refuses globs over the limits", async () => {
    const auth = { authorization: `Bearer ${ROOT_KEY}` };
    const many = "*a".repeat(17);
    expect((await fetch(`${url}/api/v1/tenants/acme/resources?state=${encodeURIComponent(many)}`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${url}/api/v1/tenants/acme/resources/summary?state=${encodeURIComponent(many)}`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${url}/api/v1/states/acme/s0/default/resources?address=${encodeURIComponent(many)}`, { headers: auth })).status).toBe(400);
    const key = await fetch(`${url}/api/v1/tenants/acme/keys`, { method: "POST", headers: auth, body: JSON.stringify({ name: "k", role: "viewer", states: [many] }) });
    expect(key.status).toBe(400);
    expect((await fetch(`${url}/api/v1/tenants/acme/resources?state=${encodeURIComponent("s*")}`, { headers: auth })).status).toBe(200);
  });
});
