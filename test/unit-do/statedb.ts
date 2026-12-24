// A state object on an in-memory SQLite database, with the tenant it asks played by the test: for checking what it
// does when requests interleave around its calls to the tenant, which a whole server cannot be made to do on cue.

import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import type { RetentionPolicy } from "../../src/lib/retention";
import { sqlStorage } from "./orchdb";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

/** What the test answers for the tenant the state object calls. */
export interface FakeTenant {
  legacyApplyRun: (state: string, workspace: string, tx: string) => Promise<string | null>;
  /** Is told that reservations a plan waits for were released. */
  reservationsReleased?: (state: string, workspace: string) => Promise<void>;
  /** The tenant's retention policy; none when left out. */
  retention?: RetentionPolicy;
}

export interface StateDb {
  db: DatabaseSync;
  /** Sends a request to the state object as principal, with role and headers added. */
  call: (method: string, path: string, principal: string, role: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
  /** Runs the state object's alarm, as the platform does once a day. */
  alarm: () => Promise<void>;
  tenant: FakeTenant;
}

export async function stateDb(tenant: FakeTenant): Promise<StateDb> {
  const { StateDO } = await import("../../src/do/state");
  const db = new DatabaseSync(":memory:");
  const ready: Promise<unknown>[] = [];
  const ctx = {
    id: { name: "acme/s/default" },
    storage: {
      sql: sqlStorage(db),
      transactionSync: <T>(f: () => T): T => {
        db.exec("SAVEPOINT tx");
        try {
          const r = f();
          db.exec("RELEASE tx");
          return r;
        } catch (e) {
          db.exec("ROLLBACK TO tx");
          db.exec("RELEASE tx");
          throw e;
        }
      },
      setAlarm: async () => undefined,
      getAlarm: async () => null,
      deleteAlarm: async () => undefined,
    },
    blockConcurrencyWhile: (f: () => Promise<unknown>) => {
      const p = f();
      ready.push(p);
      return p;
    },
    waitUntil: (p: Promise<unknown>) => void p.catch(() => undefined),
  } as unknown as DurableObjectState;
  const env = {
    TENANT: {
      getByName: () => ({
        legacyApplyRun: (s: string, w: string, t: string) => tenant.legacyApplyRun(s, w, t),
        stateChanged: async () => undefined,
        txResolved: async () => undefined,
        reservationsReleased: async (s: string, w: string) => tenant.reservationsReleased?.(s, w),
        retention: async () => tenant.retention ?? {},
        recordAudits: async () => undefined,
      }),
    },
  };
  const obj = new StateDO(ctx, env as never);
  await Promise.all(ready);
  const ref = JSON.stringify({ tenant: "acme", state: "s", workspace: "default" });
  const call: StateDb["call"] = (method, path, principal, role, body, headers = {}) =>
    obj.fetch(
      new Request(`http://state${path}`, {
        method,
        headers: { "x-tg-ref": ref, "x-tg-actor": principal, "x-tg-principal": principal, "x-tg-role": role, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  return { db, call, alarm: () => obj.alarm(), tenant };
}
