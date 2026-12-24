// A close that GitHub cannot confirm is taken as the delivery says only when it is about the pull request as it was
// recorded, and a close that the server before the queue of deliveries was still trying again is not lost.

import { describe, expect, it } from "vitest";
import { GitHubError } from "../../src/lib/github";
import { migrateOrchestration } from "../../src/do/orchestrator";
import { addPull, addRun, json, orchDb, pullRow, sqlStorage, type OrchDb } from "./orchdb";

const REPO = { full_name: "acme/infra", id: 1 };

/** A close event of pull request number at head sha. */
const closeEvent = (number: number, sha: string, merged = false) => ({
  number,
  state: "closed",
  merged,
  merged_by: null,
  head: { sha, ref: "topic", repo: { full_name: "acme/infra" } },
  base: { ref: "main", repo: { full_name: "acme/infra", id: 1 } },
});

/** A GitHub client that answers a pull request's read with pr, or fails it with a GitHub error of that status. */
function github(pr: object | number) {
  return {
    json: async (_: string, path: string) => {
      if (/^\/repos\/acme\/infra\/pulls\/\d+$/.test(path)) {
        if (typeof pr === "number") throw new GitHubError(pr, `GitHub answered ${pr}`);
        return pr;
      }
      throw new Error(`unexpected ${path}`);
    },
    request: async (_: string, path: string) => {
      throw new Error(`unexpected ${path}`);
    },
    list: async () => [],
  };
}

/** An orchestrator whose state objects record the transactions they abort. */
function withAborts(): { t: OrchDb; aborted: string[] } {
  const aborted: string[] = [];
  const t = orchDb((_, path) => {
    const abort = /^transactions\/([^/]+)\/abort$/.exec(path);
    if (abort) return aborted.push(abort[1]!), json({ status: "aborted" });
    if (/^transactions\/[^/]+$/.test(path)) return json({ status: "open", applied: null });
    return json({ error: `unexpected ${path}` }, 500);
  });
  return { t, aborted };
}

describe("a close GitHub cannot confirm", () => {
  it("does not move a pull request back to an older head, nor discard what was started for its head since", async () => {
    const { t, aborted } = withAborts();
    // The pull request was reopened and moved on to s2, where an apply waits; the close of s1 arrives late.
    addPull(t, 7, "s2");
    addRun(t, { id: "p7", number: 7, project: "app", command: "plan", status: "succeeded", tx: "T7", changes: 1 });
    addRun(t, { id: "a7", number: 7, project: "app", command: "apply", status: "waiting", tx: "T7" });
    t.o.gh = async () => github(404);
    await t.o.closed(1, REPO, closeEvent(7, "s1"), false, false);
    expect(pullRow(t, 7)).toMatchObject({ head_sha: "s2", state: "open" });
    expect(t.db.prepare("SELECT status FROM runs WHERE id = 'a7'").get()).toMatchObject({ status: "waiting" });
    expect(aborted).toEqual([]);
    // On the last try too.
    t.o.gh = async () => github(502);
    await t.o.closed(1, REPO, closeEvent(7, "s1"), true, true);
    expect(pullRow(t, 7)).toMatchObject({ head_sha: "s2", state: "open" });
    expect(aborted).toEqual([]);
  });

  it("does not take a merged pull request for closed", async () => {
    const { t, aborted } = withAborts();
    addPull(t, 8, "s1");
    t.db.prepare("UPDATE pulls SET state = 'merged' WHERE number = 8").run();
    addRun(t, { id: "p8", number: 8, project: "app", command: "plan", status: "succeeded", tx: "T8", changes: 1 });
    addRun(t, { id: "a8", number: 8, project: "app", command: "apply", status: "waiting", tx: "T8" });
    t.o.gh = async () => github(404);
    await t.o.closed(1, REPO, closeEvent(8, "s1"), false, false);
    expect(pullRow(t, 8)).toMatchObject({ state: "merged" });
    expect(t.db.prepare("SELECT status FROM runs WHERE id = 'a8'").get()).toMatchObject({ status: "waiting" });
    expect(aborted).toEqual([]);
  });

  it("takes the close as the delivery says when it is about the recorded head", async () => {
    const { t, aborted } = withAborts();
    addPull(t, 9, "s1");
    addRun(t, { id: "p9", number: 9, project: "app", command: "plan", status: "succeeded", tx: "T9", changes: 1 });
    t.o.gh = async () => github(404);
    await t.o.closed(1, REPO, closeEvent(9, "s1"), false, false);
    expect(pullRow(t, 9)).toMatchObject({ head_sha: "s1", state: "closed" });
    expect(aborted).toEqual(["T9"]);
  });
});

