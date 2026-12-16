// Upgrading from builds of the server that recorded deliveries, closes and attempts in other ways: what they recorded
// is carried over so that nothing they promised is lost and nothing is approved that was not.

import { describe, expect, it } from "vitest";
import { migrateOrchestration } from "../../src/do/orchestrator";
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
