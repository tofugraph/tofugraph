// What a pull request cannot decide for itself: when it applies and under
// what conditions, which come from the default branch and the tenant, and
// which states it may name once the tenant has more than one repository.

import { cpSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BIN, Harness, TOFUGRAPH_YML, until } from "./harness";

const h = new Harness();
const gh = h.gh;
const ON_MERGE = TOFUGRAPH_YML + "apply: on_merge\n";

beforeAll(async () => {
  await h.start();
  await h.installApp();
  await h.applyBase("a1", "b1");
  gh.permissions.set("carol", "write");
  gh.permissions.set("dave", "write");
  gh.teams.set("acme/deployers", new Set(["dave"]));
  const cfg = await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved"], apply_teams: ["acme/deployers"] });
  expect(cfg.status).toBe(200);
});

afterAll(() => h.stop());

/** Opens pull request n at a commit that sets a, waits for its plan, then merges it. */
async function planAndMerge(n: number, a: string, mergedBy: string, reviews: { user: string; state: string }[] = [], beforeMerge?: () => Promise<void>) {
  const sha = `m${n}`;
  h.commit(sha, a, "b1", ON_MERGE);
  gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
  const [plan] = await h.finished(n, "plan");
  expect(plan!.status, plan!.error ?? "").toBe("succeeded");
  await beforeMerge?.();
  // The merge brings the pull request's .tofugraph.yml to the default branch.
  gh.configs.set(`merge${n}`, ON_MERGE);
  Object.assign(gh.pulls.get(n)!, { state: "closed", merged: true, mergedBy, mergeCommit: `merge${n}` });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
}

/** Waits until the pull request's transaction is no longer open. */
async function released(n: number) {
  await until(`plan of #${n} discarded`, async () => {
    const r = await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey);
    return r.body.transactions.length === 0;
  });
}

/** Two projects, each with its own directory and state. */
const TWO = `
version: 1
require: [approved]
apply: on_merge
projects:
  - name: app
    dir: infra/app
    state: app
  - name: app2
    dir: infra/app2
    state: app2
`;

