// A plan applies only under the settings it was planned under, and an apply
// starts only under the settings it was approved under: the default branch's
// .tofugraph.yml and the tenant's settings are read again for every command,
// late deliveries cannot move a pull request back, and the checks
// requirement reads every status and counts only Tofugraph's own as its own.
// The test plays the GitHub Actions jobs itself, so it needs no OpenTofu.

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Dispatch } from "./fakegithub";
import { Harness, TOFUGRAPH_YML, until } from "./harness";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
const T = (tx: string, rest = "", state = "app") => `/api/v1/states/acme/${state}/default/transactions/${tx}${rest}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const WITH_CHECKS = TOFUGRAPH_YML.replace("require: [approved]", "require: [approved, checks]");
const ON_MERGE = TOFUGRAPH_YML + "apply: on_merge\n";

/** Claims a dispatched run as its job would, from the workflow on branch ref. */
async function claimAs(d: Dispatch, ref = "main"): Promise<{ id: string; res: Response }> {
  const oidc = (await (await fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}&ref=${ref}&run_id=${d.run_id}`)).json()) as { value: string };
  const id = d.inputs.run!.split("/")[1]!;
  const res = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 3 }) });
  return { id, res };
}

/** Plays the plan job of the next dispatch: reserves a change, saves a plan and reports. Returns the run's id. */
async function planJob(seen: number, ref = "main", state = "app"): Promise<string> {
  const { id, res } = await claimAs(await until("the plan's dispatch", async () => gh.dispatches[seen]), ref);
  expect(res.status).toBe(201);
  const plan = (await res.json()) as { token: string; run: { tx_id: string } };
  const tx = plan.run.tx_id;
  const reserved = await h.api<{ intent: string[] }>("PUT", T(tx, "/intent", state), plan.token, { addresses: ["terraform_data.a"] });
  expect(reserved.status).toBe(200);
  const saved = await fetch(h.url + T(tx, "/plan", state), { method: "PUT", headers: { authorization: `Bearer ${plan.token}` }, body: `PLAN ${id}` });
  const reported = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${id}/report`, plan.token, {
    ok: true,
    summary: { add: 0, change: 1, destroy: 0, instances: 1 },
    plan_sha256: ((await saved.json()) as { plan_sha256: string }).plan_sha256,
    intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
  });
  expect(reported.body.status).toBe("succeeded");
  return id;
}

/** Opens pull request n at commit sha and plays its plan job. */
async function opened(n: number, sha: string): Promise<string> {
  h.commit(sha, "a2", "b1");
  gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: sha }] });
  const seen = gh.dispatches.length;
  await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
  return planJob(seen);
}

const say = (n: number, text: string) => gh.webhook(h.url, "issue_comment", gh.commentEvent(n, "alice", text));
const refused = (n: number, command: string, why: string) => until(`${command} refused on #${n}`, async () => gh.comment(n).includes(`\`tofugraph ${command}\` refused: ${why}`));

/** Closes pull request n, which discards its plans. */
async function close(n: number) {
  gh.pulls.get(n)!.state = "closed";
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
  await until(`#${n} released`, async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
}

beforeAll(async () => {
  await h.start();
  await h.installApp();
  gh.permissions.set("alice", "write");
  gh.onDispatch = () => undefined; // the test plays the jobs
});

afterAll(() => h.stop());

describe("pull request settings", () => {
  it("are not moved back to an older commit by a late delivery", async () => {
    await opened(1, "p1a");
    const old = gh.pullEvent("synchronize", 1);
    h.commit("p1b", "a3", "b1");
    gh.pulls.get(1)!.sha = "p1b";
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 1));
    const newer = await planJob(seen);
    // The event for the older commit arrives now: the pull request is read as it is, so nothing changes.
    await gh.webhook(h.url, "pull_request", old);
    await new Promise((r) => setTimeout(r, 500));
    expect((await h.runsOf(1)).find((r) => r.id === newer)).toMatchObject({ status: "succeeded", sha: "p1b" });
    expect(gh.dispatches.length).toBe(seen + 1);
    await close(1);
  });

  it("needs a new plan once the default branch changes how the pull request applies, and counts only the App's own statuses", async () => {
    await opened(2, "p2");
    // The default branch adds the checks requirement after the plan: the plan must be made again.
    gh.configs.set("main", WITH_CHECKS);
    await say(2, "tofugraph apply");
    await refused(2, "apply", "how this pull request applies changed since these projects were planned, in the default branch's .tofugraph.yml or the tenant's settings; plan them again: app.");
    const seen = gh.dispatches.length;
    await say(2, "tofugraph plan");
    await planJob(seen);

    // Only Tofugraph's own statuses have reported: no check has.
    await say(2, "tofugraph apply");
    await refused(2, "apply", "No checks have reported on the head commit yet.");
    // A status named like Tofugraph's but set by someone else counts like any other check, even when the App set a newer one of that name.
    gh.statuses.push({ sha: "p2", context: "tofugraph/plan", state: "failure", description: "", creator: "intruder" });
    gh.statuses.push({ sha: "p2", context: "tofugraph/plan", state: "success", description: "", creator: "tofugraph-test[bot]" });
    gh.checkRuns.set("p2", [{ name: "ci", status: "completed", conclusion: "success" }]);
    await say(2, "tofugraph apply");
    await refused(2, "apply", "These checks have not passed: tofugraph/plan.");
    gh.statuses.push({ sha: "p2", context: "tofugraph/plan", state: "success", description: "", creator: "intruder" });
    // More statuses than are read: one of those not read may have failed.
    const many = Array.from({ length: 1000 }, (_, i) => ({ sha: "p2", context: `lint-${i}`, state: "success", description: "", creator: "ci" }));
    gh.statuses.push(...many);
    await say(2, "tofugraph apply");
    await refused(2, "apply", "The head commit has at least 1000 statuses or check runs, as many as Tofugraph reads, so one it did not read may have failed.");
    gh.statuses = gh.statuses.filter((s) => !(many as typeof gh.statuses).includes(s));

    // With every check passed, it applies.
    const before = gh.dispatches.length;
    await say(2, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[before]);
    expect(d.inputs.run).toMatch(/^acme\//);
    gh.configs.delete("main");
  });

  it("starts an apply only under the tenant's settings it was approved under", async () => {
    // Pull request 2's apply was dispatched above and never claimed; the tenant adds an apply team before its job claims it.
    const d = gh.dispatches.at(-1)!;
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], apply_teams: ["acme/deployers"] })).status).toBe(200);
    const { id, res } = await claimAs(d);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("how this pull request applies changed after the apply was approved; comment `tofugraph apply` again.");
    expect((await h.runsOf(2)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"] })).status).toBe(200);
    await close(2);
  });

  it("applies on merge only if the default branch still says so after the merge, with the requirements of both", async () => {
    gh.configs.set("main", ON_MERGE);
    // The default branch stopped applying on merge while the pull request was open, and nothing told the server.
    await opened(3, "p3");
    gh.configs.set("merge3", TOFUGRAPH_YML);
    Object.assign(gh.pulls.get(3)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge3" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 3));
    await until("note on #3", async () => gh.comment(3).includes("Nothing was applied on merge: after the merge, .tofugraph.yml at the commit the merge made does not apply on merge."));

    // It added the checks requirement: the merge must meet it too.
    await opened(4, "p4");
    gh.configs.set("merge4", ON_MERGE.replace("require: [approved]", "require: [approved, checks]"));
    Object.assign(gh.pulls.get(4)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge4" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 4));
    await until("note on #4", async () => gh.comment(4).includes("Nothing was applied on merge: No checks have reported on the head commit yet."));
    for (const n of [3, 4]) expect((await h.runsOf(n)).filter((r) => r.command === "apply")).toEqual([]);
    gh.configs.delete("main");
  });

  it("checks the pull request and the tenant's settings again just before it applies", async () => {
    await opened(5, "p5");
    const settings = (await h.api<{ config: Record<string, unknown> }>("GET", "/api/v1/tenants/acme/orchestration", h.adminKey)).body.config;
    let during: (() => Promise<void> | void) | null = null;
    let at = "/repos/acme/infra/pulls/5/reviews";
    gh.onRequest = async (m, path) => {
      if (during && m === "GET" && path === at) {
        const f = during;
        during = null;
        await f();
      }
    };
    const seen = gh.dispatches.length;
    // A push while the requirements are checked: what was checked is no longer the head.
    during = () => void (gh.pulls.get(5)!.sha = "p5b");
    await say(5, "tofugraph apply");
    await refused(5, "apply", "the pull request changed while the apply was checked; comment again.");
    gh.pulls.get(5)!.sha = "p5";
    // The tenant's settings change and change back while they are checked: they did not hold throughout.
    during = async () => {
      expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { ...settings, apply_teams: ["acme/nobody"] })).status).toBe(200);
      expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, settings)).status).toBe(200);
    };
    await say(5, "tofugraph apply");
    await refused(5, "apply", "the tenant's settings changed while the apply was checked; comment again.");
    // Also when that happens while alice's access is read, before anything else is checked.
    await say(5, "tofugraph help");
    await until("the help on #5", async () => !gh.comment(5).includes("settings changed while"));
    at = "/repos/acme/infra/collaborators/alice/permission";
    const flip = async () => {
      expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { ...settings, apply_teams: ["acme/nobody"] })).status).toBe(200);
      expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, settings)).status).toBe(200);
    };
    during = flip;
    await say(5, "tofugraph apply");
    await refused(5, "apply", "the tenant's settings changed while the apply was checked; comment again.");
    expect(gh.dispatches.length).toBe(seen);
    await close(5);
    // And a merge, while the server reads the pull request as it is now.
    gh.configs.set("main", ON_MERGE);
    await opened(32, "p32");
    const merging = gh.dispatches.length;
    gh.configs.set("merge32", ON_MERGE);
    Object.assign(gh.pulls.get(32)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge32" });
    at = "/repos/acme/infra/pulls/32";
    during = flip;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 32));
    await until("note on #32", async () => gh.comment(32).includes("Nothing was applied on merge: the tenant's settings changed while the merge was checked."));
    gh.onRequest = () => undefined;
    expect(during).toBeNull();
    expect(gh.dispatches.length).toBe(merging);
    gh.configs.delete("main");
    await until("#32 released", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
  });

  it("starts an apply only if the default branch did not change while its claim was checked", async () => {
    await opened(35, "p35");
    const seen = gh.dispatches.length;
    await say(35, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // The default branch adds the checks requirement while the claim reads alice's access.
    let during: (() => void) | null = () => void gh.configs.set("main", WITH_CHECKS);
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        const f = during;
        during = null;
        f();
      }
    };
    try {
      const { id, res } = await claimAs(d);
      expect(during).toBeNull();
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("how this pull request applies changed after the apply was approved; comment `tofugraph apply` again.");
      expect((await h.runsOf(35)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    } finally {
      gh.onRequest = () => undefined;
      gh.configs.delete("main");
    }
    await close(35);
    // Or when another branch becomes the default meanwhile.
    await opened(36, "p36");
    const next = gh.dispatches.length;
    await say(36, "tofugraph apply");
    const d36 = await until("the apply's dispatch", async () => gh.dispatches[next]);
    during = () => void (gh.repo.default_branch = "trunk");
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        const f = during;
        during = null;
        f();
      }
    };
    try {
      const { res } = await claimAs(d36);
      expect(during).toBeNull();
      expect(((await res.json()) as { error: string }).error).toBe("the repository's default branch changed while the run was claimed; run the command again.");
    } finally {
      gh.onRequest = () => undefined;
      gh.repo.default_branch = "main";
    }
    await close(36);
  });

  it("starts an apply only while the default branch still says how it applies", async () => {
    await opened(6, "p6");
    const seen = gh.dispatches.length;
    await say(6, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // The default branch adds the checks requirement after the apply was approved, before its job claims it.
    gh.configs.set("main", WITH_CHECKS);
    const { id, res } = await claimAs(d);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("how this pull request applies changed after the apply was approved; comment `tofugraph apply` again.");
    expect((await h.runsOf(6)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    gh.configs.delete("main");
    await close(6);
  });

  it("applies nothing when a pull request is merged into another branch than the default one", async () => {
    gh.configs.set("main", ON_MERGE);
    h.commit("p10", "a2", "b1");
    gh.pulls.set(10, { number: 10, sha: "p10", ref: "pr10", base: "release", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: "p10" }] });
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 10));
    await planJob(seen);
    // Before the merge, the comment and the apply status say that a merge into this branch applies nothing.
    await until("#10 says a merge into release applies nothing", async () => gh.comment(10).includes("This pull request merges into `release`. Only a merge into the default branch, `main`, applies"));
    expect(gh.comment(10)).toContain("| not applied on merge |");
    expect(gh.latestStatuses("p10").find((s) => s.context === "tofugraph/apply")).toMatchObject({ state: "success", description: "merges into release; only merges into main apply" });
    // The branch it is merged into says to apply on merge, and so does the default branch; the merge still applies nothing.
    gh.configs.set("merge10", ON_MERGE);
    Object.assign(gh.pulls.get(10)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge10" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 10));
    await until("note on #10", async () => gh.comment(10).includes("Nothing was applied on merge: it was merged into `release`, and only a merge into the default branch, `main`, applies."));
    expect(gh.comment(10)).not.toContain("from a new pull request");
    expect((await h.runsOf(10)).filter((r) => r.command === "apply")).toEqual([]);
    // Its plan is discarded, so that its reservations do not stay.
    await until("#10 released", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
    gh.configs.delete("main");
  });

  it("takes late reopen and close events for what the pull request is now, and handles each close once", async () => {
    await opened(8, "p8");
    await close(8);
    // Reopened; a comment notices it before the reopen event arrives, and plans again.
    gh.pulls.get(8)!.state = "open";
    const reopen = gh.pullEvent("reopened", 8);
    let seen = gh.dispatches.length;
    await say(8, "tofugraph help");
    const plan = await planJob(seen);
    // The late reopen event leaves that plan alone.
    await gh.webhook(h.url, "pull_request", reopen);
    await new Promise((r) => setTimeout(r, 500));
    expect((await h.runsOf(8)).find((r) => r.id === plan)).toMatchObject({ status: "succeeded" });
    expect(gh.dispatches.length).toBe(seen + 1);
    await close(8);
    // Reopened again; a late event for its head notices it first, and plans again; the reopen event then changes nothing.
    gh.pulls.get(8)!.state = "open";
    const reopenAgain = gh.pullEvent("reopened", 8);
    seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 8));
    const again = await planJob(seen);
    await gh.webhook(h.url, "pull_request", reopenAgain);
    await new Promise((r) => setTimeout(r, 500));
    expect((await h.runsOf(8)).find((r) => r.id === again)).toMatchObject({ status: "succeeded" });
    expect(gh.dispatches.length).toBe(seen + 1);
    await close(8);

    // Closed, then reopened and merged before the close event arrives: that event is taken for the merge, once.
    gh.configs.set("main", ON_MERGE);
    await opened(9, "p9");
    gh.pulls.get(9)!.state = "closed";
    const late = gh.pullEvent("closed", 9);
    gh.configs.set("merge9", ON_MERGE);
    Object.assign(gh.pulls.get(9)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge9" });
    seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", late);
    await until("the apply's dispatch", async () => gh.dispatches[seen]);
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 9));
    await new Promise((r) => setTimeout(r, 500));
    const runs = await h.runsOf(9);
    expect(runs.filter((r) => r.command === "apply")).toHaveLength(1);
    expect(gh.dispatches.length).toBe(seen + 1);
    gh.configs.delete("main");
    // Nothing claims the apply here: its plan is discarded so that it reserves nothing for the next tests.
    const tx = runs.find((r) => r.command === "plan" && r.status === "succeeded")!.tx_id!;
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, {})).status).toBe(200);

    // A second delivery of a merge's event does nothing, even once what kept the merge from applying no longer holds.
    gh.configs.set("main", ON_MERGE);
    await opened(11, "p11");
    gh.pulls.get(11)!.reviews = [];
    gh.configs.set("merge11", ON_MERGE);
    Object.assign(gh.pulls.get(11)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge11" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 11));
    await until("note on #11", async () => gh.comment(11).includes("Nothing was applied on merge: The pull request is not approved by anyone with write access."));
    gh.pulls.get(11)!.reviews = [{ user: "alice", state: "APPROVED", commit: "p11" }];
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 11));
    await new Promise((r) => setTimeout(r, 1000));
    expect((await h.runsOf(11)).filter((r) => r.command === "apply")).toEqual([]);
    // Nor does it change what the pull request says about the merge.
    expect(gh.comment(11)).toContain("Nothing was applied on merge: The pull request is not approved by anyone with write access.");
    gh.configs.delete("main");
  });

  it("lets a run be claimed only by a runner the tenant allows, through the installation linked to the tenant", async () => {
    h.commit("p7", "a2", "b1");
    gh.pulls.set(7, { number: 7, sha: "p7", ref: "pr7", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    let seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 7));
    let d = await until("the plan's dispatch", async () => gh.dispatches[seen]);
    // GitHub Actions is no longer allowed once the plan was dispatched.
    const settings = (await h.api<{ config: Record<string, unknown> }>("GET", "/api/v1/tenants/acme/orchestration", h.adminKey)).body.config;
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { ...settings, runners: ["agent"], runner: "agent" })).status).toBe(200);
    let c = await claimAs(d);
    expect(c.res.status).toBe(403);
    expect(((await c.res.json()) as { error: string }).error).toBe("runner actions is no longer allowed in this tenant; allowed: agent.");
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, settings)).status).toBe(200);

    // The App is uninstalled: a run dispatched before cannot be claimed.
    seen = gh.dispatches.length;
    await say(7, "tofugraph plan");
    d = await until("the plan's dispatch", async () => gh.dispatches[seen]);
    await gh.webhook(h.url, "installation", { action: "deleted" });
    c = await claimAs(d);
    expect(c.res.status).toBe(403);
    expect(((await c.res.json()) as { error: string }).error).toBe("the GitHub App installation of acme/infra is no longer linked to this tenant.");

    // Installed and linked again, as a new installation: a comment on the same commit runs through it.
    gh.installations.set(8, { login: "acme", type: "Organization" });
    gh.installation = 8;
    const install = await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account: "acme" });
    expect((await h.finishInstall(new URL(install.body.url).searchParams.get("state")!, 8, "acme-owner")).status).toBe(200);
    seen = gh.dispatches.length;
    await say(7, "tofugraph plan");
    await planJob(seen);
    await close(7);
  });
});

