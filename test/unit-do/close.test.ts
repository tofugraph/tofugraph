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
    t.db.prepare("UPDATE runs SET started_at = NULL, finished_at = NULL WHERE id = 'a-app'").run();
    const merged = { ...closeEvent(13, "s1", true), merged_by: { login: "dave" }, merge_commit_sha: "m13" };
    t.o.gh = async () => github(merged);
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
