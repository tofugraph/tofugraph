// End-to-end tests: the built Worker on a local workerd, driven by real
// OpenTofu and Terraform binaries and by the tofugraph CLI.
//
// The binaries are found through TOFU_BIN and TERRAFORM_BIN, or tofu and
// terraform on PATH. Tests for a missing binary are skipped.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

const CLI = resolve("dist/cli.js");

function which(name: string): string | null {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

const BINARIES = [
  { name: "tofu", bin: process.env.TOFU_BIN || which("tofu") },
  { name: "terraform", bin: process.env.TERRAFORM_BIN || which("terraform") },
];

const CONFIG = `
terraform {
  backend "http" {}
}
variable "a" { default = "a1" }
variable "b" { default = "b1" }
resource "terraform_data" "a" { input = var.a }
resource "terraform_data" "b" { input = var.b }
resource "terraform_data" "c" { input = terraform_data.a.output }
output "a" { value = terraform_data.a.output }
output "b" { value = terraform_data.b.output }
`;

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
  });
}

function ok(r: Result): Result {
  if (r.code !== 0) throw new Error(`exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  return r;
}

let mf: Miniflare;
let url: string;
const keys: Record<string, string> = {};

async function api<T = unknown>(method: string, path: string, key: string, body?: unknown): Promise<{ status: number; body: T }> {
  const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
}

beforeAll(async () => {
  ({ mf, url } = await startServer());
  expect((await api("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  for (const role of ["viewer", "planner", "applier", "admin"]) {
    const r = await api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: role, role });
    keys[role] = r.body.secret;
  }
});

afterAll(async () => {
  await mf?.dispose();
});

/** A working directory with the test configuration, initialised against state. */
async function workdir(bin: string, state: string, key = keys.applier!): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = mkdtempSync(join(tmpdir(), "tofugraph-e2e-"));
  writeFileSync(join(dir, "main.tf"), CONFIG);
  const addr = `${url}/acme/${state}`;
  const env = {
    TF_HTTP_ADDRESS: addr,
    TF_HTTP_LOCK_ADDRESS: addr + "/lock",
    TF_HTTP_UNLOCK_ADDRESS: addr + "/lock",
    TF_HTTP_USERNAME: "tofugraph",
    TF_HTTP_PASSWORD: key,
  };
  ok(await run(bin, ["init", "-input=false"], dir, env));
  return { dir, env };
}

for (const { name, bin } of BINARIES) {
  describe.skipIf(!bin)(`${name} http backend`, () => {
    const tf = bin!;

    it("applies, plans clean, and destroys", async () => {
      const { dir, env } = await workdir(tf, `${name}-basic`);
      ok(await run(tf, ["apply", "-auto-approve", "-input=false"], dir, env));
      const plan = await run(tf, ["plan", "-detailed-exitcode", "-input=false"], dir, env);
      expect(plan.code, plan.stdout + plan.stderr).toBe(0);
      expect(ok(await run(tf, ["state", "list"], dir, env)).stdout.trim().split("\n").sort()).toEqual(["terraform_data.a", "terraform_data.b", "terraform_data.c"]);

      ok(await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "a=a2"], dir, env));
      const meta = await api<{ revision: number; instances: number; locked: boolean }>("GET", `/api/v1/states/acme/${name}-basic/default`, keys.viewer!);
      expect(meta.body).toMatchObject({ revision: 2, instances: 3, locked: false });

      // The exported state is what the binary reads.
      const pulled = JSON.parse(ok(await run(tf, ["state", "pull"], dir, env)).stdout);
      const exported = JSON.parse(ok(await run(process.execPath, [CLI, "states", "export", "--state", `acme/${name}-basic`], dir, { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.viewer! })).stdout);
      expect(exported).toEqual(pulled);

      ok(await run(tf, ["destroy", "-auto-approve", "-input=false"], dir, env));
      const after = await api<{ instances: number }>("GET", `/api/v1/states/acme/${name}-basic/default`, keys.viewer!);
      expect(after.body.instances).toBe(0);
    });

    it("keeps workspaces in the URL apart", async () => {
      const one = await workdir(tf, `${name}-ws/one`);
      const two = await workdir(tf, `${name}-ws/two`);
      ok(await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "a=one"], one.dir, one.env));
      ok(await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "a=two"], two.dir, two.env));
      const out1 = JSON.parse(ok(await run(tf, ["output", "-json"], one.dir, one.env)).stdout);
      const out2 = JSON.parse(ok(await run(tf, ["output", "-json"], two.dir, two.env)).stdout);
      expect(out1.a.value).toBe("one");
      expect(out2.a.value).toBe("two");
      const states = await api<{ states: { state: string; workspace: string }[] }>("GET", "/api/v1/tenants/acme/states", keys.viewer!);
      expect(states.body.states.filter((s) => s.state === `${name}-ws`).map((s) => s.workspace)).toEqual(["one", "two"]);
    });

    it("reports a held lock and force-unlocks it", async () => {
      const { dir, env } = await workdir(tf, `${name}-lock`);
      ok(await run(tf, ["apply", "-auto-approve", "-input=false"], dir, env));
      const lockUrl = `${url}/acme/${name}-lock/lock`;
      const info = { ID: "11111111-2222-3333-4444-555555555555", Operation: "OperationTypeApply", Who: "someone@elsewhere", Version: "1.0.0", Created: new Date().toISOString(), Info: "" };
      const auth = { authorization: "Basic " + Buffer.from(`tofugraph:${keys.applier}`).toString("base64") };
      expect((await fetch(lockUrl, { method: "LOCK", headers: auth, body: JSON.stringify(info) })).status).toBe(200);
      const second = await fetch(lockUrl, { method: "LOCK", headers: auth, body: JSON.stringify({ ...info, ID: "other" }) });
      expect(second.status).toBe(423);
      expect(((await second.json()) as { ID: string }).ID).toBe(info.ID);

      const blocked = await run(tf, ["apply", "-auto-approve", "-input=false", "-lock-timeout=0s", "-var", "b=b2"], dir, env);
      expect(blocked.code).not.toBe(0);
      expect(blocked.stderr).toMatch(/lock/i);
      expect(blocked.stderr).toContain(info.ID);

      ok(await run(tf, ["force-unlock", "-force", info.ID], dir, env));
      ok(await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "b=b2"], dir, env));

      // Whoever held the removed lock must not replace what was written since.
      const stateUrl = `${url}/acme/${name}-lock`;
      const meta = async () => (await api<{ revision: number }>("GET", `/api/v1/states/acme/${name}-lock/default`, keys.viewer!)).body.revision;
      const cur = (await (await fetch(stateUrl, { headers: auth })).json()) as { serial: number };
      const before = await meta();
      const stale = await fetch(`${stateUrl}?ID=${info.ID}`, { method: "POST", headers: auth, body: JSON.stringify({ ...cur, serial: cur.serial + 1 }) });
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as { error: string }).error).toContain("is not held");
      expect(await meta()).toBe(before);
      // Under the lock taken again, the same write goes through.
      expect((await fetch(lockUrl, { method: "LOCK", headers: auth, body: JSON.stringify(info) })).status).toBe(200);
      expect((await fetch(`${stateUrl}?ID=${info.ID}`, { method: "POST", headers: auth, body: JSON.stringify({ ...cur, serial: cur.serial + 1 }) })).status).toBe(200);
      expect((await fetch(lockUrl, { method: "UNLOCK", headers: auth, body: JSON.stringify(info) })).status).toBe(200);
      expect(await meta()).toBe(before + 1);
    });

    it("enforces roles", async () => {
      const { dir, env } = await workdir(tf, `${name}-roles`);
      ok(await run(tf, ["apply", "-auto-approve", "-input=false"], dir, env));
      const viewerEnv = { ...env, TF_HTTP_PASSWORD: keys.viewer! };
      ok(await run(tf, ["plan", "-input=false", "-lock=false"], dir, viewerEnv));
      const denied = await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "a=x"], dir, viewerEnv);
      expect(denied.code).not.toBe(0);
      const plannerDenied = await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "a=x"], dir, { ...env, TF_HTTP_PASSWORD: keys.planner! });
      expect(plannerDenied.code).not.toBe(0);
      const meta = await api<{ revision: number }>("GET", `/api/v1/states/acme/${name}-roles/default`, keys.viewer!);
      expect(meta.body.revision).toBe(1);
    });

    it("applies disjoint plans in parallel and rejects overlapping ones", async () => {
      const state = `${name}-tx`;
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.applier!, TF_CMD: tf };
      const first = await workdir(tf, state);
      ok(await run(tf, ["apply", "-auto-approve", "-input=false"], first.dir, first.env));

      // Two working copies at the same revision: one changes a (and c, which reads a), the other b.
      const one = await workdir(tf, state);
      const two = await workdir(tf, state);
      const args = (v: string) => ["plan", "--state", `acme/${state}`, "--out", "p.tfplan", "--", "-var", v];
      ok(await run(process.execPath, [CLI, ...args("a=a2")], one.dir, cli));
      ok(await run(process.execPath, [CLI, ...args("b=b2")], two.dir, cli));
      const sidecar = JSON.parse(readFileSync(join(one.dir, "p.tfplan.tofugraph.json"), "utf8")) as { tx_id: string };
      const tx = await api<{ intent: string[]; status: string }>("GET", `/api/v1/states/acme/${state}/default/transactions/${sidecar.tx_id}`, keys.viewer!);
      expect(tx.body.intent).toEqual(["terraform_data.a", "terraform_data.c"]);

      // A third plan that touches a is refused while the first is open.
      const three = await workdir(tf, state);
      const clash = await run(process.execPath, [CLI, ...args("a=a3")], three.dir, cli);
      expect(clash.code).toBe(1);
      expect(clash.stderr).toContain("terraform_data.a");

      // Apply the second first: both commit and both changes land.
      ok(await run(process.execPath, [CLI, "apply", "p.tfplan"], two.dir, cli));
      ok(await run(process.execPath, [CLI, "apply", "p.tfplan"], one.dir, cli));
      const out = JSON.parse(ok(await run(tf, ["output", "-json"], first.dir, first.env)).stdout);
      expect(out.a.value).toBe("a2");
      expect(out.b.value).toBe("b2");
      const plan = await run(tf, ["plan", "-detailed-exitcode", "-input=false", "-var", "a=a2", "-var", "b=b2"], first.dir, first.env);
      expect(plan.code, plan.stdout + plan.stderr).toBe(0);

      const revs = await api<{ revisions: { number: number; tx_id: string }[] }>("GET", `/api/v1/states/acme/${state}/default/revisions`, keys.viewer!);
      expect(revs.body.revisions.map((r) => r.number)).toEqual([3, 2, 1]);
      const txs = await api<{ transactions: { kind: string; status: string }[] }>("GET", `/api/v1/states/acme/${state}/default/transactions`, keys.viewer!);
      expect(txs.body.transactions.filter((t) => t.kind === "native").map((t) => t.status).sort()).toEqual(["aborted", "committed", "committed"]);
    });

    it("applies two plans made on an empty state, one after the other", async () => {
      const state = `${name}-new`;
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.applier!, TF_CMD: tf };
      // Two branches of a new project, each adding a resource of its own.
      const one = await workdir(tf, state);
      const two = await workdir(tf, state);
      writeFileSync(join(one.dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "x" { input = "x" }\n`);
      writeFileSync(join(two.dir, "main.tf"), `terraform {\n  backend "http" {}\n}\nresource "terraform_data" "y" { input = "y" }\n`);
      const plan = ["plan", "--state", `acme/${state}`, "--out", "p.tfplan"];
      ok(await run(process.execPath, [CLI, ...plan], one.dir, cli));
      ok(await run(process.execPath, [CLI, ...plan], two.dir, cli));
      ok(await run(process.execPath, [CLI, "apply", "p.tfplan"], one.dir, cli));
      ok(await run(process.execPath, [CLI, "apply", "p.tfplan"], two.dir, cli));
      const live = await fetch(`${url}/acme/${state}`, { headers: { authorization: `Bearer ${keys.applier!}` } });
      const body = (await live.json()) as { resources: { name: string }[] };
      expect(body.resources.map((r) => r.name).sort()).toEqual(["x", "y"]);
    });

    it("plans and applies in one go, and refuses to apply a plan whose resources a newer direct write changed", async () => {
      const state = `${name}-tx2`;
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.applier!, TF_CMD: tf };
      const w = await workdir(tf, state);
      const r = ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", `acme/${state}`], w.dir, cli));
      expect(r.stderr).toMatch(/committed transaction \S+ as revision 1/);
      const again = ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", `acme/${state}`], w.dir, cli));
      expect(again.stderr).toContain("no changes to apply");

      // Reserve a, then change a with a plain apply that bypasses transactions.
      const one = await workdir(tf, state);
      ok(await run(process.execPath, [CLI, "plan", "--state", `acme/${state}`, "--out", "p.tfplan", "--", "-var", "a=mine"], one.dir, cli));
      const direct = await run(tf, ["apply", "-auto-approve", "-input=false", "-var", "a=theirs"], w.dir, w.env);
      const commit = await run(process.execPath, [CLI, "apply", "p.tfplan"], one.dir, cli);
      // Plain writes are not blocked by reservations; the check before the apply notices instead, and nothing is applied.
      ok(direct);
      expect(commit.code).toBe(1);
      expect(commit.stderr).toContain("terraform_data.a");
      expect(commit.stderr).toContain("the plan can no longer be applied; nothing was changed");
      const live = await fetch(`${url}/acme/${state}`, { headers: { authorization: `Bearer ${keys.applier!}` } });
      expect(await live.text()).toContain("theirs");
    });

    it("applies plans that only import or only change outputs", async () => {
      const state = `${name}-tx3`;
      const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.applier!, TF_CMD: tf };
      const w = await workdir(tf, state);
      ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", `acme/${state}`], w.dir, cli));
      // Only an import: no instance is created, changed or deleted.
      writeFileSync(join(w.dir, "main.tf"), CONFIG + 'resource "terraform_data" "z" {}\nimport {\n  to = terraform_data.z\n  id = "abc"\n}\n');
      const imported = ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", `acme/${state}`], w.dir, cli));
      expect(imported.stderr).toMatch(/reserves 1 planned changes/);
      expect(imported.stderr).toMatch(/committed transaction \S+ as revision 2/);
      expect(ok(await run(tf, ["state", "list"], w.dir, w.env)).stdout).toContain("terraform_data.z");
      // Only a new output.
      writeFileSync(join(w.dir, "main.tf"), CONFIG + 'resource "terraform_data" "z" {}\noutput "extra" { value = "x" }\n');
      const output = ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", `acme/${state}`], w.dir, cli));
      expect(output.stderr).toMatch(/committed transaction \S+ as revision 3/);
      expect(JSON.parse(ok(await run(tf, ["output", "-json"], w.dir, w.env)).stdout).extra.value).toBe("x");
      const again = ok(await run(process.execPath, [CLI, "apply", "--auto-approve", "--state", `acme/${state}`], w.dir, cli));
      expect(again.stderr).toContain("no changes to apply");
    });
  });
}

