// An orchestrator on an in-memory SQLite database, with the state objects it calls played by the test: for checking
// what it does when a call fails or the world changes between its calls, which a whole server cannot be made to do.

import { DatabaseSync } from "node:sqlite";
import { migrateOrchestration, ORCH_SCHEMA, Orchestrator } from "../../src/do/orchestrator";
import { PASSKEY_SCHEMA, Passkeys } from "../../src/do/passkeys";
import type { Env } from "../../src/env";

/** The SqlStorage API the orchestrator uses, over node:sqlite. */
export function sqlStorage(db: DatabaseSync): SqlStorage {
  return {
    exec(query: string, ...binds: unknown[]) {
      const rows = db.prepare(query).all(...(binds as (string | number | null)[])) as Record<string, unknown>[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0];
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  } as unknown as SqlStorage;
}

/** Answers a state object's API call: the state the call is for, its path after /api/, and the request. */
export type StateHandler = (state: string, path: string, req: Request) => Response | Promise<Response>;

export interface OrchDb {
  orch: Orchestrator;
  /** The orchestrator, with its private methods reachable. */
  o: any;
  db: DatabaseSync;
  passkeys: Passkeys;
  calls: { state: string; method: string; path: string }[];
  handle: StateHandler;
}

export function orchDb(handle: StateHandler): OrchDb {
  const db = new DatabaseSync(":memory:");
  const sql = sqlStorage(db);
  for (const s of (ORCH_SCHEMA + PASSKEY_SCHEMA).split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(s);
  migrateOrchestration(sql);
  const t = { db, calls: [], handle } as unknown as OrchDb;
  const ctx = {
    storage: { setAlarm: async () => undefined, getAlarm: async () => null, transactionSync: <T>(f: () => T) => f() },
    waitUntil: () => undefined,
    getWebSockets: () => [],
  } as unknown as DurableObjectState;
  const env = {
    STATE: {
      getByName: (name: string) => ({
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname.replace(/^\/api\//, "");
          t.calls.push({ state: name, method: req.method, path });
          return t.handle(name, path, req);
        },
      }),
    },
  } as unknown as Env;
  const passkeys = new Passkeys(sql, () => "acme", {
    audit: () => undefined,
    storedConfig: () => t.orch.storedSettings(),
    setConfig: (c, actor) => void t.orch.setCentral(c, actor),
    peopleNeeded: () => 0,
    voided: (repo, number) => t.orch.confirmationVoided(repo, number),
  });
  t.passkeys = passkeys;
  t.orch = new Orchestrator(sql, ctx, env, () => "acme", () => undefined, passkeys);
  t.o = t.orch;
  return t;
}

const project = (name: string) => JSON.stringify({ name, dir: `infra/${name}`, state: name, workspace: "default" });

/** Adds pull request number of acme/infra at sha, with held transactions. */
export function addPull(t: OrchDb, number: number, sha: string, held: object[] = []): void {
  t.db
    .prepare(
      `INSERT INTO pulls (repo, number, repo_id, installation_id, head_sha, base_ref, fork, state, projects, held, updated_at)
       VALUES ('acme/infra', ?, 1, 1, ?, 'main', 0, 'open', '[]', ?, ?)`,
    )
    .run(number, sha, JSON.stringify(held), Date.now());
}

/** Adds a run of pull request number. */
export function addRun(
  t: OrchDb,
  r: { id: string; number: number; project: string; command: "plan" | "apply"; status: string; tx: string | null; changes?: number; at?: number; protocol?: number | null },
): void {
  const at = r.at ?? Date.now();
  t.db
    .prepare(
      `INSERT INTO runs (id, repo, number, project, project_json, command, executor, status, sha, tx_id, token_hash, summary, actor, created_at, started_at, finished_at, protocol, state)
       VALUES (?, 'acme/infra', ?, ?, ?, ?, 'actions', ?, 's1', ?, ?, ?, 'alice', ?, ?, ?, ?, ?)`,
    )
    .run(
      r.id, r.number, r.project, project(r.project), r.command, r.status, r.tx, `hash-${r.id}`,
      r.changes === undefined ? null : JSON.stringify({ add: r.changes, change: 0, destroy: 0, instances: r.changes }),
      at, at, r.status === "running" ? null : at, r.protocol === undefined ? 2 : r.protocol, r.project,
    );
}

/** The pull request row. */
export function pullRow(t: OrchDb, number: number): any {
  return t.db.prepare("SELECT * FROM pulls WHERE repo = 'acme/infra' AND number = ?").get(number);
}

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