describe("what a command and a claim go by", () => {
  const TWO = TOFUGRAPH_YML + "  - name: app2\n    dir: infra/app2\n    state: app2\n";

  it("refuses an apply when GitHub finds merge conflicts while the apply is checked", async () => {
    const n = 40;
    h.commit("p40", "a2", "b1", TOFUGRAPH_YML.replace("require: [approved]", "require: [approved, mergeable]"));
    gh.pulls.set(n, { number: n, sha: "p40", ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: "p40" }] });
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
    await planJob(seen);
    // The base branch moves while the reviews are read, and GitHub finds conflicts with it.
    let moved = false;
    gh.onRequest = (m, path) => {
      if (m === "GET" && path === `/repos/acme/infra/pulls/${n}/reviews`) {
        gh.pulls.get(n)!.mergeable = false;
        moved = true;
      }
    };
    const before = gh.dispatches.length;
    await say(n, "tofugraph apply");
    await refused(n, "apply", "The pull request has merge conflicts.");
    gh.onRequest = () => undefined;
    expect(moved).toBe(true);
    expect(gh.dispatches.length).toBe(before);
    await close(n);
  });

  it("refuses an apply when GitHub works out mergeability again while the apply is checked", async () => {
    const n = 41;
    h.commit("p41", "a2", "b1", TOFUGRAPH_YML.replace("require: [approved]", "require: [approved, mergeable]"));
    gh.pulls.set(n, { number: n, sha: "p41", ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: "p41" }] });
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
    await planJob(seen);
    // The base branch moves while the reviews are read, and GitHub has not worked out the new mergeability yet.
    gh.onRequest = (m, path) => {
      if (m === "GET" && path === `/repos/acme/infra/pulls/${n}/reviews`) gh.pulls.get(n)!.mergeable = null;
    };
    const before = gh.dispatches.length;
    await say(n, "tofugraph apply");
    await refused(n, "apply", "GitHub is still checking whether the pull request can be merged");
    gh.onRequest = () => undefined;
    expect(gh.dispatches.length).toBe(before);
    await close(n);
  });

  it("starts and claims workflows on the branch GitHub names as the default now, not on the one a late comment names", async () => {
    await opened(20, "p20");
    // The default branch is renamed; a comment sent before that arrives now, and names the old one.
    gh.repo.default_branch = "trunk";
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(20, "alice", "tofugraph plan"), { ...gh.repo, default_branch: "main" });
    const d = await until("the plan's dispatch", async () => gh.dispatches[seen]);
    expect(d.ref).toBe("trunk");
    const c = await claimAs(d, "main");
    expect(c.res.status).toBe(403);
    expect(((await c.res.json()) as { error: string }).error).toBe("runs must be claimed from .github/workflows/tofugraph.yml on trunk");
    await planJob(seen, "trunk");
    gh.repo.default_branch = "main";
    await close(20);
  });

  it("does not run a command when the head moves while the comment reads the settings", async () => {
    await opened(21, "p21");
    // Pushed twice: the comment sees the first push, and the second lands while the settings are read.
    h.commit("p21b", "a3", "b1");
    h.commit("p21c", "a4", "b1");
    gh.pulls.get(21)!.sha = "p21b";
    let during: (() => void) | null = () => void (gh.pulls.get(21)!.sha = "p21c");
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/contents/.tofugraph.yml") {
        const f = during;
        during = null;
        f();
      }
    };
    const seen = gh.dispatches.length;
    await say(21, "tofugraph plan");
    await until("the settings read", async () => during === null);
    await new Promise((r) => setTimeout(r, 1000));
    gh.onRequest = () => undefined;
    // Neither run nor refused: the command is dropped, as a comment on a commit that is no longer the head.
    expect(gh.dispatches.length).toBe(seen);
    expect(gh.comment(21)).not.toContain("refused");
    // The push's event plans the head it brings.
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 21));
    await planJob(seen);
    expect((await h.runsOf(21)).filter((r) => r.command === "plan").map((r) => r.sha).sort()).toEqual(["p21", "p21c"]);
    await close(21);
  });

  it("keeps a project planned by name listed when an event for the same head arrives late", async () => {
    h.commit("p22", "a2", "b1", TWO);
    gh.pulls.set(22, { number: 22, sha: "p22", ref: "pr22", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: "p22" }] });
    let seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 22));
    await planJob(seen);
    // app2 is not in the diff, and is planned by name.
    seen = gh.dispatches.length;
    await say(22, "tofugraph plan -p app2");
    const plan = await planJob(seen, "main", "app2");
    // A late event for the same head leaves it listed, so it can still be applied.
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 22));
    await new Promise((r) => setTimeout(r, 500));
    seen = gh.dispatches.length;
    await say(22, "tofugraph apply -p app2");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    expect(d.inputs.run).toMatch(/^acme\//);
    // Nothing claims the apply here: its plan is discarded so that it reserves nothing for the next tests.
    const tx = (await h.runsOf(22)).find((r) => r.id === plan)!.tx_id!;
    expect((await h.api("POST", T(tx, "/abort", "app2"), h.adminKey, {})).status).toBe(200);
    await close(22);
  });

  it("does not claim an apply when the installation is unlinked while the claim is checked", async () => {
    await opened(23, "p23");
    const seen = gh.dispatches.length;
    await say(23, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // Unlinked while the claim reads how the default branch applies.
    let during: (() => Promise<unknown>) | null = () => gh.webhook(h.url, "installation", { action: "deleted" });
    gh.onRequest = async (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/contents/.tofugraph.yml") {
        const f = during;
        during = null;
        await f();
      }
    };
    const { id, res } = await claimAs(d);
    gh.onRequest = () => undefined;
    expect(during).toBeNull();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("the GitHub App installation of acme/infra is no longer linked to this tenant.");
    expect((await h.runsOf(23)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    gh.installations.set(9, { login: "acme", type: "Organization" });
    gh.installation = 9;
    const install = await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account: "acme" });
    expect((await h.finishInstall(new URL(install.body.url).searchParams.get("state")!, 9, "acme-owner")).status).toBe(200);
    await close(23);
  });

  it("does not apply on merge a plan made before the default branch changed how it applies", async () => {
    gh.configs.set("main", ON_MERGE);
    await opened(24, "p24");
    // The default branch adds the checks requirement after the plan, and the head's checks pass.
    const checked = WITH_CHECKS + "apply: on_merge\n";
    gh.configs.set("main", checked);
    gh.configs.set("merge24", checked);
    gh.checkRuns.set("p24", [{ name: "ci", status: "completed", conclusion: "success" }]);
    Object.assign(gh.pulls.get(24)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge24" });
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 24));
    await until("note on #24", async () =>
      gh.comment(24).includes("These projects were not applied on merge, because the default branch changed how this pull request applies after they were planned: app."),
    );
    // Its plan is discarded, so that it reserves nothing.
    await until("#24 released", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
    expect(gh.dispatches.length).toBe(seen);
    expect((await h.runsOf(24)).filter((r) => r.command === "apply")).toEqual([]);
    gh.configs.delete("main");
  });

  it("checks the person who asked for an apply and the pull request again when its workflow claims it", async () => {
    await opened(30, "p30");
    let seen = gh.dispatches.length;
    await say(30, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // alice loses write access before the workflow claims the run.
    gh.permissions.set("alice", "read");
    const { id, res } = await claimAs(d);
    gh.permissions.set("alice", "write");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("@alice no longer has write access to the repository.");
    expect((await h.runsOf(30)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    // GitHub works out again whether the pull request can be merged when the workflow claims the next apply; the
    // comment found it could be, so the apply starts.
    seen = gh.dispatches.length;
    await say(30, "tofugraph apply");
    const again = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    gh.pulls.get(30)!.mergeable = null;
    const next = await claimAs(again);
    expect(next.res.status).toBe(201);
    const claimed = (await next.res.json()) as { token: string; run: { tx_id: string } };
    expect((await h.api("POST", T(claimed.run.tx_id, "/abort"), h.adminKey, {})).status).toBe(200);
    await h.api("POST", `/api/v1/tenants/acme/runs/${next.id}/report`, claimed.token, { ok: false, error: "stopped by the test" });
    await close(30);
  });

  it("cancels an apply that no workflow claimed yet when the pull request is closed", async () => {
    await opened(31, "p31");
    const seen = gh.dispatches.length;
    await say(31, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    await close(31);
    const id = d.inputs.run!.split("/")[1]!;
    expect((await h.runsOf(31)).find((r) => r.id === id)).toMatchObject({ status: "cancelled" });
    expect((await claimAs(d)).res.status).toBe(409);
  });

  it("does not claim a run when the tenant's workflow changes while the default branch is read", async () => {
    h.commit("p26", "a2", "b1");
    gh.pulls.set(26, { number: 26, sha: "p26", ref: "pr26", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 26));
    const d = await until("the plan's dispatch", async () => gh.dispatches[seen]);
    const settings = (await h.api<{ config: Record<string, unknown> }>("GET", "/api/v1/tenants/acme/orchestration", h.adminKey)).body.config;
    // Another workflow file becomes the tenant's while the claim reads the default branch.
    let during: (() => Promise<unknown>) | null = () => h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { ...settings, workflow: "other.yml" });
    gh.onRequest = async (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra") {
        const f = during;
        during = null;
        await f();
      }
    };
    const { id, res } = await claimAs(d);
    gh.onRequest = () => undefined;
    expect(during).toBeNull();
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, settings)).status).toBe(200);
    expect(((await res.json()) as { error: string }).error).toBe("the tenant's settings changed while the run was claimed; run the command again.");
    expect(res.status).toBe(403);
    expect((await h.runsOf(26)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    await close(26);
  });

  it("does not claim an apply when the default branch changes while its settings are read", async () => {
    await opened(27, "p27");
    const seen = gh.dispatches.length;
    await say(27, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // The claim checked the workflow on main; trunk becomes the default while main's settings are read.
    let during: (() => void) | null = () => void (gh.repo.default_branch = "trunk");
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/contents/.tofugraph.yml") {
        const f = during;
        during = null;
        f();
      }
    };
    const { id, res } = await claimAs(d);
    gh.onRequest = () => undefined;
    gh.repo.default_branch = "main";
    expect(during).toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe("the repository's default branch changed while the run was claimed; run the command again.");
    expect(res.status).toBe(403);
    expect((await h.runsOf(27)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    await close(27);
  });

  it("does not apply on merge a plan made before the default branch dropped a requirement", async () => {
    gh.configs.set("main", WITH_CHECKS + "apply: on_merge\n");
    gh.checkRuns.set("p28", [{ name: "ci", status: "completed", conclusion: "success" }]);
    await opened(28, "p28");
    gh.configs.set("main", ON_MERGE);
    gh.configs.set("merge28", ON_MERGE);
    Object.assign(gh.pulls.get(28)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge28" });
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 28));
    await until("note on #28", async () =>
      gh.comment(28).includes("These projects were not applied on merge, because the default branch changed how this pull request applies after they were planned: app."),
    );
    await until("#28 released", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
    expect(gh.dispatches.length).toBe(seen);
    gh.configs.delete("main");
  });

  it("runs a command under the runner the default branch names after the commenter's access was checked", async () => {
    const manual = TOFUGRAPH_YML + "    autoplan: false\n";
    h.commit("p29", "a2", "b1", manual);
    gh.pulls.set(29, { number: 29, sha: "p29", ref: "pr29", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    // The comment is the first the server hears of the pull request; the runner changes while alice's access is read.
    let during: (() => void) | null = () => void gh.configs.set("main", TOFUGRAPH_YML + "runner: agent\n");
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        const f = during;
        during = null;
        f();
      }
    };
    const seen = gh.dispatches.length;
    await say(29, "tofugraph plan");
    await until("the plan", async () => (await h.runsOf(29)).find((r) => r.command === "plan"));
    gh.onRequest = () => undefined;
    expect(during).toBeNull();
    expect((await h.runsOf(29)).map((r) => r.executor)).toEqual(["agent"]);
    expect(gh.dispatches.length).toBe(seen);
    gh.configs.delete("main");
    await close(29);
  });

  it("does not start a plan on the runner the default branch stopped naming after it was queued", async () => {
    h.commit("p31", "a2", "b1");
    gh.pulls.set(31, { number: 31, sha: "p31", ref: "pr31", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    // The comment is the first the server hears of the pull request: its plan is queued for GitHub Actions, and the
    // runner changes while alice's access is read.
    let during: (() => void) | null = () => void gh.configs.set("main", TOFUGRAPH_YML + "runner: agent\n");
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        const f = during;
        during = null;
        f();
      }
    };
    const seen = gh.dispatches.length;
    await say(31, "tofugraph apply");
    const d = await until("the plan's dispatch", async () => gh.dispatches[seen]);
    await refused(31, "apply", "");
    gh.onRequest = () => undefined;
    expect(during).toBeNull();
    const { id, res } = await claimAs(d);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("now runs commands on a self-hosted agent");
    expect((await h.runsOf(31)).find((r) => r.id === id)!.status).toBe("failed");
    gh.configs.delete("main");
    await close(31);
  });

  it("keeps projects planned by name listed while the default branch's settings are invalid", async () => {
    h.commit("p32", "a2", "b1", TWO);
    gh.pulls.set(32, { number: 32, sha: "p32", ref: "pr32", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: "p32" }] });
    let seen = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 32));
    await planJob(seen);
    seen = gh.dispatches.length;
    await say(32, "tofugraph plan -p app2");
    const plan = await planJob(seen, "main", "app2");
    // The default branch's file is broken for a while; an event for the same head arrives meanwhile.
    gh.configs.set("main", "version: 1\nbogus: true\n");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 32));
    await until("the error on #32", async () => gh.comment(32).includes("The configuration could not be read"));
    gh.configs.delete("main");
    seen = gh.dispatches.length;
    await say(32, "tofugraph apply -p app2");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    expect(d.inputs.run).toMatch(/^acme\//);
    const tx = (await h.runsOf(32)).find((r) => r.id === plan)!.tx_id!;
    expect((await h.api("POST", T(tx, "/abort", "app2"), h.adminKey, {})).status).toBe(200);
    await close(32);
  });

  it("does not claim an apply when the pull request changes while its requirements are checked", async () => {
    await opened(33, "p33");
    let during: (() => void) | null = null;
    gh.onRequest = (m, path) => {
      if (during && m === "GET" && path === "/repos/acme/infra/pulls/33/reviews") {
        const f = during;
        during = null;
        f();
      }
    };
    const pr = gh.pulls.get(33)!;
    const cases: [() => void, () => void, string][] = [
      [() => void (pr.sha = "p33b"), () => void (pr.sha = "p33"), "a newer commit was pushed."],
      [() => void (pr.state = "closed"), () => void (pr.state = "open"), "the pull request was closed without being merged."],
    ];
    for (const [change, undo, why] of cases) {
      const seen = gh.dispatches.length;
      await say(33, "tofugraph apply");
      const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
      during = change;
      const { id, res } = await claimAs(d);
      undo();
      expect(during).toBeNull();
      expect(((await res.json()) as { error: string }).error).toBe(why);
      expect(res.status).toBe(403);
      expect((await h.runsOf(33)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    }
    gh.onRequest = () => undefined;
    await close(33);
  });

  it("does not claim an apply that GitHub finds has conflicts while its requirements are checked", async () => {
    gh.configs.set("main", TOFUGRAPH_YML.replace("require: [approved]", "require: [approved, mergeable]"));
    try {
      await opened(34, "p34");
      const seen = gh.dispatches.length;
      await say(34, "tofugraph apply");
      const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
      // GitHub is still working out whether it can be merged when the claim starts, and finds conflicts meanwhile.
      const pr = gh.pulls.get(34)!;
      pr.mergeable = null;
      let during: (() => void) | null = () => void (pr.mergeable = false);
      gh.onRequest = (m, path) => {
        if (during && m === "GET" && path === "/repos/acme/infra/pulls/34/reviews") {
          const f = during;
          during = null;
          f();
        }
      };
      const { id, res } = await claimAs(d);
      gh.onRequest = () => undefined;
      expect(during).toBeNull();
      expect(((await res.json()) as { error: string }).error).toBe("The pull request has merge conflicts.");
      expect(res.status).toBe(403);
      expect((await h.runsOf(34)).find((r) => r.id === id)).toMatchObject({ status: "failed" });
    } finally {
      gh.onRequest = () => undefined;
      gh.configs.delete("main");
    }
    await close(34);
  });

  it("plans what a push changed when the push could not be handled after it discarded the plans", async () => {
    const n = 43;
    const two = TOFUGRAPH_YML + "  - name: db\n    dir: infra/db\n    state: db\n";
    h.commit("p43", "a2", "b1", two);
    gh.pulls.set(n, { number: n, sha: "p43", ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const first = gh.dispatches.length;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
    await planJob(first);
    // A push changes only the other project. Its plans are discarded, and GitHub fails while its settings are read.
    h.commit("p43b", "a2", "b1", two);
    Object.assign(gh.pulls.get(n)!, { sha: "p43b", files: ["infra/db/main.tf"] });
    let failed = 0;
    gh.onRequest = (m, path) => {
      if (m === "GET" && path === "/repos/acme/infra/contents/.tofugraph.yml") {
        failed++;
        throw new Error("GitHub is unavailable");
      }
    };
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", n));
    await until("the settings read to fail", async () => failed > 0);
    await until("the plan of p43 to be discarded", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
    await new Promise((r) => setTimeout(r, 300));
    gh.onRequest = () => undefined;
    // The projects recorded are the earlier head's: a plan reads this head's settings, and plans what it changes.
    await say(n, "tofugraph plan");
    await until("a plan of db at p43b", async () => (await h.runsOf(n)).some((r) => r.sha === "p43b" && r.project === "db"));
    // The push's autoplan of db is started first, as its event would start it; the comment's plan replaces it.
    expect((await h.runsOf(n)).filter((r) => r.sha === "p43b" && r.status !== "cancelled").map((r) => r.project)).toEqual(["db"]);
    gh.pulls.get(n)!.state = "closed";
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
    await until("#43 closed", async () => (await h.runsOf(n)).every((r) => !["waiting", "dispatched", "running"].includes(r.status)));
  });

  it("keeps a pull request's settings at the same head while they cannot be read", async () => {
    gh.configs.set("main", ON_MERGE);
    await opened(33, "p33");
    // The default branch's file is broken for a while, and an event for the same head arrives meanwhile.
    gh.configs.set("main", "version: 1\nbogus: true\n");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 33));
    await until("the error on #33", async () => gh.comment(33).includes("The configuration could not be read"));
    // Nothing runs while it is broken, but its plans can still be discarded.
    await say(33, "tofugraph plan");
    await refused(33, "plan", "the configuration is invalid.");
    await say(33, "tofugraph unlock");
    await until("#33 unlocked", async () => gh.comment(33).includes("@alice discarded this pull request's plans."));
    await until("#33 released", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);
    await close(33);

    // Fixed again before the merge, with nothing read in between: the plan is applied on merge.
    gh.configs.set("main", ON_MERGE);
    await opened(34, "p34");
    gh.configs.set("main", "version: 1\nbogus: true\n");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 34));
    await until("the error on #34", async () => gh.comment(34).includes("The configuration could not be read"));
    gh.configs.set("main", ON_MERGE);
    gh.configs.set("merge34", ON_MERGE);
    const seen = gh.dispatches.length;
    Object.assign(gh.pulls.get(34)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge34" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 34));
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // The error is over once the merge read the settings again: the comment and statuses show the apply.
    await until("#34 without the error", async () => !gh.comment(34).includes("The configuration could not be read") && gh.comment(34).includes("queued"));
    expect(gh.latestStatuses("p34").find((x) => x.context === "tofugraph/plan")).toMatchObject({ state: "success" });
    const { res } = await claimAs(d);
    expect(res.status).toBe(201);
    const tx = ((await res.json()) as { run: { tx_id: string } }).run.tx_id;
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, {})).status).toBe(200);
    gh.configs.delete("main");
  });

  // Last: the server keeps the App it read for a minute.
  it("leaves out of the checks the statuses that the App it replaced set", async () => {
    gh.configs.set("main", WITH_CHECKS);
    await opened(25, "p25");
    gh.checkRuns.set("p25", [{ name: "ci", status: "completed", conclusion: "success" }]);
    expect(gh.statuses.filter((s) => s.sha === "p25" && s.context === "tofugraph/apply").at(-1)).toMatchObject({ state: "pending", creator: "tofugraph-test[bot]" });
    // The App is replaced, then installed and linked again.
    gh.appSlug = "tofugraph-next";
    const setup = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-next", replace: true });
    const ticket = new URL(setup.body.url).searchParams.get("ticket")!;
    expect((await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`)).status).toBe(200);
    gh.installations.set(10, { login: "acme", type: "Organization" });
    gh.installation = 10;
    const install = await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account: "acme" });
    expect((await h.finishInstall(new URL(install.body.url).searchParams.get("state")!, 10, "acme-owner")).status).toBe(200);
    // The old App's pending apply status stays on the commit, and is not a check.
    const seen = gh.dispatches.length;
    await say(25, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    // The apply was dispatched under the new App, though the server had kept the old one for a minute.
    const { res } = await claimAs(d);
    expect(res.status).toBe(201);
    const tx = (await h.runsOf(25)).find((r) => r.command === "plan")!.tx_id!;
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, {})).status).toBe(200);
    gh.configs.delete("main");
    await close(25);
  });
});
