// What retention counts a revision's age from: when it stopped being current, by a write that replaced it or by a
// delete of the state. Until its time is up it can be read, to undo a bad write or a delete made by mistake.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RetentionPolicy } from "../../src/lib/retention";
import { stateDb } from "./statedb";

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);

const stateFile = (serial: number) => ({
  version: 4,
  terraform_version: "1.13.11",
  serial,
  lineage: "L",
  outputs: {},
  resources: [
    {
      mode: "managed",
      type: "terraform_data",
      name: "a",
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { input: `v${serial}` } }],
    },
  ],
});

const db = (retention: RetentionPolicy) => stateDb({ legacyApplyRun: async () => null, retention });
type Db = Awaited<ReturnType<typeof db>>;

const day = (n: number) => vi.setSystemTime(START + n * DAY);
const put = async (t: Db, serial: number) => expect((await t.call("POST", "/backend/put", "applier", "applier", stateFile(serial))).status).toBe(200);
const del = async (t: Db) => expect((await t.call("POST", "/backend/delete", "admin", "admin")).status).toBe(200);
const kept = (t: Db) => (t.db.prepare("SELECT DISTINCT number FROM revision_chunks ORDER BY number").all() as { number: number }[]).map((r) => r.number);
const listed = async (t: Db) => ((await (await t.call("GET", "/api/revisions", "viewer", "viewer")).json()) as { revisions: { number: number }[] }).revisions.map((r) => r.number);
const read = async (t: Db, n: number) => (await t.call("GET", `/api/revisions/${n}`, "applier", "applier")).status;

describe("retention of a deleted state", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());

  it("deletes the newest revision max_days after the delete", async () => {
    day(0);
    const t = await db({ keep_days: 90, keep_versions: 100, max_days: 360 });
    await put(t, 1);
    await put(t, 2);
    day(10);
    await del(t);
    day(369);
    await t.alarm();
    // The first revision goes by its own age; the newest was current until the delete.
    expect(kept(t)).toEqual([2]);
    expect(await read(t, 2)).toBe(200);
    day(371);
    await t.alarm();
    expect(kept(t)).toEqual([]);
    expect(await listed(t)).toEqual([]);
    expect(await read(t, 2)).toBe(404);
    expect((await t.call("GET", "/backend/get", "applier", "applier")).status).toBe(404);
  });

  it("keeps the newest revision of a state that was last written long before the delete", async () => {
    day(0);
    const t = await db({ max_days: 30 });
    await put(t, 1);
    day(1000);
    await del(t);
    day(1001);
    await t.alarm();
    expect(await read(t, 1)).toBe(200);
    // Changing the state's retention does not restart the count.
    day(1020);
    expect((await t.call("PUT", "/api/retention", "admin", "admin", { max_days: 31 })).status).toBe(200);
    day(1030.5);
    await t.alarm();
    expect(kept(t)).toEqual([1]);
    day(1031.5);
    await t.alarm();
    expect(kept(t)).toEqual([]);
  });

  it("follows keep_days, keep_versions and no policy as for any revision that is not current", async () => {
    day(0);
    const versions = await db({ keep_days: 90, keep_versions: 2 });
    const none = await db({});
    for (const t of [versions, none]) {
      for (const serial of [1, 2, 3]) await put(t, serial);
      await del(t);
    }
    day(1000);
    for (const t of [versions, none]) await t.alarm();
    expect(kept(versions)).toEqual([2, 3]);
    expect(kept(none)).toEqual([1, 2, 3]);
    // A prune with max_days clears what keep_versions keeps.
    const r = await versions.call("POST", "/api/prune", "admin", "admin", { max_days: 90 });
    expect(await r.json()).toMatchObject({ deleted: [2, 3] });
    expect(kept(versions)).toEqual([]);
  });

  it("never deletes the current revision of a live state, also of one written again after a delete", async () => {
    day(0);
    const t = await db({ max_days: 30 });
    await put(t, 1);
    day(1000);
    await t.alarm();
    expect(kept(t)).toEqual([1]);
    await del(t);
    day(1031);
    await t.alarm();
    expect(kept(t)).toEqual([]);
    // Revision numbers go on after the ones that are gone.
    await put(t, 2);
    expect(await listed(t)).toEqual([2]);
    day(3000);
    await t.alarm();
    expect(kept(t)).toEqual([2]);
    expect(await read(t, 2)).toBe(200);
  });

  it("keeps the revision that an open transaction began on", async () => {
    day(0);
    const t = await db({ max_days: 30 });
    await put(t, 1);
    const tx = ((await (await t.call("POST", "/api/transactions", "applier", "applier", {})).json()) as { id: string }).id;
    // One that holds what an apply wrote does not expire.
    expect((await t.call("POST", "/backend/put", "applier", "applier", stateFile(2), { "x-tg-tx": tx })).status).toBe(200);
    await del(t);
    day(100);
    await t.alarm();
    expect(kept(t)).toEqual([1]);
    expect((await t.call("POST", `/api/transactions/${tx}/abort`, "applier", "applier", { discard_state: true })).status).toBe(200);
    await t.alarm();
    expect(kept(t)).toEqual([]);
  });
});

