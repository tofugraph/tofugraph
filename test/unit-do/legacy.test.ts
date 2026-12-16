// The state object asks the tenant which apply run from before the upgrade may be applying a transaction, before it
// commits, aborts or applies it, and the tenant may itself be waiting for that abort.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb, pullRow } from "./orchdb";

describe("asking which run from before the upgrade may be applying a transaction", () => {
  it("answers while the tenant waits for the abort that asks, and lists the transaction once the tenant is done", async () => {
    const t = orchDb(() => json({}));
    addPull(t, 7, "s1");
    addRun(t, { id: "old1", number: 7, project: "app", command: "apply", status: "failed", tx: "T7", protocol: null, at: 1 });
    addRun(t, { id: "old2", number: 7, project: "app", command: "apply", status: "failed", tx: "T7", protocol: null, at: 2 });
    // The tenant, in its queue, aborts the transaction; the state object asks the tenant about it before answering.
    let listedWhileWaiting: unknown[] = [];
    const answer = await t.o.serialize(async () => {
      const a = await Promise.race([
        t.orch.legacyApplyRun("app", "default", "T7"),
        new Promise((resolve) => setTimeout(() => resolve("no answer"), 2000)),
      ]);
      listedWhileWaiting = JSON.parse(pullRow(t, 7).held);
      return a;
    });
    expect(answer).toBe("run:old2");
    // The pull request is changed after the work that waited, not under it.
    expect(listedWhileWaiting).toEqual([]);
    await t.o.queue;
    expect(JSON.parse(pullRow(t, 7).held)).toEqual([expect.objectContaining({ tx_id: "T7", state: "app" })]);
    expect((t.db.prepare("SELECT token_hash FROM runs WHERE id = 'old1'").get() as { token_hash: string | null }).token_hash).toBeNull();
    expect(await t.orch.legacyApplyRun("app", "default", "T8")).toBeNull();
  });
});
