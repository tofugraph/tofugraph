// Upgrading from builds of the server that recorded deliveries, closes and attempts in other ways: what they recorded
// is carried over so that nothing they promised is lost and nothing is approved that was not.

import { describe, expect, it } from "vitest";
import { CLAIM_TIMEOUT, migrateOrchestration } from "../../src/do/orchestrator";
import { parseCommand } from "../../src/lib/orch/commands";
import { addPull, addRun, json, orchDb, pullRow, sqlStorage } from "./orchdb";

describe("the head an apply comment was first read at", () => {
  it("is kept over the head a later build recorded for an attempt after a push", () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    // One build kept it on the delivery's queued event; the next kept heads apart, did not read it, and recorded the
    // head of an attempt after a push.
    t.db.exec("ALTER TABLE events ADD COLUMN head TEXT");
    t.db
      .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, head) VALUES ('d1', 'acme/infra#6', 'issue_comment', '{}', 2, ?, ?, 'A')")
      .run(Date.now() + 60_000, 1000);
    t.db.prepare("INSERT INTO comment_heads (delivery, head, at) VALUES ('d1', 'B', 2000)").run();
    migrateOrchestration(sqlStorage(t.db));
    expect(t.db.prepare("SELECT delivery, head FROM comment_heads").all()).toEqual([{ delivery: "d1", head: "A" }]);
  });
});

describe("the head an apply comment was first read at, recorded by a build that did not read the one kept before", () => {
  it("is not taken for approved: the comment is asked for again", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    t.db.exec("DROP TABLE repairs");
    t.db.exec("ALTER TABLE events ADD COLUMN head TEXT");
    // The head of d1 was recorded by an attempt after the first, at B, and a build after that, carrying the heads its
    // events kept over to these, dropped the first one, A. The head of d2 is one carried over from its event.
    for (const [d, head, at] of [["d1", "B", 61_000], ["d2", "A", 1000]] as const) {
      t.db
        .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at) VALUES (?, 'acme/infra#6', 'issue_comment', '{}', 2, ?, 1000)")
        .run(d, Date.now() + 60_000);
      t.db.prepare("INSERT INTO comment_heads (delivery, head, at) VALUES (?, ?, ?)").run(d, head, at);
    }
    migrateOrchestration(sqlStorage(t.db));
    expect(t.db.prepare("SELECT delivery, head FROM comment_heads ORDER BY delivery").all()).toEqual([
      { delivery: "d1", head: "" },
      { delivery: "d2", head: "A" },
    ]);
    // Once: a head this build records stays.
    t.db.prepare("UPDATE comment_heads SET head = 'C' WHERE delivery = 'd1'").run();
    migrateOrchestration(sqlStorage(t.db));
    expect(t.db.prepare("SELECT head FROM comment_heads WHERE delivery = 'd1'").get()).toEqual({ head: "C" });
    t.db.prepare("UPDATE comment_heads SET head = '' WHERE delivery = 'd1'").run();
    // The comment of d1, tried again at B, applies nothing.
    const app = { name: "app", dir: "infra/app", state: "app", workspace: "default", when_modified: ["**/*.tf"], autoplan: true, var_files: [] };
    const settings = { apply: "before_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app] };
    addPull(t, 6, "B");
    t.db.prepare(`UPDATE pulls SET config = ?, projects = '["app"]' WHERE number = 6`).run(JSON.stringify({ ...settings, sha: "B" }));
    t.o.gh = async () => ({ json: async () => ({ number: 6, state: "open", merged: false, head: { sha: "B", repo: { full_name: "acme/infra" } } }) });
    t.o.permission = async () => "write";
    t.o.loadConfig = async () => settings;
    t.o.publish = async () => undefined;
    t.o.delivery = "d1";
    await t.o.comment(1, { full_name: "acme/infra", id: 1 }, 6, "alice", parseCommand("tofugraph apply"));
    expect(pullRow(t, 6).note).toBe(
      "@alice: `tofugraph apply` refused: the head this comment was first read at, before the server was upgraded, is not known for sure; comment again to apply B.",
    );
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
  });
});

