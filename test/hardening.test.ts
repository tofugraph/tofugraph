// Edge cases of the server: short tenant names, tenants created twice at once,
// keys that name tenants that do not exist, diffs of pruned revisions, the
// tenant summary, instances too large for a row, and encryption at rest.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "../src/cli/client";
import { checkPlanBackend } from "../src/cli/planfile";
import { Runner } from "../src/cli/run";
import { BIN, CLI, ok, run, until } from "./harness";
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

/** A request body that sends first now, and the rest once end is called. */
function held(first: string): { body: ReadableStream<Uint8Array>; end: (rest?: string) => void; fail: () => void } {
  const enc = new TextEncoder();
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
      c.enqueue(enc.encode(first));
    },
  });
  return {
    body,
    end: (rest = "") => {
      if (rest) ctl.enqueue(enc.encode(rest));
      ctl.close();
    },
    fail: () => ctl.error(new Error("the connection was lost")),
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

  it("masks sensitive paths that name inherited keys without touching what other requests share", async () => {
    const step = (value: unknown) => JSON.stringify({ type: "get_attr", value });
    const paths = [
      `[${step("__proto__")}, ${step("toString")}]`,
      `[${step("constructor")}, ${step("prototype")}, ${step("hasOwnProperty")}]`,
      `[${step("a")}, ${step("valueOf")}]`,
      `[null, ${step("a")}]`,
      `[${step("__proto__")}, ${step("secret")}]`,
    ];
    // Written as text: "__proto__" in an object literal would set the prototype instead of making a key.
    const state = `{"version": 4, "terraform_version": "1.13.11", "serial": 1, "lineage": "proto", "outputs": {},
      "resources": [{"mode": "managed", "type": "terraform_data", "name": "p", "provider": "provider[\\"terraform.io/builtin/terraform\\"]",
        "instances": [{"schema_version": 0, "attributes": {"a": {"b": 1}, "__proto__": {"secret": "hunter2"}}, "sensitive_attributes": [${paths.join(", ")}]}]}]}`;
    const put = await call("POST", "/acme/proto", ROOT_KEY, state);
    expect(put.status, put.text).toBe(200);
    const viewer = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "proto-viewer", role: "viewer" })).json.secret as string;
    for (let i = 0; i < 2; i++) {
      for (const path of ["/api/v1/states/acme/proto/default/resources", "/api/v1/tenants/acme/resources?where=" + encodeURIComponent('type == "terraform_data"')]) {
        const r = await call("GET", path, viewer);
        expect(r.status, r.text).toBe(200);
        const item = (r.json.resources as { address: string; attrs: string }[]).find((x) => x.address === "terraform_data.p")!;
        expect(r.text).not.toContain("hunter2");
        expect(JSON.stringify(item)).toContain('"__proto__":{"secret":"(sensitive)"}');
        expect(item).toBeDefined();
      }
    }
    // The isolate that masked them still serves everything else as before.
    const me = await call("GET", "/api/v1/whoami", viewer);
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ tenant: "acme", role: "viewer" });
    expect((await call("GET", "/api/v1/tenants/acme/resources/summary", viewer)).status).toBe(200);
  });

  it("clears a tenant's retention policy", async () => {
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "kept" })).status).toBe(201);
    expect((await call("PUT", "/api/v1/tenants/kept/retention", ROOT_KEY, { keep_versions: 5 })).json.policy).toEqual({ keep_versions: 5 });
    const cleared = await call("PUT", "/api/v1/tenants/kept/retention", ROOT_KEY, "null");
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

  it("orders catalog updates by the state object's counter, which a delete raises too", async () => {
    const ns = await mf.getDurableObjectNamespace("TENANT");
    const t = ns.get(ns.idFromName("acme")) as unknown as { stateChanged(s: Record<string, unknown>): Promise<void> };
    const summary = (n: number) => ({ instances: n, by_type: { terraform_data: n }, by_module: { "": n }, by_provider: { p: n } });
    const base = { state: "order", workspace: "default", revision: 3, serial: 3, resources: 1, instances: 1, terraform_version: "1.13.11", updated_at: 1000 };
    const listed = async () => ((await call("GET", "/api/v1/tenants/acme/states")).json.states as { state: string }[]).some((s) => s.state === "order");
    // A delete keeps the revision number, and here even the time: only the counter tells that the live update is older.
    await t.stateChanged({ ...base, deleted: true, instances: 0, summary: summary(0), seq: 5 });
    await t.stateChanged({ ...base, deleted: false, summary: summary(1), seq: 4 });
    expect(await listed()).toBe(false);
    await t.stateChanged({ ...base, revision: 4, deleted: false, summary: summary(1), seq: 6 });
    expect(await listed()).toBe(true);
    // Updates from a state object of an earlier version carry no counter. On a tie in revision and time, a
    // deletion wins, and so does a row with a counter.
    const tie = { ...base, state: "tie" };
    const tieListed = async () => ((await call("GET", "/api/v1/tenants/acme/states")).json.states as { state: string }[]).some((s) => s.state === "tie");
    await t.stateChanged({ ...tie, deleted: true, instances: 0, summary: summary(0), seq: 2 });
    await t.stateChanged({ ...tie, deleted: false, summary: summary(1) });
    expect(await tieListed()).toBe(false);
    const tie2 = { ...base, state: "tie2" };
    const tie2Instances = async () =>
      ((await call("GET", "/api/v1/tenants/acme/states")).json.states as { state: string; instances: number }[]).find((s) => s.state === "tie2")?.instances;
    await t.stateChanged({ ...tie2, deleted: false, instances: 2, summary: summary(2), seq: 3 });
    await t.stateChanged({ ...tie2, deleted: false, instances: 1, summary: summary(1) });
    expect(await tie2Instances()).toBe(2);
    // The same, arriving the other way round.
    const tie3 = { ...base, state: "tie3" };
    const tie3Listed = async () => ((await call("GET", "/api/v1/tenants/acme/states")).json.states as { state: string }[]).some((s) => s.state === "tie3");
    await t.stateChanged({ ...tie3, deleted: false, summary: summary(1), seq: 2 });
    await t.stateChanged({ ...tie3, deleted: true, instances: 0, summary: summary(0) });
    expect(await tie3Listed()).toBe(false);
    const tie4 = { ...base, state: "tie4" };
    const tie4Instances = async () =>
      ((await call("GET", "/api/v1/tenants/acme/states")).json.states as { state: string; instances: number }[]).find((s) => s.state === "tie4")?.instances;
    await t.stateChanged({ ...tie4, deleted: false, instances: 1, summary: summary(1) });
    await t.stateChanged({ ...tie4, deleted: false, instances: 2, summary: summary(2), seq: 3 });
    expect(await tie4Instances()).toBe(2);
  });

  it("answers a large tenant's summary in pages that add up", { timeout: 60_000 }, async () => {
    const ns = await mf.getDurableObjectNamespace("TENANT");
    const t = ns.get(ns.idFromName("acme")) as unknown as { stateChanged(s: Record<string, unknown>): Promise<void> };
    // Three states whose summaries name so many modules that two of them fill a page.
    for (let i = 0; i < 3; i++) {
      const by_module = Object.fromEntries(Array.from({ length: 20_000 }, (_, j) => [`module.m${i}_${String(j).padStart(6, "0")}${"x".repeat(40)}`, 1]));
      await t.stateChanged({
        state: `page-${i}`, workspace: "default", revision: 1, serial: 1, resources: 1, instances: 20_000, deleted: false, terraform_version: "1.13.11", updated_at: 1000, seq: 1,
        summary: { instances: 20_000, by_type: { terraform_data: 20_000 }, by_module, by_provider: { p: 20_000 } },
      });
    }
    const first = (await call("GET", "/api/v1/tenants/acme/resources/summary?state=page-*")).json;
    expect(first.next).toBe("page-1/default");
    expect(first.instances).toBe(40_000);
    const second = (await call("GET", `/api/v1/tenants/acme/resources/summary?state=page-*&after=${encodeURIComponent(first.next)}`)).json;
    expect(second.next).toBeUndefined();
    expect(second.by_state).toEqual({ "page-2/default": 20_000 });
    expect((await call("GET", "/api/v1/tenants/acme/resources/summary?after=nope")).status).toBe(400);
    const cli = await run(process.execPath, [CLI, "resources", "summary", "--tenant", "acme", "--states", "page-*", "--json"], tmpdir(), { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY });
    expect(cli.code, cli.stderr).toBe(0);
    const all = JSON.parse(cli.stdout);
    expect(all.instances).toBe(60_000);
    expect(all.by_type).toEqual({ terraform_data: 60_000 });
    expect(Object.keys(all.by_state)).toEqual(["page-0/default", "page-1/default", "page-2/default"]);
    expect(Object.keys(all.by_module)).toHaveLength(60_000);
    expect(all.next).toBeUndefined();
  });

  it("names the states it could not count, up to a limit", { timeout: 60_000 }, async () => {
    const ns = await mf.getDurableObjectNamespace("TENANT");
    const t = ns.get(ns.idFromName("acme")) as unknown as { stateChanged(s: Record<string, unknown>): Promise<void> };
    // States the catalog holds no summary for, as before summaries were kept: 30 are asked directly, 100 are named.
    for (let i = 0; i < 140; i++) {
      await t.stateChanged({ state: `many-${String(i).padStart(3, "0")}`, workspace: "default", revision: 1, serial: 1, resources: 0, instances: 0, deleted: false, terraform_version: "1.13.11", updated_at: 1000 });
    }
    const s = (await call("GET", "/api/v1/tenants/acme/resources/summary?state=many-*")).json;
    expect(Object.keys(s.by_state)).toHaveLength(30);
    expect(s.incomplete).toHaveLength(100);
    expect(s.incomplete_more).toBe(10);
    const cli = await run(process.execPath, [CLI, "resources", "summary", "--tenant", "acme", "--states", "many-*"], tmpdir(), { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY });
    expect(cli.code, cli.stderr).toBe(0);
    expect(cli.stderr).toContain("tofugraph: 110 states are not counted in these numbers:");
    expect(cli.stderr).toContain("  and 10 more");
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
    // Every field of the row counts, in UTF-8 bytes: here the attributes and the dependencies each fit, but not together.
    const deps = stateFile(1, { small: "s", wide: "x".repeat(4 * 1024 * 1024) });
    (deps.resources[1]!.instances[0] as Record<string, unknown>).dependencies = ["€".repeat(1_500_000)];
    const d = await call("POST", "/acme/rows", ROOT_KEY, deps);
    expect(d.status, d.text).toBe(413);
    expect(d.json.address).toBe("terraform_data.wide");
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

describe.skipIf(!BIN)("pull request runs", () => {
  let mf: Miniflare;
  let url = "";
  const call = client(() => url);

  beforeAll(async () => {
    ({ mf, url } = await startServer());
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  });

  afterAll(() => mf?.dispose());

  it("point init at the run's state, whatever the project's backend block or the environment says", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-pin-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      process.chdir(dir);
      process.env.CHECKPOINT_DISABLE = "1";
      // Inherited settings that name another server are overridden, not trusted.
      process.env.TF_HTTP_ADDRESS = "http://127.0.0.1:1/env";
      process.env.TF_HTTP_LOCK_ADDRESS = "http://127.0.0.1:1/env-lock";
      process.env.TF_HTTP_UNLOCK_ADDRESS = "http://127.0.0.1:1/env-unlock";
      const state = { tenant: "acme", state: "pinned", workspace: "default" };
      const runner = new Runner({ client: new Client(url, ROOT_KEY), state }, BIN!, () => undefined, true);
      const tx = (await call("POST", "/api/v1/states/acme/pinned/default/transactions", ROOT_KEY, {})).json.id as string;
      const runEnv = runner.env(tx);
      expect([runEnv.TF_HTTP_ADDRESS, runEnv.TF_HTTP_LOCK_ADDRESS, runEnv.TF_HTTP_UNLOCK_ADDRESS]).toEqual([
        `${url}/acme/pinned/default`,
        `${url}/acme/pinned/default/lock`,
        `${url}/acme/pinned/default/lock`,
      ]);
      // An unpinned runner, as on a laptop, keeps the addresses the user set.
      expect(new Runner({ client: new Client(url, ROOT_KEY), state }, BIN!, () => undefined).env(tx).TF_HTTP_ADDRESS).toBe("http://127.0.0.1:1/env");
      writeFileSync(
        "main.tf",
        `terraform {\n  backend "http" {\n    address = "http://127.0.0.1:1/elsewhere"\n    lock_address = "http://127.0.0.1:1/elsewhere"\n    unlock_address = "http://127.0.0.1:1/elsewhere"\n  }\n}\n`,
      );
      await runner.init(tx, () => undefined);
      const recorded = JSON.parse(readFileSync(".terraform/terraform.tfstate", "utf8")).backend.config;
      expect(recorded.address).toBe(`${url}/acme/pinned/default`);
      expect(recorded.lock_address).toBe(`${url}/acme/pinned/default/lock`);
      expect(recorded.unlock_address).toBe(`${url}/acme/pinned/default/lock`);
      writeFileSync("main.tf", `terraform {\n  backend "local" {}\n}\n`);
      await expect(runner.init(tx, () => undefined)).rejects.toThrow();
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to apply a saved plan whose backend is another state", { timeout: 90_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tofugraph-planbe-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    const main = `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "a" {\n  input = "x"\n}\n`;
    try {
      process.env.CHECKPOINT_DISABLE = "1";
      delete process.env.TF_HTTP_ADDRESS;
      const plan = async (name: string) => {
        const dir = join(root, name);
        mkdirSync(dir);
        writeFileSync(join(dir, "main.tf"), main);
        process.chdir(dir);
        const state = { tenant: "acme", state: name, workspace: "default" };
        const runner = new Runner({ client: new Client(url, ROOT_KEY), state }, BIN!, () => undefined, true);
        const tx = (await call("POST", `/api/v1/states/acme/${name}/default/transactions`, ROOT_KEY, {})).json.id as string;
        await runner.init(tx, () => undefined);
        await runner.plan(join(dir, "p.tfplan"), [], tx, () => undefined);
        return { dir, runner, tx, file: join(dir, "p.tfplan") };
      };
      const mine = await plan("mine");
      const theirs = await plan("theirs");
      // The run's own plan names its own state.
      expect(() => checkPlanBackend(readFileSync(mine.file), mine.runner.addresses())).not.toThrow();
      // A plan made for another state is refused before anything is marked as applying.
      process.chdir(mine.dir);
      await expect(mine.runner.apply(theirs.file, mine.tx, [], () => undefined)).rejects.toThrow(
        new RegExp(`its address is ${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/acme/theirs/default, not .*/acme/mine/default.*nothing was applied`),
      );
      expect((await call("GET", `/api/v1/states/acme/mine/default/transactions/${mine.tx}`)).json.status).toBe("open");
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies a plan only in the transaction it was planned in, also when the plan names no backend address", { timeout: 90_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tofugraph-planbind-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      process.env.CHECKPOINT_DISABLE = "1";
      delete process.env.TF_HTTP_ADDRESS;
      // Unpinned, as on a laptop: the addresses come from the environment, so the plan files name none.
      const plan = async (name: string, input: string) => {
        const dir = join(root, name);
        mkdirSync(dir);
        writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "a" {\n  input = "${input}"\n}\n`);
        process.chdir(dir);
        const runner = new Runner({ client: new Client(url, ROOT_KEY), state: { tenant: "acme", state: name, workspace: "default" } }, BIN!, () => undefined);
        const tx = (await call("POST", `/api/v1/states/acme/${name}/default/transactions`, ROOT_KEY, {})).json.id as string;
        await runner.init(tx, () => undefined);
        await runner.plan(join(dir, "p.tfplan"), [], tx, () => undefined);
        return { dir, runner, tx, file: join(dir, "p.tfplan") };
      };
      const mine = await plan("bound-mine", "mine");
      const theirs = await plan("bound-theirs", "theirs");
      expect(() => checkPlanBackend(readFileSync(theirs.file), mine.runner.acceptedAddresses(), mine.runner.addresses())).not.toThrow();
      // The other state's plan, named by a stale or swapped sidecar, is refused before anything is marked as applying.
      process.chdir(mine.dir);
      await expect(mine.runner.apply(theirs.file, mine.tx, [], () => undefined)).rejects.toThrow(
        new RegExp(`is not the plan transaction ${mine.tx} was planned with`),
      );
      expect((await call("GET", `/api/v1/states/acme/bound-mine/default/transactions/${mine.tx}`)).json).toMatchObject({ status: "open", applied: null });
      // Its own plan applies.
      await mine.runner.apply(mine.file, mine.tx, [], () => undefined);
      expect((await call("GET", "/acme/bound-mine")).json.resources[0].instances[0].attributes.input).toEqual({ type: "string", value: "mine" });
      expect((await call("POST", `/api/v1/states/acme/bound-theirs/default/transactions/${theirs.tx}/abort`, ROOT_KEY, {})).status).toBe(200);
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies the plan it checked, even when the file is replaced before the apply starts", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-swap-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      process.env.CHECKPOINT_DISABLE = "1";
      delete process.env.TF_HTTP_ADDRESS;
      delete process.env.TF_HTTP_LOCK_ADDRESS;
      delete process.env.TF_HTTP_UNLOCK_ADDRESS;
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "a" {\n  input = "checked"\n}\n`);
      process.chdir(dir);
      const runner = new Runner({ client: new Client(url, ROOT_KEY), state: { tenant: "acme", state: "swapped", workspace: "default" } }, BIN!, () => undefined);
      const tx = (await call("POST", "/api/v1/states/acme/swapped/default/transactions", ROOT_KEY, {})).json.id as string;
      await runner.init(tx, () => undefined);
      const file = join(dir, "p.tfplan");
      await runner.plan(file, [], tx, () => undefined);
      // Once checked, the file is replaced, as another plan into the same path would.
      await runner.apply(file, tx, [], () => undefined, () => writeFileSync(file, "not the plan that was checked"));
      expect((await call("GET", `/api/v1/states/acme/swapped/default/transactions/${tx}`)).json.status).toBe("committed");
      expect((await call("GET", "/acme/swapped")).json.resources[0].instances[0].attributes.input).toEqual({ type: "string", value: "checked" });
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends the transaction of a one-shot apply that the server refuses to start", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-refused-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    const answer = new PassThrough();
    try {
      process.env.CHECKPOINT_DISABLE = "1";
      delete process.env.TF_HTTP_ADDRESS;
      delete process.env.TF_HTTP_LOCK_ADDRESS;
      delete process.env.TF_HTTP_UNLOCK_ADDRESS;
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "a" {\n  input = "x"\n}\n`);
      process.chdir(dir);
      let tx = "";
      const runner = new Runner({ client: new Client(url, ROOT_KEY), state: { tenant: "acme", state: "refused", workspace: "default" } }, BIN!, (line) => {
        tx ||= /transaction (\S+) reserves/.exec(line)?.[1] ?? "";
      });
      const first = (await call("POST", "/api/v1/states/acme/refused/default/transactions", ROOT_KEY, {})).json.id as string;
      await runner.init(first, () => undefined);
      expect((await call("POST", `/api/v1/states/acme/refused/default/transactions/${first}/abort`, ROOT_KEY, {})).status).toBe(200);
      // The apply asks before it applies; the answer is given once the resource it plans to change was changed
      // meanwhile, so that the server refuses to start applying it.
      Object.defineProperty(process, "stdin", { value: answer, configurable: true });
      const done = runner.planAndApply([], false).then(
        () => null,
        (e: Error) => e,
      );
      await until("the plan", async () => tx, 60_000);
      const w = await fetch(`${url}/acme/refused`, { method: "POST", headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}`)}` }, body: JSON.stringify(stateFile(1, { a: "y" })) });
      expect(w.status).toBe(200);
      answer.write("yes\n");
      expect((await done)?.message).toMatch(/the plan can no longer be applied; nothing was changed/);
      // Its reservations go with it.
      expect((await call("GET", `/api/v1/states/acme/refused/default/transactions/${tx}`)).json.status).toBe("aborted");
    } finally {
      Object.defineProperty(process, "stdin", stdin);
      process.chdir(cwd);
      process.env = env;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends the transaction of a one-shot apply by a key that may plan but not apply", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-planner-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      process.env.CHECKPOINT_DISABLE = "1";
      delete process.env.TF_HTTP_ADDRESS;
      delete process.env.TF_HTTP_LOCK_ADDRESS;
      delete process.env.TF_HTTP_UNLOCK_ADDRESS;
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "a" {\n  input = "x"\n}\n`);
      process.chdir(dir);
      const planner = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "one-shot-planner", role: "planner" })).json.secret as string;
      let tx = "";
      const runner = new Runner({ client: new Client(url, planner), state: { tenant: "acme", state: "planner-only", workspace: "default" } }, BIN!, (line) => {
        tx ||= /transaction (\S+) reserves/.exec(line)?.[1] ?? "";
      });
      const first = (await call("POST", "/api/v1/states/acme/planner-only/default/transactions", planner, {})).json.id as string;
      await runner.init(first, () => undefined);
      expect((await call("POST", `/api/v1/states/acme/planner-only/default/transactions/${first}/abort`, planner, {})).status).toBe(200);
      // The key plans and reserves, and the server refuses to start the apply (403): its reservations go with it, so
      // a key that may apply can plan the same change at once.
      await expect(runner.planAndApply([], true)).rejects.toThrow(/the plan can no longer be applied; nothing was changed/);
      expect(tx).not.toBe("");
      expect((await call("GET", `/api/v1/states/acme/planner-only/default/transactions/${tx}`)).json.status).toBe("aborted");
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies a saved plan whose backend block uses the documented address without the workspace", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-short-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      process.env.CHECKPOINT_DISABLE = "1";
      delete process.env.TF_HTTP_ADDRESS;
      delete process.env.TF_HTTP_LOCK_ADDRESS;
      delete process.env.TF_HTTP_UNLOCK_ADDRESS;
      const short = `${url}/acme/short`;
      writeFileSync(
        join(dir, "main.tf"),
        `terraform {\n  backend "http" {\n    address = "${short}"\n    lock_address = "${short}/lock"\n    unlock_address = "${short}/lock"\n  }\n}\nresource "terraform_data" "a" {\n  input = "x"\n}\n`,
      );
      process.chdir(dir);
      const runner = new Runner({ client: new Client(url, ROOT_KEY), state: { tenant: "acme", state: "short", workspace: "default" } }, BIN!, () => undefined);
      const tx = (await call("POST", "/api/v1/states/acme/short/default/transactions", ROOT_KEY, {})).json.id as string;
      await runner.init(tx, () => undefined);
      await runner.plan(join(dir, "p.tfplan"), [], tx, () => undefined);
      await runner.apply(join(dir, "p.tfplan"), tx, [], () => undefined);
      expect((await call("GET", `/api/v1/states/acme/short/default/transactions/${tx}`)).json.status).toBe("committed");
    } finally {
      process.chdir(cwd);
      process.env = env;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies a saved plan on a laptop only at its own state, whatever the environment says", { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "tofugraph-local-"));
    try {
      const resource = `resource "terraform_data" "a" {\n  input = "x"\n}\n`;
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY, TF_CMD: BIN!, CHECKPOINT_DISABLE: "1" };
      // A backend block that leaves the addresses to the environment: apply sets them to the plan's own state, so
      // the key does not follow addresses inherited from elsewhere.
      const dir = join(root, "env");
      mkdirSync(dir);
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\n${resource}`);
      const addr = `${url}/acme/local`;
      ok(await run(BIN!, ["init", "-input=false"], dir, { TF_HTTP_ADDRESS: addr, TF_HTTP_LOCK_ADDRESS: addr + "/lock", TF_HTTP_UNLOCK_ADDRESS: addr + "/lock", TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: ROOT_KEY }));
      ok(await run(process.execPath, [CLI, "plan", "--state", "acme/local", "--out", "p.tfplan"], dir, cli));
      const elsewhere = "http://127.0.0.1:1/env";
      const applied = await run(process.execPath, [CLI, "apply", "p.tfplan"], dir, { ...cli, TF_HTTP_ADDRESS: elsewhere, TF_HTTP_LOCK_ADDRESS: elsewhere, TF_HTTP_UNLOCK_ADDRESS: elsewhere });
      expect(applied.code, applied.stderr).toBe(0);
      expect((await call("GET", "/acme/local")).status).toBe(200);

      // A plan whose backend block names another state is refused before anything is applied, even when the file
      // next to it was changed to name this state and server.
      const other = join(root, "other");
      mkdirSync(other);
      const theirs = `${url}/acme/other/default`;
      writeFileSync(
        join(other, "main.tf"),
        `terraform {\n  backend "http" {\n    address = "${theirs}"\n    lock_address = "${theirs}/lock"\n    unlock_address = "${theirs}/lock"\n  }\n}\n${resource}`,
      );
      ok(await run(BIN!, ["init", "-input=false"], other, { TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: ROOT_KEY }));
      ok(await run(process.execPath, [CLI, "plan", "--state", "acme/other", "--out", "o.tfplan"], other, cli));
      const localTx = (await call("POST", "/api/v1/states/acme/local/default/transactions", ROOT_KEY, {})).json.id as string;
      writeFileSync(join(other, "o.tfplan.tofugraph.json"), JSON.stringify({ tx_id: localTx, state: { tenant: "acme", state: "local", workspace: "default" }, url }));
      const refused = await run(process.execPath, [CLI, "apply", "o.tfplan"], other, cli);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(new RegExp(`its address is ${theirs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, not .*/acme/local/default.*nothing was applied`));
      expect((await call("GET", `/api/v1/states/acme/local/default/transactions/${localTx}`)).json.apply_started_at).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!BIN)("states larger than the server takes", () => {
  let mf: Miniflare;
  let url = "";
  const call = client(() => url);
  /** Writes a state to a transaction through the backend, as OpenTofu would; body may be a stream. */
  const backend = (state: string, tx: string, body: unknown) =>
    fetch(`${url}/acme/${state}`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${tx}`)}` },
      body: body instanceof ReadableStream ? body : JSON.stringify(body),
      duplex: "half",
    } as RequestInit);

  beforeAll(async () => {
    ({ mf, url } = await startServer({ TOFUGRAPH_MAX_STATE_BYTES: "4096" }));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  });

  afterAll(() => mf?.dispose());

  it("keeps the state an apply could not save, and the transaction open", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-big-"));
    try {
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "big" {\n  input = "${"x".repeat(6000)}"\n}\n`);
      const addr = `${url}/acme/big`;
      const tfEnv = { TF_HTTP_ADDRESS: addr, TF_HTTP_LOCK_ADDRESS: addr + "/lock", TF_HTTP_UNLOCK_ADDRESS: addr + "/lock", TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: ROOT_KEY };
      ok(await run(BIN!, ["init", "-input=false"], dir, tfEnv));
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY, TF_CMD: BIN! };
      ok(await run(process.execPath, [CLI, "plan", "--state", "acme/big", "--out", "p.tfplan"], dir, cli));
      const txId = (JSON.parse(readFileSync(join(dir, "p.tfplan.tofugraph.json"), "utf8")) as { tx_id: string }).tx_id;

      const applied = await run(process.execPath, [CLI, "apply", "p.tfplan"], dir, cli);
      expect(applied.code, applied.stderr).toBe(1);
      expect(applied.stderr).toContain(`The state is kept with transaction ${txId}, which stays open: read it with tofugraph tx state ${txId} --unsaved`);
      expect(readFileSync(join(dir, "errored.tfstate"), "utf8")).toContain("x".repeat(6000));

      const tx = (await call("GET", `/api/v1/states/acme/big/default/transactions/${txId}`)).json;
      expect(tx.status).toBe("open");
      expect(tx.applied).toBe("state");
      expect(tx.attention).toMatch(/could not save its state/);
      // Nothing reached the state itself.
      expect((await call("GET", "/acme/big")).status).toBe(404);

      const kept = ok(await run(process.execPath, [CLI, "tx", "state", txId, "--unsaved", "--state", "acme/big"], dir, cli));
      expect(JSON.parse(kept.stdout).resources[0].instances[0].attributes.input.value).toBe("x".repeat(6000));

      // Committing now would record a state without the resource, and aborting would forget it.
      const commit = await call("POST", `/api/v1/states/acme/big/default/transactions/${txId}/commit`);
      expect(commit.status).toBe(409);
      expect(commit.json.error).toMatch(/could not save its state/);
      expect((await call("POST", `/api/v1/states/acme/big/default/transactions/${txId}/abort`, ROOT_KEY, {})).status).toBe(409);
      // A state written to the transaction afterwards, here a smaller one, replaces it and can be committed.
      const small = stateFile(1, { a: "small" });
      const w = await fetch(`${url}/acme/big`, { method: "POST", headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${txId}`)}` }, body: JSON.stringify(small) });
      expect(w.status).toBe(200);
      expect((await call("GET", `/api/v1/states/acme/big/default/transactions/${txId}/unsaved-state`)).status).toBe(404);
      expect((await call("GET", `/api/v1/states/acme/big/default/transactions/${txId}`)).json.attention).toBeNull();
      expect((await call("POST", `/api/v1/states/acme/big/default/transactions/${txId}/commit`)).status).toBe(200);

      // errored.tfstate is still there. Another apply in this directory would make it unclear whether that apply's
      // state was refused, and could hide the only copy of this one's: it is refused before anything is applied.
      ok(await run(process.execPath, [CLI, "plan", "--state", "acme/big2", "--out", "p2.tfplan"], dir, cli));
      const tx2 = (JSON.parse(readFileSync(join(dir, "p2.tfplan.tofugraph.json"), "utf8")) as { tx_id: string }).tx_id;
      const again = await run(process.execPath, [CLI, "apply", "p2.tfplan"], dir, cli);
      expect(again.code, again.stderr).toBe(1);
      expect(again.stderr).toMatch(/errored\.tfstate already exists; it may be the only copy of the state an earlier apply wrote\. Move it somewhere safe, then apply again; nothing was applied/);
      expect((await call("GET", `/api/v1/states/acme/big2/default/transactions/${tx2}`)).json.apply_started_at).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves no reservations behind when a plan-and-apply is refused before it applies", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-oneshot-"));
    try {
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "one" {\n  input = "one"\n}\n`);
      const addr = `${url}/acme/oneshot`;
      const tfEnv = { TF_HTTP_ADDRESS: addr, TF_HTTP_LOCK_ADDRESS: addr + "/lock", TF_HTTP_UNLOCK_ADDRESS: addr + "/lock", TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: ROOT_KEY };
      ok(await run(BIN!, ["init", "-input=false"], dir, tfEnv));
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY, TF_CMD: BIN! };
      const txs = async () => (await call("GET", "/api/v1/states/acme/oneshot/default/transactions")).json.transactions as { id: string; status: string }[];
      // An errored.tfstate from before is found before anything is planned or reserved.
      writeFileSync(join(dir, "errored.tfstate"), "{}");
      const early = await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", "acme/oneshot"], dir, cli);
      expect(early.code, early.stderr).toBe(1);
      expect(early.stderr).toMatch(/errored\.tfstate already exists/);
      expect(await txs()).toEqual([]);
      rmSync(join(dir, "errored.tfstate"));
      // One that appears while the plan waits for its confirmation refuses the apply, and the transaction is aborted
      // with its reservations, so that the same apply can be run again.
      const child = spawn(process.execPath, [CLI, "apply", "--state", "acme/oneshot"], { cwd: dir, env: { ...process.env, ...cli }, stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => {
        stderr += d;
        if (stderr.includes("Do you want to apply this plan?") && !child.stdin.writableEnded) {
          writeFileSync(join(dir, "errored.tfstate"), "{}");
          child.stdin.end("yes\n");
        }
      });
      const code = await new Promise<number | null>((done) => child.on("close", done));
      expect(code, stderr).toBe(1);
      expect(stderr).toMatch(/errored\.tfstate already exists/);
      const [refused] = await txs();
      expect(refused?.status).toBe("aborted");
      rmSync(join(dir, "errored.tfstate"));
      ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", "acme/oneshot"], dir, cli));
      expect((await call("GET", "/acme/oneshot")).json.resources[0].instances[0].attributes.input.value).toBe("one");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves an encrypted copy for the workflow to keep when the server takes no copy of the state", { timeout: 90_000 }, async () => {
    // The server stops answering just as the runner sends it the state it could not save.
    const proxy = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d: Buffer) => parts.push(d));
      req.on("end", async () => {
        if (req.method === "PUT" && req.url!.endsWith("/unsaved-state")) {
          res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "content-length"].includes(k)) headers.set(k, v);
        const r = await fetch(url + req.url, { method: req.method, headers, body: parts.length ? Buffer.concat(parts) : undefined });
        const out: Record<string, string> = {};
        r.headers.forEach((v, k) => {
          if (!["content-length", "content-encoding", "transfer-encoding"].includes(k)) out[k] = v;
        });
        res.writeHead(r.status, out).end(Buffer.from(await r.arrayBuffer()));
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const via = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-recover-"));
    try {
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "big" {\n  input = "${"y".repeat(6000)}"\n}\n`);
      const addr = `${via}/acme/kept`;
      ok(await run(BIN!, ["init", "-input=false"], dir, { TF_HTTP_ADDRESS: addr, TF_HTTP_LOCK_ADDRESS: addr + "/lock", TF_HTTP_UNLOCK_ADDRESS: addr + "/lock", TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: ROOT_KEY }));
      const recoveryDir = join(dir, "recovery");
      const cli = { TOFUGRAPH_URL: via, TOFUGRAPH_API_KEY: ROOT_KEY, TF_CMD: BIN!, TOFUGRAPH_COMMIT_RETRY_SECONDS: "0", TOFUGRAPH_RECOVERY_DIR: recoveryDir, GITHUB_ACTIONS: "true" };
      ok(await run(process.execPath, [CLI, "plan", "--state", "acme/kept", "--out", "p.tfplan"], dir, cli));
      const txId = (JSON.parse(readFileSync(join(dir, "p.tfplan.tofugraph.json"), "utf8")) as { tx_id: string }).tx_id;

      const applied = await run(process.execPath, [CLI, "apply", "p.tfplan"], dir, cli);
      // The exit code that keeps an agent's directory.
      expect(applied.code, applied.stderr).toBe(3);
      const copy = join(recoveryDir, `${txId}.tfstate.enc`);
      expect(applied.stderr).toContain(`encrypted in ${copy}, which the workflow keeps as the artifact tofugraph-recovery`);
      expect(applied.stderr).toContain(`tofugraph tx recover ${txId} <file> --state acme/kept`);
      const errored = readFileSync(join(dir, "errored.tfstate"), "utf8");
      expect(errored).toContain("y".repeat(6000));
      expect(statSync(copy).mode & 0o777).toBe(0o600);
      expect(readFileSync(copy).includes("y".repeat(100))).toBe(false);
      expect((await call("GET", `/api/v1/states/acme/kept/default/transactions/${txId}`)).json.status).toBe("open");

      // Whoever may read the transaction's state decrypts it; a viewer may not.
      const viewer = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "recover-viewer", role: "viewer" })).json.secret as string;
      expect((await call("GET", `/api/v1/states/acme/kept/default/transactions/${txId}/recovery-key`, viewer)).status).toBe(403);
      const out = join(dir, "recovered.tfstate");
      ok(await run(process.execPath, [CLI, "tx", "recover", txId, copy, "--state", "acme/kept", "--out", out], dir, { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY }));
      expect(readFileSync(out, "utf8")).toBe(errored);
      expect(statSync(out).mode & 0o777).toBe(0o600);
      // It never writes over a file.
      const again = await run(process.execPath, [CLI, "tx", "recover", txId, copy, "--state", "acme/kept", "--out", out], dir, { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY });
      expect(again.code).toBe(1);
      expect(readFileSync(out, "utf8")).toBe(errored);
      // A copy of another transaction does not open with this one's key.
      const other = (await call("POST", "/api/v1/states/acme/kept/default/transactions", ROOT_KEY, {})).json.id as string;
      expect((await call("POST", `/api/v1/states/acme/kept/default/transactions/${other}/applying`)).status).toBe(200);
      const wrong = await run(process.execPath, [CLI, "tx", "recover", other, copy, "--state", "acme/kept", "--out", join(dir, "wrong.tfstate")], dir, { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY });
      expect(wrong.code).toBe(1);
      expect(wrong.stderr).toContain(`this recovery copy is not one of transaction ${other}, or it was changed`);
      for (const id of [txId, other]) expect((await call("POST", `/api/v1/states/acme/kept/default/transactions/${id}/abort`, ROOT_KEY, { discard_state: true })).status).toBe(200);
    } finally {
      proxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves the encrypted copy before it sends the state to the server, and drops it once the server keeps the state", { timeout: 90_000 }, async () => {
    // Whether the copy was there when the server was first asked to keep the state.
    let copyPath = "";
    let copyThere: boolean | null = null;
    const proxy = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d: Buffer) => parts.push(d));
      req.on("end", async () => {
        if (req.method === "PUT" && req.url!.endsWith("/unsaved-state")) copyThere ??= existsSync(copyPath);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "content-length"].includes(k)) headers.set(k, v);
        const r = await fetch(url + req.url, { method: req.method, headers, body: parts.length ? Buffer.concat(parts) : undefined });
        const out: Record<string, string> = {};
        r.headers.forEach((v, k) => {
          if (!["content-length", "content-encoding", "transfer-encoding"].includes(k)) out[k] = v;
        });
        res.writeHead(r.status, out).end(Buffer.from(await r.arrayBuffer()));
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const via = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-early-"));
    try {
      writeFileSync(join(dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "big" {\n  input = "${"z".repeat(6000)}"\n}\n`);
      const addr = `${via}/acme/early`;
      ok(await run(BIN!, ["init", "-input=false"], dir, { TF_HTTP_ADDRESS: addr, TF_HTTP_LOCK_ADDRESS: addr + "/lock", TF_HTTP_UNLOCK_ADDRESS: addr + "/lock", TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: ROOT_KEY }));
      const recoveryDir = join(dir, "recovery");
      const cli = { TOFUGRAPH_URL: via, TOFUGRAPH_API_KEY: ROOT_KEY, TF_CMD: BIN!, TOFUGRAPH_COMMIT_RETRY_SECONDS: "0", TOFUGRAPH_RECOVERY_DIR: recoveryDir, GITHUB_ACTIONS: "true" };
      ok(await run(process.execPath, [CLI, "plan", "--state", "acme/early", "--out", "p.tfplan"], dir, cli));
      const txId = (JSON.parse(readFileSync(join(dir, "p.tfplan.tofugraph.json"), "utf8")) as { tx_id: string }).tx_id;
      copyPath = join(recoveryDir, `${txId}.tfstate.enc`);
      const applied = await run(process.execPath, [CLI, "apply", "p.tfplan"], dir, cli);
      expect(applied.code, applied.stderr).toBe(1);
      expect(applied.stderr).toContain(`The state is kept with transaction ${txId}, which stays open`);
      expect(copyThere).toBe(true);
      expect(existsSync(copyPath)).toBe(false);
      expect((await call("POST", `/api/v1/states/acme/early/default/transactions/${txId}/abort`, ROOT_KEY, { discard_state: true })).status).toBe(200);
    } finally {
      proxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not commit an older state after the server refused the one an apply wrote", async () => {
    const tx = (await call("POST", "/api/v1/states/acme/refused/default/transactions", ROOT_KEY, {})).json.id as string;
    const backend = (body: unknown) =>
      fetch(`${url}/acme/refused`, { method: "POST", headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${tx}`)}` }, body: JSON.stringify(body) });
    const txUrl = `/api/v1/states/acme/refused/default/transactions/${tx}`;
    // The apply saves a state part way, then the server refuses the final one, and nothing else is told about it.
    expect((await backend(stateFile(1, { a: "small" }))).status).toBe(200);
    expect((await backend(stateFile(2, { a: "x".repeat(6000) }))).status).toBe(413);
    const t = (await call("GET", txUrl)).json;
    expect(t.attention).toMatch(/refused a state its apply wrote/);
    const commit = await call("POST", `${txUrl}/commit`);
    expect(commit.status, commit.text).toBe(409);
    expect(commit.json.error).toMatch(/refused a state the apply of transaction .* wrote/);
    expect(commit.json.applied).toBe("state");
    expect((await call("POST", `${txUrl}/abort`, ROOT_KEY, {})).status).toBe(409);
    expect((await call("GET", "/acme/refused")).status).toBe(404);
    // A state written afterwards replaces the refused one and can be committed.
    expect((await backend(stateFile(3, { a: "small again" }))).status).toBe(200);
    expect((await call("GET", txUrl)).json.attention).toBeNull();
    expect((await call("POST", `${txUrl}/commit`)).status).toBe(200);
  });

  it("does not commit an older state after the server could not read the one an apply wrote", async () => {
    const tx = (await call("POST", "/api/v1/states/acme/unreadable/default/transactions", ROOT_KEY, {})).json.id as string;
    const txUrl = `/api/v1/states/acme/unreadable/default/transactions/${tx}`;
    expect((await backend("unreadable", tx, stateFile(1, { a: "one" }))).status).toBe(200);
    // The final state has no lineage: OpenTofu keeps it in errored.tfstate, and the transaction must not pass for holding it.
    const { lineage: _, ...noLineage } = stateFile(2, { a: "two" });
    const bad = await backend("unreadable", tx, noLineage);
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("missing lineage");
    expect((await call("GET", txUrl)).json.attention).toMatch(/refused a state its apply wrote/);
    const commit = await call("POST", `${txUrl}/commit`);
    expect(commit.status, commit.text).toBe(409);
    expect(commit.json.error).toMatch(/refused a state the apply of transaction .* wrote/);
    // The log, which a viewer reads, does not quote a body the server could not read: it can hold secrets.
    const cut = JSON.stringify(stateFile(2, { a: "hunter2-secret" })).replace('"hunter2-secret"', "hunter2-secret");
    const unquoted = await fetch(`${url}/acme/unreadable`, { method: "POST", headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${tx}`)}` }, body: cut });
    expect(unquoted.status).toBe(400);
    // The writer is told where.
    expect(await unquoted.text()).toContain("hunter2");
    expect(JSON.stringify((await call("GET", txUrl)).json)).not.toContain("hunter2");
    expect(JSON.stringify((await call("GET", txUrl)).json)).toContain("the server could not read it as a state file");
    expect((await backend("unreadable", tx, stateFile(3, { a: "three" }))).status).toBe(200);
    expect((await call("GET", txUrl)).json.attention).toBeNull();
    // So does a state whose body does not match its Content-MD5.
    const garbled = await fetch(`${url}/acme/unreadable`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${tx}`)}`, "content-md5": createHash("md5").update("something else").digest("base64") },
      body: JSON.stringify(stateFile(4, { a: "four" })),
    });
    expect(garbled.status).toBe(400);
    expect((await call("POST", `${txUrl}/commit`)).status).toBe(409);
    expect((await backend("unreadable", tx, stateFile(5, { a: "five" }))).status).toBe(200);
    expect((await call("POST", `${txUrl}/commit`)).status).toBe(200);
    expect((await call("GET", "/acme/unreadable")).json.resources[0].instances[0].attributes.input).toBe("five");
  });

  it("does not commit an older state after a state an apply wrote was cut off, or could not be read at all", async () => {
    const tx = (await call("POST", "/api/v1/states/acme/cutoff/default/transactions", ROOT_KEY, {})).json.id as string;
    const txUrl = `/api/v1/states/acme/cutoff/default/transactions/${tx}`;
    expect((await backend("cutoff", tx, stateFile(1, { a: "one" }))).status).toBe(200);
    // The final state is cut off part way: the connection is lost, and nothing tells the server what the apply made.
    const text = JSON.stringify(stateFile(2, { a: "two" }));
    const cut = held(text.slice(0, 20));
    const sent = backend("cutoff", tx, cut.body).catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 300));
    cut.fail();
    expect(await sent).toBeInstanceOf(Error);
    const commit = await call("POST", `${txUrl}/commit`);
    expect(commit.status, commit.text).toBe(409);
    expect(commit.json.error).toMatch(/was writing did not reach the server whole/);
    expect(commit.json.applied).toBe("state");
    // A full state written afterwards can be committed.
    expect((await backend("cutoff", tx, stateFile(3, { a: "three" }))).status).toBe(200);
    expect((await call("POST", `${txUrl}/commit`)).status).toBe(200);
    expect((await call("GET", "/acme/cutoff")).json.resources[0].instances[0].attributes.input).toBe("three");

    // An instance that is not an object is refused as a state the server cannot read.
    const tx2 = (await call("POST", "/api/v1/states/acme/cutoff/default/transactions", ROOT_KEY, {})).json.id as string;
    const bad = stateFile(4, { a: "four" }) as { resources: { instances: unknown[] }[] };
    bad.resources[0]!.instances.push(null);
    const refused = await backend("cutoff", tx2, bad);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("instance 1 is not an object");
    expect((await call("POST", `/api/v1/states/acme/cutoff/default/transactions/${tx2}/commit`)).status).toBe(409);
    expect((await call("POST", `/api/v1/states/acme/cutoff/default/transactions/${tx2}/abort`, ROOT_KEY, { discard_state: true })).status).toBe(200);
  });

  it("records that it refused a state too large before it has read the rest of it", async () => {
    const tx = (await call("POST", "/api/v1/states/acme/draining/default/transactions", ROOT_KEY, {})).json.id as string;
    const txUrl = `/api/v1/states/acme/draining/default/transactions/${tx}`;
    expect((await backend("draining", tx, stateFile(1, { a: "one" }))).status).toBe(200);
    // Past the limit already, and the client is still sending.
    const big = held("x".repeat(6000));
    const sent = backend("draining", tx, big.body);
    await until("the refusal to be recorded", async () => /refused a state its apply wrote/.test((await call("GET", txUrl)).json.attention ?? ""), 5000);
    const commit = await call("POST", `${txUrl}/commit`);
    expect(commit.status, commit.text).toBe(409);
    big.end("x".repeat(1000));
    expect((await sent).status).toBe(413);
    expect((await call("GET", "/acme/draining")).status).toBe(404);
    expect((await call("POST", `${txUrl}/abort`, ROOT_KEY, { discard_state: true })).status).toBe(200);
  });

  it("does not let a state sent earlier replace one sent after it", async () => {
    const tx = (await call("POST", "/api/v1/states/acme/late/default/transactions", ROOT_KEY, {})).json.id as string;
    const txUrl = `/api/v1/states/acme/late/default/transactions/${tx}`;
    // Writes that are slow to arrive, for example ones the client sent again after a timeout: one too large, one not.
    const slowBig = held("{");
    const slowBigSent = backend("late", tx, slowBig.body);
    const text = JSON.stringify(stateFile(3, { a: "three" }));
    const slow = held(text.slice(0, 20));
    const slowSent = backend("late", tx, slow.body);
    // The server has the start of them before the later writes.
    await new Promise((r) => setTimeout(r, 300));
    expect((await backend("late", tx, stateFile(4, { a: "x".repeat(6000) }))).status).toBe(413);
    expect((await backend("late", tx, stateFile(5, { a: "five" }))).status).toBe(200);
    expect((await call("GET", txUrl)).json.attention).toBeNull();
    // The server refuses the one too large, but it was sent before the state the transaction holds, which it leaves be.
    slowBig.end("x".repeat(6000));
    expect((await slowBigSent).status).toBe(413);
    expect((await call("GET", txUrl)).json.attention).toBeNull();
    slow.end(text.slice(20));
    const late = await slowSent;
    expect(late.status).toBe(409);
    expect(await late.text()).toContain(`a state sent to transaction ${tx} after this one was already received; this one does not replace it`);
    expect((await call("GET", txUrl)).json.attention).toBeNull();
    expect((await call("POST", `${txUrl}/commit`)).status).toBe(200);
    expect((await call("GET", "/acme/late")).json.resources[0].instances[0].attributes.input).toBe("five");
  });

  it("refuses a commit that would make the state larger than the server takes", async () => {
    expect((await call("POST", "/acme/merged", ROOT_KEY, stateFile(1, { a: "a", b: "b" }))).status).toBe(200);
    const open = async (addr: string) => {
      const id = (await call("POST", "/api/v1/states/acme/merged/default/transactions", ROOT_KEY, {})).json.id as string;
      expect((await call("PUT", `/api/v1/states/acme/merged/default/transactions/${id}/intent`, ROOT_KEY, { addresses: [addr] })).status).toBe(200);
      return id;
    };
    const write = (id: string, body: unknown) =>
      fetch(`${url}/acme/merged`, { method: "POST", headers: { authorization: `Basic ${btoa(`x:${ROOT_KEY}#${id}`)}` }, body: JSON.stringify(body) });
    const t1 = await open("terraform_data.a");
    const t2 = await open("terraform_data.b");
    // Each state is under the limit, but the two together are not.
    expect((await write(t1, stateFile(2, { a: "x".repeat(2500), b: "b" }))).status).toBe(200);
    expect((await write(t2, stateFile(2, { a: "a", b: "y".repeat(2500) }))).status).toBe(200);
    expect((await call("POST", `/api/v1/states/acme/merged/default/transactions/${t1}/commit`)).status).toBe(200);
    const c2 = await call("POST", `/api/v1/states/acme/merged/default/transactions/${t2}/commit`);
    expect(c2.status, c2.text).toBe(413);
    expect(c2.json.error).toMatch(/would make the state \d+ bytes, larger than the 4096 bytes the server takes; the transaction stays open/);
    expect((await call("GET", `/api/v1/states/acme/merged/default/transactions/${t2}`)).json.status).toBe("open");
    expect((await call("GET", "/api/v1/states/acme/merged/default")).json.revision).toBe(2);
  });

  it("sends a kept state with its digest, and the CLI checks the download against it", { timeout: 60_000 }, async () => {
    const tx = (await call("POST", "/api/v1/states/acme/mix/default/transactions", ROOT_KEY, {})).json.id as string;
    const txUrl = `${url}/api/v1/states/acme/mix/default/transactions/${tx}`;
    expect((await call("POST", `/api/v1/states/acme/mix/default/transactions/${tx}/applying`)).status).toBe(200);
    const auth = { authorization: `Bearer ${ROOT_KEY}`, "content-type": "application/json" };
    // Larger than one stored chunk, so that the download is read in several.
    const kept = JSON.stringify({ version: 4, serial: 9, pad: "x".repeat(3 * 1024 * 1024) });
    const sha = createHash("sha256").update(kept).digest("hex");
    const put = await fetch(`${txUrl}/unsaved-state`, { method: "PUT", headers: auth, body: kept });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { unsaved_sha256: string }).unsaved_sha256).toBe(sha);
    const res = await fetch(`${txUrl}/unsaved-state`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-tofugraph-sha256")).toBe(sha);
    expect(await res.text()).toBe(kept);
    const cli = await run(process.execPath, [CLI, "tx", "state", tx, "--unsaved", "--state", "acme/mix"], tmpdir(), { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: ROOT_KEY });
    ok(cli);
    expect(cli.stdout).toBe(kept);
  });
});