describe("a close the server before the queue of deliveries was trying again", () => {
  /** An orchestrator on tables as that server left them: pulls with a retry time and count. */
  function upgraded(): { t: OrchDb; aborted: string[] } {
    const r = withAborts();
    r.t.db.exec("ALTER TABLE pulls ADD COLUMN close_at INTEGER");
    r.t.db.exec("ALTER TABLE pulls ADD COLUMN close_tries INTEGER NOT NULL DEFAULT 0");
    return r;
  }

  it("is handled from the queue, as a delivery tried again, even when it was recorded as merged", async () => {
    const { t, aborted } = upgraded();
    // Its first attempt recorded the merge, then failed while GitHub was asked; it was to be tried again later.
    addPull(t, 10, "s1");
    t.db.prepare("UPDATE pulls SET state = 'merged', close_at = ?, close_tries = 1 WHERE number = 10").run(Date.now() + 60_000);
    addRun(t, { id: "p10", number: 10, project: "app", command: "plan", status: "succeeded", tx: "T10", changes: 1 });
    // A pull request that was not being closed is left alone.
    addPull(t, 11, "s1");
    addRun(t, { id: "p11", number: 11, project: "app", command: "plan", status: "succeeded", tx: "T11", changes: 1 });
    t.orch.adoptPendingCloses();
    expect(t.db.prepare("SELECT key FROM events").all()).toEqual([{ key: "acme/infra#10" }]);
    expect(pullRow(t, 10)).toMatchObject({ close_at: null, close_tries: 0 });
    // Adopting again, as at the next start, queues nothing more.
    t.orch.adoptPendingCloses();
    expect(t.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 1 });
    t.o.gh = async () => github({ ...closeEvent(10, "s1", true), merged_by: { login: "alice" } });
    await t.o.alarm();
    expect(aborted).toEqual(["T10"]);
    expect(t.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
    expect(pullRow(t, 11)).toMatchObject({ state: "open" });
  });
});

describe("a merge that a late close saw first", () => {
  it("is still handled when the close stops before it handled it", async () => {
    const { t } = withAborts();
    addPull(t, 9, "s1");
    addRun(t, { id: "p9", number: 9, project: "app", command: "plan", status: "succeeded", tx: "T9", changes: 1 });
    const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
    const stored = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app] };
    t.o.config = () => stored;
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = 'p9'").run(await t.o.policyDigest(stored));
    t.o.views = () => [{ name: "app", plan: { status: "succeeded", summary: { instances: 1 }, tx_id: "T9" }, apply: null }];
    t.o.applyRefusal = () => null;
    t.o.requirements = async () => [];
    t.o.publish = async () => undefined;
    const merged = { ...closeEvent(9, "s1", true), merged_by: { login: "dave" }, merge_commit_sha: "m9" };
    // The close of an earlier time arrives late, finds the pull request merged, and fails while it checks the merge.
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => {
      throw new Error("GitHub is unavailable");
    };
    await expect(t.o.closed(1, REPO, closeEvent(9, "s1"), false, false)).rejects.toThrow("GitHub is unavailable");
    expect(pullRow(t, 9)).toMatchObject({ state: "merged" });
    // Tried again, GitHub no longer knows the pull request: the close is older than the merge and changes nothing.
    t.o.gh = async () => github(404);
    await t.o.closed(1, REPO, closeEvent(9, "s1"), true, false);
    // The merge's own delivery still applies the plan.
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    const started: string[] = [];
    // Recording the applies records the merge as handled.
    t.o.startApplies = async (_: unknown, names: string[], __: unknown, ___: unknown, recorded: () => void) => {
      started.push(...names);
      recorded();
    };
    await t.o.closed(1, REPO, merged, false, false);
    expect(started).toEqual(["app"]);
    // Handled once: the same merge delivered again starts nothing more.
    await t.o.closed(1, REPO, merged, false, false);
    expect(started).toEqual(["app"]);
  });
});


