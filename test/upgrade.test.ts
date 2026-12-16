// What an upgrade does to transactions written before applies were marked:
// one that holds state may hold what an apply wrote, so it is kept for a
// person instead of being aborted when it expires; one without state may be
// in an apply that has not written yet, so it is kept for a day. The test writes such a
// transaction, removes the column the server marks applies in from the
// stopped server's SQLite file, and starts the server again.

import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

const persist = mkdtempSync(join(tmpdir(), "tofugraph-upgrade-"));
let mf: Miniflare | null = null;
let url = "";

const call = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, text, json: text ? JSON.parse(text) : null };
};

const stateFile = (serial: number, a: string) => ({
  version: 4,
  terraform_version: "1.13.11",
  serial,
  lineage: "L",
  outputs: {},
  resources: [{ mode: "managed", type: "terraform_data", name: "a", provider: 'provider["terraform.io/builtin/terraform"]', instances: [{ schema_version: 0, attributes: { input: a } }] }],
});

/** Runs fn on the stopped server's SQLite file of the state object that has transaction id. */
function onStateFile(id: string, fn: (db: DatabaseSync) => void): void {
  const root = join(persist, "do");
  const dir = readdirSync(root).find((d) => d.endsWith("StateDO"))!;
  for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(root, dir, f));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'transactions'").get() && db.prepare("SELECT 1 FROM transactions WHERE id = ?").get(id)) {
        fn(db);
        return;
      }
    } finally {
      db.close();
    }
  }
  throw new Error(`no state object holds transaction ${id}`);
}

afterAll(() => mf?.dispose());

describe("an upgrade", () => {
  it("keeps open transactions that hold state from before applies were marked", async () => {
    ({ mf, url } = await startServer({ TOFUGRAPH_TX_TTL_HOURS: String(2 / 3600) }, 0, persist));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    const applier = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "applier", role: "applier" })).json.secret as string;
    expect((await call("POST", "/acme/s", applier, stateFile(1, "a1"))).status).toBe(200);
    const S = "/api/v1/states/acme/s/default";
    const held = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await call("PUT", `${S}/transactions/${held}/intent`, applier, { addresses: ["terraform_data.a"] })).status).toBe(200);
    const w = await fetch(`${url}/acme/s`, { method: "POST", headers: { authorization: `Bearer ${applier}#${held}` }, body: JSON.stringify(stateFile(2, "a2")) });
    expect(w.status).toBe(200);
    const plain = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    // A pull request run's transaction, with state its apply wrote.
    const run = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await fetch(`${url}/acme/s`, { method: "POST", headers: { authorization: `Bearer ${applier}#${run}` }, body: JSON.stringify(stateFile(2, "a2")) })).status).toBe(200);
    await mf!.dispose();
    mf = null;

    // As an older server left it: no columns for when and by whom an apply started.
    onStateFile(held, (db) => db.exec("ALTER TABLE transactions DROP COLUMN apply_started_at; ALTER TABLE transactions DROP COLUMN apply_started_by"));

    ({ mf, url } = await startServer({ TOFUGRAPH_TX_TTL_HOURS: String(2 / 3600) }, 0, persist));
    const t = (await call("GET", `${S}/transactions/${held}`, applier)).json;
    expect(t).toMatchObject({ status: "open", applied: "state", frozen: true, expires_at: null });
    expect(t.attention).toContain("holds state written before this server kept track of applies");
    expect(t.apply_started_at).not.toBeNull();
    // It is not aborted on its own, or by anyone who does not mean to discard it.
    const refused = await call("POST", `${S}/transactions/${held}/abort`, applier, {});
    expect(refused.status).toBe(409);
    expect(refused.json.applied).toBe("state");
    // One without state may be in an apply that has not written its first state yet: it does not expire before the
    // token of a run from before the upgrade stops working, a day later.
    const p = (await call("GET", `${S}/transactions/${plain}`, applier)).json;
    expect(p.apply_started_at).toBeNull();
    expect(Date.parse(p.expires_at)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    await new Promise((r) => setTimeout(r, 3000));
    expect((await call("GET", `${S}/transactions/${plain}`, applier)).json.status).toBe("open");
    expect((await call("GET", `${S}/transactions/${held}`, applier)).json.status).toBe("open");
    // Anyone who may abort it still can.
    expect((await call("POST", `${S}/transactions/${plain}/abort`, applier, {})).status).toBe(200);
    // The run that wrote it, from before runners asked first, is taken as the one applying it: its token may write
    // the state its apply ends with.
    const fenced = await call("POST", `${S}/transactions/${run}/fence`, ROOT_KEY, { principal: "run:old", legacy: true });
    expect(fenced.json, fenced.text).toEqual({ status: "open", applied: "state", started_by_run: true });
    const state = mf!.getDurableObjectNamespace("STATE");
    const stub = (await state).get((await state).idFromName("acme/s/default"));
    const write = (principal: string) =>
      stub.fetch("http://state/backend/put", {
        method: "POST",
        headers: {
          "x-tg-ref": JSON.stringify({ tenant: "acme", state: "s", workspace: "default" }),
          "x-tg-actor": principal,
          "x-tg-principal": principal,
          "x-tg-role": "applier",
          "x-tg-bound-tx": run,
          "x-tg-tx": run,
          "x-tg-recovery-only": "1",
          "x-tg-legacy-run": "1",
        },
        body: JSON.stringify(stateFile(3, "a3")),
      });
    expect((await write("run:old")).status).toBe(200);
    expect((await write("run:someone")).status).toBe(409);
    expect((await call("POST", `${S}/transactions/${run}/abort`, applier, { discard_state: true })).status).toBe(200);
    // It can be committed.
    const c = await call("POST", `${S}/transactions/${held}/commit`, applier, {});
    expect(c.status, c.text).toBe(200);
    expect(c.json.attention).toBeNull();
  });
});
