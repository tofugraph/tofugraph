// Transactions an apply may have changed, which a pull request lists until someone commits or discards them, when a
// call to a state object fails or another transaction is held while plans are discarded.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb, pullRow } from "./orchdb";

const held = (tx: string, extra: object = {}) => ({ tx_id: tx, project: "app", tenant: "acme", state: "app", workspace: "default", why: "it was not aborted", ...extra });
const tokenOf = (t: ReturnType<typeof orchDb>, id: string) => (t.db.prepare("SELECT token_hash FROM runs WHERE id = ?").get(id) as { token_hash: string | null }).token_hash;

describe("held transactions", () => {
  it("keeps a transaction held while plans are discarded, with one that was held already", async () => {
    const t = orchDb((_, path) => {
      if (path === "transactions/A1" || path === "transactions/A2") return json({ status: "open", applied: "apply" });
      if (path === "transactions/A2/abort") return json({ error: "an apply of transaction A2 started", applied: "apply" }, 409);
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 1, "s1", [held("A1")]);
    addRun(t, { id: "p1", number: 1, project: "app", command: "plan", status: "cancelled", tx: "A1", changes: 1, at: 1 });
    addRun(t, { id: "p2", number: 1, project: "app", command: "plan", status: "succeeded", tx: "A2", changes: 1, at: 2 });
    await t.o.discardPlans(pullRow(t, 1), null, "a newer commit was pushed");
    const list = JSON.parse(pullRow(t, 1).held);
    expect(list.map((h: { tx_id: string }) => h.tx_id)).toEqual(["A1", "A2"]);
    expect(list[0].discard).toBe("a newer commit was pushed");
    expect(list[1].aborting).toBeUndefined();
  });

  it("aborts the transaction of a discarded plan once the state object answers, whatever failed first", async () => {
    let aborts = 0;
    const t = orchDb((_, path) => {
      if (path === "transactions/B1/abort") return ++aborts === 1 ? json({ error: "unavailable" }, 503) : json({ status: "aborted" });
      if (path === "transactions/B1") return json({ status: "open", applied: null });
      if (path === "transactions/C1/abort") throw new Error("the state object is restarting");
      if (path === "transactions/C1") return json({ status: "open", applied: "apply" });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 2, "s1");
    addRun(t, { id: "q1", number: 2, project: "app", command: "plan", status: "succeeded", tx: "B1", changes: 2, at: 1 });
    addRun(t, { id: "q2", number: 2, project: "net", command: "plan", status: "succeeded", tx: "C1", changes: 1, at: 2 });
    await t.o.discardPlans(pullRow(t, 2), null, "unlocked by alice");
    expect(aborts).toBe(1);
    // The plans are gone, but their transactions wait, out of sight, to be aborted.
    const waiting = JSON.parse(pullRow(t, 2).held);
    expect(waiting.map((h: { tx_id: string; aborting: boolean; discard: string }) => [h.tx_id, h.aborting, h.discard])).toEqual([
      ["B1", true, "unlocked by alice"],
      ["C1", true, "unlocked by alice"],
    ]);
    const { held: after, unknown } = await t.o.refreshHeld(pullRow(t, 2));
    expect(unknown).toBe(false);
    expect(aborts).toBe(2);
    // C1 turns out to hold an apply: it is shown from now on, for a person.
    expect(after).toEqual([expect.objectContaining({ tx_id: "C1", discard: "unlocked by alice", why: "it was not aborted when unlocked by alice: an apply may have changed it" })]);
    expect(after[0].aborting).toBeUndefined();
    expect(JSON.parse(pullRow(t, 2).held)).toEqual(after);
  });

  it("takes only the last attempt of an apply from before the upgrade as the one applying", async () => {
    let startedBy: string | null = null;
    const fenced: string[] = [];
    const t = orchDb(async (_, path, req) => {
      if (path === "transactions/T1") return json({ status: "open", applied: startedBy ? "apply" : null });
      if (path === "transactions/T1/fence") {
        const b = (await req.json()) as { principal: string; legacy: boolean };
        fenced.push(b.principal);
        if (b.legacy && startedBy === null) startedBy = b.principal;
        return json({ status: "open", applied: startedBy ? "apply" : null, started_by_run: startedBy === b.principal });
      }
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 3, "s1", [held("T1")]);
    // The first attempt failed; the one after it is still running.
    addRun(t, { id: "a1", number: 3, project: "app", command: "apply", status: "failed", tx: "T1", at: Date.now() - 60_000, protocol: null });
    addRun(t, { id: "a2", number: 3, project: "app", command: "apply", status: "running", tx: "T1", at: Date.now() - 30_000, protocol: null });
    const { held: list } = await t.o.refreshHeld(pullRow(t, 3));
    expect(fenced).toEqual(["run:a2"]);
    expect(startedBy).toBe("run:a2");
    expect(list.map((h: { tx_id: string }) => h.tx_id)).toEqual(["T1"]);
    expect(tokenOf(t, "a2")).not.toBeNull();
    expect(tokenOf(t, "a1")).toBeNull();
  });

  it("holds, at the upgrade, the transactions of applies that were running or had failed, however long ago", async () => {
    const t = orchDb(() => json({}, 500));
    addPull(t, 4, "s1");
    const now = Date.now();
    addRun(t, { id: "f1", number: 4, project: "app", command: "apply", status: "failed", tx: "F", at: now - 60_000, protocol: null });
    addRun(t, { id: "g1", number: 4, project: "app", command: "apply", status: "failed", tx: "G", at: now - 3 * 24 * 3_600_000, protocol: null });
    addRun(t, { id: "h0", number: 4, project: "net", command: "apply", status: "failed", tx: "H", at: now - 50_000, protocol: null });
    addRun(t, { id: "h1", number: 4, project: "net", command: "apply", status: "running", tx: "H", at: now - 40_000, protocol: null });
    t.o.adoptLegacyRuns();
    const list = JSON.parse(pullRow(t, 4).held) as { tx_id: string; why: string }[];
    expect(list.map((h) => h.tx_id).sort()).toEqual(["F", "G", "H"]);
    expect(list.find((h) => h.tx_id === "G")!.why).toContain("apply run g1 was failing when the server was upgraded");
    expect(list.find((h) => h.tx_id === "F")!.why).toContain("apply run f1 was failing when the server was upgraded");
    expect(list.find((h) => h.tx_id === "H")!.why).toContain("apply run h1 was running when the server was upgraded");
    expect(tokenOf(t, "h0")).toBeNull();
    expect(tokenOf(t, "h1")).not.toBeNull();
  });
});
