// What a merge or close releases, and what it keeps when it is cut short: every plan it does not apply, by
// transaction, and the aborts it started, also when the object stops before they are done.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb, pullRow, type OrchDb } from "./orchdb";

const repo = { full_name: "acme/infra", id: 1 };
const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
const stored = { apply: "on_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app] };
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

  it("stays cancelled when it is cancelled while GitHub is asked", async () => {
    const t = waiting("actions");
    t.o.currentApp = async () => ({ app_id: 7 });
    t.o.defaultBranch = async () => "main";
    let release!: () => void;
    const posted = new Promise<void>((r) => (release = r));
    t.o.gh = async () => ({ request: () => posted });
    const done = t.o.dispatch(pullRow(t, 9), t.o.getRun("a9"));
    await new Promise((r) => setTimeout(r, 10));
    // A push cancels it meanwhile.
    t.db.prepare("UPDATE runs SET status = 'cancelled', deadline = NULL WHERE id = 'a9'").run();
    release();
    await done;
    expect(t.o.getRun("a9")).toMatchObject({ status: "cancelled", deadline: null });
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
    // What cannot be read waits, and is read again later.
    live = new Error("GitHub is unavailable");
    expect(await apply()).toEqual({ unknown: true, status: "pending: 1 must be planned again before merging" });
  });
});
