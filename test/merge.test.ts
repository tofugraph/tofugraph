// What a pull request cannot decide for itself: when it applies and under
// what conditions, which come from the default branch and the tenant, and
// which states it may name once the tenant has more than one repository.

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
  const cfg = await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { require: ["approved"], apply_teams: ["acme/deployers"] });
  expect(cfg.status).toBe(200);
});

afterAll(() => h.stop());

/** Opens pull request n at a commit that sets a, waits for its plan, then merges it. */
async function planAndMerge(n: number, a: string, mergedBy: string, reviews: { user: string; state: string }[] = []) {
  const sha = `m${n}`;
  h.commit(sha, a, "b1", ON_MERGE);
  gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
  const [plan] = await h.finished(n, "plan");
  expect(plan!.status, plan!.error ?? "").toBe("succeeded");
  Object.assign(gh.pulls.get(n)!, { state: "closed", merged: true, mergedBy });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
}

/** Waits until the pull request's transaction is no longer open. */
async function released(n: number) {
  await until(`plan of #${n} discarded`, async () => {
    const r = await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey);
    return r.body.transactions.length === 0;
  });
}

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
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { require: ["approved"], apply_teams: ["acme/deployers"], apply_modes: ["before_merge"] })).status).toBe(200);
    h.commit("m5", "a5", "b1", ON_MERGE);
    gh.pulls.set(5, { number: 5, sha: "m5", ref: "pr5", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 5));
    await until("config error on #5", async () => gh.comment(5).includes("apply on_merge is not allowed in this tenant; allowed: before_merge"));
    expect(await h.runsOf(5)).toEqual([]);
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { apply: "on_merge", apply_modes: ["before_merge"] })).status).toBe(400);
  });
});

describe.skipIf(!BIN)("states of more than one repository", () => {
  it("needs repo_states once another repository has pull requests", async () => {
    await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, {});
    gh.configs.delete("main");
    // Another repository of the installation opens a pull request.
    const other = { full_name: "acme/other", id: 101, default_branch: "main" };
    gh.pulls.set(50, { number: 50, sha: "o1", ref: "o", files: ["main.tf"], mergeable: true, reviews: [] });
    expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 50), other)).status).toBe(202);

    // acme/infra may no longer name a state without an entry of its own.
    h.commit("m6", "a6", "b1");
    gh.pulls.set(6, { number: 6, sha: "m6", ref: "pr6", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 6));
    await until("config error on #6", async () => gh.comment(6).includes("this tenant has pull requests from more than one repository, so its repo_states setting must name the states acme/infra may use"));

    // An entry that leaves the state out is refused too.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repo_states: { "acme/infra": ["network-*"], "acme/other": ["app"] } })).status).toBe(200);
    gh.pulls.get(6)!.sha = "m6b";
    h.commit("m6b", "a6", "b1");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 6));
    await until("mapping error on #6", async () => gh.comment(6).includes("state app is not one of the states the tenant's repo_states setting allows for acme/infra"));
    expect(await h.runsOf(6)).toEqual([]);

    // With the state mapped, it plans.
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repo_states: { "ACME/*": ["ap?"] } })).status).toBe(200);
    gh.pulls.get(6)!.sha = "m6c";
    h.commit("m6c", "a6", "b1");
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 6));
    const [plan] = await h.finished(6, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
  });
});
