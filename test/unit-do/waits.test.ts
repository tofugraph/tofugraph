// Plans that wait for what others reserved: when the state object or GitHub cannot be asked, when their pull request
// or its settings changed meanwhile, and in which order they are made again.

import { describe, expect, it } from "vitest";
import { GitHubError } from "../../src/lib/github";
import { slimPayload } from "../../src/lib/orch/events";
import { overNotices } from "../../src/ui";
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

/** Whether a run is looked at again in a day, should nobody tell of a release before. */
const inADay = (t: Setup, id: string) => Math.abs(t.run(id).check_at - Date.now() - 24 * 60 * 60_000) < 60_000;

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
    expect(t.run("p").check_tries).toBe(0);
    expect(inADay(t, "p")).toBe(true);
    expect(t.dispatched).toEqual([]);
  });

  it("waits also when its runner stopped before it reported that", async () => {
    const t = setUp(2);
    addRun(t, { id: "p", number: 2, project: "app", command: "plan", status: "running", tx: "T-p" });
    t.blockers = [blocker];
    await t.o.fail(t.orch.getRun("p"), "the runner stopped sending heartbeats");
    expect(t.run("p").status).toBe("failed");
    expect(JSON.parse(t.run("p").waits)).toEqual([wait]);
    expect(inADay(t, "p")).toBe(true);
  });

  it("is looked at after a release that came while it was asked what it waits for", async () => {
    const t = setUp(2);
    addRun(t, { id: "p", number: 2, project: "app", command: "plan", status: "running", tx: "T-p" });
    let asked!: () => void;
    const asking = new Promise<void>((r) => (asked = r));
    let answer!: (r: Response) => void;
    const handle = t.handle;
    t.handle = (state, path, req) => {
      if (!path.endsWith("/blockers")) return handle(state, path, req);
      asked();
      return new Promise((r) => (answer = r));
    };
    const reported = t.o.report("p", { ok: false, error: "it conflicts" });
    await asking;
    // The state object answers with what it knew before the release.
    const released = t.orch.reservationsReleased("app", "default");
    await new Promise((r) => setTimeout(r, 10));
    answer(json({ blockers: [blocker] }));
    await Promise.all([reported, released]);
    expect(t.run("p").check_at).toBeLessThanOrEqual(Date.now());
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
    const later = Date.now() + 60_000;
    t.db.prepare("UPDATE runs SET check_at = ?").run(later);
    t.blockers = [{ ...blocker, tx_id: "OTHER", label: null }];
    await t.orch.reservationsReleased("app", "other");
    expect(t.run("p").check_at).toBe(later);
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
    expect(inADay(t, "p2")).toBe(true);
    expect(t.published).toBe(0);
    // The end of that plan has them looked at again: the older one is made, and the other one waits for that.
    t.blockers = null;
    await t.o.report("one", { ok: false, error: "invalid" });
    t.blockers = [];
    expect(t.run("p2").check_at).toBeLessThanOrEqual(Date.now());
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
  /** Pull request n applied commit s<n> in transaction tx. */
  const applied = (t: Setup, n: number, tx = `T${n}`) => {
    addRun(t, { id: `a-${tx}`, number: n, project: "app", command: "apply", status: "succeeded", tx, at: n });
    t.db.prepare("UPDATE runs SET sha = ? WHERE id = ?").run(`s${n}`, `a-${tx}`);
  };
  /** Records that pull request n was merged as commit m<n>, on day n of a month. */
  const merged = (t: Setup, n: number, base = "main") => {
    addPull(t, n, `s${n}`);
    t.db.prepare("UPDATE pulls SET state = 'merged', base_ref = ?, merged_sha = ?, merged_at = ? WHERE number = ?").run(base, `m${n}`, day(n), n);
  };
  const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;

  /** Plays GitHub: the commits the head has, and its pull requests. Returns what it was asked, in short. */
  function github(t: Setup, has: string[], pulls: Record<number, object> = {}, fails: string[] = []): string[] {
    const asked: string[] = [];
    t.o.gh = async () => ({
      json: async (_: string, path: string) => {
        const [, what, id] = /^\/repos\/acme\/infra\/(compare|pulls)\/([^.?]+)/.exec(path)!;
        asked.push(id!);
        if (fails.includes(id!)) throw new GitHubError(502, "bad gateway");
        if (what === "compare") return { status: has.includes(id!) ? "ahead" : "diverged" };
        return pulls[Number(id)] ?? { merged: false, merge_commit_sha: "a test merge", merged_at: null };
      },
    });
    return asked;
  }

  const told = async (t: Setup, changes: object[]) => ((await t.o.overwrites(pullRow(t, 1), changes)) as { number: number; unknown?: boolean }[]).map((o) => (o.unknown ? `${o.number}?` : `${o.number}`));

  it("is told by pull request, and is not known when GitHub cannot say", async () => {
    const t = setUp(1, 2, 3, 4);
    applied(t, 1, "OWN");
    applied(t, 2, "TWO-B");
    applied(t, 2, "TWO-A");
    applied(t, 3);
    applied(t, 4);
    const asked = github(t, ["s4"], {}, ["s3"]);
    const over = await t.o.overwrites(pullRow(t, 1), [change("CLI", "x.cli"), change("T3", "x.c"), change("TWO-B", "x.b", 2), change("OWN", "x.own"), change("TWO-A", "x.a"), change("T4", "x.d")]);
    // What is not known comes last, though it was applied last.
    expect(over).toEqual([
      { repo: "acme/infra", number: 2, address: "x.b", count: 3 },
      { repo: "acme/infra", number: 3, address: "x.c", count: 1, unknown: true },
    ]);
    // The commit GitHub made to try the merge of an open pull request is not asked about.
    expect(asked).toEqual(["s3", "3", "s2", "2", "s4"]);
  });

  it("is told for another repository's pull request until that is merged", async () => {
    const t = setUp(1, 2);
    applied(t, 2, "TWO");
    t.db.exec("UPDATE runs SET repo = 'acme/other'; UPDATE pulls SET repo = 'acme/other' WHERE number = 2");
    expect(await t.o.overwrites(pullRow(t, 1), [change("TWO", "x.a")])).toEqual([{ repo: "acme/other", number: 2, address: "x.a", count: 1 }]);
    t.db.exec("UPDATE pulls SET state = 'merged' WHERE number = 2");
    expect(await t.o.overwrites(pullRow(t, 1), [change("TWO", "x.a")])).toEqual([]);
  });

  it("takes one request for any number of merged ones when the branch is up to date", async () => {
    const t = setUp(1);
    const ns = Array.from({ length: 28 }, (_, i) => i + 2);
    for (const n of ns) {
      applied(t, n);
      merged(t, n);
    }
    const asked = github(t, ns.map((n) => `m${n}`));
    expect(await told(t, ns.map((n) => change(`T${n}`, "x.a")))).toEqual([]);
    expect(asked).toEqual(["m29"]);
  });

  it("is told for the merges since the branch was made, but for one whose branch it was made from", async () => {
    const t = setUp(1);
    for (const n of [2, 3, 4, 5]) {
      applied(t, n);
      merged(t, n);
    }
    // One merged into another branch says nothing about main.
    applied(t, 9);
    merged(t, 9, "release");
    const asked = github(t, ["m2", "m3", "s4"]);
    expect(await told(t, [2, 3, 4, 5, 9].map((n) => change(`T${n}`, "x.a")))).toEqual(["5", "9"]);
    expect(asked).toEqual(["m5", "s5", "m4", "s4", "m3", "m9", "s9"]);
  });

  it("goes on with an older merge when two were made at the same time, or one cannot be asked about", async () => {
    const t = setUp(1);
    for (const n of [2, 3, 4]) {
      applied(t, n);
      merged(t, n);
    }
    t.db.prepare("UPDATE pulls SET merged_at = ? WHERE number = 2").run(day(3));
    const asked = github(t, ["m3"], {}, ["m4"]);
    expect(await told(t, [4, 3, 2].map((n) => change(`T${n}`, "x.a")))).toEqual(["2", "4?"]);
    expect(asked).toEqual(["m4", "s4", "m3", "m2", "s2"]);
  });

  it("takes nothing from a merge that is the pull request's own head, as a push may make it", async () => {
    const t = setUp(1);
    for (const n of [2, 3, 4]) {
      applied(t, n);
      merged(t, n);
    }
    t.db.exec("UPDATE pulls SET merged_sha = head_sha WHERE number = 4");
    // The branch was made from pull request 4's, which does not have 3.
    const asked = github(t, ["s4", "m2"]);
    expect(await told(t, [4, 3, 2].map((n) => change(`T${n}`, "x.a")))).toEqual(["3"]);
    expect(asked).toEqual(["s4", "m3", "s3", "m2"]);
    // The same when GitHub is asked for the merge.
    t.db.exec("UPDATE pulls SET merged_sha = NULL WHERE number = 4");
    github(t, ["s4", "m2"], { 4: { merged: true, merge_commit_sha: "s4", merged_at: day(4), head: { sha: "s4" }, base: { ref: "main" } } });
    expect(await told(t, [4, 3, 2].map((n) => change(`T${n}`, "x.a")))).toEqual(["3"]);
  });

  it("keeps when a merge was made from its delivery", () => {
    const pr = { number: 2, state: "closed", merged: true, merge_commit_sha: "m2", merged_at: day(2), body: "long" };
    expect(slimPayload({ action: "closed", pull_request: pr }).pull_request).toMatchObject({ merged: true, merge_commit_sha: "m2", merged_at: day(2) });
  });

  it("reads a merge that was not recorded once", async () => {
    const t = setUp(1, 3);
    // Pull request 2 was merged before merges were recorded, and the event of 3's merge did not arrive.
    applied(t, 2);
    merged(t, 2);
    t.db.exec("UPDATE pulls SET merged_sha = NULL, merged_at = NULL WHERE number = 2");
    applied(t, 3);
    const pr = (n: number) => ({ merged: true, merge_commit_sha: `m${n}`, merged_at: day(n), head: { sha: `s${n}` }, base: { ref: "main" } });
    const asked = github(t, ["m2", "m3"], { 2: pr(2), 3: pr(3) });
    const changes = [change("T2", "x.a"), change("T3", "x.b")];
    expect(await told(t, changes)).toEqual([]);
    expect(asked.splice(0)).toEqual(["s3", "3", "2", "m3"]);
    expect(await told(t, changes)).toEqual([]);
    expect(asked).toEqual(["m3"]);
  });

  it("asks GitHub 20 times at most, about those not merged first, and says the others are not known", async () => {
    const t = setUp(1);
    for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      applied(t, n);
      if (n > 2) merged(t, n);
    }
    const asked = github(t, []);
    expect(await told(t, [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((n) => change(`T${n}`, "x.a")))).toEqual(["12", "11", "10", "9", "8", "7", "6", "5", "4", "2", "3?"]);
    expect(asked.length).toBe(20);
    expect(asked.slice(0, 2)).toEqual(["s2", "2"]);
  });

  it("is told on the confirmation page, which names five of them at most", () => {
    const REPO = "acme/infra";
    const o = (number: number, more = {}) => ({ repo: REPO, number, address: "a.b", count: 1, ...more });
    const html = overNotices({ over: [o(3, { repo: "acme/other", count: 2 }), ...[4, 5, 6, 7, 8, 9].map((n) => o(n)), o(10, { unknown: true }), o(11, { unknown: true })] }, REPO, "https://github.com");
    expect(html).toContain(`This plan changes 2 resources that <a href="https://github.com/acme/other/pull/3" target="_blank" rel="noopener">acme/other#3</a> applied. This branch does not have the commits of acme/other#3, so applying this plan may undo those changes.`);
    expect(html).toContain(">#7</a>");
    expect(html).not.toContain("#8");
    expect(html).toContain("It also changes what 2 more pull requests applied, whose commits this branch does not have.");
    expect(html).toContain("This plan changes 2 resources that #10 and #11 applied. Whether this branch has those commits could not be checked: if not, applying this plan may undo those changes.");
    expect(html.split("<p ").length).toBe(8);
    expect(overNotices({ over: [] }, REPO, "https://github.com")).toBe("");
  });
});
