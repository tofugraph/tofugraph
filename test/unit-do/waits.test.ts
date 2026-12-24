// Plans that wait for what others reserved: when the state object or GitHub cannot be asked, when their pull request
// or its settings changed meanwhile, and in which order they are made again.

import { describe, expect, it } from "vitest";
import { GitHubError } from "../../src/lib/github";
import { addPull, addRun, json, orchDb, pullRow, type OrchDb } from "./orchdb";

const app = { name: "app", dir: "infra/app", state: "app", workspace: "default", autoplan: true, when_modified: [] };
const blocker = { tx_id: "HELD", label: "acme/infra#1 (app)", address: "terraform_data.a", count: 1 };
const wait = { ...blocker, pull: null };

interface Setup extends OrchDb {
  /** What the state object says the plan waits for; an error when it cannot say. */
  blockers: object[] | null | Error;
  /** What reading the settings does. */
  load: () => Promise<{ projects: object[] } | null>;
  published: number;
  run: (id: string) => any;
  /** The runs dispatched, by pull request. */
  dispatched: number[];
}

/** An orchestrator with these pull requests open, each at commit s1 with project app. */
function setUp(...pulls: number[]): Setup {
  const t = orchDb((_, path) => {
    if (path.endsWith("/blockers")) {
      if (t.blockers instanceof Error) throw t.blockers;
      return json({ blockers: t.blockers });
    }
    if (path.endsWith("/abort")) return json({ status: "aborted" });
    return json({ error: `unexpected ${path}` }, 500);
  }) as Setup;
  Object.assign(t, { blockers: [], published: 0, dispatched: [], load: async () => ({ projects: [app] }) });
  t.run = (id) => t.db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
  t.o.gh = async () => ({});
  t.o.loadConfig = () => t.load();
  t.o.publish = async () => void t.published++;
  t.o.dispatch = async (pull: { number: number }) => void t.dispatched.push(pull.number);
  for (const n of pulls) {
    addPull(t, n, "s1");
    const config = JSON.stringify({ apply: "before_merge", runner: "actions", require: [], base_require: [], policy: 1, projects: [app], sha: "s1" });
    t.db.prepare("UPDATE pulls SET config = ?, projects = '[\"app\"]' WHERE number = ?").run(config, n);
  }
  return t;
}

/** Adds a failed plan of pull request n that waits, due to be looked at. */
function addWaiting(t: Setup, id: string, n: number, waits: object[] | null = [wait], at = n): void {
  addRun(t, { id, number: n, project: "app", command: "plan", status: "failed", tx: `T-${id}`, at });
  t.db.prepare("UPDATE runs SET waits = ?, check_at = 1, error = 'it conflicts' WHERE id = ?").run(waits && JSON.stringify(waits), id);
}

const plans = (t: Setup, n: number) => t.db.prepare("SELECT status, again, waits FROM runs WHERE number = ? AND command = 'plan' ORDER BY created_at").all(n);

describe("a failed plan", () => {
  it("waits for what the state object says, also when it says so only later", async () => {
    const t = setUp(2);
    addRun(t, { id: "p", number: 2, project: "app", command: "plan", status: "running", tx: "T-p" });
    // The plan of pull request 1 holds what it changes.
    addPull(t, 1, "s1");
    addRun(t, { id: "one", number: 1, project: "app", command: "plan", status: "succeeded", tx: "HELD", changes: 1 });
    t.blockers = new Error("the state object is restarting");
    await t.o.report("p", { ok: false, error: "it conflicts" });
    expect(t.run("p")).toMatchObject({ status: "failed", waits: null, check_tries: 1 });
    expect(t.run("p").check_at).toBeGreaterThan(Date.now());
    t.blockers = [blocker];
    t.db.exec("UPDATE runs SET check_at = 1 WHERE id = 'p'");
    await t.orch.alarm();
    expect(JSON.parse(t.run("p").waits)).toEqual([{ ...blocker, pull: { repo: "acme/infra", number: 1, project: "app" } }]);
    expect(t.run("p")).toMatchObject({ check_at: null, check_tries: 0 });
    expect(t.dispatched).toEqual([]);
  });

  it("waits for nothing when it failed for another reason", async () => {
    const t = setUp(2);
    addRun(t, { id: "p", number: 2, project: "app", command: "plan", status: "running", tx: "T-p" });
    t.blockers = null;
    await t.o.report("p", { ok: false, error: "invalid configuration" });
    expect(t.run("p")).toMatchObject({ status: "failed", waits: null, check_at: null });
  });

  it("is made again at once when what it conflicted with is gone", async () => {
    const t = setUp(2);
    addRun(t, { id: "p", number: 2, project: "app", command: "plan", status: "running", tx: "T-p" });
    await t.o.report("p", { ok: false, error: "it conflicts" });
    expect(t.run("p").waits).toBe("[]");
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
    expect(t.run("p").waits).toBeNull();
  });
});

