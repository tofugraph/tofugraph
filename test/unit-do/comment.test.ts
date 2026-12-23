// A command reads the settings of the head it is for: those recorded may be an earlier head's, when every attempt to
// handle a push failed after it recorded the new head.

import { describe, expect, it } from "vitest";
import { parseCommand } from "../../src/lib/orch/commands";
import { migrateOrchestration, withoutConfirmationRefusal } from "../../src/do/orchestrator";
import { addPull, json, orchDb, sqlStorage } from "./orchdb";

const project = (name: string) => ({ name, dir: `infra/${name}`, state: name, workspace: "default", when_modified: ["**/*.tf"], autoplan: true, var_files: [] });
const settings = { apply: "before_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [project("app"), project("db")] };

describe("tofugraph plan", () => {
  it("plans what the head changes when the settings recorded are an earlier head's", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    addPull(t, 6, "s2");
    // The earlier head changed app; the push to s2, which changes only db, was recorded and never planned.
    t.db.prepare("UPDATE pulls SET config = ?, projects = ? WHERE number = 6").run(JSON.stringify({ ...settings, sha: "s1" }), JSON.stringify(["app"]));
    t.o.gh = async () => ({
      json: async () => ({ number: 6, state: "open", merged: false, mergeable: true, head: { sha: "s2", repo: { full_name: "acme/infra" } }, base: { ref: "main", repo: { full_name: "acme/infra" } } }),
    });
    t.o.permission = async () => "write";
    t.o.loadConfig = async (_: unknown, pull: { config: string | null; config_error: string | null }) => {
      Object.assign(pull, { config: JSON.stringify({ ...settings, sha: "s2" }), config_error: null });
      return settings;
    };
    t.o.changedFiles = async () => ["infra/db/main.tf"];
    t.o.runRefusal = () => null;
    t.o.publish = async () => undefined;
    const planned: string[] = [];
    t.o.startPlans = async (_: unknown, projects: { name: string }[], __: string, recorded?: () => void) => {
      planned.push(...projects.map((p) => p.name));
      recorded?.();
    };
    await t.o.comment(1, { full_name: "acme/infra", id: 1 }, 6, "alice", parseCommand("tofugraph plan"));
    // The head's autoplan, as its push's event would start it, then the comment's plan.
    expect(planned).toEqual(["db", "db"]);
  });
});

describe("the note of a refused apply, once its plans are confirmed", () => {
  const refused = "@alice: `tofugraph apply` refused:";
  const unconfirmed = "These plans are not confirmed with a passkey: app, db. Confirm them on the page linked in this comment.";
  const none = "Applies need a passkey confirmation, and no passkey is registered for this tenant; someone with the root key registers one with `tofugraph passkeys add`.";

  it("loses the missing confirmation, and goes when that was the only reason", () => {
    for (const why of [unconfirmed, none]) {
      expect(withoutConfirmationRefusal(`${refused} ${why}`)).toBeNull();
      expect(withoutConfirmationRefusal(`${refused} The pull request has merge conflicts. ${why}`)).toBe(`${refused} The pull request has merge conflicts.`);
    }
  });

  it("stays as it is when it says anything else", () => {
    expect(withoutConfirmationRefusal(null)).toBeNull();
    for (const note of [`${refused} there is nothing to apply.`, "@alice discarded this pull request's plans.", `Nothing was applied on merge: ${unconfirmed}`]) {
      expect(withoutConfirmationRefusal(note)).toBe(note);
    }
  });
});

describe("the head an apply comment was first read at", () => {
  it("is kept while its delivery waits to be tried again, and forgotten after", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    const old = Date.now() - 3 * 86_400_000 - 1000;
    for (const d of ["waiting", "done"]) t.db.prepare("INSERT INTO comment_heads (delivery, head, at) VALUES (?, 'A', ?)").run(d, old);
    // GitHub sent the comment again just before it would be forgotten, and its first attempt failed.
    t.db
      .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at) VALUES ('waiting', 'pr:acme/infra#6', 'issue_comment', '{}', 1, ?, ?)")
      .run(Date.now() + 60_000, Date.now());
    await t.o.drainEvents();
    const kept = () => (t.db.prepare("SELECT delivery FROM comment_heads ORDER BY delivery").all() as { delivery: string }[]).map((r) => r.delivery);
    expect(kept()).toEqual(["waiting"]);
    t.db.prepare("DELETE FROM events").run();
    await t.o.drainEvents();
    expect(kept()).toEqual([]);
  });
});

describe("the head an apply comment was first read at, as an earlier build kept it", () => {
  it("is kept for its delivery after the upgrade", () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    // That build kept it on the delivery's queued event.
    t.db.exec("ALTER TABLE events ADD COLUMN head TEXT");
    t.db
      .prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, head) VALUES ('d1', 'pr:acme/infra#6', 'issue_comment', '{}', 1, ?, ?, 'A')")
      .run(Date.now() + 60_000, 1000);
    migrateOrchestration(sqlStorage(t.db));
    expect(t.db.prepare("SELECT delivery, head, at FROM comment_heads").all()).toEqual([{ delivery: "d1", head: "A", at: 1000 }]);
    // Once.
    t.db.prepare("UPDATE comment_heads SET head = 'kept'").run();
    migrateOrchestration(sqlStorage(t.db));
    expect(t.db.prepare("SELECT head FROM comment_heads").all()).toEqual([{ head: "kept" }]);
  });
});
