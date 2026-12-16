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

const h = new Harness();
const gh = h.gh;
const T = (tx: string, rest = "") => `/api/v1/states/acme/app/default/transactions/${tx}${rest}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const WITH_CHECKS = TOFUGRAPH_YML.replace("require: [approved]", "require: [approved, checks]");
const ON_MERGE = TOFUGRAPH_YML + "apply: on_merge\n";

/** Claims a dispatched run as its job would. */
async function claimAs(d: Dispatch): Promise<{ id: string; res: Response }> {
  const oidc = (await (await fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}`)).json()) as { value: string };
  const id = d.inputs.run!.split("/")[1]!;
  const res = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 2 }) });
  return { id, res };
}

/** Plays the plan job of the next dispatch: reserves a change, saves a plan and reports. Returns the run's id. */
async function planJob(seen: number): Promise<string> {
  const { id, res } = await claimAs(await until("the plan's dispatch", async () => gh.dispatches[seen]));
  expect(res.status).toBe(201);
  const plan = (await res.json()) as { token: string; run: { tx_id: string } };
  const tx = plan.run.tx_id;
  const reserved = await h.api<{ intent: string[] }>("PUT", T(tx, "/intent"), plan.token, { addresses: ["terraform_data.a"] });
  expect(reserved.status).toBe(200);
  const saved = await fetch(h.url + T(tx, "/plan"), { method: "PUT", headers: { authorization: `Bearer ${plan.token}` }, body: `PLAN ${id}` });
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
    // A status named like Tofugraph's but set by someone else counts like any other check.
    gh.statuses.push({ sha: "p2", context: "tofugraph/plan", state: "failure", description: "", creator: "intruder" });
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
    await until("note on #3", async () => gh.comment(3).includes("Nothing was applied on merge: after the merge, the default branch's .tofugraph.yml does not apply on merge."));

    // It added the checks requirement: the merge must meet it too.
    await opened(4, "p4");
    gh.configs.set("merge4", ON_MERGE.replace("require: [approved]", "require: [approved, checks]"));
    Object.assign(gh.pulls.get(4)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge4" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 4));
    await until("note on #4", async () => gh.comment(4).includes("Nothing was applied on merge: No checks have reported on the head commit yet."));
    for (const n of [3, 4]) expect((await h.runsOf(n)).filter((r) => r.command === "apply")).toEqual([]);
    gh.configs.delete("main");
  });
});
