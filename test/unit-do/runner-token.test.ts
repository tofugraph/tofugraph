// What a run's token may do in the state objects, as the orchestrator says when it authenticates it.

import { describe, expect, it } from "vitest";
import { addPull, addRun, json, orchDb } from "./orchdb";

describe("the token of an apply run", () => {
  it("may only finish an apply it started when its runner is older than the server", () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    addPull(t, 2, "s1");
    // Claimed by a runner of protocol 2 before the server was upgraded, and one of the current protocol.
    addRun(t, { id: "old", number: 2, project: "app", command: "apply", status: "running", tx: "T-old", protocol: 2 });
    addRun(t, { id: "new", number: 2, project: "app", command: "apply", status: "running", tx: "T-new", protocol: 3 });
    addRun(t, { id: "plan", number: 2, project: "app", command: "plan", status: "running", tx: "T-plan", protocol: 2 });
    expect(t.o.authenticateRunner("hash-old")).toMatchObject({ tx: "T-old", recoveryOnly: true });
    expect(t.o.authenticateRunner("hash-new").recoveryOnly).toBeUndefined();
    expect(t.o.authenticateRunner("hash-plan").recoveryOnly).toBeUndefined();
  });
});