describe("a close adopted from the server before the queue of deliveries", () => {
  it("is not taken as it was queued when GitHub cannot say how the pull request is now", async () => {
    const { t, aborted } = withAborts();
    t.db.exec("ALTER TABLE pulls ADD COLUMN close_at INTEGER");
    t.db.exec("ALTER TABLE pulls ADD COLUMN close_tries INTEGER NOT NULL DEFAULT 0");
    // Its pull request was reopened and pushed to since it was closed, and its new head planned; the close was still
    // to be tried again when the server was replaced.
    addPull(t, 12, "s2");
    t.db.prepare("UPDATE pulls SET close_at = ?, close_tries = 3 WHERE number = 12").run(Date.now() + 60_000);
    addRun(t, { id: "p12", number: 12, project: "app", command: "plan", status: "succeeded", tx: "T12", changes: 1 });
    t.orch.adoptPendingCloses();
    // GitHub no longer knows the pull request: the close is dropped, not taken for the head recorded now.
    t.o.gh = async () => github(404);
    await t.o.alarm();
    expect(aborted).toEqual([]);
    expect(pullRow(t, 12)).toMatchObject({ state: "open" });
    expect(t.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
  });
});

describe("a merge tried again", () => {
  it("keeps the applies an earlier attempt started, when it starts the rest", async () => {
    const { t, aborted } = withAborts();
    addPull(t, 13, "s1");
    const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
    const db = { name: "db", dir: "infra/db", state: "db", workspace: "default" };
    const two = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app, db] };
    t.db.prepare(`UPDATE pulls SET projects = '["app","db"]' WHERE number = 13`).run();
    addRun(t, { id: "p-app", number: 13, project: "app", command: "plan", status: "succeeded", tx: "TA", changes: 1 });
    addRun(t, { id: "p-db", number: 13, project: "db", command: "plan", status: "succeeded", tx: "TB", changes: 1 });
    t.o.config = () => two;
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE command = 'plan'").run(await t.o.policyDigest(two));
    // An earlier attempt, of a server that started a merge's applies one by one, started app's and stopped.
    addRun(t, { id: "a-app", number: 13, project: "app", command: "apply", status: "dispatched", tx: "TA" });
    t.db.prepare("UPDATE runs SET started_at = NULL, finished_at = NULL, policy = ? WHERE id = 'a-app'").run(await t.o.policyDigest(two));
    const merged = { ...closeEvent(13, "s1", true), merged_by: { login: "dave" }, merge_commit_sha: "m13" };
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    t.o.requirements = async () => [];
    t.o.applyRefusal = () => null;
    t.o.publish = async () => undefined;
    const started: string[] = [];
    t.o.startApplies = async (_: unknown, names: string[]) => void started.push(...names);
    await t.o.closed(1, REPO, merged, true, false);
    expect(started).toEqual(["db"]);
    expect(t.o.getRun("a-app")).toMatchObject({ status: "dispatched" });
    expect(aborted).toEqual([]);
  });

  it("cancels an apply handed over without the settings it was approved under, which cannot be claimed, and ends its plan", async () => {
    const { t, aborted } = withAborts();
    addPull(t, 14, "s1");
    const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
    const db = { name: "db", dir: "infra/db", state: "db", workspace: "default" };
    const two = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app, db] };
    t.db.prepare(`UPDATE pulls SET projects = '["app","db"]' WHERE number = 14`).run();
    addRun(t, { id: "p-app", number: 14, project: "app", command: "plan", status: "succeeded", tx: "TA", changes: 1 });
    addRun(t, { id: "p-db", number: 14, project: "db", command: "plan", status: "succeeded", tx: "TB", changes: 1 });
    t.o.config = () => two;
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE command = 'plan'").run(await t.o.policyDigest(two));
    // A server before the one that recorded how an apply was approved handed app's apply over, and was replaced.
    addRun(t, { id: "a-app", number: 14, project: "app", command: "apply", status: "dispatched", tx: "TA" });
    t.db.prepare("UPDATE runs SET started_at = NULL, finished_at = NULL WHERE id = 'a-app'").run();
    const merged = { ...closeEvent(14, "s1", true), merged_by: { login: "dave" }, merge_commit_sha: "m14" };
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    t.o.requirements = async () => [];
    t.o.applyRefusal = () => null;
    t.o.publish = async () => undefined;
    const started: string[] = [];
    t.o.startApplies = async (_: unknown, names: string[]) => void started.push(...names);
    await t.o.closed(1, REPO, merged, true, false);
    expect(started).toEqual(["db"]);
    expect(t.o.getRun("a-app")).toMatchObject({ status: "cancelled" });
    expect(aborted).toEqual(["TA"]);
  });
});

