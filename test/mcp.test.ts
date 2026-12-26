// The MCP endpoint: the protocol, its tools, and that a tool never returns
// more than a querier key may see, whatever key calls it.

import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

let mf: Miniflare;
let url: string;
const keys: Record<string, string> = {};
let txId = "";

const MODERN = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} };

async function send(body: unknown, key: string, headers: Record<string, string> = {}, method = "POST") {
  const r = await fetch(`${url}/api/v1/mcp`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* empty */
  }
  return { status: r.status, text, json, headers: r.headers };
}

/** A request as clients of the 2026-07-28 revision send it. */
function modern(method: string, params: Record<string, unknown> = {}, key = keys.querier!, headers: Record<string, string> = {}) {
  const name: Record<string, string> = typeof params.name === "string" ? { "mcp-name": params.name } : {};
  return send({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }, key, { "mcp-protocol-version": MODERN, "mcp-method": method, ...name, ...headers });
}

/** Calls a tool and returns its text, parsed when it is JSON. */
async function tool(name: string, args: Record<string, unknown> = {}, key = keys.querier!): Promise<{ error: boolean; text: string; json: any }> {
  const r = await modern("tools/call", { name, arguments: args }, key);
  expect(r.status, r.text).toBe(200);
  expect(r.json.result.resultType).toBe("complete");
  const text = r.json.result.content[0].text as string;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a message */
  }
  return { error: r.json.result.isError, text, json };
}

function stateFile(serial: number, names: string[], pad = "") {
  return {
    version: 4,
    terraform_version: "1.11.0",
    serial,
    lineage: "L",
    outputs: { pw: { value: "leak-output", type: "string", sensitive: true } },
    resources: names.map((name, i) => ({
      mode: "managed",
      type: "app",
      name,
      provider: 'provider["registry.opentofu.org/hashicorp/x"]',
      instances: [
        {
          schema_version: 0,
          attributes: { size: i, pad, key: "leak-marked" },
          sensitive_attributes: [[{ type: "get_attr", value: "key" }]],
          dependencies: i ? [`app.${names[0]}`] : [],
        },
      ],
    })),
  };
}