const TOFU = BINARIES[0]!.bin;

describe.skipIf(!TOFU)("tofu with for_each on a provider", () => {
  const tf = TOFU!;
  const config = (a: string, b: string, keys = '"a", "b"') => `
terraform {
  backend "http" {}
}
provider "terraform" {
  alias    = "by"
  for_each = toset(["a", "b", "c"])
}
locals {
  input = { a = "${a}", b = "${b}", c = "<c> & co" }
}
resource "terraform_data" "x" {
  for_each = toset([${keys}])
  provider = terraform.by[each.key]
  input    = local.input[each.key]
}
`;

  it("applies plans of different instances side by side, and reads what the server merged", async () => {
    const state = "tofu-by";
    const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.applier!, TF_CMD: tf };
    const at = async (cfg: string) => {
      const w = await workdir(tf, state);
      writeFileSync(join(w.dir, "main.tf"), cfg);
      ok(await run(tf, ["init", "-input=false"], w.dir, w.env));
      return w;
    };
    const first = await at(config("a1", "b1"));
    ok(await run(tf, ["apply", "-auto-approve", "-input=false"], first.dir, first.env));

    const one = await at(config("a2", "b1"));
    const two = await at(config("a1", "b2", '"a", "b", "c"'));
    for (const w of [one, two]) ok(await run(process.execPath, [CLI, "plan", "--state", `acme/${state}`, "--out", "p.tfplan"], w.dir, cli));
    for (const w of [two, one]) ok(await run(process.execPath, [CLI, "apply", "p.tfplan"], w.dir, cli));

    const merged = await at(config("a2", "b2", '"a", "b", "c"'));
    const plan = await run(tf, ["plan", "-detailed-exitcode", "-input=false"], merged.dir, merged.env);
    expect(plan.code, plan.stdout + plan.stderr).toBe(0);

    // The merged state is written the way OpenTofu writes it: the next apply sends no more bytes than the server merged.
    const sizes = async () => (await api<{ revisions: { size: number }[] }>("GET", `/api/v1/states/acme/${state}/default/revisions`, keys.viewer!)).body.revisions.map((r) => r.size);
    writeFileSync(join(merged.dir, "main.tf"), config("a3", "b2", '"a", "b", "c"'));
    ok(await run(tf, ["apply", "-auto-approve", "-input=false"], merged.dir, merged.env));
    const [next, last] = await sizes();
    expect(next).toBe(last);
  });
});

