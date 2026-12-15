// Edge cases of the server: short tenant names, tenants created twice at once,
// keys that name tenants that do not exist, diffs of pruned revisions, the
// tenant summary, instances too large for a row, and encryption at rest.

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "../src/cli/client";
import { Runner } from "../src/cli/run";
import { BIN } from "./harness";
import { ROOT_KEY, startServer } from "./server";

interface Res {
  status: number;
  json: any;
  text: string;
}

function client(url: () => string) {
  return async (method: string, path: string, key = ROOT_KEY, body?: unknown): Promise<Res> => {
    const r = await fetch(url() + path, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: r.status, json, text };
  };
}

function stateFile(serial: number, values: Record<string, string>, outputs: Record<string, unknown> = {}) {
  return {
    version: 4,
    terraform_version: "1.13.11",
    serial,
    lineage: "L",
    outputs,
    resources: Object.entries(values).map(([name, v]) => ({
      mode: "managed",
      type: "terraform_data",
      name,
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { input: v } }],
    })),
  };
}

describe("server edge cases", () => {
  let mf: Miniflare;
  let url = "";
  let persist = "";
  const call = client(() => url);

  beforeAll(async () => {
    persist = mkdtempSync(join(tmpdir(), "tofugraph-persist-"));
    ({ mf, url } = await startServer({}, 0, persist));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  });

  afterAll(async () => {
    await mf?.dispose();
    rmSync(persist, { recursive: true, force: true });
  });

  it("authenticates the keys of a tenant with a one-letter name", async () => {
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "a" })).status).toBe(201);
    const key = (await call("POST", "/api/v1/tenants/a/keys", ROOT_KEY, { name: "k", role: "viewer" })).json.secret as string;
    const me = await call("GET", "/api/v1/whoami", key);
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ tenant: "a", role: "viewer" });
  });

  it("clears a tenant's retention policy", async () => {
    expect((await call("PUT", "/api/v1/tenants/a/retention", ROOT_KEY, { keep_versions: 5 })).json.policy).toEqual({ keep_versions: 5 });
    const cleared = await call("PUT", "/api/v1/tenants/a/retention", ROOT_KEY, "null");
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.json.policy).toEqual({});
  });

  it("creates a tenant once when it is created several times at once", async () => {
    const rs = await Promise.all(Array.from({ length: 4 }, () => call("POST", "/api/v1/tenants", ROOT_KEY, { name: "dup" })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
  });

  it("creates no storage for a key that names a tenant that does not exist", async () => {
    const ns = await mf.getDurableObjectNamespace("TENANT");
    const id = ns.idFromName("ghost").toString();
    for (const prefix of ["tgk", "tgr"]) {
      const r = await fetch(`${url}/api/v1/whoami`, { headers: { authorization: `Bearer ${prefix}_ghost_${"x".repeat(43)}` } });
      expect(r.status).toBe(401);
    }
    // An agent connecting with such a key is refused too.
    expect((await fetch(`${url}/api/v1/agent/runs`, { headers: { authorization: `Bearer tgk_ghost_${"x".repeat(43)}` } })).status).toBe(401);
    const dir = readdirSync(join(persist, "do")).find((d) => d.endsWith("TenantDO"))!;
    const written = readdirSync(join(persist, "do", dir))
      .filter((f) => f.startsWith(id) && f.endsWith("-wal"))
      .reduce((n, f) => n + statSync(join(persist, "do", dir, f)).size, 0);
    expect(written).toBe(0);
  });

  it("answers 404 for a diff of a pruned or missing revision", async () => {
    for (let i = 1; i <= 3; i++) expect((await call("POST", "/acme/diffs", ROOT_KEY, stateFile(i, { a: `v${i}` }))).status).toBe(200);
    const pruned = await call("POST", "/api/v1/states/acme/diffs/default/prune", ROOT_KEY, { keep_versions: 1 });
    expect(pruned.json.deleted).toEqual([1, 2]);
    const d = await call("GET", "/api/v1/states/acme/diffs/default/diff?from=1&to=3");
    expect(d.status).toBe(404);
    expect(d.json.error).toBe("revision 1 was pruned");
    expect((await call("GET", "/api/v1/states/acme/diffs/default/diff?from=3&to=9")).json.error).toBe("revision 9 does not exist");
    expect((await call("GET", "/api/v1/states/acme/diffs/default/diff?from=0&to=3")).status).toBe(200);
  });

  it("adds up the tenant's instances from its catalog", async () => {
    expect((await call("POST", "/acme/sum-one", ROOT_KEY, stateFile(1, { a: "1", b: "2" }))).status).toBe(200);
    expect((await call("POST", "/acme/sum-two/ws", ROOT_KEY, stateFile(1, { c: "3" }))).status).toBe(200);
    const want = { "sum-one/default": 2, "sum-two/ws": 1 };
    const sum = async () => (await call("GET", "/api/v1/tenants/acme/resources/summary?state=sum-*")).json;
    // The catalog is updated in the background.
    for (let i = 0; i < 50 && JSON.stringify((await sum()).by_state) !== JSON.stringify(want); i++) await new Promise((r) => setTimeout(r, 100));
    const s = await sum();
    expect(s.by_state).toEqual(want);
    expect(s).toMatchObject({ instances: 3, by_type: { terraform_data: 3 } });
    expect(s.incomplete).toBeUndefined();
    expect((await call("DELETE", "/acme/sum-two/ws")).status).toBe(200);
    for (let i = 0; i < 50 && (await sum()).instances !== 2; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await sum()).by_state).toEqual({ "sum-one/default": 2 });
  });
});

