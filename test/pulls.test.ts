// Pull request plans and applies, end to end: the built Worker, a fake
// GitHub, and real OpenTofu or Terraform run by "tofugraph runner" the way
// the GitHub Actions workflow runs it.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../src/cli/agent";
import { FakeGitHub, type Dispatch } from "./fakegithub";
import { ROOT_KEY, startServer } from "./server";

const CLI = resolve("dist/cli.js");

function which(name: string): string | null {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
const BIN = process.env.TERRAFORM_BIN || which("terraform") || process.env.TOFU_BIN || which("tofu");

const config = (a: string, b: string) => `
terraform {
  backend "http" {}
}
resource "terraform_data" "a" { input = "${a}" }
resource "terraform_data" "b" { input = "${b}" }
resource "terraform_data" "c" { input = terraform_data.a.output }
`;

const TOFUGRAPH_YML = `
version: 1
require: [approved]
projects:
  - name: app
    dir: infra/app
    state: app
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

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

let mf: Miniflare;
let url: string;
const gh = new FakeGitHub();
let adminKey = "";
/** Checkouts by commit. */
const checkouts = new Map<string, string>();
const runnerResults: Result[] = [];

async function api<T = unknown>(method: string, path: string, key: string, body?: unknown): Promise<{ status: number; body: T }> {
  const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as T };
}

/** Makes a commit: a checkout with the given configuration and .tofugraph.yml. */
function commit(sha: string, a: string, b: string): void {
  const dir = mkdtempSync(join(tmpdir(), "tofugraph-pr-"));
  spawnSync("mkdir", ["-p", join(dir, "infra/app")]);
  writeFileSync(join(dir, "infra/app/main.tf"), config(a, b));
  checkouts.set(sha, dir);
  gh.trees.set(sha, dir);
  gh.configs.set(sha, TOFUGRAPH_YML);
}

/** Plays the GitHub Actions job: runs tofugraph runner in the commit's checkout. */
async function actionsJob(d: Dispatch): Promise<void> {
  const dir = checkouts.get(d.inputs.sha!)!;
  const r = await run(process.execPath, [CLI, "runner"], dir, {
    TOFUGRAPH_URL: url,
    TOFUGRAPH_RUN: d.inputs.run!,
    ACTIONS_ID_TOKEN_REQUEST_URL: `${gh.url}/oidc-token?workflow=${d.workflow}`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job-token",
    TF_CMD: BIN!,
  });
  runnerResults.push(r);
}

interface Run {
  id: string;
  number: number;
  command: string;
  status: string;
  error: string | null;
  sha: string;
}

async function runsOf(n: number): Promise<Run[]> {
  return (await api<{ runs: Run[] }>("GET", `/api/v1/tenants/acme/runs?repo=acme/infra&pr=${n}`, adminKey)).body.runs;
}

/** Waits until the pull request's newest run of a command has finished. */
async function finished(n: number, command: string, count = 1): Promise<Run[]> {
  return until(`${command} of #${n}`, async () => {
    const rs = (await runsOf(n)).filter((r) => r.command === command);
    return rs.length >= count && rs.slice(0, count).every((r) => !["waiting", "dispatched", "running"].includes(r.status)) && rs;
  });
}

async function state(): Promise<Record<string, string>> {
  const r = await api<{ resources: { address: string; attrs: { input: unknown } }[] }>("GET", "/api/v1/states/acme/app/default/resources", adminKey);
  // terraform_data keeps a dynamic value as { value, type }.
  const v = (x: unknown) => (x && typeof x === "object" && "value" in x ? (x as { value: string }).value : (x as string));
  return Object.fromEntries(r.body.resources.map((x) => [x.address, v(x.attrs.input)]));
}