describe("api", () => {
  it("searches across a tenant with CEL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-e2e-"));
    mkdirSync(dir, { recursive: true });
    const state = {
      version: 4,
      terraform_version: "1.13.11",
      serial: 1,
      lineage: "search",
      outputs: { secret: { value: "hunter2", type: "string", sensitive: true } },
      resources: [
        {
          mode: "managed",
          type: "aws_instance",
          name: "web",
          provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
          instances: [
            { index_key: 0, schema_version: 1, attributes: { instance_type: "t3.micro", password: "p" }, sensitive_attributes: [[{ type: "get_attr", value: "password" }]] },
            { index_key: 1, schema_version: 1, attributes: { instance_type: "t3.large", password: "q" }, sensitive_attributes: [[{ type: "get_attr", value: "password" }]] },
          ],
        },
      ],
    };
    writeFileSync(join(dir, "s.tfstate"), JSON.stringify(state));
    const cli = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.applier! };
    ok(await run(process.execPath, [CLI, "states", "import", "s.tfstate", "--state", "acme/search"], dir, cli));

    const viewer = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: keys.viewer! };
    const found = JSON.parse(ok(await run(process.execPath, [CLI, "resources", "--tenant", "acme", "--where", 'attrs.instance_type == "t3.micro"', "--json"], dir, viewer)).stdout);
    expect(found.map((r: { key: string }) => r.key)).toEqual(["aws_instance.web[0]"]);
    expect(found[0].attrs.password).toBe("(sensitive)");
    const shown = await run(process.execPath, [CLI, "resources", "--state", "acme/search", "--show-sensitive", "--json"], dir, viewer);
    expect(shown.code).toBe(1);
    const outputs = await api<{ outputs: { name: string; value: unknown }[] }>("GET", "/api/v1/states/acme/search/default/outputs", keys.viewer!);
    expect(JSON.stringify(outputs.body)).not.toContain("hunter2");
    const bad = await api("GET", "/api/v1/tenants/acme/resources?where=" + encodeURIComponent("type =="), keys.viewer!);
    expect(bad.status).toBe(400);
  });

  it("keeps tenants apart", async () => {
    expect((await api("POST", "/api/v1/tenants", ROOT_KEY, { name: "other" })).status).toBe(201);
    const k = await api<{ secret: string }>("POST", "/api/v1/tenants/other/keys", ROOT_KEY, { name: "x", role: "admin" });
    const r = await fetch(`${url}/acme/search`, { headers: { authorization: `Bearer ${k.body.secret}` } });
    expect(r.status).toBe(403);
    expect((await api("GET", "/api/v1/tenants/acme/states", k.body.secret)).status).toBe(403);
    expect((await api("POST", "/api/v1/tenants", keys.admin!, { name: "sneaky" })).status).toBe(403);
    expect((await fetch(`${url}/acme/search`, { headers: { authorization: "Bearer tgk_acme_" + "x".repeat(43) } })).status).toBe(401);
  });

  it("sets and applies retention", async () => {
    const r = await api("PUT", "/api/v1/tenants/acme/retention", keys.admin!, { keep_days: 90, keep_versions: 100, max_days: 360 });
    expect(r.status).toBe(200);
    expect((await api("PUT", "/api/v1/tenants/acme/retention", keys.applier!, { keep_days: 1 })).status).toBe(403);
    expect((await api("PUT", "/api/v1/tenants/acme/retention", keys.admin!, { keep_days: 90, max_days: 10 })).status).toBe(400);
    const audit = await api<{ events: { action: string }[] }>("GET", "/api/v1/tenants/acme/audit", keys.admin!);
    expect(audit.body.events.map((e) => e.action)).toContain("tenant.retention");

    // Prune a state down to its newest revision.
    const exported = await fetch(`${url}/acme/search`, { headers: { authorization: `Bearer ${keys.viewer}` } });
    const st = (await exported.json()) as { serial: number };
    for (const serial of [st.serial + 1, st.serial + 2]) {
      const w = await fetch(`${url}/acme/search`, { method: "POST", headers: { authorization: `Bearer ${keys.applier}` }, body: JSON.stringify({ ...st, serial }) });
      expect(w.status).toBe(200);
    }
    // The tenant's keep_days is a floor that a prune cannot go below.
    const kept = await api<{ deleted: number[] }>("POST", "/api/v1/states/acme/search/default/prune", keys.admin!, { keep_versions: 1 });
    expect(kept.status).toBe(200);
    expect(kept.body.deleted).toEqual([]);
    expect((await api("PUT", "/api/v1/tenants/acme/retention", keys.admin!, { keep_versions: 100 })).status).toBe(200);
    const pruned = await api<{ deleted: number[] }>("POST", "/api/v1/states/acme/search/default/prune", keys.admin!, { keep_versions: 1 });
    expect(pruned.status).toBe(200);
    expect(pruned.body.deleted).toEqual([1, 2]);
    const revs = await api<{ revisions: { number: number }[] }>("GET", "/api/v1/states/acme/search/default/revisions", keys.viewer!);
    expect(revs.body.revisions.map((r) => r.number)).toEqual([3]);
    expect((await api("GET", "/api/v1/states/acme/search/default/revisions/1", keys.viewer!)).status).toBe(404);
  });
});