describe("a plan that waited", () => {
  it("is made again once the state object says that nothing is left to wait for", async () => {
    const t = setUp(2);
    addWaiting(t, "p", 2);
    t.db.exec("UPDATE runs SET check_at = NULL");
    t.blockers = [{ ...blocker, tx_id: "OTHER", label: null }];
    await t.orch.reservationsReleased("app", "other");
    expect(t.run("p").check_at).toBeNull();
    await t.orch.reservationsReleased("app", "default");
    await t.orch.alarm();
    // Someone else has it now.
    expect(JSON.parse(t.run("p").waits)).toMatchObject([{ tx_id: "OTHER" }]);
    expect([t.published, t.dispatched]).toEqual([1, []]);
    t.blockers = [];
    await t.orch.reservationsReleased("app", "default");
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
    expect(plans(t, 2)).toEqual([{ status: "failed", again: 0, waits: null }, { status: "waiting", again: 1, waits: null }]);
  });

  it("keeps waiting while GitHub cannot be asked, for longer each time", async () => {
    const t = setUp(2);
    addWaiting(t, "p", 2);
    t.load = async () => {
      throw new GitHubError(502, "bad gateway");
    };
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      t.db.exec("UPDATE runs SET check_at = 1");
      await t.orch.alarm();
      delays.push(Math.round((t.run("p").check_at - Date.now()) / 60_000));
    }
    expect(delays).toEqual([1, 2, 4]);
    expect(t.run("p").waits).not.toBeNull();
    t.load = async () => ({ projects: [app] });
    t.db.exec("UPDATE runs SET check_at = 1");
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
  });

  it("is not made again when GitHub refuses, or the settings no longer have its project", async () => {
    for (const load of [
      async () => {
        throw new GitHubError(404, "not found");
      },
      async () => ({ projects: [{ ...app, name: "renamed" }] }),
      async () => null,
    ]) {
      const t = setUp(2);
      addWaiting(t, "p", 2);
      t.load = load;
      await t.orch.alarm();
      expect(t.run("p")).toMatchObject({ waits: null, check_at: null, error: "it conflicts" });
      expect([t.published, t.dispatched]).toEqual([1, []]);
    }
  });

  it("is not made again when its pull request was closed or a newer plan was made", async () => {
    const t = setUp(2, 3);
    addWaiting(t, "closed", 2);
    t.db.exec("UPDATE pulls SET state = 'closed' WHERE number = 2");
    addWaiting(t, "older", 3);
    addRun(t, { id: "newer", number: 3, project: "app", command: "plan", status: "succeeded", tx: "NEW", changes: 1 });
    await t.orch.alarm();
    expect(t.run("closed")).toMatchObject({ waits: null, check_at: null });
    expect(t.run("older")).toMatchObject({ waits: null, check_at: null });
    expect(t.dispatched).toEqual([]);
  });

  it("stops after 10 plans in a row that others got ahead of, and says so", async () => {
    const t = setUp(2);
    addWaiting(t, "p", 2);
    t.db.exec("UPDATE runs SET again = 9");
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
    t.db.exec("UPDATE runs SET status = 'failed', waits = '[]', check_at = 1, error = 'it conflicts' WHERE again = 10");
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
    const last = t.db.prepare("SELECT * FROM runs WHERE again = 10").get() as { waits: string | null; error: string };
    expect(last.waits).toBeNull();
    expect(last.error).toBe("it conflicts\n\nIt was planned again 10 times by itself, and others reserved what it changes first each time. Comment tofugraph plan to plan it again.");
  });

  it("goes after a plan of a pull request it waited for, and after another one made again", async () => {
    const t = setUp(1, 2, 3);
    addWaiting(t, "p3", 3, [{ ...wait, pull: { repo: "acme/infra", number: 1, project: "app" } }]);
    addWaiting(t, "p2", 2, [{ ...wait, pull: { repo: "acme/infra", number: 1, project: "app" } }]);
    addRun(t, { id: "one", number: 1, project: "app", command: "plan", status: "running", tx: "ONE" });
    await t.orch.alarm();
    expect(t.dispatched).toEqual([]);
    expect(t.run("p2")).toMatchObject({ check_at: null });
    expect(t.published).toBe(0);
    // The end of that plan has them looked at again: the older one is made, and the other one waits for that.
    t.blockers = null;
    await t.o.report("one", { ok: false, error: "invalid" });
    t.blockers = [];
    expect(t.run("p2").check_at).not.toBeNull();
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
    expect(t.run("p3").waits).not.toBeNull();
    const again = t.o.runs(pullRow(t, 2)).at(-1);
    again.status = "cancelled";
    t.o.putRun(again);
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2, 3]);
  });

  it("does not wait for the plans of others on the state", async () => {
    const t = setUp(2, 4);
    addWaiting(t, "p", 2);
    addRun(t, { id: "four", number: 4, project: "app", command: "plan", status: "running", tx: "FOUR" });
    await t.orch.alarm();
    expect(t.dispatched).toEqual([2]);
  });
});