beforeAll(async () => {
  ok(await run(process.execPath, ["scripts/build.mjs"], process.cwd()));
  await gh.start();
  gh.onDispatch = (d) => void actionsJob(d);
  ({ mf, url } = await startServer({ TOFUGRAPH_GITHUB_URL: gh.url, TOFUGRAPH_GITHUB_API_URL: gh.url, TOFUGRAPH_GITHUB_OIDC_ISSUER: gh.url }));
  expect((await api("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  adminKey = (await api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "admin", role: "admin" })).body.secret;
});

afterAll(async () => {
  await mf?.dispose();
  await gh?.stop();
});

describe.skipIf(!BIN)("pull requests", () => {
  it("creates the GitHub App from its manifest and links an installation", async () => {
    const setup = await api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-test" });
    expect(setup.status).toBe(201);
    const ticket = new URL(setup.body.url).searchParams.get("ticket")!;
    const form = await (await fetch(setup.body.url)).text();
    expect(form).toContain(`${gh.url}/settings/apps/new?state=`);
    expect(form).toContain("/github/webhook");
    const created = await fetch(`${url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`);
    expect(created.status, await created.clone().text()).toBe(200);
    // The ticket works once.
    expect((await fetch(`${url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`)).status).toBe(400);

    // A link for another account does not link this installation.
    const other = await api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", adminKey, { account: "someone-else" });
    const otherState = new URL(other.body.url).searchParams.get("state")!;
    expect((await fetch(`${url}/github/installed?installation_id=${gh.installation}&state=${encodeURIComponent(otherState)}`)).status).toBe(403);

    const install = await api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", adminKey, { account: "acme" });
    expect(install.status).toBe(201);
    expect(install.body.url).toContain(`${gh.url}/apps/tofugraph-test/installations/new?state=`);
    const state = new URL(install.body.url).searchParams.get("state")!;
    const linked = await fetch(`${url}/github/installed?installation_id=${gh.installation}&setup_action=install&state=${encodeURIComponent(state)}`);
    expect(linked.status, await linked.clone().text()).toBe(200);
    const status = await api<{ installations: { id: number; account: string }[] }>("GET", "/api/v1/tenants/acme/github", adminKey);
    expect(status.body.installations).toMatchObject([{ id: gh.installation, account: "acme" }]);

    const wf = await api<{ path: string; content: string }>("GET", "/api/v1/tenants/acme/github/workflow", adminKey);
    expect(wf.body.path).toBe(".github/workflows/tofugraph.yml");
    expect(wf.body.content).toContain(`TOFUGRAPH_URL: ${url}`);
  });

  it("refuses webhooks with a bad signature", async () => {
    const r = await fetch(`${url}/github/webhook`, { method: "POST", headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=00" }, body: "{}" });
    expect(r.status).toBe(401);
  });

  it("plans pull requests in parallel and applies them without a lock", async () => {
    // The starting state, applied outside of pull requests.
    commit("base", "a1", "b1");
    const baseDir = join(checkouts.get("base")!, "infra/app");
    const env = { TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: adminKey, TOFUGRAPH_STATE: "acme/app", TF_CMD: BIN! };
    ok(await run(BIN!, ["init", "-input=false"], baseDir, { TF_HTTP_ADDRESS: `${url}/acme/app`, TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: adminKey }));
    ok(await run(process.execPath, [CLI, "apply", "--auto-approve"], baseDir, env));
    expect(await state()).toEqual({ "terraform_data.a": "a1", "terraform_data.b": "b1", "terraform_data.c": "a1" });

    gh.permissions.set("alice", "write");
    gh.permissions.set("bob", "read");

    // #1 changes a (and c, which depends on it); #2 changes b.
    commit("sha1", "a2", "b1");
    commit("sha2", "a1", "b2");
    commit("sha3", "a3", "b1");
    gh.pulls.set(1, { number: 1, sha: "sha1", ref: "one", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
    gh.pulls.set(2, { number: 2, sha: "sha2", ref: "two", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    gh.pulls.set(3, { number: 3, sha: "sha3", ref: "three", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    gh.pulls.set(4, { number: 4, sha: "sha1", ref: "four", files: ["README.md"], mergeable: true, reviews: [] });

    expect((await gh.webhook(url, "pull_request", gh.pullEvent("opened", 1))).status).toBe(202);
    expect((await gh.webhook(url, "pull_request", gh.pullEvent("opened", 2))).status).toBe(202);
    const [p1] = await finished(1, "plan");
    const [p2] = await finished(2, "plan");
    expect(p1!.status, JSON.stringify({ p1, runner: runnerResults.map((r) => r.stderr) })).toBe("succeeded");
    expect(p2!.status, p2!.error ?? "").toBe("succeeded");
    // Plans run on the base branch's workflow, with the pull request's commit as input.
    expect(gh.dispatches[0]).toMatchObject({ workflow: "tofugraph.yml", ref: "main", inputs: { sha: "sha1" } });
    expect(gh.comment(1)).toContain("| app | app/default | +0 ~2 -0 |");
    expect(gh.comment(1)).toContain("waiting for `tofugraph apply`");
    expect(gh.latestStatuses("sha1")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ context: "tofugraph/plan", state: "success" }),
        expect.objectContaining({ context: "tofugraph/apply", state: "pending" }),
      ]),
    );

    // #3 also changes a, which #1 reserved: its plan fails and names #1.
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 3));
    const [p3] = await finished(3, "plan");
    expect(p3!.status).toBe("failed");
    expect(p3!.error).toContain("terraform_data.a: reserved by acme/infra#1 (app)");
    expect(gh.comment(3)).toContain("acme/infra#1");

    // #4 touches no project.
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 4));
    await until("comment on #4", async () => gh.comment(4).includes("No project changed"));
    expect((await runsOf(4)).length).toBe(0);

    // Readers cannot apply; #2 is not approved.
    await gh.webhook(url, "issue_comment", gh.commentEvent(1, "bob", "tofugraph apply"));
    await until("refusal on #1", async () => gh.comment(1).includes("@bob: `tofugraph apply` refused: it needs write access"));
    await gh.webhook(url, "issue_comment", gh.commentEvent(2, "alice", "tofugraph apply"));
    await until("refusal on #2", async () => gh.comment(2).includes("The pull request is not approved."));

    // Both applies merge into the same state, one after the other, with no lock held.
    gh.pulls.get(2)!.reviews.push({ user: "carol", state: "APPROVED" });
    await gh.webhook(url, "issue_comment", gh.commentEvent(1, "alice", "tofugraph apply"));
    await gh.webhook(url, "issue_comment", gh.commentEvent(2, "alice", "tofugraph apply"));
    const [a1] = await finished(1, "apply");
    const [a2] = await finished(2, "apply");
    expect(a1!.status, a1!.error ?? "").toBe("succeeded");
    expect(a2!.status, a2!.error ?? "").toBe("succeeded");
    expect(await state()).toEqual({ "terraform_data.a": "a2", "terraform_data.b": "b2", "terraform_data.c": "a2" });
    expect(gh.comment(1)).toContain("| applied |");
    expect(gh.latestStatuses("sha2")).toEqual(expect.arrayContaining([expect.objectContaining({ context: "tofugraph/apply", state: "success" })]));

    // #3 can plan again now that #1 released a.
    await gh.webhook(url, "issue_comment", gh.commentEvent(3, "alice", "tofugraph plan"));
    const [p3b] = await finished(3, "plan", 2);
    expect(p3b!.status, p3b!.error ?? "").toBe("succeeded");

    // A new push discards the old plan and releases its reservation.
    commit("sha3b", "a4", "b2");
    gh.pulls.get(3)!.sha = "sha3b";
    await gh.webhook(url, "pull_request", gh.pullEvent("synchronize", 3));
    await until("new plan of #3", async () => (await runsOf(3)).some((r) => r.sha === "sha3b" && r.status === "succeeded"));
    expect((await runsOf(3)).find((r) => r.id === p3b!.id)!.status).toBe("cancelled");

    // unlock releases it again; the transaction ends aborted.
    await gh.webhook(url, "issue_comment", gh.commentEvent(3, "alice", "tofugraph unlock"));
    await until("unlock on #3", async () => gh.comment(3).includes("discarded this pull request's plans"));
    const txs = await api<{ transactions: { status: string; label: string }[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", adminKey);
    expect(txs.body.transactions).toEqual([]);
  });

  it("refuses claims from other repositories and workflows", async () => {
    commit("sha5", "a5", "b2");
    gh.pulls.set(5, { number: 5, sha: "sha5", ref: "five", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const before = gh.dispatches.length;
    gh.onDispatch = () => undefined; // no job picks it up
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 5));
    const d = await until("dispatch for #5", async () => gh.dispatches[before]);
    const [tenant, id] = d.inputs.run!.split("/");
    const claim = (q: string) =>
      fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(url)}&${q}`)
        .then((r) => r.json() as Promise<{ value: string }>)
        .then((t) => fetch(`${url}/api/v1/tenants/${tenant}/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${t.value}` }, body: "{}" }));
    expect((await claim("repo=evil/repo&repo_id=666")).status).toBe(403);
    expect((await claim("workflow=other.yml")).status).toBe(403);
    // A token for another audience is refused.
    const wrongAud = await fetch(`${gh.url}/oidc-token?audience=https://example.com`).then((r) => r.json() as Promise<{ value: string }>);
    expect((await fetch(`${url}/api/v1/tenants/${tenant}/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${wrongAud.value}` } })).status).toBe(401);
    const good = await claim("");
    expect(good.status).toBe(201);
    const { token } = (await good.json()) as { token: string };
    // A run is claimed once.
    expect((await claim("")).status).toBe(409);
    // The run token reaches only its own state.
    expect((await api("GET", "/api/v1/states/acme/other/default", token)).status).toBe(403);
    expect((await api("POST", `/api/v1/tenants/acme/runs/${id}/report`, token, { ok: false, error: "stopped by the test" })).status).toBe(200);
    // The token ends with the run.
    expect((await api("GET", "/api/v1/whoami", token)).status).toBe(401);
  });

  it("fails a run whose workflow ends without reporting", async () => {
    commit("sha6", "a6", "b2");
    gh.pulls.set(6, { number: 6, sha: "sha6", ref: "six", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const before = gh.dispatches.length;
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 6));
    const d = await until("dispatch for #6", async () => gh.dispatches[before]);
    await gh.webhook(url, "workflow_run", {
      action: "completed",
      workflow_run: { id: 77, display_title: `tofugraph ${d.inputs.run}`, conclusion: "cancelled", html_url: `${gh.url}/runs/77` },
    });
    const [p6] = await finished(6, "plan");
    expect(p6).toMatchObject({ status: "failed", error: "the workflow run ended (cancelled) before the run reported back" });
    await until("failure status", async () => gh.latestStatuses("sha6").some((x) => x.context === "tofugraph/plan" && x.state === "failure"));
  });

  it("runs repositories with runner: agent on a self-hosted agent", async () => {
    const agentKey = (await api<{ secret: string; key: { role: string; repos: string[] } }>("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "builder", role: "agent", repos: ["acme/*"] })).body;
    expect(agentKey.key).toMatchObject({ role: "agent", repos: ["acme/*"] });
    const otherKey = (await api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "elsewhere", role: "agent", repos: ["other/*"] })).body.secret;
    expect((await api("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "x", role: "viewer", repos: ["acme/*"] })).status).toBe(400);
    // Agent keys do nothing but take runs.
    expect((await api("GET", "/api/v1/whoami", agentKey.secret)).status).toBe(401);
    expect((await api("GET", "/api/v1/states/acme/app/default", agentKey.secret)).status).toBe(401);

    const logs: string[] = [];
    const agent = new Agent({
      url,
      key: agentKey.secret,
      concurrency: 2,
      log: (l) => logs.push(l),
      runnerCommand: [process.execPath, CLI],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1", TF_CMD: BIN!, TOFUGRAPH_API_KEY: adminKey },
      // Runs must arrive over the WebSocket, not by polling.
      pollMs: 3600_000,
    });
    await agent.start();
    try {
      await until("agent connected", async () => (await api<{ agents: { name: string; connections: number }[] }>("GET", "/api/v1/tenants/acme/agents", adminKey)).body.agents.find((a) => a.name === "builder" && a.connections === 1));

      const before = gh.dispatches.length;
      commit("sha7", "a2", "b7");
      gh.configs.set("sha7", TOFUGRAPH_YML + "runner: agent\n");
      gh.pulls.set(7, { number: 7, sha: "sha7", ref: "seven", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
      await gh.webhook(url, "pull_request", gh.pullEvent("opened", 7));
      const [p7] = await finished(7, "plan");
      expect(p7!.status, JSON.stringify({ p7, logs })).toBe("succeeded");
      expect(p7).toMatchObject({ executor: "agent", agent: "builder" });
      // Nothing went to GitHub Actions, and the agent's GitHub token could only read the one repository.
      expect(gh.dispatches.length).toBe(before);
      expect(gh.tokenRequests.at(-1)).toEqual({ repository_ids: [100], permissions: { contents: "read" } });
      expect(gh.comment(7)).toContain("| app | app/default | +0 ~1 -0 |");

      await gh.webhook(url, "issue_comment", gh.commentEvent(7, "alice", "tofugraph apply"));
      const [a7] = await finished(7, "apply");
      expect(a7!.status, JSON.stringify({ a7, logs })).toBe("succeeded");
      expect((await state())["terraform_data.b"]).toBe("b7");
      expect(logs.some((l) => l.startsWith("[acme/infra#7 app apply]"))).toBe(true);
    } finally {
      await agent.stop();
    }

    // A run for an agent waits in the queue: an agent key for other repositories cannot claim it, and neither can a workflow.
    commit("sha8", "a2", "b8");
    gh.configs.set("sha8", TOFUGRAPH_YML + "runner: agent\n");
    gh.pulls.set(8, { number: 8, sha: "sha8", ref: "eight", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 8));
    const queued = await until("queued run", async () => (await api<{ runs: { run: string; repo: string }[] }>("GET", "/api/v1/agent/runs", agentKey.secret)).body.runs[0]);
    expect(queued.repo).toBe("acme/infra");
    expect((await api<{ runs: unknown[] }>("GET", "/api/v1/agent/runs", otherKey)).body.runs).toEqual([]);
    const [, id] = queued.run.split("/");
    expect((await api("POST", `/api/v1/tenants/acme/runs/${id}/claim`, otherKey)).status).toBe(403);
    const oidc = await fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(url)}`).then((r) => r.json() as Promise<{ value: string }>);
    const viaActions = await fetch(`${url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: "{}" });
    expect(viaActions.status).toBe(409);
    expect(((await viaActions.json()) as { error: string }).error).toContain("self-hosted agent");
    await gh.webhook(url, "issue_comment", gh.commentEvent(8, "alice", "tofugraph unlock"));
  });
});