describe("a merge whose applies were recorded", () => {
  it("is handled once, also when it stopped before handing them over and the merge is delivered again", async () => {
    const { t, aborted } = withAborts();
    addPull(t, 14, "s1");
    const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
    const stored = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app], sha: "s1" };
    t.db.prepare(`UPDATE pulls SET projects = '["app"]' WHERE number = 14`).run();
    addRun(t, { id: "p14", number: 14, project: "app", command: "plan", status: "succeeded", tx: "T14", changes: 1 });
    t.o.config = () => stored;
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = 'p14'").run(await t.o.policyDigest(stored));
    const merged = { ...closeEvent(14, "s1", true), merged_by: { login: "dave" }, merge_commit_sha: "m14" };
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    t.o.requirements = async () => [];
    t.o.applyRefusal = () => null;
    t.o.publish = async () => undefined;
    // The object stops while it hands over the apply, after recording it.
    t.o.dispatch = async () => {
      throw new Error("the object stopped");
    };
    await expect(t.o.closed(1, REPO, merged, false, false)).rejects.toThrow("the object stopped");
    const apply = () => t.db.prepare("SELECT status FROM runs WHERE command = 'apply'").get() as { status: string };
    expect(apply().status).toBe("waiting");
    // The apply cannot be handed over after all and fails before it started: its plan stays open, as it says.
    t.db.prepare("UPDATE runs SET status = 'failed', deadline = NULL WHERE command = 'apply'").run();
    // The merge delivered again, and an attempt tried again, change nothing.
    await t.o.closed(1, REPO, merged, false, false);
    await t.o.closed(1, REPO, merged, true, false);
    expect(aborted).toEqual([]);
    expect(t.o.getRun("p14")).toMatchObject({ status: "succeeded" });
    expect(apply().status).toBe("failed");
  });
});

describe("closes recorded by the server before the one that records them as handled", () => {
  it("are handled, except one that server was still trying again", async () => {
    const { t } = withAborts();
    t.db.exec("DROP TABLE repairs");
    t.db.exec("ALTER TABLE pulls DROP COLUMN close_handled");
    t.db.exec("ALTER TABLE pulls ADD COLUMN close_at INTEGER");
    addPull(t, 15, "s1");
    addPull(t, 16, "s1");
    t.db.prepare("UPDATE pulls SET state = 'merged' WHERE number IN (15, 16)").run();
    t.db.prepare("UPDATE pulls SET close_at = ? WHERE number = 16").run(Date.now() + 60_000);
    // A later build queued the close of 17 as a delivery to try again.
    addPull(t, 17, "s1");
    t.db.prepare("UPDATE pulls SET state = 'merged' WHERE number = 17").run();
    t.db
      .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES ('d17', 'acme/infra#17', 'pull_request', ?, 1, ?, ?, NULL)")
      .run(JSON.stringify({ action: "closed", pull_request: { number: 17 } }), Date.now() + 60_000, 1);
    migrateOrchestration(sqlStorage(t.db));
    expect(pullRow(t, 15)).toMatchObject({ close_handled: "merged" });
    expect(pullRow(t, 16)).toMatchObject({ close_handled: null });
    expect(pullRow(t, 17)).toMatchObject({ close_handled: null });
  });
});

/** The audit table of the tenant object, which the orchestrator shares. */
const AUDIT = `CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL)`;

/** Pull request number, merged at s1 in a repository that applies on merge, with a plan of app in tx. */
async function mergedOnMerge(t: OrchDb, number: number, tx: string) {
  const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
  const stored = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app], sha: "s1" };
  addPull(t, number, "s1");
  t.db.prepare(`UPDATE pulls SET state = 'merged', projects = '["app"]', config = ? WHERE number = ?`).run(JSON.stringify(stored), number);
  addRun(t, { id: `p${number}`, number, project: "app", command: "plan", status: "succeeded", tx, changes: 1, at: 1000 });
  t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = ?").run(await t.o.policyDigest(stored), `p${number}`);
  return { ...closeEvent(number, "s1", true), merged_by: { login: "dave" }, merge_commit_sha: `m${number}` };
}

/** Queues the close of pull request number, as a build that adopted closes did. */
function queueClose(t: OrchDb, number: number) {
  const payload = { action: "closed", installation: { id: 1 }, repository: REPO, pull_request: { ...closeEvent(number, "s1", true), adopted: true } };
  t.db
    .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, ?, 'pull_request', ?, 1, ?, ?, NULL)")
    .run(`close-acme/infra#${number}-1`, `acme/infra#${number}`, JSON.stringify(payload), Date.now() + 60_000, 1);
}

