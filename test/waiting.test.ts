// Two pull requests that change the same resource: the second one's plan waits for the first one's and is made again by
// itself once the first lets go, and a plan that would undo what another pull request applied says so. The test plays
// the GitHub Actions jobs, so it needs no OpenTofu.

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Passkey } from "./authenticator";
import { Harness, until } from "./harness";
import { YML } from "./planned";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
const TXS = "/api/v1/states/acme/app/default/transactions";
const A = "terraform_data.a";
const B = "terraform_data.b";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

interface Job {
  id: string;
  token: string;
  tx: string;
  sha: string;
}

/** How many dispatches the test's jobs have taken. */
let taken = 0;

/** Claims the next run that the server starts. */
async function nextJob(ms = 15_000): Promise<Job> {
  const d = await until("the next dispatch", async () => gh.dispatches[taken], ms);
  taken++;
  const oidc = (await (await fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}&run_id=${d.run_id}`)).json()) as { value: string };
  const id = d.inputs.run!.split("/")[1]!;
  const res = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 3 }) });
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as { token: string; run: { tx_id: string } };
  return { id, token: body.token, tx: body.run.tx_id, sha: d.inputs.sha! };
}

const report = (j: Job, body: object) => h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${j.id}/report`, j.token, body);

/** Plays a claimed plan job that changes these instances, as the runner does. Returns whether it could reserve them. */
async function plan(j: Job, addresses = [A]): Promise<boolean> {
  const reserved = await h.api<{ intent: string[]; error: string }>("PUT", `${TXS}/${j.tx}/intent`, j.token, { addresses });
  if (reserved.status === 409) {
    await report(j, { ok: false, error: `the plan conflicts with other changes to this state; nothing was applied:\n${reserved.body.error}` });
    return false;
  }
  expect(reserved.status).toBe(200);
  const saved = await fetch(`${h.url}${TXS}/${j.tx}/plan`, { method: "PUT", headers: { authorization: `Bearer ${j.token}` }, body: `PLAN ${j.id}` });
  const reported = await report(j, {
    ok: true,
    summary: { add: 0, change: addresses.length, destroy: 0, instances: addresses.length },
    output: `run ${j.id}`,
    plan_sha256: ((await saved.json()) as { plan_sha256: string }).plan_sha256,
    intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
  });
  expect(reported.body.status).toBe("succeeded");
  return true;
}

let serial = 1;
const values: Record<string, string> = { a: "a1", b: "b1" };
const stateFile = () => ({
  version: 4,
  terraform_version: "1.13.11",
  serial: serial++,
  lineage: "L",
  outputs: {},
  resources: Object.entries(values).map(([name, input]) => ({
    mode: "managed",
    type: "terraform_data",
    name,
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{ schema_version: 0, attributes: { input } }],
  })),
});
const write = (password: string) =>
  fetch(`${h.url}/acme/app`, { method: "POST", headers: { authorization: `Basic ${btoa(`tofugraph:${password}`)}` }, body: JSON.stringify(stateFile()) });

/** Comments tofugraph apply on pull request n and plays its job, which sets these values. */
async function apply(n: number, set: Record<string, string>): Promise<void> {
  await say(n, "tofugraph apply");
  const j = await nextJob();
  const saved = (await h.api<{ plan_sha256: string }>("GET", `${TXS}/${j.tx}`, h.adminKey)).body.plan_sha256;
  expect((await h.api("POST", `${TXS}/${j.tx}/applying`, j.token, { plan_sha256: saved })).status).toBe(200);
  Object.assign(values, set);
  expect((await write(`${j.token}#${j.tx}`)).status).toBe(200);
  expect((await h.api("POST", `${TXS}/${j.tx}/commit`, j.token, {})).status).toBe(200);
  expect((await report(j, { ok: true })).body.status).toBe("succeeded");
}

async function open(n: number, sha = `s${n}`): Promise<Job> {
  h.commit(sha, "a2", "b1", YML);
  gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
  return nextJob();
}

async function push(n: number, sha: string): Promise<void> {
  h.commit(sha, "a3", "b1", YML);
  gh.pulls.get(n)!.sha = sha;
  await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", n));
}

async function close(n: number, merged = false): Promise<void> {
  Object.assign(gh.pulls.get(n)!, { state: "closed", merged, mergedBy: merged ? "alice" : undefined });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
}

