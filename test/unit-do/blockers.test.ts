// What the state object says a refused plan waits for, and that it tells the tenant when a reservation is released.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stateDb, type FakeTenant, type StateDb } from "./statedb";

const A = "terraform_data.a";
const B = "terraform_data.b";
const C = "terraform_data.c";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A state object, and how often it told the tenant of a release. */
async function setUp(released: () => Promise<void> = async () => undefined): Promise<StateDb & { told: () => number }> {
  let told = 0;
  const tenant: FakeTenant = {
    legacyApplyRun: async () => null,
    reservationsReleased: async (state, workspace) => {
      told++;
      expect([state, workspace]).toEqual(["s", "default"]);
      await released();
    },
  };
  return { ...(await stateDb(tenant)), told: () => told };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

async function begin(t: StateDb, label: string): Promise<string> {
  const res = await t.call("POST", "/api/transactions", "tofugraph", "admin", { label });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** Reserves instances for a transaction, as the run that owns it. */
const reserve = async (t: StateDb, id: string, addresses: string[]) =>
  (await t.call("PUT", `/api/transactions/${id}/intent`, `run:${id}`, "admin", { addresses }, { "x-tg-bound-tx": id })).status;
const abort = async (t: StateDb, id: string) => expect((await t.call("POST", `/api/transactions/${id}/abort`, "tofugraph", "admin", {})).status).toBe(200);
const blockers = async (t: StateDb, id: string) => ((await (await t.call("POST", `/api/transactions/${id}/blockers`, "tofugraph", "admin", {})).json()) as { blockers: unknown }).blockers;

describe("what a refused plan waits for", () => {
  it("is the open transactions that reserve what it changes, also once its own was discarded", async () => {
    const t = await setUp();
    const [one, two, late] = [await begin(t, "one"), await begin(t, "two"), await begin(t, "late")];
    expect(await reserve(t, one, [A, B])).toBe(200);
    expect(await blockers(t, one)).toBeNull();
    expect(await reserve(t, two, [C])).toBe(200);
    expect(await reserve(t, late, [A, B, C])).toBe(409);
    await abort(t, late);
    expect(await blockers(t, late)).toEqual([
      { tx_id: one, label: "one", address: A, count: 2 },
      { tx_id: two, label: "two", address: C, count: 1 },
    ]);
    await abort(t, one);
    expect(await blockers(t, late)).toEqual([{ tx_id: two, label: "two", address: C, count: 1 }]);
    await abort(t, two);
    expect(await blockers(t, late)).toEqual([]);
    expect((await t.call("POST", "/api/transactions/nope/blockers", "tofugraph", "admin", {})).status).toBe(404);
  });

  it("is kept only for the run that the transaction belongs to", async () => {
    const t = await setUp();
    const [one, late] = [await begin(t, "one"), await begin(t, "late")];
    await reserve(t, one, [A]);
    expect((await t.call("PUT", `/api/transactions/${late}/intent`, "alice", "admin", { addresses: [A] })).status).toBe(409);
    expect(await blockers(t, late)).toBeNull();
  });

  it("is nothing once the plan could reserve what it changes", async () => {
    const t = await setUp();
    const [one, two] = [await begin(t, "one"), await begin(t, "two")];
    await reserve(t, one, [A]);
    expect(await reserve(t, two, [A])).toBe(409);
    expect(await reserve(t, two, [B])).toBe(200);
    expect(await blockers(t, two)).toBeNull();
  });
});

describe("a release of reservations", () => {
  it("is told to the tenant once, and only while a plan waits", async () => {
    const t = await setUp();
    const [one, two, late] = [await begin(t, "one"), await begin(t, "two"), await begin(t, "late")];
    await reserve(t, one, [A]);
    await reserve(t, two, [B]);
    await reserve(t, late, [A]);
    // Nobody asked what it waits for yet.
    await abort(t, two);
    await settle();
    expect(t.told()).toBe(0);
    await blockers(t, late);
    await abort(t, one);
    await settle();
    expect(t.told()).toBe(1);
    const three = await begin(t, "three");
    await reserve(t, three, [A]);
    await abort(t, three);
    await settle();
    expect(t.told()).toBe(1);
  });

  it("is not told when a transaction ends that reserved nothing", async () => {
    const t = await setUp();
    const [one, late, idle, other] = [await begin(t, "one"), await begin(t, "late"), await begin(t, "idle"), await begin(t, "other")];
    await reserve(t, one, [A]);
    await reserve(t, late, [A]);
    await blockers(t, late);
    // The refused plan's own transaction, as the orchestrator aborts it.
    await abort(t, late);
    await abort(t, idle);
    // Nor when one reserves for the first time, or more.
    await reserve(t, other, [B]);
    await reserve(t, other, [B, C]);
    await settle();
    expect(t.told()).toBe(0);
    await reserve(t, other, [C]);
    await settle();
    expect(t.told()).toBe(1);
  });

  it("counts a commit that writes state, and a delete of the state", async () => {
    const t = await setUp();
    const [one, late] = [await begin(t, "one"), await begin(t, "late")];
    await reserve(t, one, [A]);
    await reserve(t, late, [A]);
    await blockers(t, late);
    const state = (serial: number, input: string) => ({
      version: 4, terraform_version: "1.13.11", serial, lineage: "L", outputs: {},
      resources: [{ mode: "managed", type: "terraform_data", name: "a", provider: 'provider["terraform.io/builtin/terraform"]', instances: [{ schema_version: 0, attributes: { input } }] }],
    });
    const put = await t.call("POST", "/backend/put", "tofugraph", "admin", state(1, "1"), { "x-tg-tx": one });
    expect(put.status, await put.clone().text()).toBe(200);
    const done = await t.call("POST", `/api/transactions/${one}/commit`, "tofugraph", "admin", {});
    expect(done.status, await done.clone().text()).toBe(200);
    await settle();
    expect(t.told()).toBe(1);

    const two = await begin(t, "two");
    await reserve(t, two, [A]);
    const later = await begin(t, "later");
    await reserve(t, later, [A]);
    await blockers(t, later);
    const gone = await t.call("POST", "/backend/delete", "tofugraph", "admin");
    expect(gone.status, await gone.clone().text()).toBe(200);
    await settle();
    expect(t.told()).toBe(2);
    expect(await blockers(t, later)).toEqual([]);
  });

  it("counts a plan that reserves something else instead, a commit, and an expiry", async () => {
    const t = await setUp();
    const late = await begin(t, "late");
    const one = await begin(t, "one");
    await reserve(t, one, [A]);
    await reserve(t, late, [A]);
    await blockers(t, late);
    // The same again releases nothing.
    await reserve(t, one, [A]);
    await settle();
    expect(t.told()).toBe(0);
    await reserve(t, one, [B]);
    await settle();
    expect(t.told()).toBe(1);

    await reserve(t, one, [A]);
    await blockers(t, late);
    expect((await t.call("POST", `/api/transactions/${one}/commit`, "tofugraph", "admin", {})).status).toBe(200);
    await settle();
    expect(t.told()).toBe(2);

    const two = await begin(t, "two");
    await reserve(t, two, [A]);
    await blockers(t, late);
    t.db.prepare("UPDATE transactions SET expires_at = 1 WHERE id = ?").run(two);
    await t.alarm();
    await settle();
    expect(t.told()).toBe(3);
    expect(await blockers(t, late)).toEqual([]);
  });

  it("is told again from the alarm when the tenant could not be reached, also one made while it was told", async () => {
    let fail = true;
    let during: (() => Promise<void>) | null = null;
    const t = await setUp(async () => {
      if (fail) throw new Error("the tenant object is restarting");
      const f = during;
      during = null;
      await f?.();
    });
    const [one, two, late] = [await begin(t, "one"), await begin(t, "two"), await begin(t, "late")];
    await reserve(t, one, [A]);
    await reserve(t, two, [B]);
    await reserve(t, late, [A, B]);
    await blockers(t, late);
    await abort(t, one);
    await settle();
    expect(t.told()).toBe(1);
    const due = () => t.db.prepare("SELECT tx_id, tries FROM tx_notify").all();
    expect(due()).toEqual([{ tx_id: "released", tries: 1 }]);
    fail = false;
    // While the tenant is told of the first release, it asks again, and the other one is released.
    during = async () => {
      fail = true;
      await blockers(t, late);
      await abort(t, two);
      await settle();
    };
    t.db.exec("UPDATE tx_notify SET next_at = 0");
    await t.alarm();
    await settle();
    // The call that worked did not take off the later release, whose own call failed.
    expect(t.told()).toBe(3);
    expect(due()).toEqual([{ tx_id: "released", tries: 1 }]);
    fail = false;
    t.db.exec("UPDATE tx_notify SET next_at = 0");
    await t.alarm();
    await settle();
    expect(t.told()).toBe(4);
    expect(due()).toEqual([]);
  });
});

describe("freezing a plan", () => {
  it("says which transactions last changed what it changes", async () => {
    const t = await setUp();
    const write = async (serial: number, a: string, b: string) => {
      const res = (n: string, input: string) => ({ mode: "managed", type: "terraform_data", name: n, provider: 'provider["terraform.io/builtin/terraform"]', instances: [{ schema_version: 0, attributes: { input } }] });
      const state = { version: 4, terraform_version: "1.13.11", serial, lineage: "L", outputs: {}, resources: [res("a", a), res("b", b), res("c", "1")] };
      const r = await t.call("POST", "/backend/put", "tofugraph", "admin", state);
      expect(r.status, await r.clone().text()).toBe(200);
    };
    await write(1, "1", "1");
    const last = () => Object.fromEntries((t.db.prepare("SELECT address, last_tx FROM instances").all() as { address: string; last_tx: string }[]).map((r) => [r.address, r.last_tx]));
    const first = last()[C]!;
    await write(2, "2", "2");
    const second = last()[A]!;
    expect(second).not.toBe(first);

    const id = await begin(t, "plan");
    const intent = JSON.stringify([A, B, C]);
    expect(await reserve(t, id, [A, B, C])).toBe(200);
    // The plan file, as its upload leaves it.
    t.db.prepare("INSERT INTO tx_plan (tx_id, i, data) VALUES (?, 0, ?)").run(id, Buffer.from("PLAN"));
    t.db.prepare("UPDATE transactions SET plan_sha256 = ? WHERE id = ?").run(sha256("PLAN"), id);
    const frozen = (await (await t.call("POST", `/api/transactions/${id}/freeze`, "tofugraph", "admin", { plan_sha256: sha256("PLAN"), intent_sha256: sha256(intent) })).json()) as { frozen: boolean; last_changed_by: unknown };
    expect(frozen.frozen).toBe(true);
    expect(frozen.last_changed_by).toEqual([
      { tx_id: second, address: A, count: 2 },
      { tx_id: first, address: C, count: 1 },
    ]);
  });
});