describe("a close that a server before this one left to be tried again", () => {
  it("is handled when it is, also if a build marked it handled before it was done", async () => {
    const { t, aborted } = withAborts();
    t.db.exec("DROP TABLE repairs");
    t.db.exec(AUDIT);
    // A build marked every merged pull request handled, also 18, whose merge its predecessor was still trying again;
    // that merge had decided to apply, and stopped before it recorded the apply.
    const merged = await mergedOnMerge(t, 18, "T18");
    t.db.prepare("UPDATE pulls SET close_handled = 'merged' WHERE number = 18").run();
    t.db.prepare("INSERT INTO audit (time, actor, action, target, detail) VALUES (2000, 'github:dave', 'pull.apply', 'acme/infra#18', 'on merge: app')").run();
    queueClose(t, 18);
    // 19 was closed, and its close is to be tried again too; 20's close is done.
    for (const n of [19, 20]) {
      addPull(t, n, "s1");
      t.db.prepare("UPDATE pulls SET state = 'closed', close_handled = 'closed' WHERE number = ?").run(n);
    }
    queueClose(t, 19);
    migrateOrchestration(sqlStorage(t.db));
    expect(pullRow(t, 18)).toMatchObject({ close_handled: null });
    expect(pullRow(t, 19)).toMatchObject({ close_handled: null });
    expect(pullRow(t, 20)).toMatchObject({ close_handled: "closed" });
    // Tried again, the merge applies.
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    t.o.requirements = async () => [];
    t.o.applyRefusal = () => null;
    t.o.publish = async () => undefined;
    t.o.dispatch = async () => undefined;
    await t.o.closed(1, REPO, merged, true, false);
    expect(t.db.prepare("SELECT project, status, tx_id FROM runs WHERE command = 'apply'").all()).toEqual([{ project: "app", status: "waiting", tx_id: "T18" }]);
    expect(pullRow(t, 18)).toMatchObject({ close_handled: "merged" });
    expect(aborted).toEqual([]);
    // Once: a close this build marks handled stays so.
    queueClose(t, 20);
    migrateOrchestration(sqlStorage(t.db));
    expect(pullRow(t, 20)).toMatchObject({ close_handled: "closed" });
  });

  it("is not handled again once the merge recorded its applies, so the plan of one that failed before it started stays", async () => {
    const { t, aborted } = withAborts();
    t.db.exec("DROP TABLE repairs");
    t.db.exec(AUDIT);
    t.db.exec("ALTER TABLE pulls DROP COLUMN close_handled");
    t.db.exec("ALTER TABLE pulls ADD COLUMN close_at INTEGER");
    t.db.exec("ALTER TABLE pulls ADD COLUMN close_tries INTEGER NOT NULL DEFAULT 0");
    // The server was still trying the merge of 21 again, after it recorded the apply, which failed before it started.
    const merged = await mergedOnMerge(t, 21, "T21");
    t.db.prepare("INSERT INTO audit (time, actor, action, target, detail) VALUES (2000, 'github:dave', 'pull.apply', 'acme/infra#21', 'on merge: app')").run();
    addRun(t, { id: "a21", number: 21, project: "app", command: "apply", status: "failed", tx: "T21", at: 2000 });
    t.db.prepare("UPDATE runs SET actor = 'dave', started_at = NULL WHERE id = 'a21'").run();
    // 22's merge stopped before it recorded its apply; the apply of 22 that failed was approved by a comment before.
    await mergedOnMerge(t, 22, "T22");
    t.db.prepare("INSERT INTO audit (time, actor, action, target, detail) VALUES (2000, 'github:dave', 'pull.apply', 'acme/infra#22', 'on merge: app')").run();
    addRun(t, { id: "a22", number: 22, project: "app", command: "apply", status: "failed", tx: "T22", at: 1500 });
    t.db.prepare("UPDATE runs SET actor = 'dave', started_at = NULL WHERE id = 'a22'").run();
    // 23's merge stopped too; the apply of 23 recorded after it was approved by a comment from someone else.
    await mergedOnMerge(t, 23, "T23");
    t.db.prepare("INSERT INTO audit (time, actor, action, target, detail) VALUES (2000, 'github:dave', 'pull.apply', 'acme/infra#23', 'on merge: app')").run();
    addRun(t, { id: "a23", number: 23, project: "app", command: "apply", status: "failed", tx: "T23", at: 2500 });
    t.db.prepare("UPDATE runs SET started_at = NULL WHERE id = 'a23'").run();
    t.db.prepare("UPDATE pulls SET close_at = ?, close_tries = 1 WHERE number IN (21, 22, 23)").run(Date.now() + 60_000);
    migrateOrchestration(sqlStorage(t.db));
    expect(pullRow(t, 21)).toMatchObject({ close_handled: "merged" });
    expect(pullRow(t, 22)).toMatchObject({ close_handled: null });
    expect(pullRow(t, 23)).toMatchObject({ close_handled: null });
    t.o.adoptPendingCloses();
    t.o.gh = async () => github(merged);
    t.o.publish = async () => undefined;
    await t.o.closed(1, REPO, { ...merged, adopted: true }, true, false);
    expect(aborted).toEqual([]);
    expect(t.o.getRun("p21")).toMatchObject({ status: "succeeded" });
  });
});