describe("what a plan changes that others applied", () => {
  const change = (tx_id: string, address: string, count = 1) => ({ tx_id, address, count });
  const applied = (t: Setup, n: number, tx: string, at = n) => addRun(t, { id: `a-${tx}`, number: n, project: "app", command: "apply", status: "succeeded", tx, at });

  it("is told by pull request, and is not known when GitHub cannot say", async () => {
    const t = setUp(1, 2, 3, 4);
    applied(t, 1, "OWN");
    applied(t, 2, "TWO-B");
    applied(t, 2, "TWO-A");
    applied(t, 3, "THREE");
    applied(t, 4, "FOUR");
    t.db.exec("UPDATE runs SET sha = 's' || number");
    const asked: string[] = [];
    t.o.gh = async () => ({
      json: async (_: string, path: string) => {
        asked.push(path);
        if (path.includes("/compare/s3...")) throw new GitHubError(502, "bad gateway");
        if (path.includes("/compare/s4...")) return { status: "identical" };
        if (path.includes("/compare/")) return { status: "diverged" };
        return { merged: false, merge_commit_sha: "a test merge" };
      },
    });
    const over = await t.o.overwrites(pullRow(t, 1), [change("CLI", "x.cli"), change("TWO-B", "x.b", 2), change("OWN", "x.own"), change("THREE", "x.c"), change("TWO-A", "x.a"), change("FOUR", "x.d")]);
    expect(over).toEqual([
      { repo: "acme/infra", number: 2, address: "x.b", count: 3 },
      { repo: "acme/infra", number: 3, address: "x.c", count: 1, unknown: true },
    ]);
    // The commit GitHub made to try the merge of an open pull request is not asked about.
    expect(asked.filter((p) => p.includes("test"))).toEqual([]);
  });

  it("is told for another repository's pull request until that is merged", async () => {
    const t = setUp(1, 2);
    applied(t, 2, "TWO");
    t.db.exec("UPDATE runs SET repo = 'acme/other'; UPDATE pulls SET repo = 'acme/other' WHERE number = 2");
    expect(await t.o.overwrites(pullRow(t, 1), [change("TWO", "x.a")])).toEqual([{ repo: "acme/other", number: 2, address: "x.a", count: 1 }]);
    t.db.exec("UPDATE pulls SET state = 'merged' WHERE number = 2");
    expect(await t.o.overwrites(pullRow(t, 1), [change("TWO", "x.a")])).toEqual([]);
  });

  it("asks GitHub about 10 pull requests at most, and says the others are not known", async () => {
    const t = setUp(1);
    const changes = Array.from({ length: 12 }, (_, i) => change(`T${i}`, `x.r${i}`));
    changes.forEach((c, i) => applied(t, 50 + i, c.tx_id));
    let asked = 0;
    t.o.gh = async () => ({ json: async () => (asked++, { status: "ahead" }) });
    expect(await t.o.overwrites(pullRow(t, 1), changes)).toEqual([60, 61].map((number) => expect.objectContaining({ number, unknown: true })));
    expect(asked).toBe(10);
  });
});
