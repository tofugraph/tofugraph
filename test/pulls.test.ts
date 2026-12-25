// Pull request plans and applies, end to end: the built Worker, a fake
// GitHub, and real OpenTofu or Terraform run by "tofugraph runner" the way
// the GitHub Actions workflow runs it, or by a self-hosted agent.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Agent } from "../src/cli/agent";
import { BIN, CLI, Harness, ok, run, TOFUGRAPH_YML, until, baseEnv } from "./harness";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
let url = "";
let adminKey = "";
const api = <T = unknown>(...a: Parameters<Harness["api"]>) => h.api<T>(...a);
const commit = (sha: string, a: string, b: string) => void h.commit(sha, a, b);
const runsOf = (n: number) => h.runsOf(n);
const finished = (n: number, command: string, count = 1) => h.finished(n, command, count);
const state = () => h.state();
const checkouts = h.checkouts;
const runnerResults = h.runnerResults;

beforeAll(async () => {
  // Run output is sealed like states when the deployment has an encryption key.
  await h.start({ TOFUGRAPH_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") });
  ({ url, adminKey } = h);
});

afterAll(() => h.stop());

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
    expect((await h.finishInstall(otherState, gh.installation, "acme-owner")).status).toBe(403);

    const install = await api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", adminKey, { account: "acme" });
    expect(install.status).toBe(201);
    expect(install.body.url).toContain(`${gh.url}/apps/tofugraph-test/installations/new?state=`);
    const state = new URL(install.body.url).searchParams.get("state")!;
    // Only someone who administers the installation's account can link it: not a member of the organization, nor someone else.
    gh.orgRoles.set("acme/acme-member", "member");
    for (const user of ["acme-member", "mallory"]) {
      const refused = await h.finishInstall(state, gh.installation, user);
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain("<code>acme</code>");
    }
    // Nor without signing in.
    const noCode = await fetch(`${url}/github/installed?installation_id=${gh.installation}&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    const authState = new URL(noCode.headers.get("location")!).searchParams.get("state")!;
    expect((await fetch(`${url}/github/authorized?error=access_denied&state=${encodeURIComponent(authState)}`)).status).toBe(403);
    // The ticket of a sign-in works once.
    expect((await fetch(`${url}/github/authorized?code=x&state=${encodeURIComponent(authState)}`)).status).toBe(400);
    const linked = await h.finishInstall(state, gh.installation, "acme-owner");
    expect(linked.status, await linked.clone().text()).toBe(200);
    const audit = await api<{ events: { action: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", adminKey);
    expect(audit.body.events.find((e) => e.action === "github.install")!.detail).toBe("acme, confirmed by github:acme-owner");
    const status = await api<{ installations: { id: number; account: string }[] }>("GET", "/api/v1/tenants/acme/github", adminKey);
    expect(status.body.installations).toMatchObject([{ id: gh.installation, account: "acme" }]);

    // A tenant admin cannot take someone else's unlinked installation by naming its account and id.
    gh.installations.set(8, { login: "victim", type: "Organization" });
    gh.installations.set(9, { login: "solo", type: "User" });
    const linkFor = async (account: string) =>
      new URL((await api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", adminKey, { account })).body.url).searchParams.get("state")!;
    const victim = await linkFor("victim");
    expect((await h.finishInstall(victim, 8, "mallory")).status).toBe(403);
    const solo = await linkFor("solo");
    expect((await h.finishInstall(solo, 9, "mallory")).status).toBe(403);
    // The owner of a personal account can link its installation.
    expect((await h.finishInstall(solo, 9, "Solo")).status).toBe(200);
    const after = await api<{ installations: { id: number }[] }>("GET", "/api/v1/tenants/acme/github", adminKey);
    expect(after.body.installations.map((i) => i.id).sort()).toEqual([7, 9]);

    const wf = await api<{ path: string; content: string }>("GET", "/api/v1/tenants/acme/github/workflow", adminKey);
    expect(wf.body.path).toBe(".github/workflows/tofugraph.yml");
    expect(wf.body.content).toContain(`TOFUGRAPH_URL: ${url}`);
    expect(wf.body.content).not.toContain("npx");
    // The job runs the runner this server serves, and only if its hash is the one in the file.
    const runner = await fetch(`${url}/api/v1/runner.js`);
    const sha = createHash("sha256").update(new Uint8Array(await runner.arrayBuffer())).digest("hex");
    expect(runner.headers.get("x-tofugraph-sha256")).toBe(sha);
    type Step = { run?: string; shell?: string; env?: Record<string, string>; if?: unknown; "continue-on-error"?: unknown; "timeout-minutes"?: unknown };
    const steps = (parse(wf.body.content) as { jobs: { run: { steps: Step[] } } }).jobs.run.steps;
    const file = '"$RUNNER_TEMP/tofugraph-runner.mjs"';
    const check = `echo "${sha}  $RUNNER_TEMP/tofugraph-runner.mjs" | sha256sum --check --strict -`;
    const download = steps.findIndex((s) => s.run?.includes("/api/v1/runner.js"));
    const start = steps.findIndex((s) => s.run?.includes("node "));
    expect(download).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(download);
    expect(steps.filter((s) => s.run?.includes("tofugraph-runner.mjs"))).toHaveLength(2);
    // The download has a time limit, and the hash is checked after it and again right before node runs the file.
    expect(steps[download]!.run!.trim().split("\n")).toEqual([
      `curl -fsS --connect-timeout 20 --max-time 60 --retry 3 --retry-max-time 180 -o ${file} "${url}/api/v1/runner.js"`,
      check,
    ]);
    expect(steps[download]!["timeout-minutes"]).toBe(5);
    expect(steps[start]!.run!.trim().split("\n")).toEqual([check, `node ${file}`]);
    expect(steps[start]!.env).toEqual({ TOFUGRAPH_URL: url, TOFUGRAPH_RUN: "${{ inputs.run }}", TOFUGRAPH_RECOVERY_DIR: "${{ runner.temp }}/tofugraph-recovery" });
    // When the job fails, what the runner left in that directory is kept as an artifact, by an action pinned to a commit.
    const keep = steps[start + 1] as Step & { uses?: string; with?: Record<string, string> };
    expect(keep.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(keep.if).toBe("failure() || cancelled()");
    // The runner's step ends before the job, so that this step has time to run.
    expect(steps[start]!["timeout-minutes"]).toBe(345);
    expect((parse(wf.body.content) as { jobs: { run: { "timeout-minutes": number } } }).jobs.run["timeout-minutes"]).toBe(360);
    expect(keep.with).toEqual({ name: "tofugraph-recovery", path: "${{ runner.temp }}/tofugraph-recovery", "if-no-files-found": "ignore" });
    for (const s of [steps[download]!, steps[start]!]) {
      // GitHub runs shell: bash with -e, so a failed check ends the step and the job.
      expect(s.shell).toBe("bash");
      expect(s.if).toBeUndefined();
      expect(s["continue-on-error"]).toBeUndefined();
    }
    // Run the two steps the way GitHub runs them.
    const tools = spawnSync("sh", ["-c", "command -v curl && command -v sha256sum"]).status === 0;
    if (tools) {
      const temp = mkdtempSync(join(tmpdir(), "tofugraph-job-"));
      const job = (script: string) => {
        writeFileSync(join(temp, "step.sh"), script);
        const env = { ...process.env, RUNNER_TEMP: temp, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, TOFUGRAPH_RUN: "" };
        return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(temp, "step.sh")], { env, encoding: "utf8" });
      };
      expect(job(steps[download]!.run!).status).toBe(0);
      // A file written for another server version stops the job at the download.
      expect(job(steps[download]!.run!.replaceAll(sha, "0".repeat(64))).status).not.toBe(0);
      // A runner replaced by a step in between is not run.
      const ran = join(temp, "ran");
      const other = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\n`;
      writeFileSync(join(temp, "tofugraph-runner.mjs"), other);
      expect(job(steps[start]!.run!).status).not.toBe(0);
      expect(existsSync(ran)).toBe(false);
      // With its own hash in the file, the same runner does run, so the check above is what stopped it.
      const otherSha = createHash("sha256").update(other).digest("hex");
      expect(job(steps[start]!.run!.replaceAll(sha, otherSha)).status).toBe(0);
      expect(existsSync(ran)).toBe(true);
    }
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
    gh.permissions.set("carol", "write");

    // #1 changes a (and c, which depends on it); #2 changes b.
    commit("sha1", "a2", "b1");
    commit("sha2", "a1", "b2");
    commit("sha3", "a3", "b1");
    commit("sha4", "a1", "b1");
    gh.pulls.set(1, { number: 1, sha: "sha1", ref: "one", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
    // None of these approvals count: a reader's, a writer's on an earlier commit, and one from an account
    // that is not a collaborator, whose permission is not even looked up.
    // erin can write, but GitHub calls her a contributor, as it does organization members whose membership is private.
    gh.permissions.set("erin", "write");
    gh.pulls.set(2, {
      number: 2,
      sha: "sha2",
      ref: "two",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [
        { user: "bob", state: "APPROVED" },
        { user: "carol", state: "APPROVED", commit: "sha2-earlier" },
        { user: "dave", state: "APPROVED", association: "NONE" },
      ],
    });
    gh.pulls.set(3, { number: 3, sha: "sha3", ref: "three", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    gh.pulls.set(4, { number: 4, sha: "sha4", ref: "four", files: ["README.md"], mergeable: true, reviews: [] });

    expect((await gh.webhook(url, "pull_request", gh.pullEvent("opened", 1))).status).toBe(202);
    expect((await gh.webhook(url, "pull_request", gh.pullEvent("opened", 2))).status).toBe(202);
    const [p1] = await finished(1, "plan");
    const [p2] = await finished(2, "plan");
    expect(p1!.status, JSON.stringify({ p1, runner: runnerResults.map((r) => r.stderr) })).toBe("succeeded");
    expect(p2!.status, p2!.error ?? "").toBe("succeeded");
    // Plans run on the default branch's workflow, with the pull request's commit as input.
    expect(gh.dispatches[0]).toMatchObject({ workflow: "tofugraph.yml", ref: "main", inputs: { sha: "sha1" } });
    // The plan links to its job's page, as GitHub gives it.
    expect(gh.comment(1)).toMatch(/\| app \| app\/default \| \[\+0 ~2 -0\]\(https:\/\/github\.example\/acme\/infra\/actions\/runs\/\d+\) \|/);
    expect(gh.comment(1)).toContain("waiting for `tofugraph apply`");
    // The plan's output, stored sealed, reads back in the run and the comment; a list of runs leaves it out.
    expect(p1!.output).toBeNull();
    const one = await api<{ output: string }>("GET", `/api/v1/tenants/acme/runs/${p1!.id}`, adminKey);
    expect(one.body.output).toMatch(/Plan: 0 to add, 2 to change, 0 to destroy/);
    expect(gh.comment(1)).toMatch(/Plan: 0 to add, 2 to change, 0 to destroy/);
    // The job's log is in color; what the runner reports is not, and the comment shows it as a diff.
    await until("the jobs of #1 and #2", async () => runnerResults.length === 2);
    for (const r of runnerResults) expect(r.stdout).toMatch(/^\s*\x1b\[[^]*Initializing[^]*\x1b\[33m~\x1b\[0m/);
    expect(one.body.output).not.toContain("\x1b");
    expect(one.body.output).toMatch(/^  ~ resource "/m);
    expect(gh.comment(1)).toMatch(/```diff\n[^]*^!   resource "/m);
    expect(gh.latestStatuses("sha1")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ context: "tofugraph/plan", state: "success" }),
        expect.objectContaining({ context: "tofugraph/apply", state: "pending" }),
      ]),
    );

    // #3 also changes a, which #1 reserved: its plan fails, names #1 and waits for it.
    h.runnerEnv.NO_COLOR = "1";
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 3));
    const [p3] = await finished(3, "plan");
    delete h.runnerEnv.NO_COLOR;
    await until("the job of #3", async () => runnerResults.length === 3);
    expect(runnerResults[2]!.stdout).toMatch(/^\s*Initializing/);
    expect(runnerResults[2]!.stdout).not.toContain("\x1b");
    expect(p3!.status).toBe("failed");
    expect(p3!.error).toContain("terraform_data.a: reserved by acme/infra#1 (app)");
    expect(gh.comment(3)).toContain("app changes ` terraform_data.a ` and 1 more, which #1 reserved first.");

    // #4 touches no project: its statuses pass, and it gets a comment only once there is something to tell it.
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 4));
    await until("statuses of #4", async () => gh.latestStatuses("sha4").length === 2);
    expect(gh.latestStatuses("sha4")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ context: "tofugraph/plan", state: "success", description: "no project changed" }),
        expect.objectContaining({ context: "tofugraph/apply", state: "success" }),
      ]),
    );
    expect(gh.comment(4)).toBe("");
    // Nor does a new push get one.
    commit("sha4b", "a1", "b1");
    gh.pulls.get(4)!.sha = "sha4b";
    await gh.webhook(url, "pull_request", gh.pullEvent("synchronize", 4));
    await until("statuses of #4 after a push", async () => gh.latestStatuses("sha4b").length === 2);
    expect(gh.comment(4)).toBe("");
    expect((await runsOf(4)).length).toBe(0);
    await gh.webhook(url, "issue_comment", gh.commentEvent(4, "alice", "tofugraph plan"));
    await until("answer on #4", async () => gh.comment(4).includes("no project changed; name one with -p."));
    expect(gh.comment(4)).toContain("No project changed at sha4b.");

    // Readers cannot apply; #2 is not approved.
    await gh.webhook(url, "issue_comment", gh.commentEvent(1, "bob", "tofugraph apply"));
    await until("refusal on #1", async () => gh.comment(1).includes("@bob: `tofugraph apply` refused: it needs write access"));
    await gh.webhook(url, "issue_comment", gh.commentEvent(2, "alice", "tofugraph apply"));
    await until("refusal on #2", async () => gh.comment(2).includes("The pull request is not approved by anyone with write access."));
    expect(gh.requests.filter((r) => r.includes("/permission")).some((r) => r.includes("/dave/"))).toBe(false);

    // A change request from a writer blocks a writer's approval, whatever GitHub calls the reviewer.
    gh.pulls.get(2)!.reviews.push({ user: "erin", state: "CHANGES_REQUESTED", association: "CONTRIBUTOR" }, { user: "carol", state: "APPROVED" });
    await gh.webhook(url, "issue_comment", gh.commentEvent(2, "alice", "tofugraph apply"));
    await until("change request on #2", async () => gh.comment(2).includes("A reviewer requested changes."));

    // Both applies merge into the same state, one after the other, with no lock held.
    gh.pulls.get(2)!.reviews.push({ user: "erin", state: "APPROVED", association: "CONTRIBUTOR" });
    await gh.webhook(url, "issue_comment", gh.commentEvent(1, "alice", "tofugraph apply"));
    await gh.webhook(url, "issue_comment", gh.commentEvent(2, "alice", "tofugraph apply"));
    const [a1] = await finished(1, "apply");
    const [a2] = await finished(2, "apply");
    await until("both applies in color", async () => runnerResults.filter((r) => /\x1b\[[0-9;]*m\s*Apply complete!/.test(r.stdout)).length === 2);
    expect(a1!.status, a1!.error ?? "").toBe("succeeded");
    expect(a2!.status, a2!.error ?? "").toBe("succeeded");
    expect(await state()).toEqual({ "terraform_data.a": "a2", "terraform_data.b": "b2", "terraform_data.c": "a2" });
    expect(gh.comment(1)).toMatch(/\| \[applied\]\(https:\/\/github\.example\/acme\/infra\/actions\/runs\/\d+\) \|/);
    expect(gh.latestStatuses("sha2")).toEqual(expect.arrayContaining([expect.objectContaining({ context: "tofugraph/apply", state: "success" })]));

    // #3 is planned again by itself now that #1 released a, and says that it may undo what #1 applied.
    const [p3b] = await finished(3, "plan", 2);
    expect(p3b!.status, p3b!.error ?? "").toBe("succeeded");
    await until("warning on #3", async () => gh.comment(3).includes("app changes ` terraform_data.a ` and 1 more, which #1 applied. This branch does not have #1's commits"));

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

    // A push that leaves no project changed keeps the comment already posted up to date.
    commit("sha3c", "a1", "b2");
    Object.assign(gh.pulls.get(3)!, { sha: "sha3c", files: ["README.md"] });
    await gh.webhook(url, "pull_request", gh.pullEvent("synchronize", 3));
    await until("comment on #3 after the push", async () => gh.comment(3).includes("No project changed at sha3c."));
    expect(gh.comment(3)).not.toContain("| app |");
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
      fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(url)}&run_id=${d.run_id}&${q}`)
        .then((r) => r.json() as Promise<{ value: string }>)
        .then((t) => fetch(`${url}/api/v1/tenants/${tenant}/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${t.value}` }, body: JSON.stringify({ protocol: 3 }) }));
    expect((await claim("repo=evil/repo&repo_id=666")).status).toBe(403);
    expect((await claim("workflow=other.yml")).status).toBe(403);
    // So is the right workflow file started on another branch, such as one a pusher made with their own copy.
    // The whole reference must match, not just its end.
    expect((await claim(`workflow_ref=${encodeURIComponent("x/.github/workflows/tofugraph.yml@refs/heads/main")}`)).status).toBe(403);
    const otherBranch = await claim("ref=own-base");
    expect(otherBranch.status).toBe(403);
    expect(((await otherBranch.json()) as { error: string }).error).toBe("runs must be claimed from .github/workflows/tofugraph.yml on main");
    // Every job of the workflow can get a token, also the job of another run, such as the plan of a pull request
    // nobody approved, which runs its code: the workflow run the token names must be the one started for this run.
    const withRun = (runId: string) =>
      fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(url)}&run_id=${runId}`)
        .then((r) => r.json() as Promise<{ value: string }>)
        .then((t) => fetch(`${url}/api/v1/tenants/${tenant}/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${t.value}` }, body: JSON.stringify({ protocol: 3 }) }));
    const another = gh.dispatches.find((x) => x.inputs.run !== d.inputs.run)!;
    const stolen = await withRun(another.run_id);
    expect(stolen.status).toBe(403);
    expect(((await stolen.json()) as { error: string }).error).toContain(`was not started for run ${id}`);
    // Nor does a workflow run with the right title count unless it was dispatched from the default branch of this
    // repository, in the tenant's workflow file; nor one GitHub does not know.
    const started = gh.workflowRuns.get(d.run_id)!;
    const variants = [
      { event: "push" },
      { head_branch: "own-base" },
      { path: ".github/workflows/other.yml" },
      { head_repository: { full_name: "mallory/infra" } },
      { display_title: `tofugraph ${tenant}/${id}x` },
    ];
    for (const [i, v] of variants.entries()) {
      gh.workflowRuns.set(String(90000 + i), { ...started, id: 90000 + i, ...v });
      expect((await withRun(String(90000 + i))).status, JSON.stringify(v)).toBe(403);
    }
    expect((await withRun("987654321")).status).toBe(403);
    // A token for another audience is refused.
    const wrongAud = await fetch(`${gh.url}/oidc-token?audience=https://example.com`).then((r) => r.json() as Promise<{ value: string }>);
    expect((await fetch(`${url}/api/v1/tenants/${tenant}/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${wrongAud.value}` } })).status).toBe(401);
    const good = await claim("");
    expect(good.status).toBe(201);
    const { token, run: claimed } = (await good.json()) as { token: string; run: { tx_id: string } };
    // A run is claimed once.
    expect((await claim("")).status).toBe(409);
    // The run token reaches only its own state, and in it only its own transaction.
    expect((await api("GET", "/api/v1/states/acme/other/default", token)).status).toBe(403);
    const S = "/api/v1/states/acme/app/default";
    const mine = `${S}/transactions/${claimed.tx_id}`;
    expect((await api("GET", mine, token)).status).toBe(200);
    expect((await api("PUT", `${mine}/intent`, token, { addresses: [] })).status).toBe(200);
    const theirs = (await api<{ id: string }>("POST", `${S}/transactions`, adminKey, {})).body.id;
    for (const [method, path, body] of [
      ["GET", S],
      ["GET", `${S}/transactions`],
      ["POST", `${S}/transactions`, {}],
      ["GET", `${S}/transactions/${theirs}`],
      ["PUT", `${S}/transactions/${theirs}/plan`, "PLAN"],
      ["POST", `${S}/transactions/${theirs}/abort`, {}],
      ["GET", "/api/v1/tenants/acme/runs"],
      ["GET", "/api/v1/whoami"],
    ] as [string, string, unknown?][]) {
      expect((await api(method, path, token, body)).status, `${method} ${path}`).toBe(403);
    }
    // Through the backend, only with its own transaction.
    const backend = (password: string) => fetch(`${url}/acme/app`, { headers: { authorization: `Basic ${btoa(`x:${password}`)}` } });
    expect((await backend(`${token}#${claimed.tx_id}`)).status).toBe(200);
    expect((await backend(token)).status).toBe(403);
    expect((await backend(`${token}#${theirs}`)).status).toBe(403);
    expect((await api("GET", `${S}/transactions/${theirs}`, adminKey)).status).toBe(200);
    expect((await api("POST", `${S}/transactions/${theirs}/abort`, adminKey, {})).status).toBe(200);
    // A key limited to other states sees none of this state's runs.
    const newKey = async (name: string, states: string[]) => (await api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", adminKey, { name, role: "viewer", states })).body.secret;
    const elsewhere = await newKey("elsewhere", ["other*"]);
    const here = await newKey("here", ["ap?"]);
    expect((await api<{ runs: unknown[] }>("GET", "/api/v1/tenants/acme/runs", elsewhere)).body.runs).toEqual([]);
    expect((await api("GET", `/api/v1/tenants/acme/runs/${id}`, elsewhere)).status).toBe(404);
    const seen = await api<{ runs: { id: string; state: string; workspace: string }[] }>("GET", "/api/v1/tenants/acme/runs?limit=1", here);
    expect(seen.body.runs).toEqual([expect.objectContaining({ id, state: "app", workspace: "default" })]);
    expect((await api("GET", `/api/v1/tenants/acme/runs/${id}`, here)).status).toBe(200);
    // The run's log is its workflow run's page as GitHub gives it, not an address the runner names.
    expect((await api<{ log_url: string }>("GET", `/api/v1/tenants/acme/runs/${id}`, adminKey)).body.log_url).toBe(started.html_url);
    const report = { ok: false, error: "stopped by the test", log_url: "https://evil.example/x) @acme/admins [y](javascript:alert(1)" };
    expect((await api("POST", `/api/v1/tenants/acme/runs/${id}/report`, token, report)).status).toBe(200);
    expect((await api<{ log_url: string }>("GET", `/api/v1/tenants/acme/runs/${id}`, adminKey)).body.log_url).toBe(started.html_url);
    expect(gh.comment(5)).not.toContain("evil.example");
    // The token ends with the run: for a while it may only repeat its report, in case the runner lost the answer.
    expect((await api("GET", "/api/v1/whoami", token)).status).toBe(403);
    expect((await api("GET", `${S}/transactions/${claimed.tx_id}`, token)).status).toBe(403);
    expect((await api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${id}/report`, token, { ok: true })).body.status).toBe("failed");
  });

  it("fails a run whose workflow ends without reporting", async () => {
    commit("sha6", "a6", "b2");
    gh.pulls.set(6, { number: 6, sha: "sha6", ref: "six", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const before = gh.dispatches.length;
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 6));
    const d = await until("dispatch for #6", async () => gh.dispatches[before]);
    // A copy of the workflow on another branch, with the same title, does not end the run.
    await gh.webhook(url, "workflow_run", {
      action: "completed",
      workflow_run: { id: 76, event: "workflow_dispatch", head_branch: "own-base", head_repository: { full_name: "acme/infra" }, path: ".github/workflows/tofugraph.yml", display_title: `tofugraph ${d.inputs.run}`, conclusion: "failure", html_url: `${gh.url}/runs/76` },
    });
    // Nor does one from a fork's pull request whose branch is also called main.
    await gh.webhook(url, "workflow_run", {
      action: "completed",
      workflow_run: { id: 75, event: "pull_request", head_branch: "main", head_repository: { full_name: "mallory/infra" }, path: ".github/workflows/tofugraph.yml", display_title: `tofugraph ${d.inputs.run}`, conclusion: "failure", html_url: `${gh.url}/runs/75` },
    });
    await new Promise((r) => setTimeout(r, 500));
    expect((await runsOf(6))[0]!.status).toBe("dispatched");
    await gh.webhook(url, "workflow_run", {
      action: "completed",
      workflow_run: { id: 77, event: "workflow_dispatch", head_branch: "main", head_repository: { full_name: "acme/infra" }, path: ".github/workflows/tofugraph.yml", display_title: `tofugraph ${d.inputs.run}`, conclusion: "cancelled", html_url: `${gh.url}/runs/77` },
    });
    const [p6] = await finished(6, "plan");
    expect(p6).toMatchObject({ status: "failed", error: "the workflow run ended (cancelled) before the run reported back" });
    await until("failure status", async () => gh.latestStatuses("sha6").some((x) => x.context === "tofugraph/plan" && x.state === "failure"));
  });

  it("runs repositories with runner: agent on a self-hosted agent", async () => {
    const agentKey = (await api<{ secret: string; key: { id: string; role: string; repos: string[] } }>("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "builder", role: "agent", repos: ["ACME/*"] })).body;
    expect(agentKey.key).toMatchObject({ role: "agent", repos: ["ACME/*"] });
    const otherKey = (await api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "elsewhere", role: "agent", repos: ["other/*"] })).body.secret;
    expect((await api("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "x", role: "viewer", repos: ["acme/*"] })).status).toBe(400);
    expect((await api("POST", "/api/v1/tenants/acme/keys", adminKey, { name: "x", role: "agent", repos: Array.from({ length: 51 }, (_, i) => `acme/r${i}`) })).status).toBe(400);
    // Agent keys do nothing but take runs.
    expect((await api("GET", "/api/v1/whoami", agentKey.secret)).status).toBe(401);
    expect((await api("GET", "/api/v1/states/acme/app/default", agentKey.secret)).status).toBe(401);

    // The runner comes from the base branch: a pull request cannot move its own runs to an agent.
    gh.onDispatch = (d) => void h.actionsJob(d);
    commit("sha7a", "a2", "b7");
    gh.configs.set("sha7a", TOFUGRAPH_YML + "runner: agent\n");
    gh.pulls.set(7, { number: 7, sha: "sha7a", ref: "seven", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 7));
    const [viaActions] = await finished(7, "plan");
    expect(viaActions).toMatchObject({ executor: "actions", status: "succeeded" });
    // Nor can it by choosing a base branch whose file says runner: agent: only the default branch counts.
    commit("sha9", "a2", "b7");
    gh.configs.set("own-base", TOFUGRAPH_YML + "runner: agent\n");
    gh.pulls.set(9, { number: 9, sha: "sha9", ref: "nine", base: "own-base", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 9));
    const [viaBase] = await finished(9, "plan");
    expect(viaBase!.executor).toBe("actions");
    // The workflow runs from the default branch, not from the base the pull request chose.
    expect(gh.dispatches.at(-1)).toMatchObject({ ref: "main", inputs: { sha: "sha9" } });
    gh.configs.delete("own-base");

    // Once the default branch says runner: agent, runs go to the agent.
    gh.configs.set("main", TOFUGRAPH_YML + "runner: agent\n");
    const logs: string[] = [];
    const agent = new Agent({
      url,
      key: agentKey.secret,
      concurrency: 2,
      log: (l) => logs.push(l),
      runnerCommand: [process.execPath, CLI],
      env: { ...baseEnv(), TF_CMD: BIN!, TOFUGRAPH_API_KEY: adminKey },
      // Runs must arrive over the WebSocket, not by polling.
      pollMs: 3600_000,
    });
    await agent.start();
    try {
      await until("agent connected", async () => (await api<{ agents: { id: string; connections: number }[] }>("GET", "/api/v1/tenants/acme/agents", adminKey)).body.agents.find((a) => a.id === agentKey.key.id && a.connections === 1));

      const before = gh.dispatches.length;
      commit("sha7", "a2", "b7");
      gh.pulls.get(7)!.sha = "sha7";
      await gh.webhook(url, "pull_request", gh.pullEvent("synchronize", 7));
      const [p7] = await finished(7, "plan", 2);
      expect(p7!.status, JSON.stringify({ p7, logs })).toBe("succeeded");
      // The key's glob matched although it is spelled in another case.
      expect(p7).toMatchObject({ executor: "agent", agent: agentKey.key.id });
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
    gh.pulls.set(8, { number: 8, sha: "sha8", ref: "eight", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(url, "pull_request", gh.pullEvent("opened", 8));
    const queued = await until("queued run", async () => (await api<{ runs: { run: string; repo: string }[] }>("GET", "/api/v1/agent/runs", agentKey.secret)).body.runs[0]);
    expect(queued.repo).toBe("acme/infra");
    expect((await api<{ runs: unknown[] }>("GET", "/api/v1/agent/runs", otherKey)).body.runs).toEqual([]);
    const [, id] = queued.run.split("/");
    expect((await api("POST", `/api/v1/tenants/acme/runs/${id}/claim`, otherKey)).status).toBe(403);
    const oidc = await fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(url)}`).then((r) => r.json() as Promise<{ value: string }>);
    const viaWorkflow = await fetch(`${url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 3 }) });
    expect(viaWorkflow.status).toBe(409);
    expect(((await viaWorkflow.json()) as { error: string }).error).toContain("self-hosted agent");
    // A failed workflow run whose title names the run does not fail it.
    await gh.webhook(url, "workflow_run", {
      action: "completed",
      workflow_run: { id: 78, path: ".github/workflows/tofugraph.yml", display_title: `tofugraph ${queued.run}`, conclusion: "failure", html_url: `${gh.url}/runs/78` },
    });
    await new Promise((r) => setTimeout(r, 500));
    expect((await runsOf(8)).find((r) => r.id === id)!.status).toBe("dispatched");

    // Turning agents off in the tenant stops the runs of pull requests that are already open.
    const cfg = (await api<{ config: Record<string, unknown> }>("GET", "/api/v1/tenants/acme/orchestration", adminKey)).body.config;
    expect((await api("PUT", "/api/v1/tenants/acme/orchestration", adminKey, { ...cfg, runners: ["actions"] })).status).toBe(200);
    const refused = await api<{ error: string }>("POST", `/api/v1/tenants/acme/runs/${id}/claim`, agentKey.secret);
    expect(refused.status).toBe(403);
    expect((await runsOf(8)).find((r) => r.id === id)).toMatchObject({ status: "failed", error: "agents are not allowed in this tenant" });
    // The default branch's runner: agent is no longer allowed, so its settings are read again as invalid.
    await gh.webhook(url, "issue_comment", gh.commentEvent(8, "alice", "tofugraph plan"));
    await until("plan refused on #8", async () => gh.comment(8).includes("`tofugraph plan` refused: the configuration is invalid.") && gh.comment(8).includes("runner agent is not allowed"));
    expect((await api("PUT", "/api/v1/tenants/acme/orchestration", adminKey, cfg)).status).toBe(200);
    gh.configs.delete("main");
  });

  it("publishes passing statuses on a head that removes the configuration file", async () => {
    gh.onDispatch = () => undefined; // no job picks it up
    try {
      h.commit("rm1", "a9", "b1");
      gh.pulls.set(19, { number: 19, sha: "rm1", ref: "pr19", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
      await gh.webhook(url, "pull_request", gh.pullEvent("opened", 19));
      await until("the first head's statuses", async () => gh.statuses.some((s) => s.sha === "rm1" && s.context === "tofugraph/apply"));
      // The next commit removes .tofugraph.yml.
      h.commit("rm2", "a9", "b1");
      gh.configs.delete("rm2");
      gh.pulls.get(19)!.sha = "rm2";
      await gh.webhook(url, "pull_request", gh.pullEvent("synchronize", 19));
      await until("the new head's statuses", async () =>
        ["tofugraph/plan", "tofugraph/apply"].every((c) => gh.statuses.some((s) => s.sha === "rm2" && s.context === c && s.state === "success")),
      );
    } finally {
      gh.onDispatch = (d) => void h.actionsJob(d);
    }
  });
});