const say = (n: number, text: string) => gh.webhook(h.url, "issue_comment", gh.commentEvent(n, "alice", text));
const commented = (n: number, text: string) => until(`"${text}" on #${n}, not:\n${gh.comment(n)}`, async () => gh.comment(n).includes(text), 15_000);
const status = (sha: string, context = "tofugraph/plan") => gh.statuses.filter((s) => s.sha === sha && s.context === context).at(-1);
const openTxs = async () => (await h.api<{ transactions: { id: string }[] }>("GET", `${TXS}?status=open`, h.adminKey)).body.transactions;
/** Waits past the time the server takes to plan again, and checks that it started nothing. */
async function nothingStarts(ms = 3000): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
  expect(gh.dispatches.length).toBe(taken);
}

/** Closes pull requests, and waits until nothing is reserved. */
async function done(...ns: number[]): Promise<void> {
  for (const n of ns) await close(n);
  await until("the plans released", async () => (await openTxs()).length === 0);
  await nothingStarts(1500);
}

beforeAll(async () => {
  await h.start({}, mkdtempSync(join(tmpdir(), "tofugraph-waiting-")));
  await h.installApp();
  gh.configs.set("main", YML);
  expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: [] })).status).toBe(200);
  gh.permissions.set("alice", "write");
  gh.onDispatch = () => undefined; // the test plays the jobs
  expect((await write(h.adminKey)).status).toBe(200);
});

afterAll(() => h.stop());

describe("a plan that changes what another pull request reserved", () => {
  it("waits for it, says so, and is made again by itself once the other is unlocked", async () => {
    expect(await plan(await open(1))).toBe(true);
    expect(await plan(await open(2))).toBe(false);
    await commented(2, "waiting for #1");
    expect(gh.comment(2)).toContain(`app changes \` ${A} \`, which #1 reserved first. It is planned again by itself`);
    expect(gh.comment(2)).not.toContain("**failed**");
    expect(status("s2")).toMatchObject({ state: "pending", description: "waiting for #1; plans again by itself" });
    await nothingStarts();

    await say(1, "tofugraph unlock");
    const again = await nextJob();
    expect(again.sha).toBe("s2");
    expect(await plan(again)).toBe(true);
    await commented(2, "waiting for `tofugraph apply`");
    expect(gh.comment(2)).not.toContain("waiting for #1");
    expect(status("s2")).toMatchObject({ state: "success" });
    await done(1, 2);
  });

  it("is made again once the other is closed, or applied", async () => {
    await plan(await open(3));
    await plan(await open(4));
    await commented(4, "waiting for #3");
    await close(3);
    let again = await nextJob();
    expect(again.sha).toBe("s4");
    expect(await plan(again)).toBe(true);

    await plan(await open(5));
    await commented(5, "waiting for #4");
    await apply(4, { a: "a4" });
    again = await nextJob();
    expect(again.sha).toBe("s5");
    expect(await plan(again)).toBe(true);
    await done(4, 5);
  });

  it("lets the other plan again first when it is pushed to, and follows what that plan changes", async () => {
    await plan(await open(6));
    await plan(await open(7));
    await commented(7, "waiting for #6");
    await push(6, "s6b");
    const first = await nextJob();
    expect(first.sha).toBe("s6b");
    // What #6 reserved is free for now, but #6 is planning again.
    await nothingStarts();
    expect(gh.comment(7)).toContain("waiting for #6");
    await plan(first);
    await nothingStarts();
    await push(6, "s6c");
    const second = await nextJob();
    expect(second.sha).toBe("s6c");
    // Now it changes something else.
    await plan(second, [B]);
    const again = await nextJob();
    expect(again.sha).toBe("s7");
    expect(await plan(again)).toBe(true);
    await done(6, 7);
  });

  it("is made one at a time when several wait, the one that waited longest first", async () => {
    await plan(await open(8));
    await plan(await open(9));
    await plan(await open(10));
    await commented(10, "waiting for #8");
    await close(8);
    const first = await nextJob();
    expect(first.sha).toBe("s9");
    await nothingStarts();
    await plan(first);
    // The other one waits for the new holder now, without a run of its own.
    await commented(10, "waiting for #9");
    await nothingStarts();
    await close(9);
    const second = await nextJob();
    expect(second.sha).toBe("s10");
    await plan(second);
    await done(10);
  });

  it("waits for a transaction opened outside of pull requests", async () => {
    const cli = (await h.api<{ id: string }>("POST", TXS, h.adminKey, { label: "nightly [x](http://y)" })).body.id;
    expect((await h.api("PUT", `${TXS}/${cli}/intent`, h.adminKey, { addresses: [A] })).status).toBe(200);
    await plan(await open(11));
    await commented(11, `which transaction \` ${cli} \` (\` nightly [x](http://y) \`) reserved first`);
    expect((await h.api("POST", `${TXS}/${cli}/abort`, h.adminKey, {})).status).toBe(200);
    const again = await nextJob();
    expect(again.sha).toBe("s11");
    await plan(again);
    await done(11);
  });

  it("is not made again once its pull request is unlocked or closed, or has another commit", async () => {
    await plan(await open(12));
    await plan(await open(13));
    await plan(await open(14));
    await plan(await open(15));
    await commented(15, "waiting for #12");
    await say(13, "tofugraph unlock");
    await commented(13, "discarded this pull request's plans");
    expect(gh.comment(13)).not.toContain("waiting for #12");
    await close(14);
    await push(15, "s15b");
    expect(await plan(await nextJob(), [B])).toBe(true);
    await close(12);
    await until("#12 released", async () => (await openTxs()).length === 1);
    await nothingStarts();
    await done(13, 15);
  });

  it("is made again although the server restarted in between", async () => {
    await plan(await open(16));
    await plan(await open(17));
    await commented(17, "waiting for #16");
    await h.restart();
    await close(16);
    const again = await nextJob(30_000);
    expect(again.sha).toBe("s17");
    await plan(again);
    await done(17);
  });
});

