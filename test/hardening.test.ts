// Edge cases of the server: short tenant names, tenants created twice at once,
// keys that name tenants that do not exist, diffs of pruned revisions, the
// tenant summary, instances too large for a row, and encryption at rest.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "../src/cli/client";
import { checkPlanBackend } from "../src/cli/planfile";
import { Runner } from "../src/cli/run";
import { BIN, CLI, ok, run } from "./harness";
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
});

describe.skipIf(!BIN)("states larger than the server takes", () => {
  let mf: Miniflare;
  let url = "";
  const call = client(() => url);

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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
