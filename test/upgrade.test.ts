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

const DAY = 86_400_000;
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
function onStateFile(id: string, fn: (db: DatabaseSync) => void, dirOf = persist): void {
  const root = join(dirOf, "do");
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
    // One without state may be in an apply that has not written its first state yet: when it expires, the tenant is
    // asked whether an apply run from before the upgrade may be applying it. None is, so it ends as usual.
    expect((await call("GET", `${S}/transactions/${plain}`, applier)).json.apply_started_at).toBeNull();
    const deadline = Date.now() + 20_000;
    while ((await call("GET", `${S}/transactions/${plain}`, applier)).json.status === "open" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    expect((await call("GET", `${S}/transactions/${plain}`, applier)).json.status).toBe("aborted");
    expect((await call("GET", `${S}/transactions/${held}`, applier)).json.status).toBe("open");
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

  it("ends transactions that began before a state delete that an older server made", async () => {
    await mf?.dispose();
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-upgrade-"));
    ({ mf, url } = await startServer({}, 0, dir));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    const applier = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "applier", role: "applier" })).json.secret as string;
    const two = stateFile(1, "a1");
    two.resources.push({ ...two.resources[0]!, name: "b" });
    expect((await call("POST", "/acme/d", applier, two)).status).toBe(200);
    // b is removed on its own, which leaves a tombstone of that write.
    expect((await call("POST", "/acme/d", applier, stateFile(2, "a2"))).status).toBe(200);
    const S = "/api/v1/states/acme/d/default";
    const old = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await call("PUT", `${S}/transactions/${old}/intent`, applier, { addresses: ["terraform_data.a"] })).status).toBe(200);
    await mf!.dispose();
    mf = null;

    // The state is deleted as an older server deleted it: tombstones for what was left, a delete in the
    // history, the reservations kept, and no generations.
    onStateFile(old, (db) => {
      db.exec("UPDATE instances SET deleted = 1, last_rev = 3, last_tx = 'delete' WHERE deleted = 0");
      db.exec("DELETE FROM edges; DELETE FROM outputs");
      db.exec("INSERT INTO transactions (id, kind, status, base_revision, revision, changes, actor, created_at, committed_at, log) VALUES ('olddelete', 'delete', 'committed', 2, NULL, '[]', 'x', 0, 0, '[]')");
      db.exec(`UPDATE meta SET data = json_remove(json_set(data, '$.deleted', json('true'), '$.resources', 0, '$.instances', 0), '$.generation')`);
      db.exec("ALTER TABLE transactions DROP COLUMN generation");
      db.exec("DROP TABLE migrations");
    }, dir);

    ({ mf, url } = await startServer({}, 0, dir));
    // A transaction on the deleted state is not held up by what came before the delete.
    const fresh = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    const intent = await call("PUT", `${S}/transactions/${fresh}/intent`, applier, { addresses: ["terraform_data.a", "terraform_data.b"] });
    expect(intent.status, intent.text).toBe(200);
    // The one that began before the delete can no longer commit.
    const commit = await call("POST", `${S}/transactions/${old}/commit`, applier, {});
    expect(commit.status, commit.text).toBe(409);
    expect(commit.json.deleted).toBe(true);
  });
  it("ends transactions that began before an older delete whose record was pruned, after a server that counted only later deletes", async () => {
    await mf?.dispose();
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-upgrade-"));
    ({ mf, url } = await startServer({}, 0, dir));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    const applier = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "applier", role: "applier" })).json.secret as string;
    expect((await call("POST", "/acme/e", applier, stateFile(1, "a1"))).status).toBe(200);
    expect((await call("POST", "/acme/e", applier, stateFile(2, "a2"))).status).toBe(200);
    const S = "/api/v1/states/acme/e/default";
    const old = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await call("PUT", `${S}/transactions/${old}/intent`, applier, { addresses: ["terraform_data.a"] })).status).toBe(200);
    await mf!.dispose();
    mf = null;

    // Deleted by a server from before generations, whose record the history cleanup has since removed (it keeps
    // a record 400 days from when it was made, so the transaction began longer ago than that), then read by a
    // server that added the generation column but counted only the deletes made after it.
    onStateFile(old, (db) => {
      db.exec("UPDATE instances SET deleted = 1, last_rev = 3, last_tx = 'delete' WHERE deleted = 0");
      db.exec("DELETE FROM edges; DELETE FROM outputs");
      db.exec(`UPDATE meta SET data = json_remove(json_set(data, '$.deleted', json('true'), '$.resources', 0, '$.instances', 0), '$.generation')`);
      db.exec("UPDATE transactions SET generation = 0");
      db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(Date.now() - 401 * DAY, old);
      db.exec("DROP TABLE migrations");
    }, dir);

    ({ mf, url } = await startServer({}, 0, dir));
    // The state is written again, and a transaction on it is not held up by what came before the delete.
    expect((await call("POST", "/acme/e", applier, { ...stateFile(1, "n1"), lineage: "M" })).status).toBe(200);
    const fresh = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    const intent = await call("PUT", `${S}/transactions/${fresh}/intent`, applier, { addresses: ["terraform_data.a"] });
    expect(intent.status, intent.text).toBe(200);
    // The one that began before the delete can never commit into the state written since.
    const commit = await call("POST", `${S}/transactions/${old}/commit`, applier, {});
    expect(commit.status, commit.text).toBe(409);
    expect(commit.json.deleted).toBe(true);
  });

  it("forgets what a state deleted before generations held, also when the delete left no record and no tombstones", async () => {
    await mf?.dispose();
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-upgrade-"));
    ({ mf, url } = await startServer({}, 0, dir));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    const applier = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "applier", role: "applier" })).json.secret as string;
    expect((await call("POST", "/acme/g", applier, stateFile(1, "a1"))).status).toBe(200);
    expect((await call("POST", "/acme/g", applier, stateFile(2, "a2"))).status).toBe(200);
    const S = "/api/v1/states/acme/g/default";
    const old = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await call("PUT", `${S}/transactions/${old}/intent`, applier, { addresses: ["terraform_data.a"] })).status).toBe(200);
    await mf!.dispose();
    mf = null;

    // An apply removed terraform_data.a, leaving the state with outputs only, and a server from before generations
    // then deleted the state: that delete left no tombstone, and the history cleanup has since removed its record.
    // The older transaction kept the tombstone the apply left.
    onStateFile(old, (db) => {
      db.exec("UPDATE instances SET deleted = 1, last_rev = 3, last_tx = 'applied' WHERE deleted = 0");
      db.exec("DELETE FROM edges; DELETE FROM outputs");
      db.exec(`UPDATE meta SET data = json_remove(json_set(data, '$.deleted', json('true'), '$.revision', 4, '$.resources', 0, '$.instances', 0), '$.generation')`);
      db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(Date.now() - 401 * DAY, old);
      db.exec("ALTER TABLE transactions DROP COLUMN generation");
      db.exec("DROP TABLE migrations");
    }, dir);

    ({ mf, url } = await startServer({}, 0, dir));
    // A transaction that starts the deleted state over is not held up by what the state held before.
    const fresh = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    const intent = await call("PUT", `${S}/transactions/${fresh}/intent`, applier, { addresses: ["terraform_data.a"] });
    expect(intent.status, intent.text).toBe(200);
    const commit = await call("POST", `${S}/transactions/${old}/commit`, applier, {});
    expect(commit.status, commit.text).toBe(409);
  });

  it("ends transactions older than a delete's record is kept, when nothing else tells whether the state was deleted since", async () => {
    await mf?.dispose();
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-upgrade-"));
    ({ mf, url } = await startServer({}, 0, dir));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    const applier = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "applier", role: "applier" })).json.secret as string;
    expect((await call("POST", "/acme/f", applier, stateFile(1, "a1"))).status).toBe(200);
    const S = "/api/v1/states/acme/f/default";
    const old = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await call("PUT", `${S}/transactions/${old}/intent`, applier, { addresses: ["terraform_data.a"] })).status).toBe(200);
    await mf!.dispose();
    mf = null;

    // A server from before generations deleted the state, the state was written again with the same lineage, and
    // the history cleanup removed the delete's record: no record, no tombstone and no other lineage tell of it.
    // All that is left is that the transaction began longer ago than a delete's record is kept.
    onStateFile(old, (db) => {
      db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(Date.now() - 401 * DAY, old);
      db.exec(`UPDATE meta SET data = json_remove(data, '$.generation')`);
      db.exec("ALTER TABLE transactions DROP COLUMN generation");
      db.exec("DROP TABLE migrations");
    }, dir);

    ({ mf, url } = await startServer({}, 0, dir));
    const fresh = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    const intent = await call("PUT", `${S}/transactions/${fresh}/intent`, applier, { addresses: ["terraform_data.a"] });
    expect(intent.status, intent.text).toBe(200);
    const commit = await call("POST", `${S}/transactions/${old}/commit`, applier, {});
    expect(commit.status, commit.text).toBe(409);
    expect(commit.json.deleted).toBe(true);
  });

  it("keeps transactions that a server counting deletes placed after the last one", async () => {
    await mf?.dispose();
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-upgrade-"));
    ({ mf, url } = await startServer({}, 0, dir));
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    const applier = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "applier", role: "applier" })).json.secret as string;
    expect((await call("POST", "/acme/g", applier, stateFile(1, "a1"))).status).toBe(200);
    const admin = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "admin", role: "admin" })).json.secret as string;
    expect((await call("DELETE", "/acme/g", admin)).status).toBe(200);
    expect((await call("POST", "/acme/g", applier, { ...stateFile(1, "n1"), lineage: "M" })).status).toBe(200);
    const S = "/api/v1/states/acme/g/default";
    const after = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    expect((await call("PUT", `${S}/transactions/${after}/intent`, applier, { addresses: ["terraform_data.a"] })).status).toBe(200);
    await mf!.dispose();
    mf = null;

    // The server that counted the delete placed the transaction in the generation after it. Then the delete's
    // record was removed, a tombstone of an earlier delete is past the transaction's base, the transaction is
    // older than a delete's record is kept, and a newer server runs the generations migration.
    onStateFile(after, (db) => {
      const base = (db.prepare("SELECT base_revision AS b FROM transactions WHERE id = ?").get(after) as { b: number }).b;
      db.exec("DELETE FROM transactions WHERE kind = 'delete'");
      db.prepare(
        `INSERT INTO instances (key, address, resource, module, mode, type, name, provider, deps, fp, last_rev, last_tx, deleted)
           VALUES ('gone', 'terraform_data.gone', 'terraform_data.gone', '', 'managed', 'terraform_data', 'gone', 'p', '[]', '', ?, 'delete', 1)`,
      ).run(base + 1);
      db.prepare("UPDATE transactions SET created_at = ? WHERE id = ?").run(Date.now() - 401 * DAY, after);
      db.exec("DELETE FROM migrations WHERE name = 'generations'");
    }, dir);

    ({ mf, url } = await startServer({}, 0, dir));
    // The transaction still holds what it reserved.
    const fresh = (await call("POST", `${S}/transactions`, applier, {})).json.id as string;
    const intent = await call("PUT", `${S}/transactions/${fresh}/intent`, applier, { addresses: ["terraform_data.a"] });
    expect(intent.status, intent.text).toBe(409);
  });
});
