// What a querier key can and cannot learn. The states below hold secrets in
// every way a state can, each with a value of its own, and every answer the
// key gets is searched for all of them.

import { createHash } from "node:crypto";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

interface Res {
  status: number;
  text: string;
  json: any;
}

let mf: Miniflare;
let url: string;
const keys: Record<string, string> = {};
let txId = "";
let refusedTx = "";
const hashes: string[] = [];

async function call(method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const r = await fetch(url + path, {
    method,
    headers: { authorization: `Bearer ${key}`, ...headers },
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

const attr = (...path: (string | number)[]) => path.map((v) => (typeof v === "number" ? { type: "index", value: { value: v, type: "number" } } : { type: "get_attr", value: v }));

const resource = (type: string, name: string, attributes: unknown, sensitive_attributes: unknown = [], mode = "managed") => ({
  mode,
  type,
  name,
  provider: 'provider["registry.opentofu.org/hashicorp/x"]',
  instances: [{ schema_version: 0, attributes, sensitive_attributes }],
});

function stateFile(serial: number, version: string) {
  return {
    version: 4,
    terraform_version: version,
    serial,
    lineage: "L",
    outputs: { pw: { value: "leak-output", type: "string", sensitive: true }, url: { value: "https://example.com", type: "string" } },
    resources: [
      resource("app", "marked", { user: "bob", key: "leak-marked", n: serial }, [attr("key")]),
      resource("app", "nested", { list: [{ v: "open" }, { v: "leak-nested" }] }, [attr("list", 1, "v")]),
      // A provider's own copies of a marked value, which nothing marks.
      resource("app", "copies", { input: "leak-\"copy", output: { again: "leak-\"copy" }, url: 'db://u:leak-"copy@host', json: '{"p":"leak-\\"copy"}', other: "x" }, [attr("input")]),
      // Hashes of a marked value, which would confirm a guess. The Worker's own MD5 and SHA are at work here.
      resource("app", "hashed", { content: "leak-hashed", id: hash("sha1", "leak-hashed"), etag: hash("md5", "leak-hashed"), sum: hash("sha256", "leak-hashed", "base64") }, [attr("content")]),
      // OpenTofu records nothing for a data source, and no tool marks another state's sensitive outputs.
      resource("aws_ssm_parameter", "p", { name: "/db", value: "leak-data" }, [], "data"),
      resource("terraform_remote_state", "r", { backend: "local", outputs: { value: { db: "leak-remote" }, type: ["object", { db: "string" }] } }, [], "data"),
      // Paths that lead nowhere: the state says that something here is sensitive, but not in a way that can be followed.
      resource("app", "astray", { a: { b: { c: "leak-astray" } }, open: "yes" }, [attr("a", "b", "gone", "deeper")]),
      resource("app", "root", { x: "leak-root" }, [[]]),
      resource("app", "garbled", { x: "leak-garbled" }, { not: "a list" }),
      // Carried over from an older version's state, with nothing recorded.
      resource("random_password", "old", { length: 12, result: "leak-type" }),
      resource("app", "names", { db_password: "leak-name", apiToken: "leak-camel", tags: { "client-secret": "leak-dash" }, credentials: [{ x: "leak-list" }], enabled_token: true, size: 3 }),
    ],
  };
}

const hash = (algorithm: string, of: string, encoding: "hex" | "base64" = "hex") => createHash(algorithm).update(of).digest(encoding);

const S = (state: string, rest = "") => `/api/v1/states/acme/${state}/default${rest}`;

function expectNoSecret(r: Res, what: string): void {
  expect(r.text, what).not.toContain("leak-");
  for (const h of hashes) expect(r.text, `${what}: a hash of a file that holds secrets`).not.toContain(h);
}

beforeAll(async () => {
  ({ mf, url } = await startServer());
  expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  for (const role of ["querier", "viewer", "planner", "applier"]) keys[role] = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: role, role })).json.secret;
  keys.limited = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "limited", role: "querier", states: ["old"] })).json.secret;
  for (const serial of [1, 2]) expect((await call("POST", "/acme/new", keys.applier!, stateFile(serial, "1.11.0"))).status).toBe(200);
  expect((await call("POST", "/acme/old", keys.applier!, stateFile(1, "1.7.5"))).status).toBe(200);
  txId = (await call("POST", S("new", "/transactions"), keys.planner!, { label: "a label" })).json.id;
  expect((await call("PUT", S("new", `/transactions/${txId}/plan`), keys.planner!, "leak-plan")).status).toBe(200);
  // A transaction with a refused state, and with one that is kept because it could not be saved; its log has that one's hash.
  refusedTx = (await call("POST", S("new", "/transactions"), keys.applier!, {})).json.id;
  expect((await call("POST", "/acme/new", `${keys.applier!}#${refusedTx}`, '{"version": leak-refused}')).status).toBe(400);
  expect((await call("PUT", S("new", `/transactions/${refusedTx}/unsaved-state`), keys.applier!, "leak-unsaved")).status).toBe(200);
  for (const r of (await call("GET", S("new", "/revisions"), keys.viewer!)).json.revisions) hashes.push(r.sha256);
  for (const s of ["leak-plan", "leak-unsaved"]) hashes.push(hash("sha256", s));
});

