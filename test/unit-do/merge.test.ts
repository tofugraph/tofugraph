// What a merge or close releases, and what it keeps when it is cut short: every plan it does not apply, by
// transaction, and the aborts it started, also when the object stops before they are done.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb, pullRow, type OrchDb } from "./orchdb";

const repo = { full_name: "acme/infra", id: 1 };
const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
const stored = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app], sha: "s1" };
const merged = (n: number) => ({
  number: n,
  state: "closed",
  merged: true,
  merged_by: { login: "dave" },
  merge_commit_sha: `merge${n}`,
  head: { sha: "s1", repo: { full_name: "acme/infra" } },
  base: { ref: "main", repo: { full_name: "acme/infra" } },
});

/** Stubs what an on-merge merge asks GitHub and the tenant, so that it applies the views given. */
async function onMerge(t: OrchDb, n: number, views: object[]): Promise<string> {
  t.o.config = () => stored;
  t.o.views = () => views;
  t.o.gh = async () => ({ json: async () => merged(n) });
  t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
  t.o.requirements = async () => [];
  t.o.applyRefusal = () => null;
  t.o.publish = async () => undefined;
  return t.o.policyDigest(stored);
}

describe("a merge that applies on merge", () => {
  it("releases an older plan of a project it applies, whose own apply failed before it started", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      if (path === "transactions/OLD/abort") return aborted.push("OLD"), json({ status: "aborted" });
      if (path === "transactions/OLD") return json({ status: "open", applied: null });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 3, "s1");
    // The older plan's apply failed before it started, after a push; the newer plan of the same project is applied.
    addRun(t, { id: "p-old", number: 3, project: "app", command: "plan", status: "succeeded", tx: "OLD", changes: 1, at: 1 });
    addRun(t, { id: "a-old", number: 3, project: "app", command: "apply", status: "failed", tx: "OLD", at: 2 });
    addRun(t, { id: "p-new", number: 3, project: "app", command: "plan", status: "succeeded", tx: "NEW", changes: 1, at: 3 });
    const policy = await onMerge(t, 3, [{ name: "app", plan: { status: "succeeded", summary: { instances: 1 }, tx_id: "NEW" }, apply: null }]);
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = 'p-new'").run(policy);
    const started: string[][] = [];
    t.o.startApplies = async (_: unknown, names: string[]) => void started.push(names);
    await t.o.closed(1, repo, merged(3));
    expect(started).toEqual([["app"]]);
    expect(aborted).toEqual(["OLD"]);
    expect(t.calls.some((c) => c.path.startsWith("transactions/NEW"))).toBe(false);
  });

  it("saves that the settings were read again before it starts the applies", async () => {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 5, "s1");
    t.db.prepare("UPDATE pulls SET config_error = 'the default branch was invalid' WHERE number = 5").run();
    addRun(t, { id: "p5", number: 5, project: "app", command: "plan", status: "succeeded", tx: "T5", changes: 1 });
    const policy = await onMerge(t, 5, [{ name: "app", plan: { status: "succeeded", summary: { instances: 1 }, tx_id: "T5" }, apply: null }]);
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = 'p5'").run(policy);
    // The object stops while the applies are handed over: the retry finds the apply started and checks nothing again.
    t.o.startApplies = async () => {
      throw new Error("the object stopped");
    };
    await expect(t.o.closed(1, repo, merged(5))).rejects.toThrow("the object stopped");
    expect(pullRow(t, 5).config_error).toBeNull();
  });

  it("keeps no newer plan for an apply from before the merge, when the merge applies nothing", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      if (path === "transactions/NEW/abort") return aborted.push("NEW"), json({ status: "aborted" });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 6, "s1");
    // app was applied by a comment before the repository applied on merge; it was planned again since.
    addRun(t, { id: "p-old", number: 6, project: "app", command: "plan", status: "succeeded", tx: "OLD", changes: 1, at: 1 });
    addRun(t, { id: "a-old", number: 6, project: "app", command: "apply", status: "succeeded", tx: "OLD", at: 2 });
    addRun(t, { id: "p-new", number: 6, project: "app", command: "plan", status: "succeeded", tx: "NEW", changes: 1, at: 3 });
    await onMerge(t, 6, [{ name: "app", plan: { status: "succeeded", summary: { instances: 1 }, tx_id: "NEW" }, apply: { status: "succeeded" } }]);
    await t.o.closed(1, repo, merged(6));
    expect(aborted).toEqual(["NEW"]);
    expect(t.calls.some((c) => c.path.startsWith("transactions/OLD"))).toBe(false);
  });

  it("cancels an apply handed over without the settings it was approved under, and ends its plan", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      const abort = /^transactions\/([^/]+)\/abort$/.exec(path);
      if (abort) return aborted.push(abort[1]!), json({ status: "aborted" });
      if (/^transactions\/[^/]+$/.test(path)) return json({ status: "open", applied: null });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 8, "s1");
    // A server before this one handed over db's apply, and a push then stopped listing db. Handed over without the
    // settings it was approved under, the apply cannot be claimed.
    addRun(t, { id: "p-db", number: 8, project: "db", command: "plan", status: "succeeded", tx: "DB", changes: 1 });
    addRun(t, { id: "a-db", number: 8, project: "db", command: "apply", status: "dispatched", tx: "DB" });
    // Nor can one such a server left waiting to be handed over.
    addRun(t, { id: "p-net", number: 8, project: "net", command: "plan", status: "succeeded", tx: "NET", changes: 1 });
    addRun(t, { id: "a-net", number: 8, project: "net", command: "apply", status: "waiting", tx: "NET" });
    // An apply the merge started under them is kept, with its plan.
    addRun(t, { id: "p-app", number: 8, project: "app", command: "plan", status: "succeeded", tx: "APP", changes: 1 });
    addRun(t, { id: "a-app", number: 8, project: "app", command: "apply", status: "dispatched", tx: "APP" });
    const policy = await onMerge(t, 8, []);
    t.db.prepare("UPDATE runs SET policy = ? WHERE id = 'a-app'").run(policy);
    await t.o.closed(1, repo, merged(8));
    expect(t.o.getRun("a-db")).toMatchObject({ status: "cancelled" });
    expect(t.o.getRun("a-net")).toMatchObject({ status: "cancelled" });
    expect(t.o.getRun("a-app")).toMatchObject({ status: "dispatched" });
    expect(aborted.sort()).toEqual(["DB", "NET"]);
  });
});

