// The last check before an apply run is handed to its runner: GitHub must say the pull request has no conflicts.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb, pullRow } from "./orchdb";

const app = { name: "app", dir: "infra/app", state: "app", workspace: "default" };
const stored = { apply: "before_merge", runner: "actions", require: ["mergeable"], base_require: ["mergeable"], policy: 1, projects: [app] };

describe("an apply run about to be handed over", () => {
  it("does not start while GitHub works out again whether the pull request can be merged", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    addPull(t, 4, "s1");
    addRun(t, { id: "a4", number: 4, project: "app", command: "apply", status: "waiting", tx: "T4" });
    t.o.config = () => stored;
    t.db.prepare("UPDATE runs SET policy = ? WHERE id = 'a4'").run(await t.o.policyDigest(stored));
    t.o.applyRefusal = () => null;
    t.o.permission = async () => "write";
    t.o.requirements = async () => [];
    t.o.defaultBranchPolicy = async () => ({ runner: "actions", apply: "before_merge", require: ["mergeable"] });
    // The first read finds no conflicts; the base changes, and the last read finds GitHub working them out again.
    let reads: (boolean | null)[] = [];
    t.o.gh = async () => ({ json: async () => ({ number: 4, state: "open", merged: false, head: { sha: "s1" }, mergeable: reads.shift() }) });
    const gate = (claiming: boolean) => t.o.applyGate(pullRow(t, 4), t.o.getRun("a4"), claiming);
    reads = [true, null];
    expect(await gate(false)).toBe("GitHub is still checking whether the pull request can be merged; try again in a moment.");
    reads = [true, false];
    expect(await gate(false)).toBe("The pull request has merge conflicts.");
    reads = [true, true];
    expect(await gate(false)).toBeNull();
    // A workflow that claims the run started after the check before it: it is not failed while GitHub works it out.
    reads = [null, null];
    expect(await gate(true)).toBeNull();
  });
});