describe.skipIf(!BIN)("applying on merge", () => {
  it("ignores apply: on_merge in the pull request's own .tofugraph.yml", async () => {
    // The default branch has no .tofugraph.yml, so the tenant's before_merge holds.
    await planAndMerge(1, "a2", "dave", [{ user: "carol", state: "APPROVED" }]);
    await released(1);
    expect((await h.runsOf(1)).filter((r) => r.command === "apply")).toEqual([]);
    expect(await h.state()).toMatchObject({ "terraform_data.a": "a1" });
  });

  it("checks the requirements and apply_teams against the person who merged", async () => {
    gh.configs.set("main", ON_MERGE);
    // Not approved.
    await planAndMerge(2, "a2", "dave");
    await until("note on #2", async () => gh.comment(2).includes("Nothing was applied on merge: The pull request is not approved by anyone with write access."));
    await released(2);
    // Approved, but merged by someone outside the apply teams.
    await planAndMerge(3, "a2", "carol", [{ user: "dave", state: "APPROVED" }]);
    await until("note on #3", async () => gh.comment(3).includes("Nothing was applied on merge: @carol merged it and is not a member of acme/deployers."));
    await released(3);
    for (const n of [2, 3]) expect((await h.runsOf(n)).filter((r) => r.command === "apply")).toEqual([]);
    expect(await h.state()).toMatchObject({ "terraform_data.a": "a1" });

    // Approved and merged by a member of the apply teams: it applies.
    await planAndMerge(4, "a4", "dave", [{ user: "carol", state: "APPROVED" }]);
    const [apply] = await h.finished(4, "apply");
    expect(apply!.status, apply!.error ?? "").toBe("succeeded");
    expect(await h.state()).toMatchObject({ "terraform_data.a": "a4" });
    const audit = await h.api<{ events: { actor: string; action: string; target: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey);
    expect(audit.body.events.filter((e) => e.action === "pull.apply")).toEqual([expect.objectContaining({ actor: "github:dave", target: "acme/infra#4", detail: "on merge: app" })]);
  });

  it("refuses an apply mode the tenant does not allow", async () => {
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved"], apply_teams: ["acme/deployers"], apply_modes: ["before_merge"] })).status).toBe(200);
    h.commit("m5", "a5", "b1", ON_MERGE);
    gh.pulls.set(5, { number: 5, sha: "m5", ref: "pr5", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 5));
    await until("config error on #5", async () => gh.comment(5).includes("apply on_merge is not allowed in this tenant; allowed: before_merge"));
    expect(await h.runsOf(5)).toEqual([]);
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { apply: "on_merge", apply_modes: ["before_merge"] })).status).toBe(400);
  });

  it("does not take the default branch after the merge for the pull request's own settings", async () => {
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved"], apply_teams: ["acme/deployers"] })).status).toBe(200);
    gh.configs.delete("main");
    h.commit("m7", "a7", "b1", ON_MERGE);
    gh.pulls.set(7, { number: 7, sha: "m7", ref: "pr7", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
    const open = gh.pullEvent("opened", 7);
    await gh.webhook(h.url, "pull_request", open);
    const [plan] = await h.finished(7, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    // It is merged, which brings its apply: on_merge to the default branch; an event from before the merge arrives late.
    Object.assign(gh.pulls.get(7)!, { state: "closed", merged: true, mergedBy: "dave" });
    gh.configs.set("main", ON_MERGE);
    await gh.webhook(h.url, "pull_request", { ...open, action: "synchronize" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 7));
    await released(7);
    expect((await h.runsOf(7)).filter((r) => r.command === "apply")).toEqual([]);
    expect(await h.state()).toMatchObject({ "terraform_data.a": "a4" });
    gh.configs.delete("main");
  });

  it("checks the tenant's settings as they are when it applies", async () => {
    // The tenant stops allowing on_merge after the plan.
    gh.configs.set("main", ON_MERGE);
    await planAndMerge(8, "a8", "dave", [{ user: "carol", state: "APPROVED" }], async () => {
      const narrowed = await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved"], apply_teams: ["acme/deployers"], apply_modes: ["before_merge"] });
      expect(narrowed.status).toBe(200);
    });
    await until("note on #8", async () => gh.comment(8).includes("These projects were not applied on merge, because how this pull request applies changed after they were planned: app."));
    await released(8);
    expect((await h.runsOf(8)).filter((r) => r.command === "apply")).toEqual([]);
    gh.configs.delete("main");

    // The tenant adds a requirement after the plan.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved"] })).status).toBe(200);
    h.commit("m9", "a9", "b1");
    gh.pulls.set(9, { number: 9, sha: "m9", ref: "pr9", files: ["infra/app/main.tf"], mergeable: false, reviews: [{ user: "carol", state: "APPROVED" }] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 9));
    const [plan] = await h.finished(9, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved", "mergeable"] })).status).toBe(200);
    // The plan was made before the requirement: it must be planned again, and then the requirement is checked.
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(9, "carol", "tofugraph apply"));
    await until("stale plan refused on #9", async () => gh.comment(9).includes("`tofugraph apply` refused: how this pull request applies changed since these projects were planned"));
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(9, "carol", "tofugraph plan"));
    const [again] = await h.finished(9, "plan", 2);
    expect(again!.status, again!.error ?? "").toBe("succeeded");
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(9, "carol", "tofugraph apply"));
    await until("apply refused on #9", async () => gh.comment(9).includes("`tofugraph apply` refused: The pull request has merge conflicts."));
    expect((await h.runsOf(9)).filter((r) => r.command === "apply")).toEqual([]);
    gh.pulls.get(9)!.state = "closed";
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 9));
    await released(9);
  });

  it("runs nothing while the default branch's .tofugraph.yml is invalid", async () => {
    gh.configs.set("main", TOFUGRAPH_YML + "bogus: 1\n");
    h.commit("m10", "a10", "b1");
    gh.pulls.set(10, { number: 10, sha: "m10", ref: "pr10", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 10));
    await until("config error on #10", async () => gh.comment(10).includes("the default branch's .tofugraph.yml is invalid, so nothing runs until it is fixed"));
    expect(await h.runsOf(10)).toEqual([]);
    gh.configs.delete("main");
    gh.pulls.get(10)!.state = "closed";
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 10));
  });
});