describe("a close", () => {
  it("takes the installation it came through also while a retry is not due", async () => {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 7, "s1");
    t.db.prepare("UPDATE pulls SET close_at = ?, close_tries = 1 WHERE number = 7").run(Date.now() + 3_600_000);
    t.o.gh = async () => {
      throw new Error("GitHub must not be asked before the retry");
    };
    await t.o.closed(9, { full_name: "acme/infra", id: 2 }, { number: 7 });
    expect(pullRow(t, 7)).toMatchObject({ installation_id: 9, repo_id: 2, close_tries: 1 });
  });
});

describe("a discarded plan", () => {
  it("is aborted later when the object stops before its abort", async () => {
    let open = true;
    const t = orchDb((_, path) => {
      if (path === "transactions/T8") return json({ status: open ? "open" : "aborted", applied: null });
      if (path === "transactions/T8/abort") return (open = false), json({ status: "aborted" });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 8, "s1");
    addRun(t, { id: "p8", number: 8, project: "app", command: "plan", status: "succeeded", tx: "T8", changes: 1 });
    t.o.abortTx = async () => {
      throw new Error("the object stopped");
    };
    await expect(t.o.discardPlans(pullRow(t, 8), null, "a newer commit was pushed")).rejects.toThrow("the object stopped");
    expect(t.o.getRun("p8").status).toBe("cancelled");
    expect(JSON.parse(pullRow(t, 8).held)).toMatchObject([{ tx_id: "T8", aborting: true, discard: "a newer commit was pushed" }]);
    expect(pullRow(t, 8).publish_at).not.toBeNull();
    // The publish that is due aborts it.
    delete t.o.abortTx;
    await t.o.refreshHeld(pullRow(t, 8));
    expect(open).toBe(false);
    expect(JSON.parse(pullRow(t, 8).held)).toEqual([]);
  });
});

describe("a run being handed over", () => {
  /** A run of pull request 9 waiting to be handed over, with what the tenant allows stubbed. */
  function waiting(executor: string): OrchDb {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 9, "s1");
    addRun(t, { id: "a9", number: 9, project: "app", command: "apply", status: "waiting", tx: "T9" });
    t.db.prepare("UPDATE runs SET executor = ?, started_at = NULL, finished_at = NULL WHERE id = 'a9'").run(executor);
    const central = t.o.central.bind(t.o);
    t.o.central = () => ({ ...central(), runners: ["actions", "agent"] });
    t.o.runRefusal = () => null;
    t.o.publish = async () => undefined;
    return t;
  }

  it("is handed over again when the object stopped while it was", async () => {
    const t = waiting("agent");
    t.o.currentApp = () => new Promise(() => undefined);
    void t.o.dispatch(pullRow(t, 9), t.o.getRun("a9"));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.o.getRun("a9")).toMatchObject({ status: "waiting" });
    expect(t.o.getRun("a9").deadline).not.toBeNull();
    // After the restart, its deadline comes.
    t.o.currentApp = async () => ({ app_id: 7 });
    const offered: string[] = [];
    t.o.offer = (rs: { id: string }[]) => void offered.push(...rs.map((r) => r.id));
    t.db.prepare("UPDATE runs SET deadline = 1 WHERE id = 'a9'").run();
    await t.o.alarm();
    expect(offered).toEqual(["a9"]);
    expect(t.o.getRun("a9")).toMatchObject({ status: "dispatched", installation: "7/1" });
  });
});