describe("a close queued by a build that adopted closes before they were marked", () => {
  it("is taken only as GitHub says the pull request is now", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      const abort = /^transactions\/([^/]+)\/abort$/.exec(path);
      if (abort) return aborted.push(abort[1]!), json({ status: "aborted" });
      return json({ error: `unexpected ${path}` }, 500);
    });
    // The pull request was reopened at the head it was closed at, and planned.
    addPull(t, 7, "s1");
    addRun(t, { id: "p7", number: 7, project: "app", command: "plan", status: "succeeded", tx: "T7", changes: 1 });
    const payload = {
      action: "closed",
      installation: { id: 1 },
      repository: { full_name: "acme/infra", id: 1 },
      pull_request: { number: 7, state: "closed", merged: false, merged_by: null, head: { sha: "s1", ref: "", repo: null }, base: { ref: "main", repo: { full_name: "acme/infra", id: 1 } } },
    };
    t.db
      .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, 'acme/infra#7', 'pull_request', ?, 1, ?, ?, NULL)")
      .run("close-acme/infra#7-123", JSON.stringify(payload), Date.now() - 1, Date.now() - 1);
    // A delivery from GitHub is left as it is.
    t.db
      .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, 'acme/infra#8', 'pull_request', ?, 1, ?, ?, NULL)")
      .run("72d3162e-cc78-11e3-81ab-4c9367dc0958", JSON.stringify({ ...payload, pull_request: { ...payload.pull_request, number: 8 } }), Date.now() + 60_000, 1);
    migrateOrchestration(sqlStorage(t.db));
    const adopted = (d: string) => JSON.parse((t.db.prepare("SELECT payload FROM events WHERE delivery = ?").get(d) as { payload: string }).payload).pull_request.adopted;
    expect(adopted("72d3162e-cc78-11e3-81ab-4c9367dc0958")).toBeUndefined();
    expect(adopted("close-acme/infra#7-123")).toBe(true);
    // GitHub no longer knows the pull request: the close is dropped, not taken for the head recorded now.
    t.o.gh = async () => ({
      json: async () => {
        const { GitHubError } = await import("../../src/lib/github");
        throw new GitHubError(404, "Not Found");
      },
    });
    t.o.publish = async () => undefined;
    await t.o.alarm();
    expect(aborted).toEqual([]);
    expect(pullRow(t, 7)).toMatchObject({ state: "open" });
  });
});

describe("a run bound and waiting under a build from before attempts were counted", () => {
  it("counts as sent once, so the workflow that may have started claims it", () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    t.db.exec("DROP TABLE repairs");
    t.db.exec("ALTER TABLE runs DROP COLUMN claim_by");
    t.db.exec("ALTER TABLE runs DROP COLUMN dispatch_tries");
    addPull(t, 9, "s1");
    for (const [id, installation] of [["bound", "7/1"], ["unbound", null]] as const) {
      addRun(t, { id, number: 9, project: "app", command: "plan", status: "waiting", tx: null });
      t.db.prepare("UPDATE runs SET installation = ?, started_at = NULL, finished_at = NULL, deadline = ? WHERE id = ?").run(installation, Date.now() + 60_000, id);
    }
    migrateOrchestration(sqlStorage(t.db));
    expect(t.o.getRun("bound").dispatch_tries).toBe(1);
    expect(t.o.getRun("unbound").dispatch_tries).toBe(0);
    expect(t.o.claimable("bound", "actions")).toMatchObject({ id: "bound" });
    expect(() => t.o.claimable("unbound", "actions")).toThrow("is waiting");
  });
});

describe("a run bound and waiting under a build from before attempts were counted, upgraded through one that counts them", () => {
  it("counts as sent once, until the deadline that first build gave it", () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    t.db.exec("DROP TABLE repairs");
    addPull(t, 9, "s1");
    const deadline = Date.now() + 50 * 60_000;
    for (const [id, installation] of [["bound", "7/1"], ["unbound", null]] as const) {
      addRun(t, { id, number: 9, project: "app", command: "plan", status: "waiting", tx: null });
      // The build in between added the count at 0 and gave each run 15 minutes from its upgrade, now nearly up.
      t.db
        .prepare("UPDATE runs SET installation = ?, started_at = NULL, finished_at = NULL, deadline = ?, dispatch_tries = 0, claim_by = ? WHERE id = ?")
        .run(installation, deadline, Date.now() + 60_000, id);
    }
    migrateOrchestration(sqlStorage(t.db));
    expect(t.o.getRun("bound")).toMatchObject({ dispatch_tries: 1, claim_by: deadline });
    expect(t.o.getRun("unbound")).toMatchObject({ dispatch_tries: 0 });
    expect(t.o.claimable("bound", "actions")).toMatchObject({ id: "bound" });
    // Once.
    t.db.prepare("UPDATE runs SET dispatch_tries = 0 WHERE id = 'bound'").run();
    migrateOrchestration(sqlStorage(t.db));
    expect(t.o.getRun("bound")).toMatchObject({ dispatch_tries: 0 });
  });
});