describe("a merge of a repository that applies before merging", () => {
  it("names what nobody applied and what had no finished plan, also when it is tried again", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      const abort = /^transactions\/([^/]+)\/abort$/.exec(path);
      // This plan's state object does not answer, so discarding it is tried again later.
      if (abort?.[1] === "T-stuck") return json({ error: "unavailable" }, 503);
      if (abort) return aborted.push(abort[1]!), json({ status: "aborted" });
      // An apply may have changed what the held transaction reserved.
      if (/^transactions\/[^/]+$/.test(path)) return json({ status: "open", applied: path.endsWith("/T-held") ? "2026-01-01T00:00:00Z" : null });
      return json({ error: `unexpected ${path}` }, 500);
    });
    const names = ["ready", "applied", "applying", "queued", "stuck", "same", "held", "failed", "planning", "never"];
    const projects = names.map((name) => ({ name, dir: `infra/${name}`, state: name, workspace: "default" }));
    addPull(t, 20, "s1", [{ tx_id: "T-held", project: "held", tenant: "acme", state: "held", workspace: "default", why: "its apply stopped" }]);
    t.db
      .prepare("UPDATE pulls SET projects = ?, config = ?, note = 'an earlier note' WHERE number = 20")
      .run(JSON.stringify(names), JSON.stringify({ apply: "before_merge", runner: "actions", require: [], base_require: [], policy: 1, projects, sha: "s1" }));
    const plan = (name: string, status = "succeeded", changes: number | undefined = 1) => addRun(t, { id: `p-${name}`, number: 20, project: name, command: "plan", status, tx: `T-${name}`, changes });
    const apply = (name: string, status: string) => addRun(t, { id: `a-${name}`, number: 20, project: name, command: "apply", status, tx: `T-${name}` });
    for (const name of ["ready", "applied", "applying", "queued", "stuck", "held"]) plan(name);
    plan("same", "succeeded", 0);
    // One that conflicts with another plan fails with its summary known.
    plan("failed", "failed");
    addRun(t, { id: "p-planning", number: 20, project: "planning", command: "plan", status: "running", tx: "T-planning" });
    apply("applied", "succeeded");
    apply("applying", "running");
    apply("queued", "dispatched");
    apply("held", "failed");
    t.o.gh = async () => github(closeEvent(20, "s1", true));
    t.o.publish = async () => undefined;
    const note = [
      "This pull request was merged before its plans were applied: ready, queued, stuck. `main` now has their changes, which are not live unless they were applied another way. If they are not, apply them from a new pull request.",
      "This pull request was merged without a finished plan: failed, planning, never. `main` may now have changes that are not live. Plan and apply them from a new pull request.",
    ].join("\n\n");
    await t.o.closed(1, REPO, closeEvent(20, "s1", true), false, false);
    expect(pullRow(t, 20)).toMatchObject({ state: "merged", close_handled: "merged", note });
    expect(aborted.sort()).toEqual(["T-planning", "T-queued", "T-ready"]);
    // The server stopped before it recorded the merge as handled: the plans are discarded by now.
    t.db.prepare("UPDATE pulls SET close_handled = NULL, note = NULL WHERE number = 20").run();
    await t.o.closed(1, REPO, closeEvent(20, "s1", true), true, false);
    expect(pullRow(t, 20)).toMatchObject({ close_handled: "merged", note });
  });

  it("names what had no plan with apply on merge too, but not when it was merged into another branch", async () => {
    for (const [number, base, note] of [
      [22, "main", "This pull request was merged without a finished plan: app. `main` may now have changes that are not live. Plan and apply them from a new pull request."],
      [23, "release", null],
    ] as const) {
      const { t } = withAborts();
      addPull(t, number, "s1");
      const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
      t.db
        .prepare(`UPDATE pulls SET projects = '["app"]', config = ?, default_branch = 'main' WHERE number = ?`)
        .run(JSON.stringify({ apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app], sha: "s1" }), number);
      const merged = { ...closeEvent(number, "s1", true), base: { ref: base, repo: { full_name: "acme/infra", id: 1 } } };
      t.o.gh = async () => github(merged);
      t.o.publish = async () => undefined;
      await t.o.closed(1, REPO, merged, false, false);
      expect(pullRow(t, number)).toMatchObject({ state: "merged", note });
    }
  });

  it("asks the state object whether an apply that failed was committed since", async () => {
    const t = orchDb((_, path) => {
      const [, tx, abort] = /^transactions\/([^/]+)(\/abort)?$/.exec(path) ?? [];
      if (!tx) return json({ error: `unexpected ${path}` }, 500);
      if (tx === "T-silent") return json({ error: "unavailable" }, 503);
      if (tx === "T-aborted") return json(abort ? { error: "aborted" } : { status: "aborted" }, abort ? 409 : 200);
      // One committed without a state saved nothing.
      return abort ? json({ error: "committed" }, 409) : json({ status: "committed", applied: null, revision: tx === "T-committed" ? 4 : null });
    });
    const names = ["committed", "stateless", "aborted", "silent"];
    const projects = names.map((name) => ({ name, dir: `infra/${name}`, state: name, workspace: "default" }));
    // Its apply reported success while the state object did not answer: it was held, and failed.
    addPull(t, 24, "s1", [{ tx_id: "T-committed", project: "committed", tenant: "acme", state: "committed", workspace: "default", why: "its commit could not be confirmed" }]);
    t.db
      .prepare("UPDATE pulls SET projects = ?, config = ? WHERE number = 24")
      .run(JSON.stringify(names), JSON.stringify({ apply: "before_merge", runner: "actions", require: [], base_require: [], policy: 1, projects, sha: "s1" }));
    for (const name of names) {
      addRun(t, { id: `p-${name}`, number: 24, project: name, command: "plan", status: "succeeded", tx: `T-${name}`, changes: 1 });
      addRun(t, { id: `a-${name}`, number: 24, project: name, command: "apply", status: "failed", tx: `T-${name}` });
    }
    t.o.gh = async () => github(closeEvent(24, "s1", true));
    t.o.publish = async () => undefined;
    for (const retry of [false, true]) {
      t.db.prepare("UPDATE pulls SET close_handled = NULL, note = NULL WHERE number = 24").run();
      await t.o.closed(1, REPO, closeEvent(24, "s1", true), retry, false);
      expect(pullRow(t, 24).note).toMatch(/^This pull request was merged before its plans were applied: stateless, aborted, silent\. /);
    }
  });

  it("names nothing while the projects its head changes are not known", async () => {
    const { t } = withAborts();
    addPull(t, 21, "s2");
    const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
    t.db
      .prepare(`UPDATE pulls SET projects = '["app"]', config = ? WHERE number = 21`)
      .run(JSON.stringify({ apply: "before_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app], sha: "s1" }));
    t.o.gh = async () => github(closeEvent(21, "s2", true));
    t.o.publish = async () => undefined;
    await t.o.closed(1, REPO, closeEvent(21, "s2", true), false, false);
    expect(pullRow(t, 21)).toMatchObject({ state: "merged", note: null });
  });
});

describe("a merge of a repository that applies on merge, that applies nothing", () => {
  /** Pull request number with these planned projects, merged into base by dave, who may not apply. */
  async function refused(number: number, names: string[], base = "main") {
    const { t, aborted } = withAborts();
    const projects = names.map((name) => ({ name, dir: `infra/${name}`, state: name, workspace: "default" }));
    const stored = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects, sha: "s1" };
    addPull(t, number, "s1");
    t.db.prepare("UPDATE pulls SET projects = ?, config = ?, default_branch = 'main', note = 'an earlier note' WHERE number = ?").run(JSON.stringify(names), JSON.stringify(stored), number);
    for (const name of names) addRun(t, { id: `p-${name}`, number, project: name, command: "plan", status: "succeeded", tx: `T-${name}`, changes: 1 });
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ?").run(await t.o.policyDigest(stored));
    const merged = { ...closeEvent(number, "s1", true), base: { ref: base, repo: { full_name: "acme/infra", id: 1 } }, merged_by: { login: "dave" }, merge_commit_sha: "m" };
    t.o.gh = async () => github(merged);
    t.o.defaultBranch = async () => "main";
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    t.o.applyRefusal = () => null;
    t.o.requirements = async () => ["The pull request is not approved by anyone with write access."];
    t.o.publish = async () => undefined;
    return { t, aborted, merged };
  }
  const why = "Nothing was applied on merge: The pull request is not approved by anyone with write access.";

  it("still says why when it is tried again after its plans were discarded", async () => {
    const { t, aborted, merged } = await refused(25, ["app"]);
    const closeHandled = t.o.closeHandled.bind(t.o);
    t.o.closeHandled = () => {
      throw new Error("the server stopped");
    };
    await expect(t.o.closed(1, REPO, merged, false, false)).rejects.toThrow("the server stopped");
    expect(aborted).toEqual(["T-app"]);
    t.o.closeHandled = closeHandled;
    await t.o.closed(1, REPO, merged, true, false);
    expect(pullRow(t, 25)).toMatchObject({ close_handled: "merged", note: `${why} Apply app from a new pull request.` });
  });

  it("names every project when it is tried again after some of its plans were discarded", async () => {
    const { t, aborted, merged } = await refused(26, ["app", "net"]);
    const abortTx = t.o.abortTx.bind(t.o);
    t.o.abortTx = async () => {
      throw new Error("the server stopped");
    };
    await expect(t.o.closed(1, REPO, merged, false, false)).rejects.toThrow("the server stopped");
    // Why was saved before the first plan was discarded.
    expect(pullRow(t, 26).note).toBe(`${why} Apply app, net from a new pull request.`);
    t.o.abortTx = abortTx;
    await t.o.closed(1, REPO, merged, true, false);
    expect(aborted.sort()).toEqual(["T-app", "T-net"]);
    expect(pullRow(t, 26).note).toBe(
      "This pull request was merged before its plans were applied: app. `main` now has their changes, which are not live unless they were applied another way. If they are not, apply them from a new pull request.\n\n" +
        `${why} Apply net from a new pull request.`,
    );
  });

  it("names plans that were discarded before the merge, and takes no earlier note for the merge's", async () => {
    const { t, merged } = await refused(28, ["app", "net"]);
    t.db.prepare("UPDATE runs SET status = 'cancelled', error = 'unlocked by alice'").run();
    // This one never ran: a server that was upgraded after the merge ended it.
    t.db.prepare("UPDATE runs SET error = 'the pull request was merged', summary = NULL, tx_id = NULL WHERE id = 'p-net'").run();
    await t.o.closed(1, REPO, merged, false, false);
    expect(pullRow(t, 28).note).toBe(
      "This pull request was merged before its plans were applied: app. `main` now has their changes, which are not live unless they were applied another way. If they are not, apply them from a new pull request.\n\n" +
        "This pull request was merged without a finished plan: net. `main` may now have changes that are not live. Plan and apply them from a new pull request.",
    );
  });

  it("says first that it was merged into another branch, by the default branch as it is now", async () => {
    const { t, merged } = await refused(27, ["app"], "release");
    const central = t.o.central();
    t.o.central = () => ({ ...central, apply_teams: ["ops"] });
    t.o.inTeams = async () => false;
    // A project without a plan is named only after a merge into the default branch.
    const cfg = JSON.parse(pullRow(t, 27).config);
    cfg.projects.push({ name: "never", dir: "infra/never", state: "never", workspace: "default" });
    t.db.prepare(`UPDATE pulls SET config = ?, projects = '["app","never"]'`).run(JSON.stringify(cfg));
    // The apply teams are part of what a plan was made under.
    t.db.prepare("UPDATE runs SET policy = ?").run(await t.o.policyDigest(cfg));
    await t.o.closed(1, REPO, merged, false, false);
    expect(pullRow(t, 27).note).toBe("Nothing was applied on merge: it was merged into `release`, and only a merge into the default branch, `main`, applies.");
    // The default branch was renamed since it was recorded.
    t.db.prepare("UPDATE pulls SET close_handled = NULL, note = NULL").run();
    t.db.prepare("UPDATE runs SET status = 'succeeded', error = NULL").run();
    t.o.defaultBranch = async () => "release";
    await t.o.closed(1, REPO, merged, false, false);
    expect(pullRow(t, 27).note).toBe(
      "This pull request was merged without a finished plan: never. `release` may now have changes that are not live. Plan and apply them from a new pull request.\n\n" +
        "Nothing was applied on merge: @dave merged it and is not a member of ops. Apply app from a new pull request.",
    );
  });
});