describe("rows", () => {
  let mf: Miniflare;
  let url = "";
  const call = client(() => url);

  beforeAll(async () => {
    ({ mf, url } = await startServer({ TOFUGRAPH_MAX_STATE_BYTES: String(12 * 1024 * 1024) }));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  });

  afterAll(() => mf?.dispose());

  it("refuses an instance or output too large for a row, naming it", async () => {
    const big = "x".repeat(9 * 1024 * 1024);
    const r = await call("POST", "/acme/rows", ROOT_KEY, stateFile(1, { small: "s", huge: big }));
    expect(r.status, r.text).toBe(413);
    expect(r.json.address).toBe("terraform_data.huge");
    const o = await call("POST", "/acme/rows", ROOT_KEY, stateFile(1, { small: "s" }, { blob: { value: big, type: "string" } }));
    expect(o.status, o.text).toBe(413);
    expect(o.json.output).toBe("blob");
    expect((await call("POST", "/acme/rows", ROOT_KEY, stateFile(1, { small: "s" }))).status).toBe(200);
  });
});

describe("encryption at rest", () => {
  let mf: Miniflare;
  let url = "";
  const call = client(() => url);
  const key = Buffer.alloc(32, 7).toString("base64");

  beforeAll(async () => {
    ({ mf, url } = await startServer({ TOFUGRAPH_ENCRYPTION_KEY: key }));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  });

  afterAll(() => mf?.dispose());

  it("reads back states, revisions, outputs and plans", async () => {
    const s1 = stateFile(1, { a: "secret-1" }, { pw: { value: "hunter2", type: "string", sensitive: true } });
    expect((await call("POST", "/acme/enc", ROOT_KEY, s1)).status).toBe(200);
    expect((await call("POST", "/acme/enc", ROOT_KEY, stateFile(2, { a: "secret-2" }, s1.outputs))).status).toBe(200);
    const head = await call("GET", "/acme/enc");
    expect(head.json.resources[0].instances[0].attributes.input).toBe("secret-2");
    expect((await call("GET", "/api/v1/states/acme/enc/default/revisions/1")).json.resources[0].instances[0].attributes.input).toBe("secret-1");
    expect((await call("GET", "/api/v1/states/acme/enc/default/outputs?show_sensitive=true")).text).toContain("hunter2");
    const found = await call("GET", "/api/v1/states/acme/enc/default/resources?show_sensitive=true");
    expect(found.text).toContain("secret-2");
    expect((await call("GET", "/api/v1/states/acme/enc/default/diff")).json.changes.length).toBe(1);
    // A transaction's state and plan.
    const t = (await call("POST", "/api/v1/states/acme/enc/default/transactions", ROOT_KEY, {})).json as { id: string };
    const plan = new Uint8Array(1.5 * 1024 * 1024);
    crypto.getRandomValues(plan.subarray(0, 65536));
    const put = await fetch(`${url}/api/v1/states/acme/enc/default/transactions/${t.id}/plan`, { method: "PUT", headers: { authorization: `Bearer ${ROOT_KEY}` }, body: plan });
    expect(put.status).toBe(200);
    const got = new Uint8Array(await (await fetch(`${url}/api/v1/states/acme/enc/default/transactions/${t.id}/plan`, { headers: { authorization: `Bearer ${ROOT_KEY}` } })).arrayBuffer());
    expect(createHash("sha256").update(got).digest("hex")).toBe(createHash("sha256").update(plan).digest("hex"));
    const txState = stateFile(3, { a: "secret-3" }, s1.outputs);
    const w = await fetch(`${url}/acme/enc`, { method: "POST", headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${t.id}`)}` }, body: JSON.stringify(txState) });
    expect(w.status).toBe(200);
    expect((await call("POST", `/api/v1/states/acme/enc/default/transactions/${t.id}/commit`)).status).toBe(200);
    expect((await call("GET", "/acme/enc")).json.resources[0].instances[0].attributes.input).toBe("secret-3");
  });
});

describe("pull request runs", () => {
  let mf: Miniflare;
  let url = "";
  const call = client(() => url);

  beforeAll(async () => {
    ({ mf, url } = await startServer());
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  });

  afterAll(() => mf?.dispose());

  it("point init at the run's state, whatever the project's backend block says", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-pin-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      process.chdir(dir);
      delete process.env.TF_HTTP_ADDRESS;
      process.env.CHECKPOINT_DISABLE = "1";
      const state = { tenant: "acme", state: "pinned", workspace: "default" };
      const runner = new Runner({ client: new Client(url, ROOT_KEY), state }, BIN!, () => undefined);
      const tx = (await call("POST", "/api/v1/states/acme/pinned/default/transactions", ROOT_KEY, {})).json.id as string;
      writeFileSync(
        "main.tf",
        `terraform {\n  backend "http" {\n    address = "http://127.0.0.1:1/elsewhere"\n    lock_address = "http://127.0.0.1:1/elsewhere"\n  }\n}\n`,
      );
      await runner.init(tx, () => undefined, true);
      const recorded = JSON.parse(readFileSync(".terraform/terraform.tfstate", "utf8")).backend.config;
      expect(recorded.address).toBe(`${url}/acme/pinned/default`);
      expect(recorded.lock_address).toBe(`${url}/acme/pinned/default/lock`);
      writeFileSync("main.tf", `terraform {\n  backend "local" {}\n}\n`);
      await expect(runner.init(tx, () => undefined, true)).rejects.toThrow();
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
