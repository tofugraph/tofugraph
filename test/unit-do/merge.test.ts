// What a merge that applies on merge releases: every plan it does not apply, by transaction, also an older plan of
// a project it applies.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb } from "./orchdb";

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
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d' WHERE id = 'p-new'").run();
    t.o.config = () => ({ apply: "on_merge" });
    t.o.views = () => [{ name: "app", plan: { status: "succeeded", summary: { instances: 1 }, tx_id: "NEW" }, apply: null }];
    const started: string[][] = [];
    t.o.startApplies = async (_: unknown, names: string[]) => void started.push(names);
    t.o.publish = async () => undefined;
    const pr = { number: 3, state: "closed", merged: true, head: { sha: "s1", repo: { full_name: "acme/infra" } }, base: { ref: "main", repo: { full_name: "acme/infra" } } };
    await t.o.closed(1, { full_name: "acme/infra", id: 1 }, pr);
    expect(started).toEqual([["app"]]);
    expect(aborted).toEqual(["OLD"]);
    expect(t.calls.some((c) => c.path.startsWith("transactions/NEW"))).toBe(false);
  });
});