afterAll(() => mf?.dispose());

describe("a querier key", () => {
  it("answers every query without a secret", async () => {
    const paths = ["new", "old"].flatMap((s) =>
      ["", "/meta", "/revisions", "/outputs", "/resources", "/resources?show_sensitive=false&show_sensitive=true", "/summary", "/diff?from=0&to=1", "/blast-radius?address=app.marked", "/transactions"].map((p) => S(s, p)),
    );
    paths.push(S("new", `/transactions/${txId}`), S("new", `/transactions/${refusedTx}`), "/api/v1/whoami", "/api/v1/tenants");
    for (const p of ["states", "resources", "resources/summary", "runs"]) paths.push(`/api/v1/tenants/acme/${p}`);
    for (const p of paths) {
      const r = await call("GET", p, keys.querier!);
      expect(r.status, `${p}: ${r.text}`).toBe(200);
      expectNoSecret(r, p);
    }
    // The viewer's answers to the same questions do hold what the test looks for.
    expect(hashes).toHaveLength(4);
    expect((await call("GET", S("new", `/transactions/${refusedTx}`), keys.viewer!)).json.log.at(-1).message).toContain(hashes[3]);
    expect((await call("GET", S("new", "/resources"), keys.viewer!)).text).toContain("leak-type");
  });

  it("still sees what is not a secret", async () => {
    const r = await call("GET", S("new", "/resources"), keys.querier!);
    const attrs = Object.fromEntries(r.json.resources.map((x: { address: string; attrs: unknown }) => [x.address, x.attrs]));
    const hidden = "(sensitive)";
    expect(attrs).toEqual({
      "app.marked": { user: "bob", key: hidden, n: 2 },
      "app.nested": { list: [{ v: "open" }, { v: hidden }] },
      "app.copies": { input: hidden, output: { again: hidden }, url: hidden, json: hidden, other: "x" },
      "app.hashed": { content: hidden, id: hidden, etag: hidden, sum: hidden },
      "data.aws_ssm_parameter.p": hidden,
      "data.terraform_remote_state.r": hidden,
      "app.astray": { a: { b: hidden }, open: "yes" },
      "app.root": hidden,
      "app.garbled": hidden,
      "random_password.old": hidden,
      "app.names": { db_password: hidden, apiToken: hidden, tags: { "client-secret": hidden }, credentials: hidden, enabled_token: true, size: 3 },
    });
    expect((await call("GET", S("new", "/outputs"), keys.querier!)).json.outputs).toEqual([
      { name: "pw", sensitive: true, type: "string", value: hidden },
      { name: "url", sensitive: false, type: "string", value: "https://example.com" },
    ]);
    const tx = (await call("GET", S("new", `/transactions/${txId}`), keys.querier!)).json;
    expect(tx).toMatchObject({ id: txId, status: "open", label: "a label", applied: null });
    for (const k of ["log", "plan_sha256", "unsaved_sha256"]) expect(tx).not.toHaveProperty(k);
    expect((await call("GET", S("new", "/revisions"), keys.querier!)).json.revisions[0]).toMatchObject({ number: 2, serial: 2 });
  });

  it("sees no values in a state from a version that does not record what providers mark as sensitive", async () => {
    const r = await call("GET", S("old", "/resources"), keys.querier!);
    expect(r.json.resources).toHaveLength(11);
    for (const x of r.json.resources) expect(x.attrs).toBe("(sensitive)");
    for (const o of (await call("GET", S("old", "/outputs"), keys.querier!)).json.outputs) expect(o.value).toBe("(sensitive)");
  });

  it("cannot find a secret by filtering on it", async () => {
    const find = async (where: string, key = keys.querier!) => {
      const r = await call("GET", `/api/v1/tenants/acme/resources?where=${encodeURIComponent(where)}`, key);
      expect(r.status, r.text).toBe(200);
      return r.json.resources.map((x: { state: string; address: string }) => `${x.state}/${x.address}`);
    };
    expect(await find('attrs.user == "bob"')).toEqual(["new/app.marked"]);
    for (const w of ['attrs.key.startsWith("leak")', 'attrs.result == "leak-type"', 'attrs.db_password == "leak-name"', 'attrs.value.startsWith("leak")', 'attrs.outputs.value.db == "leak-remote"', `attrs.id == "${hash("sha1", "leak-hashed")}"`, "size(attrs.x) == 9", 'attrs.list[1].v != "(sensitive)"']) {
      expect(await find(w), w).toEqual([]);
    }
    expect(await find('attrs.result == "leak-type"', keys.viewer!)).toEqual(["new/random_password.old", "old/random_password.old"]);
  });

  it("is refused the state itself, and everything that writes", async () => {
    const before = await call("GET", S("new"), keys.viewer!);
    const requests: [string, string, unknown?][] = [
      ["GET", "/acme/new"],
      ["HEAD", "/acme/new"],
      ["GET", "/acme/new/default"],
      ["GET", "/acme/new/lock"],
      ["LOCK", "/acme/new/lock", { ID: "x" }],
      ["UNLOCK", "/acme/new/lock", { ID: "x" }],
      ["POST", "/acme/new", stateFile(3, "1.11.0")],
      ["DELETE", "/acme/new"],
      ["GET", S("new", "/revisions/1")],
      ["GET", S("new", "/outputs?show_sensitive=true")],
      ["GET", S("new", "/resources?show_sensitive=true")],
      ["GET", S("new", "/resources?show_sensitive=true&show_sensitive=false")],
      ["GET", "/api/v1/tenants/acme/resources?show_sensitive=true"],
      ["GET", S("new", "/retention")],
      ["PUT", S("new", "/retention"), {}],
      ["POST", S("new", "/prune"), {}],
      ["POST", S("new", "/transactions"), {}],
      ...["plan", "state", "unsaved-state", "recovery-key"].map((p): [string, string] => ["GET", S("new", `/transactions/${refusedTx}/${p}`)]),
      ["GET", S("new", `/transactions/${txId}/plan`)],
      ["PUT", S("new", `/transactions/${txId}/intent`), { addresses: [] }],
      ["POST", S("new", `/transactions/${txId}/abort`), {}],
      ["POST", S("new", `/transactions/${txId}/commit`), {}],
      ...["keys", "audit", "agents", "orchestration", "retention", "passkeys", "github"].map((p): [string, string] => ["GET", `/api/v1/tenants/acme/${p}`]),
      ["POST", "/api/v1/tenants/acme/keys", { name: "x", role: "viewer" }],
      ["GET", "/api/v1/admin-keys"],
    ];
    for (const [method, path, body] of requests) {
      const r = await call(method, path, keys.querier!, body);
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(403);
      expectNoSecret(r, path);
    }
    // Naming a transaction in the password opens no other way.
    for (const id of [txId, refusedTx]) expect((await call("GET", "/acme/new", `${keys.querier!}#${id}`)).status).toBe(403);
    // Nor do the headers the Worker itself sends to a state.
    const forged = await call("GET", S("new", "/resources"), keys.querier!, undefined, { "x-tg-role": "admin", "x-tg-principal": "root" });
    expectNoSecret(forged, "forged headers");
    expect((await call("GET", S("new"), keys.viewer!)).json).toEqual(before.json);
  });

  it("limited to some states sees only those", async () => {
    expect((await call("GET", "/api/v1/tenants/acme/states", keys.limited!)).json.states.map((s: { state: string }) => s.state)).toEqual(["old"]);
    expect((await call("GET", S("new", "/resources"), keys.limited!)).status).toBe(403);
    const all = (await call("GET", "/api/v1/tenants/acme/resources", keys.limited!)).json.resources;
    expect(new Set(all.map((x: { state: string }) => x.state))).toEqual(new Set(["old"]));
  });

  it("changes nothing for the other roles", async () => {
    const viewer = (await call("GET", S("old", "/resources"), keys.viewer!)).json.resources;
    expect(viewer.find((x: { address: string }) => x.address === "app.marked").attrs).toEqual({ user: "bob", key: "(sensitive)", n: 1 });
    expect((await call("GET", "/acme/new", keys.viewer!)).text).toContain("leak-marked");
    expect((await call("GET", S("new", "/resources?show_sensitive=true"), keys.viewer!)).status).toBe(403);
    expect((await call("GET", S("new", "/resources?show_sensitive=true"), keys.applier!)).text).toContain("leak-marked");
    expect((await call("GET", S("new", "/revisions"), keys.viewer!)).json.revisions[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
