// A head whose push was handled only in part, plans that waited for an apply that ended without running, and the
// comment of a pull request whose first run could not be handed over.

import { describe, expect, it } from "vitest";
import { parseCommand } from "../../src/lib/orch/commands";
import { addPull, addRun, json, orchDb, pullRow, type OrchDb } from "./orchdb";

const repo = { full_name: "acme/infra", id: 1, default_branch: "main" };
const project = (name: string) => ({ name, dir: `infra/${name}`, state: name, workspace: "default", autoplan: true, when_modified: ["**"], var_files: [] });
const app = project("app");
const db = project("db");
const settings = (sha?: string) => ({ apply: "comment", runner: "actions", require: [], base_require: [], policy: 1, projects: [app, db], ...(sha ? { sha } : {}) });
const open = (n: number, sha: string) => ({ number: n, state: "open", merged: false, mergeable: true, head: { sha, repo: { full_name: "acme/infra" } }, base: { ref: "main", repo: { full_name: "acme/infra" } } });

/** Pull request n recorded at head s2, with settings recorded as given and app listed, and app's plan at s1. */
function handledInPart(n: number, recorded: object): { t: OrchDb; aborted: string[]; planned: string[][] } {
  const aborted: string[] = [];
  const t = orchDb((_, path) => {
    const abort = /^transactions\/([^/]+)\/abort$/.exec(path);
    if (abort) return aborted.push(abort[1]!), json({ status: "aborted" });
    return json({ error: `unexpected ${path}` }, 500);
  });
  addPull(t, n, "s2");
  t.db.prepare(`UPDATE pulls SET config = ?, projects = '["app"]' WHERE number = ?`).run(JSON.stringify(recorded), n);
  addRun(t, { id: `p${n}`, number: n, project: "app", command: "plan", status: "succeeded", tx: `T${n}`, changes: 1 });
  // s2 changes only db.
  t.o.loadConfig = async (_: unknown, pull: { head_sha: string; config: string | null; config_error: string | null }) => {
    const cfg = settings(pull.head_sha);
    pull.config = JSON.stringify(cfg);
    pull.config_error = null;
    return cfg;
  };
  t.o.changedFiles = async () => ["infra/db/main.tf"];
  t.o.gh = async () => ({ json: async () => open(n, "s2") });
  t.o.publish = async () => undefined;
  const planned: string[][] = [];
  t.o.startPlans = async (_: unknown, projects: { name: string }[], __: string, recorded?: () => void) => {
    planned.push(projects.map((p) => p.name));
    recorded?.();
  };
  return { t, aborted, planned };
}