describe.skipIf(!BIN)("states of more than one repository", () => {
  it("needs repo_states unless the tenant names one repository, also for a pull request planned before", async () => {
    // Without repo_states or a repos setting that names one repository, nothing runs.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, {})).status).toBe(200);
    gh.configs.delete("main");
    h.commit("m6", "a6", "b1");
    gh.pulls.set(6, { number: 6, sha: "m6", ref: "pr6", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 6));
    await until("unnamed repository on #6", async () => gh.comment(6).includes("the tenant's repo_states setting must name the states acme/infra may use, or its repos setting must name acme/infra alone"));
    expect(await h.runsOf(6)).toEqual([]);

    // A tenant whose repos setting names acme/infra alone lets it use the tenant's states.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"] })).status).toBe(200);
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(6, "carol", "tofugraph plan"));
    const [first] = await h.finished(6, "plan");
    expect(first!.status, first!.error ?? "").toBe("succeeded");

    // Once the tenant takes more repositories, by a glob, another repository's pull request on the same state is refused.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/*"] })).status).toBe(200);
    gh.repos.set("acme/other", { full_name: "acme/other", id: 101, default_branch: "main" });
    h.commit("o1", "x", "b1");
    gh.pulls.set(50, { number: 50, sha: "o1", ref: "o", files: ["infra/app/main.tf"], mergeable: true, reviews: [], repo: "acme/other" });
    expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 50))).status).toBe(202);
    await until("config error on #50", async () => gh.comment(50).includes("the tenant's repo_states setting must name the states acme/other may use"));
    expect(await h.runsOf(50, "acme/other")).toEqual([]);

    // And the pull request of acme/infra that was planned before can no longer apply.
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(6, "carol", "tofugraph apply"));
    await until("apply refused on #6", async () =>
      gh.comment(6).includes("`tofugraph apply` refused: the configuration is invalid.") &&
      gh.comment(6).includes("the tenant's repo_states setting must name the states acme/infra may use"),
    );
    expect((await h.runsOf(6)).filter((r) => r.command === "apply")).toEqual([]);

    // Once repo_states has entries, a repository without one may name no state.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repo_states: { "acme/other": ["network-*"] } })).status).toBe(200);
    gh.pulls.get(6)!.sha = "m6a";
    h.commit("m6a", "a6", "b1");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 6));
    await until("no entry for #6", async () => gh.comment(6).includes("the tenant's repo_states setting names no states for acme/infra"));

    // An entry that leaves the state out is refused too.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repo_states: { "acme/infra": ["network-*"], "acme/other": ["app"] } })).status).toBe(200);
    gh.pulls.get(6)!.sha = "m6b";
    h.commit("m6b", "a6", "b1");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 6));
    await until("mapping error on #6", async () => gh.comment(6).includes("state app is not one of the states the tenant's repo_states setting allows for acme/infra"));
    expect((await h.runsOf(6)).filter((r) => r.sha !== "m6")).toEqual([]);

    // With the state mapped, it plans.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repo_states: { "ACME/*": ["ap?"] } })).status).toBe(200);
    gh.pulls.get(6)!.sha = "m6c";
    h.commit("m6c", "a6", "b1");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 6));
    const plan = await until("plan of m6c", async () => (await h.runsOf(6)).find((r) => r.command === "plan" && r.sha === "m6c" && !["waiting", "dispatched", "running"].includes(r.status)));
    expect(plan.status, plan.error ?? "").toBe("succeeded");

    // Narrowing the mapping afterwards stops its apply.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repo_states: { "acme/infra": ["network-*"], "acme/other": ["app"] } })).status).toBe(200);
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(6, "carol", "tofugraph apply"));
    await until("apply refused after narrowing", async () =>
      gh.comment(6).includes("`tofugraph apply` refused: the configuration is invalid.") &&
      gh.comment(6).includes("project app: state app is not one of the states the tenant's repo_states setting allows for acme/infra"),
    );
    expect((await h.runsOf(6)).filter((r) => r.command === "apply")).toEqual([]);
    expect(await h.state()).toMatchObject({ "terraform_data.a": "a4" });
  });
  it("ends the plans it does not apply on merge, so that they hold no reservations", async () => {
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved"] })).status).toBe(200);
    gh.configs.set("main", TWO);
    const n = 20;
    // It changes b, which no other pull request here holds, and creates app2's resources.
    const a = (await h.state())["terraform_data.a"]!;
    // Each project has its own directory, so that its two plans, run in the same checkout here, do not share one.
    const dir = h.commit(`m${n}`, a, "b20", TWO);
    cpSync(join(dir, "infra/app"), join(dir, "infra/app2"), { recursive: true });
    gh.pulls.set(n, { number: n, sha: `m${n}`, ref: `pr${n}`, files: ["infra/app/main.tf", "infra/app2/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
    const plans = await h.finished(n, "plan", 2);
    expect(plans.map((p) => p.status), JSON.stringify(plans)).toEqual(["succeeded", "succeeded"]);
    // The tenant's settings change, and only app is planned again under them: app2's plan is stale.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["approved", "mergeable"] })).status).toBe(200);
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(n, "carol", "tofugraph plan -p app"));
    await until("app planned again", async () =>
      (await h.runsOf(n)).some((r) => r.command === "plan" && r.project === "app" && r.status === "succeeded" && (r as { actor?: string }).actor === "carol"),
    );
    // A merge would not apply app2's plan: the apply status waits until it is planned again, so a required status
    // does not let the merge through.
    await until("the apply status waits for app2", async () =>
      gh.latestStatuses(`m${n}`).some((x) => x.context === "tofugraph/apply" && x.state === "pending" && x.description === "1 must be planned again before merging"),
    );
    expect(gh.comment(n)).toContain("How this pull request applies changed since app2 was planned");
    gh.configs.set(`merge${n}`, TWO);
    Object.assign(gh.pulls.get(n)!, { state: "closed", merged: true, mergedBy: "dave", mergeCommit: `merge${n}` });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
    const [apply] = await h.finished(n, "apply");
    expect(apply!.project).toBe("app");
    await until("app2's plan discarded", async () => {
      const r = await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app2/default/transactions?status=open", h.adminKey);
      return r.body.transactions.length === 0;
    });
    gh.configs.delete("main");
  });
});