beforeAll(async () => {
  ({ mf, url } = await startServer());
  const api = async (method: string, path: string, key: string, body: unknown) => {
    const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    expect(r.ok, `${path} ${r.status}`).toBe(true);
    return (await r.json().catch(() => null)) as any;
  };
  await api("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" });
  for (const role of ["querier", "applier"]) keys[role] = (await api("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: role, role })).secret;
  keys.limited = (await api("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "limited", role: "querier", states: ["db"] })).secret;
  keys.agent = (await api("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "runner", role: "agent" })).secret;
  keys.ops = (await api("POST", "/api/v1/admin-keys", ROOT_KEY, { name: "ops" })).secret;
  await api("POST", "/acme/net", keys.applier!, stateFile(1, ["a"]));
  await api("POST", "/acme/net", keys.applier!, stateFile(2, ["a", "b"]));
  await api("POST", "/acme/db", keys.applier!, stateFile(1, ["c"]));
  await api("POST", "/acme/large", keys.applier!, stateFile(1, ["l1", "l2", "l3", "l4", "l5"], "x".repeat(30_000)));
  await api("POST", "/acme/huge", keys.applier!, stateFile(1, ["h1", "h2"], "x".repeat(150_000)));
  txId = (await api("POST", "/api/v1/states/acme/net/default/transactions", keys.applier!, {})).id;
});

afterAll(() => mf?.dispose());

describe("the protocol", () => {
  it("serves the 2026-07-28 revision without a handshake", async () => {
    const d = await modern("server/discover");
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { resultType: "complete", supportedVersions: [MODERN, "2025-11-25", "2025-06-18"], capabilities: { tools: {} }, ttlMs: expect.any(Number), cacheScope: "public" },
    });
    expect(d.json.result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "tofugraph" });
    const l = await modern("tools/list");
    expect(l.json.result).toMatchObject({ resultType: "complete", ttlMs: expect.any(Number), cacheScope: "public" });
    for (const t of l.json.result.tools) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true });
      expect(t.inputSchema, t.name).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("serves earlier clients that begin with initialize", async () => {
    const init = (v: string) => send({ jsonrpc: "2.0", id: "i", method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } } }, keys.querier!);
    const r = await init("2025-06-18");
    expect(r.json).toMatchObject({ id: "i", result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tofugraph" } } });
    expect(r.headers.get("mcp-session-id")).toBeNull();
    expect((await init("2024-11-05")).json.result.protocolVersion).toBe("2025-11-25");
    const old = { "mcp-protocol-version": "2025-06-18" };
    const note = await send({ jsonrpc: "2.0", method: "notifications/initialized" }, keys.querier!, old);
    expect([note.status, note.text]).toEqual([202, ""]);
    expect((await send({ jsonrpc: "2.0", id: 2, method: "ping" }, keys.querier!, old)).json).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    const list = await send({ jsonrpc: "2.0", id: 3, method: "tools/list" }, keys.querier!, old);
    expect(list.json.result.tools.length).toBeGreaterThan(5);
    expect(list.json.result).not.toHaveProperty("resultType");
    const called = await send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_states" } }, keys.querier!, old);
    expect(JSON.parse(called.json.result.content[0].text).states).toHaveLength(4);
    const unknown = await send({ jsonrpc: "2.0", id: 5, method: "resources/list" }, keys.querier!, old);
    expect([unknown.status, unknown.json.error.code]).toEqual([200, -32601]);
  });

  it("refuses requests that are malformed or disagree with their headers", async () => {
    const code = (r: { status: number; json: any }) => [r.status, r.json?.error?.code];
    const body = (extra: object = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META }, ...extra });
    const h = { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" };
    expect(code(await send("{", keys.querier!, h))).toEqual([400, -32700]);
    for (const bad of ["null", "[]", "1", '"x"', "{}", '{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":null,"method":"tools/list"}']) expect(code(await send(bad, keys.querier!, h)), bad).toEqual([400, -32600]);
    expect(code(await send(body({ params: [] }), keys.querier!, h))).toEqual([400, -32602]);
    expect(code(await send(body(), keys.querier!, { ...h, "mcp-method": "tools/call" }))).toEqual([400, -32020]);
    expect(code(await send(body(), keys.querier!, { "mcp-protocol-version": MODERN }))).toEqual([400, -32020]);
    expect(code(await send(body(), keys.querier!, { "mcp-method": "tools/list" }))).toEqual([400, -32020]);
    expect(code(await send(body(), keys.querier!, { ...h, "mcp-protocol-version": "2025-11-25" }))).toEqual([400, -32020]);
    expect(code(await send(body({ params: {} }), keys.querier!, h))).toEqual([400, -32602]);
    expect(code(await modern("tools/call", { name: "list_states" }, keys.querier!, { "mcp-name": "list_runs" }))).toEqual([400, -32020]);
    expect(code(await modern("tools/call", { name: "nope" }))).toEqual([400, -32602]);
    expect(code(await modern("tools/call", { name: "constructor" }))).toEqual([400, -32602]);
    expect(code(await modern("nope"))).toEqual([404, -32601]);
    const v = await send(body(), keys.querier!, { "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" });
    expect(code(v)).toEqual([400, -32020]);
    const future = await send({ ...body(), params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }, keys.querier!, { ...h, "mcp-protocol-version": "2099-01-01" });
    expect(future.json.error).toMatchObject({ code: -32022, data: { supported: [MODERN, "2025-11-25", "2025-06-18"], requested: "2099-01-01" } });
    // A name in the header may be base64 encoded.
    expect((await modern("tools/call", { name: "list_states" }, keys.querier!, { "mcp-name": `=?base64?${btoa("list_states")}?=` })).status).toBe(200);
    expect((await send("x".repeat(70_000), keys.querier!)).status).toBe(413);
  });

  it("takes only a tenant's keys, from no other site, and only POST", async () => {
    expect((await modern("tools/list", {}, "tgk_acme_" + "x".repeat(43))).status).toBe(401);
    expect((await modern("tools/list", {}, keys.agent!)).status).toBe(401);
    expect((await modern("tools/list", {}, ROOT_KEY)).status).toBe(403);
    expect((await modern("tools/list", {}, keys.ops!)).status).toBe(403);
    expect((await modern("tools/list", {}, keys.querier!, { origin: "https://evil.example" })).status).toBe(403);
    expect((await modern("tools/list", {}, keys.querier!, { origin: "null" })).status).toBe(403);
    expect((await modern("tools/list", {}, keys.querier!, { origin: url })).status).toBe(200);
    for (const m of ["GET", "DELETE", "PUT"]) {
      const r = await send(null, keys.querier!, {}, m);
      expect([r.status, r.headers.get("allow")], m).toEqual([405, "POST"]);
    }
  });
});

describe("the tools", () => {
  it("answer questions about states", async () => {
    expect((await tool("list_states")).json.states.map((s: { state: string }) => s.state)).toEqual(["db", "huge", "large", "net"]);
    expect((await tool("list_states", { state: "n*" })).json.states.map((s: { state: string }) => s.state)).toEqual(["net"]);
    expect((await tool("get_state", { state: "net" })).json).toMatchObject({ state: "net", workspace: "default", revision: 2 });
    expect((await tool("summarize_resources", { state: "net" })).json).toMatchObject({ instances: 2 });
    expect((await tool("blast_radius", { state: "net", address: "app.a" })).json.dependents).toEqual([{ address: "app.b", distance: 1 }]);
    expect((await tool("list_outputs", { state: "net" })).json.outputs).toEqual([{ name: "pw", sensitive: true, type: "string", value: "(sensitive)" }]);
    const revs = (await tool("list_revisions", { state: "net", limit: 1 })).json.revisions;
    expect(revs.map((r: { number: number }) => r.number)).toEqual([2]);
    expect(revs[0]).not.toHaveProperty("sha256");
    expect((await tool("diff_revisions", { state: "net" })).json).toEqual({ from: 1, to: 2, changes: [{ key: "app.b", action: "create" }] });
    expect((await tool("list_transactions", { state: "net", status: "open" })).json.transactions).toMatchObject([{ id: txId }]);
    expect((await tool("get_transaction", { state: "net", id: txId })).json).toMatchObject({ id: txId, status: "open" });
    expect((await tool("list_runs", { repo: "acme/x", pr: 1 })).json).toEqual({ runs: [] });
    expect(await tool("get_run", { id: "nope" })).toMatchObject({ error: true, text: "no such run" });
  });

  it("search with filters, and return attributes only when asked", async () => {
    const plain = (await tool("search_resources", { state: "net" })).json.resources;
    expect(plain.map((r: { address: string }) => r.address)).toEqual(["app.a", "app.b"]);
    expect(plain[0]).not.toHaveProperty("attrs");
    const full = (await tool("search_resources", { where: "attrs.size == 1", state: "net", attributes: true })).json.resources;
    expect(full).toMatchObject([{ address: "app.b", attrs: { size: 1, key: "(sensitive)" } }]);
    expect((await tool("search_resources", { address: "app.[bc]" })).json.resources).toEqual([]);
    expect((await tool("search_resources", { address: "*.b", type: "app", mode: "managed" })).json.resources).toHaveLength(1);
  });

  it("page through more than fits in one answer, and get past an instance that fits in none", async () => {
    const pages: string[][] = [];
    const seen: any[] = [];
    let cursor: string | undefined;
    do {
      const r: { text: string; json: any } = await tool("search_resources", { attributes: true, limit: 3, ...(cursor ? { cursor } : {}) });
      expect(r.text.length).toBeLessThanOrEqual(100_000);
      pages.push(r.json.resources.map((x: { name: string }) => x.name));
      seen.push(...r.json.resources);
      cursor = r.json.next;
      expect(pages.length).toBeLessThan(20);
    } while (cursor);
    expect(pages.flat()).toEqual(["c", "h1", "h2", "l1", "l2", "l3", "l4", "l5", "a", "b"]);
    expect(seen.find((x) => x.name === "h1")).toMatchObject({ attrs_left_out: expect.stringContaining("too many") });
    expect(seen.find((x) => x.name === "l5").attrs.pad).toHaveLength(30_000);
  });

  it("say what is wrong with their arguments", async () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["get_state", {}, /state is required/],
      ["get_state", { state: "gone" }, /no such state/],
      ["get_state", { state: 1 }, /state must be a string/],
      ["get_state", { state: "net", show_sensitive: true }, /no argument "show_sensitive"/],
      ["search_resources", { show_sensitive: "true" }, /no argument/],
      ["search_resources", { limit: 0 }, /at least 1/],
      ["search_resources", { limit: 1.5 }, /whole number/],
      ["search_resources", { mode: "x" }, /one of managed, data/],
      ["search_resources", { where: "(" }, /invalid filter/],
      ["search_resources", { constructor: "x" }, /no argument/],
      ["list_states", { state: "*".repeat(40) }, /state: /],
    ];
    for (const [name, args, why] of cases) {
      const r = await tool(name, args);
      expect(r.error, name).toBe(true);
      expect(r.text).toMatch(why);
    }
  });

  it("cannot be led to another endpoint by a name", async () => {
    for (const bad of ["..", ".", "../../tenants/acme/keys", "net/default/revisions/1?", "net%2F..", "net?show_sensitive=true", "a b", ""]) {
      for (const args of [{ state: bad }, { state: "net", workspace: bad }]) {
        const r = await tool("list_outputs", args, keys.applier!);
        expect(r.error, JSON.stringify(args)).toBe(true);
      }
      expect((await tool("get_run", { id: bad }, keys.applier!)).error, bad).toBe(true);
      expect((await tool("get_transaction", { state: "net", id: bad }, keys.applier!)).error, bad).toBe(true);
    }
    // A query parameter's value stays a value.
    expect((await tool("search_resources", { state: "net", type: "app&show_sensitive=true" }, keys.applier!)).json.resources).toEqual([]);
  });

  it("show a stronger key no more than a querier, and a limited key only its states", async () => {
    for (const [name, args] of [
      ["search_resources", { state: "net", attributes: true }],
      ["list_outputs", { state: "net" }],
      ["list_revisions", { state: "net" }],
      ["get_transaction", { state: "net", id: txId }],
    ] as [string, Record<string, unknown>][]) {
      const strong = await tool(name, args, keys.applier!);
      expect(strong.error).toBe(false);
      expect(strong.text).toBe((await tool(name, args)).text);
      expect(strong.text).not.toContain("leak-");
    }
    expect((await tool("list_states", {}, keys.limited!)).json.states.map((s: { state: string }) => s.state)).toEqual(["db"]);
    expect(await tool("get_state", { state: "net" }, keys.limited!)).toMatchObject({ error: true, text: expect.stringContaining("cannot access") });
    expect((await tool("search_resources", {}, keys.limited!)).json.resources.map((r: { state: string }) => r.state)).toEqual(["db"]);
  });
});
