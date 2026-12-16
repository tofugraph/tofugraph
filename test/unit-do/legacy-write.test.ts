// A state write to a transaction from before applies were marked waits for the tenant to say whether a run of the
// older server is applying it. A write that arrives while it waits, from that run, is later: it is the one kept.

import { describe, expect, it } from "vitest";
import { stateDb } from "./statedb";

const stateFile = (serial: number, names: string[]) => ({
  version: 4,
  terraform_version: "1.13.11",
  serial,
  lineage: "L",
  outputs: {},
  resources: names.map((name) => ({
    mode: "managed",
    type: "terraform_data",
    name,
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{ schema_version: 0, attributes: { input: name } }],
  })),
});

describe("a state write that waits for the tenant to settle a transaction from before the upgrade", () => {
  it("does not replace the state that the run from before the upgrade wrote while it waited", async () => {
    let answer!: (run: string | null) => void;
    const asked = new Promise<string | null>((r) => (answer = r));
    let calls = 0;
    const t = await stateDb({
      legacyApplyRun: () => {
        calls++;
        return asked;
      },
    });
    expect((await t.call("POST", "/backend/put", "applier", "applier", stateFile(1, ["a"]))).status).toBe(200);
    const tx = ((await (await t.call("POST", "/api/transactions", "applier", "applier", {})).json()) as { id: string }).id;
    // As the upgrade leaves a transaction without state: whether a run of the older server applies it is not known.
    t.db.prepare("UPDATE transactions SET legacy_wait = 1 WHERE id = ?").run(tx);

    // An applier writes first; the state object asks the tenant, which has not answered yet.
    const early = t.call("POST", "/backend/put", "applier", "applier", stateFile(2, ["a"]), { "x-tg-tx": tx });
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(calls).toBe(1);
    // The run from before the upgrade writes the state its apply ended with, which adds b.
    const run = { "x-tg-tx": tx, "x-tg-bound-tx": tx, "x-tg-recovery-only": "1", "x-tg-legacy-run": "1" };
    const late = await t.call("POST", "/backend/put", "run:old", "applier", stateFile(3, ["a", "b"]), run);
    expect(late.status, await late.clone().text()).toBe(200);
    // The tenant answers: that run may be applying it. The earlier write is refused, and the later state is kept.
    answer("run:old");
    const refused = await early;
    expect(refused.status, await refused.clone().text()).toBe(409);
    const held = await t.call("GET", "/backend/get", "applier", "applier", undefined, { "x-tg-tx": tx });
    expect(((await held.json()) as { resources: { name: string }[] }).resources.map((r) => r.name)).toEqual(["a", "b"]);
    const view = (await (await t.call("GET", `/api/transactions/${tx}`, "applier", "applier")).json()) as { apply_started_by: string; status: string };
    expect(view).toMatchObject({ status: "open", apply_started_by: "run:old" });
  });
});