describe("a pull request reopened at the same commit while the default branch's settings cannot be read", () => {
  const reopen = (n: number) => ({ name: "pull_request", payload: { action: "reopened", installation: { id: 1 }, repository: repo, pull_request: open(n, "s2") } });
  /** Reads the settings as reading them does while the default branch's file is invalid: settings read at this head are kept. */
  const broken = async (_: unknown, pull: { head_sha: string; config: string | null; config_error: string | null }) => {
    if ((JSON.parse(pull.config ?? "null") as { sha?: string } | null)?.sha !== pull.head_sha) pull.config = null;
    pull.config_error = "the default branch's file is invalid";
    return null;
  };
  const delivered = (t: OrchDb) => (t.db.prepare("SELECT id FROM deliveries ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  /** Delivers event e as delivery id, as GitHub sends it, and waits until it is handled. */
  async function deliver(t: OrchDb, id: string, e: object): Promise<void> {
    const handling: Promise<unknown>[] = [];
    t.o.ctx.waitUntil = (p: Promise<unknown>) => void handling.push(p);
    await t.o.event(id, e);
    await Promise.all(handling);
  }

  /** Pull request n, closed at s2 with its autoplan's plan cancelled, and reopened while the default branch's file is invalid. */
  async function reopenedBroken(n: number): Promise<{ t: OrchDb; planned: string[][] }> {
    const { t, planned } = handledInPart(n, settings("s2"));
    t.db.prepare(`UPDATE pulls SET state = 'closed', projects = '["db"]' WHERE number = ?`).run(n);
    t.db.prepare("UPDATE runs SET status = 'cancelled' WHERE number = ?").run(n);
    const read = t.o.loadConfig;
    t.o.loadConfig = broken;
    await deliver(t, `reopen-${n}`, reopen(n));
    expect(pullRow(t, n).state).toBe("open");
    expect(planned).toEqual([]);
    expect(delivered(t)).toEqual([]);
    // The file is fixed.
    t.o.loadConfig = read;
    return { t, planned };
  }

  it("has its plans started by the first command once they can be read", async () => {
    const { t, planned } = await reopenedBroken(22);
    t.o.permission = async () => "write";
    t.o.runRefusal = () => null;
    await t.o.comment(1, repo, 22, "alice", parseCommand("tofugraph apply"));
    expect(planned).toEqual([["db"]]);
  });

  it("has its plans started by its reopen event sent again once they can be read", async () => {
    const { t, planned } = await reopenedBroken(23);
    // GitHub sends the same delivery again.
    await deliver(t, "reopen-23", reopen(23));
    expect(planned).toEqual([["db"]]);
    expect(JSON.parse(pullRow(t, 23).config!).sha).toBe("s2");
    // Handled now, it is remembered.
    expect(delivered(t)).toEqual(["reopen-23"]);
  });

  it("is remembered as handled when its head's settings were read before, though they cannot be read now", async () => {
    const { t, planned } = handledInPart(24, settings("s2"));
    t.o.loadConfig = broken;
    await deliver(t, "sync-24", { name: "pull_request", payload: { action: "synchronize", installation: { id: 1 }, repository: repo, pull_request: open(24, "s2") } });
    expect(planned).toEqual([]);
    expect(delivered(t)).toEqual(["sync-24"]);
  });

  it("is remembered as handled when the repository has no settings file", async () => {
    const { t, planned } = handledInPart(25, settings("s1"));
    t.o.loadConfig = async (_: unknown, pull: { config: string | null; config_error: string | null }) => Object.assign(pull, { config: null, config_error: null }) && null;
    await deliver(t, "sync-25", { name: "pull_request", payload: { action: "synchronize", installation: { id: 1 }, repository: repo, pull_request: open(25, "s2") } });
    expect(planned).toEqual([]);
    expect(delivered(t)).toEqual(["sync-25"]);
  });
});

describe("a push whose handling stopped after its head was recorded", () => {
  it("is handled in full when its event comes again: earlier plans discarded, its projects listed and planned", async () => {
    const { t, aborted, planned } = handledInPart(11, settings("s1"));
    await t.o.refresh(1, repo, open(11, "s2"), "autoplan");
    expect(aborted).toEqual(["T11"]);
    expect(JSON.parse(pullRow(t, 11).projects)).toEqual(["db"]);
    expect(planned).toEqual([["db"]]);
  });

  it("is handled in full also under settings recorded before they named the head they were read at", async () => {
    const { t, planned } = handledInPart(12, settings());
    await t.o.refresh(1, repo, open(12, "s2"), "autoplan");
    expect(JSON.parse(pullRow(t, 12).projects)).toEqual(["db"]);
    expect(planned).toEqual([["db"]]);
  });

  it("plans what the head changes when someone comments, under settings that do not name the head", async () => {
    const { t, aborted, planned } = handledInPart(13, settings());
    t.o.permission = async () => "write";
    t.o.runRefusal = () => null;
    await t.o.comment(1, repo, 13, "alice", parseCommand("tofugraph plan"));
    // The head's autoplan, as its push's event would start it, then the comment's plan.
    expect(planned).toEqual([["db"], ["db"]]);
    // The plan of app, which the head no longer lists, is discarded with what it reserved.
    expect(aborted).toEqual(["T13"]);
    expect(JSON.parse(pullRow(t, 13).projects)).toEqual(["db"]);
  });

  it("discards with them a plan whose apply was handed over by a server before this one, which cannot claim it", async () => {
    const { t, aborted } = handledInPart(18, settings("s1"));
    t.o.permission = async () => "write";
    t.o.runRefusal = () => null;
    // The apply of app's plan was handed over without the settings it was approved under: its claim is refused.
    addRun(t, { id: "a18", number: 18, project: "app", command: "apply", status: "dispatched", tx: "T18" });
    // One of db's plan, handed over under them, is not claimed yet either: it goes too, as when the head moves.
    addRun(t, { id: "q18", number: 18, project: "db", command: "plan", status: "succeeded", tx: "U18", changes: 1 });
    addRun(t, { id: "b18", number: 18, project: "db", command: "apply", status: "dispatched", tx: "U18" });
    t.db.prepare("UPDATE runs SET policy = 'digest' WHERE id = 'b18'").run();
    await t.o.comment(1, repo, 18, "alice", parseCommand("tofugraph plan -p app"));
    expect(t.o.getRun("a18")).toMatchObject({ status: "cancelled" });
    expect(t.o.getRun("b18")).toMatchObject({ status: "cancelled" });
    expect(aborted).toEqual(["T18", "U18"]);
  });

  it("discards the earlier head's plans when someone comments before its event comes again", async () => {
    const { t, aborted, planned } = handledInPart(15, settings("s1"));
    t.o.permission = async () => "write";
    t.o.runRefusal = () => null;
    // An apply of app that runs is kept, with its plan.
    addRun(t, { id: "a15", number: 15, project: "app", command: "apply", status: "running", tx: "T15" });
    addRun(t, { id: "q15", number: 15, project: "db", command: "plan", status: "succeeded", tx: "U15", changes: 1 });
    await t.o.comment(1, repo, 15, "alice", parseCommand("tofugraph plan"));
    expect(aborted).toEqual(["U15"]);
    expect(planned).toEqual([["db"], ["db"]]);
    expect((t.db.prepare("SELECT status FROM runs WHERE id = 'p15'").get() as { status: string }).status).toBe("succeeded");
  });
});

describe("a push whose handling stopped while its plans were being started", () => {
  it("has its plans started by a comment that could read the settings only the second time", async () => {
    const { t, planned } = handledInPart(21, settings());
    t.db.prepare(`UPDATE pulls SET projects = '["db"]' WHERE number = 21`).run();
    t.db.prepare("UPDATE runs SET status = 'cancelled' WHERE number = 21").run();
    t.o.permission = async () => "write";
    t.o.runRefusal = () => null;
    // The default branch's file is invalid when the comment first reads the settings, and fixed when it reads them again.
    const read = t.o.loadConfig;
    let fails = 1;
    t.o.loadConfig = async (gh: unknown, pull: { config: string | null; config_error: string | null }) => {
      if (fails-- > 0) return Object.assign(pull, { config: null, config_error: "the default branch's file is invalid" }), null;
      return read(gh, pull);
    };
    // The head's plans are not the comment's: they are not recorded as its delivery's.
    const start = t.o.startPlans;
    const theComment: boolean[] = [];
    t.o.startPlans = (...a: unknown[]) => (theComment.push(!t.o.commentRefresh), start(...a));
    await t.o.comment(1, repo, 21, "alice", parseCommand("tofugraph apply"));
    expect(planned).toEqual([["db"]]);
    expect(theComment).toEqual([false]);
    expect(JSON.parse(pullRow(t, 21).config!).sha).toBe("s2");
  });

  for (const [n, command, after] of [
    [16, "tofugraph apply", []],
    [17, "tofugraph plan -p app", [["app"]]],
  ] as const) {
    it(`has its plans started by a later \`${command}\` comment, before the comment reads the settings`, async () => {
      // The push of s2 was handled up to its plans: the settings were read there, but not yet recorded as read.
      const { t, planned } = handledInPart(n, settings());
      t.db.prepare(`UPDATE pulls SET projects = '["db"]' WHERE number = ?`).run(n);
      t.db.prepare("UPDATE runs SET status = 'cancelled' WHERE number = ?").run(n);
      t.o.permission = async () => "write";
      t.o.runRefusal = () => null;
      await t.o.comment(1, repo, n, "alice", parseCommand(command));
      expect(planned).toEqual([["db"], ...after]);
      expect(JSON.parse(pullRow(t, n).config!).sha).toBe("s2");
      // The push's event, coming again, finds the head handled.
      await t.o.refresh(1, repo, open(n, "s2"), "autoplan");
      expect(planned).toEqual([["db"], ...after]);
    });
  }

  it("is handled as a new head when an event for it comes again, and its plans are started then", async () => {
    const { t } = handledInPart(14, settings("s1"));
    // The real startPlans, whose runs are not handed over here; the object stops the first time it reads the policy.
    delete t.o.startPlans;
    t.o.dispatch = async () => undefined;
    let stops = 1;
    const digest = t.o.policyDigest.bind(t.o);
    t.o.policyDigest = async (cfg: unknown) => {
      if (stops-- > 0) throw new Error("the object restarted");
      return digest(cfg);
    };
    const plans = () => t.db.prepare("SELECT project FROM runs WHERE number = 14 AND command = 'plan' AND status != 'cancelled' AND id != 'p14'").all();
    await expect(t.o.refresh(1, repo, open(14, "s2"), "autoplan")).rejects.toThrow("the object restarted");
    expect(plans()).toEqual([]);
    // The settings were not recorded as read at s2, since its plans were not recorded with them.
    expect(JSON.parse(pullRow(t, 14).config!).sha).toBeUndefined();
    await t.o.refresh(1, repo, open(14, "s2"), "autoplan");
    expect(plans()).toEqual([{ project: "db" }]);
    expect(JSON.parse(pullRow(t, 14).config!).sha).toBe("s2");
  });
});

describe("plans waiting for an apply", () => {
  function waiting() {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 8, "s1");
    t.o.config = () => settings("s1");
    t.db.prepare(`UPDATE pulls SET projects = '["app","db"]' WHERE number = 8`).run();
    t.o.publish = async () => undefined;
    t.o.env.ROOT = { getByName: () => ({ gitHubAppId: async () => 7 }) };
    t.o.defaultBranch = async () => "main";
    t.o.runRefusal = () => null;
    const started: string[] = [];
    t.o.gh = async () => ({ request: async (_: string, __: string, body: { inputs: { run: string } }) => void started.push(body.inputs.run) });
    const plan = (name: string) => t.db.prepare("SELECT id, status, deadline FROM runs WHERE command = 'plan' AND project = ?").get(name) as { id: string; status: string; deadline: number | null };
    return { t, started, plan };
  }

  it("start once the apply they waited for is cancelled by planning its project again", async () => {
    const { t, started, plan } = waiting();
    // An apply of app waits to be handed over again, and a plan of db waits for it.
    addRun(t, { id: "a8", number: 8, project: "app", command: "apply", status: "waiting", tx: "T8" });
    t.db.prepare("UPDATE runs SET started_at = NULL, finished_at = NULL, deadline = ? WHERE id = 'a8'").run(Date.now() + 60_000);
    await t.o.startPlans(pullRow(t, 8), [db], "alice");
    expect(plan("db")).toMatchObject({ status: "waiting", deadline: null });
    // app is planned again: its apply is cancelled, and the plan of db is due with it.
    await t.o.startPlans(pullRow(t, 8), [app], "alice");
    expect(t.o.getRun("a8")).toMatchObject({ status: "cancelled" });
    expect(plan("db").deadline).not.toBeNull();
    await t.o.alarm();
    expect(started.sort()).toEqual([`acme/${plan("app").id}`, `acme/${plan("db").id}`].sort());
  });

  it("wait again when an apply started before their turn came", async () => {
    const { t, started, plan } = waiting();
    await t.o.startPlans(pullRow(t, 8), [db], "alice");
    t.db.prepare("UPDATE runs SET status = 'waiting', deadline = 1 WHERE command = 'plan'").run();
    addRun(t, { id: "a8", number: 8, project: "app", command: "apply", status: "dispatched", tx: "T8" });
    started.length = 0;
    await t.o.alarm();
    expect(started).toEqual([]);
    expect(plan("db")).toMatchObject({ status: "waiting", deadline: null });
  });

  it("are all handed over when the object stops while it hands over the first", async () => {
    const { t, started, plan } = waiting();
    let calls = 0;
    t.o.runRefusal = () => {
      if (++calls === 1) throw new Error("the object stopped");
      return null;
    };
    await expect(t.o.startPlans(pullRow(t, 8), [app, db], "alice")).rejects.toThrow("the object stopped");
    // Both are recorded; the one not handed over yet has a deadline, and the alarm hands it over once it is due.
    expect([plan("app").status, plan("db").status]).toEqual(["waiting", "waiting"]);
    expect(plan("db").deadline).not.toBeNull();
    t.db.prepare("UPDATE runs SET deadline = 1 WHERE id = ?").run(plan("db").id);
    await t.o.alarm();
    expect(started).toEqual([`acme/${plan("db").id}`]);
  });
});

describe("a pull request whose first run cannot be handed over", () => {
  it("gets one comment", async () => {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 9, "s1");
    t.o.config = () => settings("s1");
    let posted = 0;
    // Posting the comment records its id on the copy of the pull request that posted it.
    t.o.publish = async (pull: { comment_id: number | null }) => {
      if (pull.comment_id === null) {
        posted++;
        pull.comment_id = 99;
      }
    };
    t.o.runRefusal = () => "app is not allowed in this repository.";
    // As the handling of a new pull request does: it plans, then publishes the pull request it holds.
    const pull = pullRow(t, 9);
    await t.o.startPlans(pull, [app], "alice");
    await t.o.publish(pull);
    expect(posted).toBe(1);
  });
});

