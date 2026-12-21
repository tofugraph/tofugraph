// A state whose stored data is missing must not pass for a state that does not exist: OpenTofu and Terraform take
// 404 for an empty state, and would plan to create every resource again.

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

const db = () => stateDb({ legacyApplyRun: async () => null });
type Db = Awaited<ReturnType<typeof db>>;

const get = (t: Db, query = "", headers = {}, method = "GET") => t.call(method, `/backend/get${query}`, "applier", "applier", undefined, headers);
const put = async (t: Db, serial: number, names: string[]) => expect((await t.call("POST", "/backend/put", "applier", "applier", stateFile(serial, names))).status).toBe(200);
const begin = async (t: Db) => ((await (await t.call("POST", "/api/transactions", "applier", "applier", {})).json()) as { id: string }).id;
const lose = (t: Db, revision: number) => t.db.prepare("DELETE FROM revision_chunks WHERE number = ?").run(revision);

describe("a state whose stored data is missing", () => {
  it("answers 500, not 404, for the current revision, and can be written again", async () => {
    const t = await db();
    expect((await get(t)).status).toBe(404);
    await put(t, 1, ["a"]);
    await put(t, 2, ["a", "b"]);
    lose(t, 2);
    for (const query of ["", "?revision=2"]) {
      const r = await get(t, query);
      expect(r.status).toBe(500);
      expect(((await r.json()) as { error: string }).error).toContain("revision 2");
    }
    expect((await get(t, "", {}, "HEAD")).status).toBe(500);
    // An older revision is still there to restore, and a write still goes through.
    const older = await t.call("GET", "/api/revisions/1", "applier", "applier");
    expect(older.status).toBe(200);
    await put(t, 3, ["a", "b"]);
    const restored = await t.call("GET", "/api/revisions/3", "applier", "applier");
    expect(((await restored.json()) as { resources: { name: string }[] }).resources.map((r) => r.name)).toEqual(["a", "b"]);
  });

  it("still answers 404 for a revision that was pruned", async () => {
    const t = await db();
    await put(t, 1, ["a"]);
    await put(t, 2, ["a", "b"]);
    lose(t, 1);
    const r = await get(t, "?revision=1");
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ error: "no such revision" });
  });

  it("answers 500, not 404, in an open transaction that began on it", async () => {
    const t = await db();
    const empty = await begin(t);
    expect((await get(t, "", { "x-tg-tx": empty })).status).toBe(404);
    await put(t, 1, ["a"]);
    const tx = await begin(t);
    expect((await get(t, "", { "x-tg-tx": tx })).status).toBe(200);
    lose(t, 1);
    expect((await get(t, "", { "x-tg-tx": tx })).status).toBe(500);
    expect((await t.call("GET", `/api/transactions/${tx}/state`, "applier", "applier")).status).toBe(500);
  });

  it("says that the base of a finished transaction was pruned", async () => {
    const t = await db();
    await put(t, 1, ["a"]);
    const tx = await begin(t);
    expect((await t.call("POST", `/api/transactions/${tx}/abort`, "applier", "applier", {})).status).toBe(200);
    await put(t, 2, ["a", "b"]);
    lose(t, 1);
    const r = await get(t, "", { "x-tg-tx": tx });
    expect(r.status).toBe(410);
    expect(((await r.json()) as { error: string }).error).toContain("was pruned");
  });
});