describe("retention of a replaced revision", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());

  it("counts max_days from the write that replaced it, however old it was by then", async () => {
    day(0);
    const t = await db({ keep_days: 90, keep_versions: 100, max_days: 360 });
    await put(t, 1);
    day(1000);
    await put(t, 2);
    day(1001);
    await t.alarm();
    expect(await read(t, 1)).toBe(200);
    day(1359);
    await t.alarm();
    expect(kept(t)).toEqual([1, 2]);
    day(1361);
    await t.alarm();
    expect(kept(t)).toEqual([2]);
  });

  it("counts keep_days from the write that replaced it", async () => {
    day(0);
    const t = await db({ keep_days: 90, keep_versions: 1 });
    await put(t, 1);
    day(1000);
    await put(t, 2);
    day(1089);
    await t.alarm();
    expect(kept(t)).toEqual([1, 2]);
    day(1091);
    await t.alarm();
    expect(kept(t)).toEqual([2]);
  });

  it("counts from the write that replaced it, not from later ones", async () => {
    day(0);
    const t = await db({ max_days: 30 });
    await put(t, 1);
    day(100);
    await put(t, 2);
    day(120);
    await put(t, 3);
    day(131);
    await t.alarm();
    expect(kept(t)).toEqual([2, 3]);
  });

  it("counts from the delete when the state is written again after it", async () => {
    day(0);
    const t = await db({ max_days: 360 });
    await put(t, 1);
    day(1000);
    await del(t);
    day(1100);
    await put(t, 2);
    day(1101);
    await t.alarm();
    expect(await read(t, 1)).toBe(200);
    day(1359);
    await t.alarm();
    expect(kept(t)).toEqual([1, 2]);
    // The new write did not restart the count.
    day(1361);
    await t.alarm();
    expect(kept(t)).toEqual([2]);
  });

  it("still counts from the delete once the history no longer keeps finished transactions that old", async () => {
    day(0);
    const t = await db({ max_days: 600 });
    await put(t, 1);
    day(10);
    await del(t);
    day(300);
    await put(t, 2);
    day(500);
    await t.alarm();
    expect(kept(t)).toEqual([1, 2]);
    day(611);
    await t.alarm();
    expect(kept(t)).toEqual([2]);
    // The delete's record goes with the revision it is needed for.
    const deletes = () => t.db.prepare("SELECT 1 FROM transactions WHERE kind = 'delete'").all().length;
    expect(deletes()).toBe(0);
  });

  it("deletes a revision that an open transaction kept past its time once the transaction ends", async () => {
    day(0);
    const t = await db({ max_days: 30 });
    await put(t, 1);
    const tx = ((await (await t.call("POST", "/api/transactions", "applier", "applier", {})).json()) as { id: string }).id;
    expect((await t.call("POST", "/backend/put", "applier", "applier", stateFile(5), { "x-tg-tx": tx })).status).toBe(200);
    await put(t, 2);
    day(1);
    await put(t, 3);
    await del(t);
    day(100);
    await t.alarm();
    // The revisions that came after it are gone already.
    expect(kept(t)).toEqual([1]);
    expect((await t.call("POST", `/api/transactions/${tx}/abort`, "applier", "applier", { discard_state: true })).status).toBe(200);
    await t.alarm();
    expect(kept(t)).toEqual([]);
  });
});