describe("a plan that changes what another pull request applied", () => {
  it("says so when its branch does not have that pull request's commits", async () => {
    await plan(await open(20));
    await apply(20, { a: "a20" });
    await plan(await open(21), [A, B]);
    const warning = `app changes \` ${A} \`, which #20 applied. This branch does not have #20's commits, so applying this plan may undo that change.`;
    await commented(21, warning);
    // Merging #20 brings its change to main, and not to this branch.
    await close(20, true);
    await nothingStarts(1500);
    expect(gh.comment(21)).toContain(warning);
    // Its own plans change what #20 applied and #21 has not: nothing to say.
    expect(gh.comment(20)).not.toContain("may undo");
    // It was applied before it was merged: nothing of it is missing.
    expect(gh.comment(20)).not.toContain("was merged");

    // Once #21 applied it, there is nothing left to warn about.
    await apply(21, { a: "a21" });
    await commented(21, "[applied]");
    expect(gh.comment(21)).not.toContain("may undo");
    await done(21);
  });

  it("says nothing when its branch has them, by the commit that was applied or by its merge", async () => {
    await plan(await open(22));
    await apply(22, { a: "a22" });
    gh.contained.add("s22...s23");
    await plan(await open(23));
    await commented(23, "waiting for `tofugraph apply`");
    expect(gh.comment(23)).not.toContain("may undo");
    await done(23);

    gh.pulls.get(22)!.mergeCommit = "m22";
    await close(22, true);
    gh.contained.add("m22...s24");
    const j = await open(24);
    const asked = gh.requests.length;
    await plan(j);
    await commented(24, "waiting for `tofugraph apply`");
    // The merge was recorded from its event: one request says that the branch has it.
    expect(gh.requests.slice(asked).filter((r) => /\/compare\/|\/pulls\/22$/.test(r))).toEqual(["GET /repos/acme/infra/compare/m22...s24"]);
    expect(gh.comment(24)).not.toContain("may undo");
    // A branch from before the merge does not have it.
    await plan(await open(25), [B]);
    await push(24, "s24b");
    await plan(await nextJob());
    await commented(24, "which #22 applied");
    await done(24, 25);
  });

  it("says so on the page that confirms it", async () => {
    await plan(await open(26));
    await apply(26, { a: "a26" });
    const link = (await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/passkeys", ROOT_KEY, { name: "laptop" })).body.url;
    expect(link).toBeTruthy();
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["confirmed"] })).status).toBe(200);
    await plan(await open(27));
    await commented(27, "which #26 applied");
    await registered(link);
    await say(27, "tofugraph help");
    const page = (await until("the link", async () => /\]\((http[^)]*\/ui\/confirm\/[^)]*)\)/.exec(gh.comment(27)), 15_000))[1]!;
    const html = await (await fetch(page)).text();
    expect(html).toContain(`<p class="notice">This plan changes 1 resource that <a href="${gh.url}/acme/infra/pull/26" target="_blank" rel="noopener">#26</a> applied. This branch does not have the commits of #26, so applying this plan may undo that change.</p>`);
    await done(26, 27);
  });
});