describe("a comment that brought a new head, tried again", () => {
  /** Pull request n recorded at s1, whose comment, delivered as c<n>, is the first the server hears of s2, which changes files. */
  function newHead(n: number, files: string[]): OrchDb {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, n, "s1");
    t.db.prepare(`UPDATE pulls SET config = ?, projects = '["app"]' WHERE number = ?`).run(JSON.stringify(settings("s1")), n);
    t.o.loadConfig = async (_: unknown, pull: { head_sha: string; config: string | null; config_error: string | null }) => {
      const cfg = settings(pull.head_sha);
      pull.config = JSON.stringify(cfg);
      pull.config_error = null;
      return cfg;
    };
    t.o.gh = async () => ({ json: async () => open(n, "s2") });
    t.o.changedFiles = async () => files;
    t.o.publish = async () => undefined;
    t.o.permission = async () => "write";
    t.o.runRefusal = () => null;
    t.db.prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, ?, 'issue_comment', '{}', 1, 0, ?, NULL)").run(`c${n}`, `acme/infra#${n}`, Date.now());
    t.o.delivery = `c${n}`;
    return t;
  }

  it("finds the head handled when the head changed nothing to plan", async () => {
    const t = newHead(20, ["README.md"]);
    t.o.dispatch = async () => undefined;
    await t.o.comment(1, repo, 20, "alice", parseCommand("tofugraph plan -p app"));
    // Tried again, the delivery does not handle the head afresh, which would discard the plan it started.
    expect(t.o.deliveryMoved()).toBe(false);
    expect(t.db.prepare("SELECT status FROM runs WHERE number = 20 AND command = 'plan'").all()).toEqual([{ status: "waiting" }]);
  });

  it("keeps the head's plans once they were recorded, though handing them over was cut short", async () => {
    // s2 changes only db.
    const t = newHead(19, ["infra/db/main.tf"]);
    // The object stops while it hands over the first plan it recorded.
    let stop = true;
    t.o.dispatch = async () => {
      if (stop) {
        stop = false;
        throw new Error("the object stopped");
      }
    };
    const command = parseCommand("tofugraph plan -p app");
    const plans = () => t.db.prepare("SELECT id, project, status FROM runs WHERE number = 19 AND command = 'plan' ORDER BY created_at, rowid").all() as { id: string; project: string; status: string }[];
    await expect(t.o.comment(1, repo, 19, "alice", command)).rejects.toThrow("the object stopped");
    const [autoplan] = plans();
    expect(plans()).toEqual([{ id: autoplan!.id, project: "db", status: "waiting" }]);
    // Tried again, the comment keeps the head's plan of db, which the alarm hands over, and runs its command.
    await t.o.comment(1, repo, 19, "alice", command);
    expect(plans().map((r) => [r.id === autoplan!.id ? "autoplan" : r.project, r.status])).toEqual([
      ["autoplan", "waiting"],
      ["app", "waiting"],
    ]);
  });
});