describe("a run handed over to a workflow", () => {
  /** Pull request 10 with an apply waiting to be handed over, and GitHub recording the workflows started. */
  function actions() {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 10, "s1");
    addRun(t, { id: "a10", number: 10, project: "app", command: "apply", status: "waiting", tx: "T10" });
    t.db.prepare("UPDATE runs SET started_at = NULL, finished_at = NULL WHERE id = 'a10'").run();
    t.o.runRefusal = () => null;
    t.o.publish = async () => undefined;
    t.o.defaultBranch = async () => "main";
    const started: { installation: string | null; status: string }[] = [];
    t.o.gh = async () => ({
      request: async () => {
        // What is saved when the workflow is started, should the object stop before GitHub answers.
        const row = t.o.getRun("a10");
        started.push({ installation: row.installation, status: row.status });
      },
    });
    return { t, started };
  }

  it("is bound to its App and installation before the workflow is started", async () => {
    const { t, started } = actions();
    t.o.currentApp = async () => ({ app_id: 7 });
    await t.o.dispatch(pullRow(t, 10), t.o.getRun("a10"));
    expect(started).toEqual([{ installation: "7/1", status: "waiting" }]);
    expect(t.o.getRun("a10")).toMatchObject({ status: "dispatched", installation: "7/1" });
  });

  it("is not handed over again under another App or installation than the one it was bound to", async () => {
    const { t, started } = actions();
    // The first attempt was bound and sent, and the object stopped before it heard back; the App was replaced since.
    t.db.prepare("UPDATE runs SET installation = '7/1', deadline = 1 WHERE id = 'a10'").run();
    t.o.currentApp = async () => ({ app_id: 8 });
    await t.o.alarm();
    expect(started).toEqual([]);
    expect(t.o.getRun("a10")).toMatchObject({ status: "failed", installation: "7/1" });
    expect(t.o.getRun("a10").error).toContain("the GitHub App or its installation changed after the run was handed over");
  });
});

describe("a merge whose applies were cut short", () => {
  it("keeps every apply it recorded when it is tried again after it stopped while starting the first", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      const abort = /^transactions\/([^/]+)\/abort$/.exec(path);
      if (abort) return aborted.push(abort[1]!), json({ status: "aborted" });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 7, "s1");
    const db = { name: "db", dir: "infra/db", state: "db", workspace: "default" };
    const two = { ...stored, projects: [app, db] };
    t.db.prepare(`UPDATE pulls SET projects = '["app","db"]' WHERE number = 7`).run();
    addRun(t, { id: "p-app", number: 7, project: "app", command: "plan", status: "succeeded", tx: "TA", changes: 1 });
    addRun(t, { id: "p-db", number: 7, project: "db", command: "plan", status: "succeeded", tx: "TB", changes: 1 });
    t.o.config = () => two;
    t.o.gh = async () => ({ json: async () => merged(7) });
    t.o.mergedPolicy = async () => ({ require: [], live: { runner: "actions", apply: "on_merge", require: [] } });
    t.o.requirements = async () => [];
    t.o.applyRefusal = () => null;
    t.o.publish = async () => undefined;
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE command = 'plan'").run(await t.o.policyDigest(two));
    // The object stops while it starts the first apply's workflow, before the second was started.
    const sent: string[] = [];
    t.o.dispatch = async (_: unknown, r: { tx_id: string }) => {
      sent.push(r.tx_id);
      if (sent.length === 1) throw new Error("the object stopped");
    };
    await expect(t.o.closed(1, repo, merged(7))).rejects.toThrow("the object stopped");
    const applies = () => t.db.prepare("SELECT tx_id, status FROM runs WHERE command = 'apply' ORDER BY tx_id").all();
    expect(applies()).toEqual([
      { tx_id: "TA", status: "waiting" },
      { tx_id: "TB", status: "waiting" },
    ]);
    // Tried again once its retry is due, it keeps both applies and both plans: neither is cancelled, nor its
    // transaction aborted.
    t.db.prepare("UPDATE pulls SET close_at = 1 WHERE number = 7").run();
    await t.o.closed(1, repo, merged(7));
    expect(applies()).toEqual([
      { tx_id: "TA", status: "waiting" },
      { tx_id: "TB", status: "waiting" },
    ]);
    expect(aborted).toEqual([]);
  });
});