/** Registers a passkey with the link that asks for one. */
async function registered(link: string): Promise<void> {
  const u = new URL(link);
  const ticket = u.searchParams.get("ticket")!;
  const post = async (step: string, body: object) =>
    (await (await fetch(`${u.origin}${u.pathname}/${step}`, { method: "POST", headers: { origin: u.origin, "content-type": "application/json" }, body: JSON.stringify({ ticket, ...body }) })).json()) as { options: { challenge: string } };
  const asked = await post("options", {});
  await post("answer", { answer: new Passkey(h.url).create(asked.options) });
}

describe("a merge that leaves changes unapplied", () => {
  const unapplied = "This pull request was merged before its plans were applied: app. `main` now has their changes, which are not live unless they were applied another way. If they are not, apply them from a new pull request.";
  const unplanned = "This pull request was merged without a finished plan: app. `main` may now have changes that are not live. Plan and apply them from a new pull request.";

  it("says so for a plan nobody applied, and for one that still waited", async () => {
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", ROOT_KEY, { repos: ["acme/infra"], require: [] })).status).toBe(200);
    await plan(await open(30));
    await plan(await open(31));
    await commented(31, "waiting for #30");
    await close(31, true);
    await commented(31, unplanned);
    expect(gh.comment(31)).not.toContain(unapplied);
    await close(30, true);
    await commented(30, unapplied);
    expect(gh.comment(30)).not.toContain(unplanned);
    await until("the plans released", async () => (await openTxs()).length === 0);
    await nothingStarts(1500);
  });

  it("says so for an apply that no job had started yet", async () => {
    await plan(await open(32));
    await say(32, "tofugraph apply");
    await until("the apply's dispatch", async () => gh.dispatches.length > taken);
    taken = gh.dispatches.length;
    await close(32, true);
    await commented(32, unapplied);
    await until("the plan released", async () => (await openTxs()).length === 0);
  });

  it("does not say that changes applied outside the pull request are not live", async () => {
    await plan(await open(37));
    // A plain write to the state, as tofu apply on a workstation makes.
    values.a = "a37";
    expect((await write(h.adminKey)).status).toBe(200);
    await close(37, true);
    await commented(37, unapplied);
    await until("the plan released", async () => (await openTxs()).length === 0);
  });

  it("says nothing for an apply that failed and whose transaction was committed by hand since", async () => {
    await plan(await open(38));
    await say(38, "tofugraph apply");
    const j = await nextJob();
    const saved = (await h.api<{ plan_sha256: string }>("GET", `${TXS}/${j.tx}`, h.adminKey)).body.plan_sha256;
    expect((await h.api("POST", `${TXS}/${j.tx}/applying`, j.token, { plan_sha256: saved })).status).toBe(200);
    values.a = "a38";
    expect((await write(`${j.token}#${j.tx}`)).status).toBe(200);
    await report(j, { ok: false, error: "the provider failed on the last resource" });
    await commented(38, "Needs attention");
    expect((await h.api("POST", `${TXS}/${j.tx}/commit`, h.adminKey, {})).status).toBe(200);
    await close(38, true);
    await until("the merge handled", async () => gh.comment(38).includes("| [cancelled]("));
    expect(gh.comment(38)).not.toContain("was merged");
  });

  it("says nothing for a plan without changes, or when it was closed and not merged", async () => {
    await plan(await open(33), []);
    await close(33, true);
    await plan(await open(34));
    await close(34);
    await until("the plan released", async () => (await openTxs()).length === 0);
    await commented(34, "| [cancelled](");
    expect(gh.comment(33)).not.toContain("was merged");
    expect(gh.comment(34)).not.toContain("was merged");
  });

  it("says so with apply on merge for a project whose plan had not finished", async () => {
    gh.configs.set("main", YML + "apply: on_merge\n");
    gh.configs.set("m36", YML + "apply: on_merge\n");
    await plan(await open(35));
    await plan(await open(36));
    await commented(36, "waiting for #35");
    gh.pulls.get(36)!.mergeCommit = "m36";
    await close(36, true);
    await commented(36, unplanned);
    await close(35);
    await until("the plans released", async () => (await openTxs()).length === 0);
    gh.configs.delete("main");
  });
});