describe("the time a workflow has to claim a run, carried over from a build from before it was kept apart", () => {
  it("is the deadline that build gave a run it bound, when that is later than a whole claim time from now", () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    t.db.exec("DROP TABLE repairs");
    t.db.exec("ALTER TABLE runs DROP COLUMN claim_by");
    t.db.exec("ALTER TABLE runs DROP COLUMN dispatch_tries");
    addPull(t, 9, "s1");
    // That build gave the run the claim time of its deployment, an hour, when it started its workflow 5 minutes ago.
    const deadline = Date.now() + 55 * 60_000;
    addRun(t, { id: "bound", number: 9, project: "app", command: "plan", status: "waiting", tx: null });
    t.db.prepare("UPDATE runs SET installation = '7/1', started_at = NULL, finished_at = NULL, deadline = ? WHERE id = 'bound'").run(deadline);
    const before = Date.now();
    migrateOrchestration(sqlStorage(t.db), 20 * 60_000);
    expect(t.o.getRun("bound")).toMatchObject({ dispatch_tries: 1, claim_by: deadline });
    // A run the deployment's claim time from now ends later gets that.
    t.db.exec("DROP TABLE repairs");
    t.db.exec("ALTER TABLE runs DROP COLUMN claim_by");
    t.db.prepare("UPDATE runs SET deadline = ? WHERE id = 'bound'").run(before + 60_000);
    migrateOrchestration(sqlStorage(t.db), 20 * 60_000);
    const claimBy = t.o.getRun("bound").claim_by as number;
    expect(claimBy).toBeGreaterThanOrEqual(before + 20 * 60_000);
    expect(claimBy).toBeGreaterThan(before + CLAIM_TIMEOUT);
  });
});

describe("runs left waiting with no time to be handed over again, by a server from before every waiting run had one", () => {
  it("are due after the upgrade, and handed over by the alarm, except a plan that waits for its pull request's applies", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    t.db.exec("DROP TABLE repairs");
    for (const n of [30, 31, 32]) addPull(t, n, "s1");
    // #30: an apply whose handing over was cut short, and a plan that waits for it.
    addRun(t, { id: "a30", number: 30, project: "app", command: "apply", status: "waiting", tx: "T30" });
    addRun(t, { id: "q30", number: 30, project: "db", command: "plan", status: "waiting", tx: null });
    // #31: a plan whose handing over was cut short.
    addRun(t, { id: "q31", number: 31, project: "app", command: "plan", status: "waiting", tx: null });
    // #32: a plan that waits for an apply that runs.
    addRun(t, { id: "a32", number: 32, project: "app", command: "apply", status: "running", tx: "T32" });
    addRun(t, { id: "q32", number: 32, project: "db", command: "plan", status: "waiting", tx: null });
    t.db.prepare("UPDATE runs SET deadline = NULL, started_at = NULL, finished_at = NULL WHERE status = 'waiting'").run();
    const before = Date.now();
    expect(migrateOrchestration(sqlStorage(t.db)).has("runs.due")).toBe(true);
    const deadline = (id: string) => t.o.getRun(id).deadline as number | null;
    expect(deadline("a30")).toBeGreaterThanOrEqual(before);
    expect(deadline("q31")).toBeGreaterThanOrEqual(before);
    expect([deadline("q30"), deadline("q32")]).toEqual([null, null]);
    const handed: string[] = [];
    t.o.dispatchAgain = async (r: { id: string }) => void handed.push(r.id);
    await t.o.alarm();
    expect(handed.sort()).toEqual(["a30", "q31"]);
    // Once: a run this build leaves waiting with no time is one that waits for something.
    t.db.prepare("UPDATE runs SET deadline = NULL WHERE id = 'q31'").run();
    expect(migrateOrchestration(sqlStorage(t.db)).has("runs.due")).toBe(false);
    expect(deadline("q31")).toBeNull();
  });
});
