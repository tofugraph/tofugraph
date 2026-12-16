// How long a workflow may claim its run: the claim time after the latest attempt to start it, kept apart from when a
// waiting run is tried again, and held without the alarm, which may run late.

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CLAIM_TIMEOUT, migrateOrchestration, ORCH_SCHEMA } from "../../src/do/orchestrator";
import { addPull, addRun, orchDb, sqlStorage } from "./orchdb";

const set = (db: DatabaseSync, id: string, cols: Record<string, number | string | null>) =>
  db.prepare(`UPDATE runs SET ${Object.keys(cols).map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(cols), id);
const row = (db: DatabaseSync, id: string) => db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as { claim_by: number | null };

describe("claiming a run", () => {
  it("is refused once the claim time after the latest attempt is up, before the alarm ends the run", () => {
    const t = orchDb(() => new Response(null, { status: 500 }));
    addPull(t, 1, "s1");
    const past = Date.now() - 1000;
    // The last attempt was sent and its answer lost; its workflow's time is up, and the alarm has not run yet.
    addRun(t, { id: "last", number: 1, project: "app", command: "apply", status: "waiting", tx: null });
    set(t.db, "last", { dispatch_tries: 6, deadline: past, claim_by: past, token_hash: null });
    // A confirmed workflow's time is up as well.
    addRun(t, { id: "sent", number: 1, project: "app", command: "plan", status: "dispatched", tx: null });
    set(t.db, "sent", { dispatch_tries: 1, deadline: past, claim_by: past, token_hash: null });
    for (const id of ["last", "sent"]) {
      expect(() => t.o.claimable(id, "actions")).toThrow(/was not claimed in time/);
    }
  });

  it("is allowed while a waiting run's workflow still has time, however its next attempt is scheduled", () => {
    const t = orchDb(() => new Response(null, { status: 500 }));
    addPull(t, 2, "s1");
    const later = Date.now() + 60_000;
    // Waiting for the pull request's apply, after an attempt whose answer was lost: no next attempt is scheduled.
    addRun(t, { id: "parked", number: 2, project: "app2", command: "plan", status: "waiting", tx: null });
    set(t.db, "parked", { dispatch_tries: 2, deadline: null, claim_by: later, token_hash: null });
    // Its next attempt is due already.
    addRun(t, { id: "due", number: 2, project: "app", command: "plan", status: "waiting", tx: null });
    set(t.db, "due", { dispatch_tries: 1, deadline: Date.now() - 1000, claim_by: later, token_hash: null });
    expect(t.o.claimable("parked", "actions").id).toBe("parked");
    expect(t.o.claimable("due", "actions").id).toBe("due");
    // A run that no attempt was sent for has no workflow to claim it.
    addRun(t, { id: "queued", number: 2, project: "net", command: "plan", status: "waiting", tx: null });
    set(t.db, "queued", { dispatch_tries: 0, deadline: null, token_hash: null });
    expect(() => t.o.claimable("queued", "actions")).toThrow(/is waiting/);
  });

  it("keeps the claim time of runs from before it was recorded apart from when they are tried again", () => {
    const db = new DatabaseSync(":memory:");
    const sql = sqlStorage(db);
    for (const s of ORCH_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(s);
    migrateOrchestration(sql);
    db.exec("ALTER TABLE runs DROP COLUMN claim_by");
    const insert = db.prepare(
      `INSERT INTO runs (id, repo, number, project, project_json, command, executor, status, sha, actor, created_at, dispatch_tries, deadline)
       VALUES (?, 'acme/infra', 1, 'app', '{"name":"app","state":"app","workspace":"default"}', 'plan', ?, ?, 's1', 'alice', 0, ?, ?)`,
    );
    const now = Date.now();
    insert.run("confirmed", "actions", "dispatched", 1, now + 5000);
    insert.run("last", "actions", "waiting", 6, now + 7000);
    insert.run("retry", "actions", "waiting", 2, now + 100);
    insert.run("parked", "actions", "waiting", 3, null);
    insert.run("agent", "agent", "dispatched", 0, now + 9000);
    expect(migrateOrchestration(sql).has("runs.claim_by")).toBe(true);
    expect(row(db, "confirmed").claim_by).toBe(now + 5000);
    expect(row(db, "last").claim_by).toBe(now + 7000);
    for (const id of ["retry", "parked"]) expect(row(db, id).claim_by).toBeGreaterThanOrEqual(now + CLAIM_TIMEOUT);
    expect(row(db, "agent").claim_by).toBeNull();
  });
});