describe("a plan queued while an apply waits to be handed over again", () => {
  it("is started when that apply cannot be handed over after all", async () => {
    const t = orchDb((_, path) => json({ error: `unexpected ${path}` }, 500));
    addPull(t, 8, "s1");
    const db = { name: "db", dir: "infra/db", state: "db", workspace: "default" };
    t.o.config = () => ({ ...stored, apply: "comment", projects: [app, db] });
    t.db.prepare(`UPDATE pulls SET projects = '["app","db"]' WHERE number = 8`).run();
    // The apply's hand-over was cut short: it waits for the alarm to try again.
    addRun(t, { id: "a8", number: 8, project: "app", command: "apply", status: "waiting", tx: "T8" });
    t.db.prepare("UPDATE runs SET started_at = NULL, finished_at = NULL, deadline = ? WHERE id = 'a8'").run(Date.now() + 60_000);
    t.o.publish = async () => undefined;
    t.o.currentApp = async () => ({ app_id: 7 });
    t.o.defaultBranch = async () => "main";
    const started: string[] = [];
    t.o.gh = async () => ({ request: async (_: string, __: string, body: { inputs: { run: string } }) => void started.push(body.inputs.run) });
    // app may no longer be applied; db may be planned.
    t.o.runRefusal = (_: string, projects: { name: string }[]) => (projects[0]!.name === "app" ? "app is not allowed in this repository." : null);
    // A plan of db is queued meanwhile: it waits for the apply.
    await t.o.startPlans(pullRow(t, 8), [db], "alice");
    expect(started).toEqual([]);
    const plan = () => t.db.prepare("SELECT id, status FROM runs WHERE command = 'plan'").get() as { id: string; status: string };
    expect(plan().status).toBe("waiting");
    // The apply's turn comes, and it cannot be handed over: it fails, and the plan that waited for it starts.
    t.db.prepare("UPDATE runs SET deadline = 1 WHERE id = 'a8'").run();
    await t.o.alarm();
    expect(t.o.getRun("a8")).toMatchObject({ status: "failed" });
    expect(started).toEqual([`acme/${plan().id}`]);
    expect(plan().status).toBe("dispatched");
  });
});

describe("the apply status of a pull request that applies on merge", () => {
  it("waits while the default branch or the tenant would stop the merge from applying the plan", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    addPull(t, 10, "s1");
    addRun(t, { id: "p10", number: 10, project: "app", command: "plan", status: "succeeded", tx: "T10", changes: 1 });
    t.o.config = () => stored;
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = 'p10'").run(await t.o.policyDigest(stored));
    t.o.views = () => [{ name: "app", plan: { status: "succeeded", summary: { instances: 1 }, tx_id: "T10" }, apply: null }];
    t.o.postComment = async () => undefined;
    const sent = new Map<string, string>();
    t.o.gh = async () => ({
      request: async (_: string, path: string, body: { context: string; state: string; description: string }) => {
        if (!path.endsWith("/statuses/s1")) throw new Error(`unexpected ${path}`);
        sent.set(body.context, `${body.state}: ${body.description}`);
        return new Response("{}");
      },
    });
    let live: { runner: string; apply: string; require: string[] } | Error = { runner: "actions", apply: "on_merge", require: [] };
    t.o.defaultBranchPolicy = async () => {
      if (live instanceof Error) throw live;
      return live;
    };
    let refusal: string | null = null;
    t.o.runRefusal = () => refusal;
    const apply = async () => {
      const unknown = await t.o.publishNow(pullRow(t, 10));
      return { unknown, status: sent.get("tofugraph/apply") };
    };
    expect((await apply()).status).not.toMatch(/^pending/);
    // The default branch adds a requirement after the plan: a merge would not apply it.
    live = { runner: "actions", apply: "on_merge", require: ["approved"] };
    expect(await apply()).toEqual({ unknown: false, status: "pending: 1 must be planned again before merging" });
    live = { runner: "actions", apply: "on_merge", require: [] };
    expect((await apply()).status).not.toMatch(/^pending/);
    // The tenant no longer lets the repository use the plan's state.
    refusal = "project app: state app is not allowed.";
    expect((await apply()).status).toBe("pending: 1 must be planned again before merging");
    refusal = null;
    // The settings recorded with the pull request changed after the plan, as an apply comment reads them, and the
    // default branch changed back since: a merge checks the plan against both, and would not apply it.
    t.o.config = () => ({ ...stored, runner: "agent" });
    expect((await apply()).status).toBe("pending: 1 must be planned again before merging");
    t.o.config = () => stored;
    expect((await apply()).status).not.toMatch(/^pending/);
    // What cannot be read waits, and is read again later.
    live = new Error("GitHub is unavailable");
    expect(await apply()).toEqual({ unknown: true, status: "pending: 1 must be planned again before merging" });
  });
});
