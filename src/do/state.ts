// StateDO: one Durable Object per tenant/state/workspace. It holds the
// state's revisions, its resource graph, the HTTP backend lock and the
// native transactions, all in the object's own SQLite database.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { maxStateBytes } from "../env";
import {
  applyInstances,
  canonical,
  diff,
  edges,
  encodeState,
  entryFingerprint,
  entryProvider,
  instances,
  keyAddress,
  mergeOutputs,
  parseState,
  plain,
  resourceAddress,
  StateError,
  SUPPORTED_VERSION,
  type Change,
  type Json,
  type State,
} from "../lib/tfstate";
import { base64, gunzip, gzip, md5Base64, randomId, Sealer, sha256Hex } from "../lib/crypto";
import { drainRefused, error, HttpError, intParam, json } from "../lib/http";
import { refString, txCommand, type StateRef } from "../lib/names";
import { allows, isRole, type Role } from "../lib/roles";
import { backendMethods, backendPermission, stateRoute, validTxId, type BackendOp, type StateOp } from "../lib/access";
import { Glob, globError } from "../lib/glob";
import { effectivePolicy, floorError, parsePolicy, revisionsToDelete, type RetentionPolicy, type RevisionInfo } from "../lib/retention";
import { compileFilter, MASKED, maskSecrets, maskSensitive, recordsProviderSecrets, type SearchItem } from "../lib/search";

const CHUNK = 1024 * 1024; // revision blobs are stored in 1 MiB chunks
/** Durable Object SQLite refuses rows, strings and BLOBs over 8 MB; one instance's or output's row stays below this. */
const MAX_ROW_BYTES = 7.5 * 1024 * 1024;
const DAY = 86_400_000;

interface Meta {
  tenant: string;
  state: string;
  workspace: string;
  revision: number; // head revision, 0 when there is none
  serial: number;
  lineage: string;
  terraform_version: string;
  resources: number;
  instances: number;
  deleted: boolean;
  created_at: number;
  updated_at: number;
  retention: RetentionPolicy | null;
  /** How many times the state was deleted. A transaction belongs to the generation it began in. */
  generation?: number;
}

interface TxRow {
  id: string;
  kind: string;
  status: string;
  base_revision: number;
  revision: number | null;
  changes: string;
  intent: string | null;
  actor: string;
  created_at: number;
  committed_at: number | null;
  aborted_at: number | null;
  expires_at: number | null;
  log: string;
  label: string | null;
  /** The key id (or run:ID) that opened the transaction; null for transactions from before owners were kept. */
  owner: string | null;
  /** 1 once the plan was frozen for an apply: neither the plan nor the intent can change after that. */
  frozen: number;
  plan_sha256: string | null;
  /** When an apply of the transaction started; from then on it is only aborted when someone discards it. */
  apply_started_at: number | null;
  /** Who started the apply: a key id, or run:ID for a run token. */
  apply_started_by: string | null;
  /** JSON list of the run tokens (run:ID) that may no longer start the apply: their runs timed out before they started it. */
  fenced: string;
  /** Why the transaction needs a person, for example an expiry while it held applied state. */
  attention: string | null;
  /** The state's generation when the transaction began; see Meta.generation. */
  generation: number;
  /**
   * When the server last refused a state that the transaction's apply wrote, or kept one the apply could not save;
   * until a state written after that replaces it, the transaction holds an older state than the apply made, and
   * cannot be committed.
   */
  refused_at: number | null;
  /** The SHA-256 of the state kept with the transaction because the apply could not save it, if any. */
  unsaved_sha256: string | null;
  /** How many state writes reached the transaction; each takes the next number as it arrives, before its body is read. */
  writes: number;
  /** The number of the newest write whose state the transaction took, refused or kept; an older write is not taken. */
  state_ticket: number;
  /**
   * The number of the newest state write that a caller who may apply began, recorded before its body is read. While
   * it is above state_ticket, a write was cut off or failed in a way the server could not record, so the transaction
   * may hold an older state than the apply made, and cannot be committed.
   */
  write_pending: number;
  /**
   * The SHA-256 of the plan file the intent was made from, when the planner sent it: the apply must name the same
   * plan, so that a plan made in another transaction, for example of another state, is not applied in this one.
   */
  intent_plan: string | null;
  /**
   * 1 for a transaction without state from before applies were marked: a run of the older server may be applying it
   * without having said so, so it is not ended before the tenant says whether one is.
   */
  legacy_wait: number | null;
  [k: string]: SqlStorageValue;
}

/** Who is calling, as the Worker or the orchestrator says. */
interface Caller {
  /** A name for logs. */
  actor: string;
  /** The key id, "run:ID" for a run token, "root", or "tofugraph" for the orchestrator. */
  principal: string;
  role: Role;
  /** For a run token, the one transaction it may use. */
  boundTx: string | null;
  /** For the token of an apply run that stopped reporting: it may only use a transaction whose apply it started. */
  recoveryOnly: boolean;
  /** For the token of an apply run from before runners asked first: it may be applying without having said so. */
  legacyRun: boolean;
  /** For a key limited to some states, which may not read the tenant's retention policy. */
  scoped: boolean;
}

interface TxLog {
  time: string;
  level: "info" | "warn";
  message: string;
}

export interface Conflict {
  address: string;
  tx_id: string;
  reason: "committed" | "open";
  /** The other transaction's label, when it has one. */
  label?: string;
}

/**
 * The error for a revision that must be stored but is not. It is never a 404: OpenTofu and Terraform take that for an
 * empty state, and would plan to create every resource again.
 */
function missingData(revision: number): HttpError {
  console.error(`the stored data of revision ${revision} is missing`);
  return new HttpError(500, `the stored data of revision ${revision} is missing; restore the state from an older revision or a backup with tofugraph states import --force`);
}

class ConflictError extends HttpError {
  constructor(message: string, conflicts: Conflict[] = []) {
    super(409, message, { conflicts });
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS revisions (
  number INTEGER PRIMARY KEY, serial INTEGER NOT NULL, lineage TEXT NOT NULL, size INTEGER NOT NULL,
  sha256 TEXT NOT NULL, tx_id TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL, chunks INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS revision_chunks (number INTEGER NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (number, i));
CREATE TABLE IF NOT EXISTS instances (
  key TEXT PRIMARY KEY, address TEXT NOT NULL, resource TEXT NOT NULL, module TEXT NOT NULL, mode TEXT NOT NULL,
  type TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL, idx TEXT, deposed TEXT, status TEXT,
  schema_version INTEGER, attrs BLOB, sensitive TEXT, deps TEXT NOT NULL, fp TEXT NOT NULL,
  last_rev INTEGER NOT NULL, last_tx TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS edges (src TEXT NOT NULL, dst TEXT NOT NULL, PRIMARY KEY (src, dst));
CREATE TABLE IF NOT EXISTS outputs (name TEXT PRIMARY KEY, value BLOB NOT NULL, sensitive INTEGER NOT NULL, fp TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), lock_id TEXT NOT NULL, info TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, base_revision INTEGER NOT NULL, revision INTEGER,
  changes TEXT NOT NULL, intent TEXT, actor TEXT NOT NULL, created_at INTEGER NOT NULL, committed_at INTEGER,
  aborted_at INTEGER, expires_at INTEGER, log TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reservations (address TEXT PRIMARY KEY, tx_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tx_state (tx_id TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (tx_id, i));
CREATE TABLE IF NOT EXISTS tx_plan (tx_id TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (tx_id, i));
CREATE TABLE IF NOT EXISTS tx_unsaved (tx_id TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (tx_id, i));
CREATE TABLE IF NOT EXISTS catalog_sync (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, sent INTEGER NOT NULL, failed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS plan_uploads (upload TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (upload, i));
CREATE TABLE IF NOT EXISTS audit_outbox (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, target TEXT NOT NULL, time INTEGER NOT NULL,
  actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tx_notify (tx_id TEXT PRIMARY KEY, ref TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
`;

/** Columns added after the first release, as [table, column, definition]. */
const ADDED_COLUMNS: [string, string, string][] = [
  ["transactions", "label", "TEXT"],
  ["transactions", "owner", "TEXT"],
  ["transactions", "frozen", "INTEGER NOT NULL DEFAULT 0"],
  ["transactions", "plan_sha256", "TEXT"],
  ["transactions", "apply_started_at", "INTEGER"],
  ["transactions", "attention", "TEXT"],
  ["transactions", "generation", "INTEGER NOT NULL DEFAULT 0"],
  ["lock", "principal", "TEXT"],
  ["transactions", "apply_started_by", "TEXT"],
  ["transactions", "fenced", "TEXT NOT NULL DEFAULT '[]'"],
  ["transactions", "refused_at", "INTEGER"],
  ["transactions", "unsaved_sha256", "TEXT"],
  ["transactions", "writes", "INTEGER NOT NULL DEFAULT 0"],
  ["transactions", "state_ticket", "INTEGER NOT NULL DEFAULT 0"],
  ["transactions", "write_pending", "INTEGER NOT NULL DEFAULT 0"],
  ["transactions", "intent_plan", "TEXT"],
  ["transactions", "recovery_key", "BLOB"],
  // The JSON list of the instances a pull request's plan would change, when others had reserved or changed some of them.
  ["transactions", "refused_intent", "TEXT"],
  // While the tenant is to be told when a reservation is released, since that plan waits for one: this state's
  // reference, as the tenant gave it when it asked (see blockers).
  ["transactions", "waiting", "TEXT"],
  ["transactions", "legacy_wait", "INTEGER"],
];

/** How soon the tenant is asked again about a transaction from before applies were marked, when it could not answer. */
const LEGACY_RETRY = 10 * 60 * 1000;

/**
 * How many days the history keeps a finished transaction, a delete's record among them. Servers before this one kept
 * them as long, counted from when they began. A delete's record stays longer while the revision it ended is kept.
 */
const HISTORY_DAYS = 400;

/** Largest saved plan file a transaction can hold. */
export const MAX_PLAN_BYTES = 64 * 1024 * 1024;
/** Largest state an apply that could not save it can keep with its transaction. */
export const MAX_UNSAVED_STATE_BYTES = 64 * 1024 * 1024;
const UNSAVED_ATTENTION = "its apply could not save its state, which is kept with the transaction";
const REFUSED_ATTENTION = "the server refused a state its apply wrote, so it holds an older state than the apply made";
const LABEL = /^[\x20-\x7e]{1,200}$/;
const OWNER = /^[A-Za-z0-9:._-]{1,128}$/;
/** How long the state of a transaction that was discarded after an apply stays readable. */
export const DISCARDED_STATE_DAYS = 30;
/** The principal of the orchestrator's own calls, which its pull requests already record. */
const ORCHESTRATOR = "tofugraph";
/** How soon sending the audit outbox is tried again after it failed. */
const AUDIT_RETRY = 60_000;
/** How many times the tenant is told about a resolved transaction, or a released reservation, before giving up. */
const NOTIFY_TRIES = 30;
/** The row of tx_notify that tells the tenant that reservations were released, however many were. */
const RELEASED = "released";

/** Another open transaction that reserved instances a refused plan would change. */
export interface Blocker {
  tx_id: string;
  label: string | null;
  /** The first of those instances, and how many there are. */
  address: string;
  count: number;
}

/** A committed transaction that was the last to change instances a frozen plan would change. */
export interface LastChange {
  tx_id: string;
  /** The first of those instances, and how many there are. */
  address: string;
  count: number;
}

export interface Prepared {
  text: string;
  state: State;
  chunks: Uint8Array[];
  sha256: string;
}

export class StateDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private sealer: Sealer;
  private queue: Promise<unknown> = Promise.resolve();
  /** Set when an action was put in the audit outbox, until it is sent. */
  private auditPending = false;
  /** When the alarm that outbox set goes off; null when it set none since the object started or the alarm last ran. */
  private auditAlarm: number | null = null;
  private auditSending: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sealer = new Sealer(env.TOFUGRAPH_ENCRYPTION_KEY);
    ctx.blockConcurrencyWhile(async () => {
      for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) this.sql.exec(stmt);
      const added = new Set<string>();
      for (const [table, col, def] of ADDED_COLUMNS) {
        const cols = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
        if (!cols.some((c) => c.name === col)) {
          this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
          added.add(`${table}.${col}`);
        }
      }
      this.sql.exec("CREATE INDEX IF NOT EXISTS transactions_waiting ON transactions (id) WHERE waiting IS NOT NULL");
      // Before applies were marked, an open transaction that holds state may hold what an apply wrote:
      // it is kept for a person to commit or discard, never aborted on its own.
      if (added.has("transactions.apply_started_at")) {
        this.sql.exec(
          `UPDATE transactions SET apply_started_at = created_at, frozen = 1, expires_at = NULL, attention = ?
             WHERE status = 'open' AND id IN (SELECT tx_id FROM tx_state)`,
          "holds state written before this server kept track of applies; check what it holds, then commit it or discard it",
        );
        // One without state may be in an apply that has not written its first state yet, which nothing tells this
        // server about: it does not expire before the tenant says whether a run of the older server is applying it,
        // however long that takes, nor before a full time-to-live from the upgrade has passed, since an apply from a
        // laptop has no run the tenant could name and only its first state write would tell.
        this.sql.exec("UPDATE transactions SET legacy_wait = 1 WHERE status = 'open' AND id NOT IN (SELECT tx_id FROM tx_state)");
        this.sql.exec(
          "UPDATE transactions SET expires_at = MAX(expires_at, ?) WHERE status = 'open' AND expires_at IS NOT NULL AND id NOT IN (SELECT tx_id FROM tx_state)",
          Date.now() + this.txTtl(),
        );
      }
      // Deletes made before generations were counted. A transaction that began before the last one belongs to no
      // generation, so it can never commit and its reservations go, though the state it holds is kept for a
      // person to read; and the instances left from before that delete no longer count as changes. This runs
      // once, whether or not an earlier server added the generation column: one that added it counted only the
      // deletes made after.
      if (!this.sql.exec("SELECT 1 FROM migrations WHERE name = 'generations'").toArray().length) {
        const last = this.sql
          .exec<{ rowid: number; base_revision: number }>("SELECT rowid, base_revision FROM transactions WHERE kind = 'delete' ORDER BY rowid DESC LIMIT 1")
          .toArray()[0];
        // A delete whose record was pruned with the history left tombstones one revision past the state it deleted.
        const tomb = this.sql.exec<{ r: number | null }>("SELECT MAX(last_rev) AS r FROM instances WHERE deleted = 1 AND last_tx = 'delete'").toArray()[0]?.r ?? null;
        // A transaction that an earlier server gave the generation it counts now began after the last delete it
        // counted, which came after every delete it did not count: it stays. Of the others, one that began before
        // the last delete on record is ended, and so is one older than the history keeps a delete's record: a delete
        // after it began may have left no record and nothing else to tell by, such as a state with outputs only,
        // or tombstones written over since.
        this.sql.exec(
          "UPDATE transactions SET generation = -1 WHERE status = 'open' AND NOT (generation > 0 AND generation = ?) AND (rowid < ? OR created_at < ?)",
          this.meta()?.generation ?? 0,
          last?.rowid ?? 0,
          Date.now() - HISTORY_DAYS * DAY,
        );
        const cut = Math.max(last?.base_revision ?? 0, tomb === null ? 0 : tomb - 1);
        this.sql.exec("DELETE FROM reservations WHERE tx_id IN (SELECT id FROM transactions WHERE generation = -1)");
        if (last || tomb !== null) this.sql.exec("DELETE FROM instances WHERE deleted = 1 AND (last_tx = 'delete' OR last_rev <= ?)", cut);
        // A state that is deleted now holds nothing a new transaction can conflict with, whatever the delete left
        // behind: an older delete may have left no tombstones and no record, such as one of a state with outputs
        // only, while tombstones of earlier applies stayed.
        if (this.meta()?.deleted) for (const t of ["instances", "edges", "outputs"]) this.sql.exec(`DELETE FROM ${t}`);
        this.sql.exec("INSERT INTO migrations (name, at) VALUES ('generations', ?)", Date.now());
      }
    });
  }

  /** Runs write operations one at a time, so that awaits inside a write cannot interleave with another write. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- metadata --------------------------------------------------------

  private meta(): Meta | null {
    const row = this.sql.exec<{ data: string }>("SELECT data FROM meta WHERE id = 1").toArray()[0];
    return row ? (JSON.parse(row.data) as Meta) : null;
  }

  private putMeta(m: Meta): void {
    this.sql.exec("INSERT INTO meta (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data", JSON.stringify(m));
  }

  private head(): number {
    const m = this.meta();
    return m && !m.deleted ? m.revision : 0;
  }

  // ---- request routing -------------------------------------------------

  /**
   * Requests come from the Worker, which sets x-tg-ref, x-tg-actor and the
   * caller's role in x-tg-role. The role is checked here again against the
   * operation that runs, whatever path the Worker checked.
   */
  override async fetch(req: Request): Promise<Response> {
    const res = await this.handle(req);
    // What the request recorded is in the tenant's audit log before it answers, unless the tenant cannot be reached;
    // then the alarm sends it later.
    if (this.auditPending) await this.sendAudit();
    return res;
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const ref = JSON.parse(req.headers.get("x-tg-ref") ?? "null") as StateRef;
    const role = req.headers.get("x-tg-role");
    try {
      if (!isRole(role)) return error(403, "the caller's role is missing");
      const c: Caller = {
        actor: req.headers.get("x-tg-actor") ?? "unknown",
        principal: req.headers.get("x-tg-principal") ?? "",
        role,
        boundTx: req.headers.get("x-tg-bound-tx"),
        recoveryOnly: req.headers.get("x-tg-recovery-only") === "1",
        legacyRun: req.headers.get("x-tg-legacy-run") === "1",
        scoped: req.headers.get("x-tg-scoped") === "1",
      };
      const [, area, ...rest] = url.pathname.split("/");
      if (area === "backend" && rest.length === 1) return await this.backend(req, url, ref, c, rest[0]!);
      if (area === "api") {
        const route = stateRoute(req.method, rest, url.searchParams);
        if (!route) return error(404, "not found");
        if (!allows(role, route.perm)) return error(403, `role ${role} does not allow this`);
        const id = rest[1] ?? "";
        // A run token may use only its own transaction.
        if (c.boundTx !== null && !(route.op.startsWith("tx.") && route.op !== "tx.list" && route.op !== "tx.begin" && id === c.boundTx)) {
          return error(403, "a run token can only use its own transaction");
        }
        return await this.api(req, url, ref, c, route.op, id);
      }
      return error(404, "not found");
    } catch (e) {
      if (e instanceof LockedError) return lockResponse(423, e.info);
      if (e instanceof HttpError) return error(e.status, e.message, e.extra);
      if (e instanceof StateError) return error(400, e.message);
      console.error(e);
      return error(500, "internal error");
    }
  }

  // ---- HTTP backend ----------------------------------------------------

  private async backend(req: Request, url: URL, ref: StateRef, c: Caller, op: string): Promise<Response> {
    const txId = req.headers.get("x-tg-tx");
    // A present but invalid transaction id is refused, so it cannot fall back to the live state.
    if (txId !== null && !validTxId(txId)) return error(400, "invalid transaction id");
    const perm = backendPermission(op, txId !== null);
    if (!perm) return error(txId ? 405 : 404, txId ? "method not allowed in a transaction" : "not found");
    if (!backendMethods(op as BackendOp).includes(req.method)) return error(405, "method not allowed");
    if (!allows(c.role, perm)) return error(403, `role ${c.role} does not allow this`);
    if (c.boundTx !== null && txId !== c.boundTx) return error(403, "a run token can only use its own transaction");
    if (txId) return this.txBackend(req, op, txId, c);
    const actor = c.actor;
    switch (op) {
      case "get":
        return this.getState(url, req.method === "HEAD");
      case "put":
        return this.serialize(() => this.putState(req, url, ref, actor));
      case "delete":
        return await this.serialize(() => this.deleteState(url, c, ref));
      case "lock":
        return this.lock(req, c);
      case "unlock":
        return this.unlock(req, c, ref);
      case "getlock": {
        const l = this.currentLock();
        return l ? lockResponse(200, l.info) : error(404, "state is not locked");
      }
    }
    return error(404, "not found");
  }

  private async getState(url: URL, head: boolean): Promise<Response> {
    const n = intParam(url.searchParams.get("revision"), "revision") ?? this.head();
    if (!n) return error(404, "no such state");
    const current = n === this.head();
    const data = await this.readRevision(n);
    if (!data && current) throw missingData(n);
    if (!data) return error(404, "no such revision");
    return new Response(head ? null : data, {
      headers: {
        "content-type": "application/json",
        "content-md5": await md5Base64(data),
        "content-length": String(data.length),
      },
    });
  }

  /** Reads a state body. refused is told why the body is refused as soon as that is known, before the rest is drained. */
  private async readBody(req: Request, refused: (why: string) => void = () => undefined): Promise<string> {
    const max = maxStateBytes(this.env);
    const declared = Number(req.headers.get("content-length"));
    const reader = req.body?.getReader();
    const tooLarge = `state is larger than ${max} bytes`;
    if (declared > max) {
      refused(tooLarge);
      await drainRefused(reader, max, declared);
      throw new HttpError(413, tooLarge);
    }
    // Read a piece at a time, so that a body without a declared length is never held past the limit.
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const r = reader ? await reader.read() : { done: true as const, value: undefined };
      if (r.done) break;
      size += r.value.length;
      if (size > max) {
        refused(tooLarge);
        await drainRefused(reader, max, null);
        throw new HttpError(413, tooLarge);
      }
      parts.push(r.value);
    }
    const buf = concat(parts);
    const want = req.headers.get("content-md5");
    if (want && (await md5Base64(buf)) !== want) {
      const why = "Content-MD5 does not match the request body";
      refused(why);
      throw new HttpError(400, why);
    }
    return new TextDecoder().decode(buf);
  }

  /** Parses, compresses and seals a state file before it is written. */
  private async prepare(text: string): Promise<Prepared> {
    const state = parseState(text);
    const bytes = new TextEncoder().encode(text);
    const z = await gzip(bytes);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < z.length || i === 0; i += CHUNK) chunks.push(await this.sealer.seal(z.subarray(i, i + CHUNK)));
    return { text, state, chunks, sha256: await sha256Hex(bytes) };
  }

  /**
   * Refuses a write while someone else holds the lock. A write that names a
   * lock (?ID=) is refused also when no lock is held: its lock was removed,
   * for example with force-unlock, and someone may have written since.
   */
  private checkLock(lockId: string | null): void {
    const l = this.currentLock();
    if (l && l.lock_id !== lockId) throw new LockedError(l.info);
    if (!l && lockId) throw new HttpError(409, `lock ${lockId.slice(0, 200)} is not held: it was removed, for example with force-unlock, so this write could replace a newer state; lock the state again`);
  }

  private async putState(req: Request, url: URL, ref: StateRef, actor: string): Promise<Response> {
    this.checkLock(url.searchParams.get("ID"));
    const prepared = await this.prepare(await this.readBody(req));
    const graph = await this.prepareGraph(prepared.state);
    this.checkLock(url.searchParams.get("ID"));
    const tx = this.newTx("backend", actor);
    this.ctx.storage.transactionSync(() => this.writeRevision(ref, prepared, graph, tx));
    this.afterWrite();
    return new Response(null, { status: 200 });
  }

  private async deleteState(url: URL, c: Caller, ref: StateRef): Promise<Response> {
    const actor = c.actor;
    this.checkLock(url.searchParams.get("ID"));
    const m = this.meta();
    if (!m || m.deleted) return error(404, "no such state");
    let freed = false;
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      // A transaction that began before the delete cannot commit (see deletedAfter), so the instances need no
      // tombstones; a transaction that begins after it starts from nothing.
      this.sql.exec("DELETE FROM instances");
      this.sql.exec("DELETE FROM edges");
      this.sql.exec("DELETE FROM outputs");
      // Nor can their reservations stand in the way of transactions on the new state.
      freed = this.sql.exec("DELETE FROM reservations RETURNING address").toArray().length > 0;
      const id = randomId();
      this.sql.exec(
        "INSERT INTO transactions (id, kind, status, base_revision, revision, changes, actor, created_at, committed_at, log) VALUES (?, 'delete', 'committed', ?, NULL, '[]', ?, ?, ?, '[]')",
        id, m.revision, actor, now, now,
      );
      // A deleted state keeps its revision numbers so they never repeat.
      this.putMeta({ ...m, deleted: true, resources: 0, instances: 0, updated_at: now, revision: m.revision, generation: (m.generation ?? 0) + 1 });
      this.outbox(ref, c, "state.delete", "");
    });
    if (freed) this.released();
    this.afterWrite();
    return new Response(null, { status: 200 });
  }

  private currentLock(): { lock_id: string; info: string; actor: string; principal: string | null; created_at: number } | null {
    return (
      this.sql
        .exec<{ lock_id: string; info: string; actor: string; principal: string | null; created_at: number }>("SELECT lock_id, info, actor, principal, created_at FROM lock WHERE id = 1")
        .toArray()[0] ?? null
    );
  }

  private async readLockBody(req: Request, allowEmpty: boolean): Promise<{ id: string; info: string } | null> {
    const body = (await req.text()).slice(0, 1 << 20);
    const t = body.trim();
    if (allowEmpty && (t === "" || t === "null")) return null;
    let id: unknown;
    try {
      id = (JSON.parse(body) as { ID?: unknown }).ID;
    } catch {
      id = undefined;
    }
    if (typeof id !== "string" || id === "") throw new HttpError(400, "the body must be a JSON lock info object with an ID");
    return { id, info: body };
  }

  private async lock(req: Request, c: Caller): Promise<Response> {
    const b = await this.readLockBody(req, false);
    const l = this.currentLock();
    if (l) return l.lock_id === b!.id ? lockResponse(200, l.info) : lockResponse(423, l.info);
    this.sql.exec("INSERT INTO lock (id, lock_id, info, actor, principal, created_at) VALUES (1, ?, ?, ?, ?, ?)", b!.id, b!.info, c.actor, c.principal, Date.now());
    return lockResponse(200, b!.info);
  }

  /**
   * Releases the lock named in the body; an empty body (terraform
   * force-unlock) names any lock. The key that took a lock may release it.
   * Releasing a lock that another key took needs the apply permission and is
   * recorded in the tenant's audit log.
   */
  private async unlock(req: Request, c: Caller, ref: StateRef): Promise<Response> {
    const b = await this.readLockBody(req, true);
    const l = this.currentLock();
    if (!l) return new Response(null, { status: 200 });
    if (b && b.id !== l.lock_id) return lockResponse(409, l.info);
    // A lock taken before holders were recorded has none, so nobody can show it is theirs: it is released like another key's.
    const own = l.principal !== null && l.principal !== "" && l.principal === c.principal;
    if (!own && !allows(c.role, "apply")) {
      return error(403, `the lock is held by ${l.actor}; releasing another key's lock needs the applier role`);
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM lock WHERE id = 1");
      if (!own) this.outbox(ref, c, "state.force_unlock", `lock ${l.lock_id} held by ${l.actor} since ${new Date(l.created_at).toISOString()}`);
    });
    return new Response(null, { status: 200 });
  }

  // ---- writing revisions -----------------------------------------------

  private async readRevision(n: number): Promise<Uint8Array | null> {
    const rows = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM revision_chunks WHERE number = ? ORDER BY i", n).toArray();
    if (rows.length === 0) return null;
    const parts = await Promise.all(rows.map((r) => this.sealer.open(new Uint8Array(r.data))));
    return gunzip(concat(parts));
  }

  private async readRevisionState(n: number): Promise<State | null> {
    if (!n) return null;
    const data = await this.readRevision(n);
    if (!data) throw new Error(`revision ${n} is missing`);
    return parseState(new TextDecoder().decode(data));
  }

  /** Per-instance rows and their fingerprints, computed before the synchronous write. */
  private async prepareGraph(s: State): Promise<GraphRows> {
    const rows = new Map<string, InstanceRow>();
    for (const [key, e] of instances(s)) {
      const fp = await sha256Hex(entryFingerprint(e));
      rows.set(key, { key, entry: e, fp, attrs: null });
    }
    const outputs = new Map<string, { value: Uint8Array; sensitive: boolean; fp: string }>();
    for (const [name, o] of Object.entries(s.outputs)) {
      const c = canonical(o as Json);
      const value = await this.sealer.sealText(c);
      if (value.length + utf8Bytes(name) + 64 > MAX_ROW_BYTES) throw new HttpError(413, `output ${name} is larger than ${MAX_ROW_BYTES} bytes, the most a row can hold`, { output: name });
      outputs.set(name, { value, sensitive: !!o.sensitive, fp: await sha256Hex(c) });
    }
    // Seal attributes only for instances that changed since the head.
    const known = new Map(this.sql.exec<{ key: string; fp: string }>("SELECT key, fp FROM instances WHERE deleted = 0").toArray().map((r) => [r.key, r.fp]));
    for (const r of rows.values()) {
      if (known.get(r.key) === r.fp) continue;
      const inst = r.entry.instance;
      const res = r.entry.resource;
      r.attrs = await this.sealer.sealText(canonical(inst.attributes ?? null));
      // Everything the row holds, in the bytes SQLite stores, with room for the numbers and the row's own overhead.
      const text = [
        r.key, keyAddress(r.key), resourceAddress(res), res.module ?? "", res.mode, res.type, res.name, entryProvider(r.entry),
        inst.index_key === undefined || inst.index_key === null ? "" : canonical(inst.index_key), inst.deposed ?? "", inst.status ?? "",
        canonical(inst.sensitive_attributes ?? []), JSON.stringify(inst.dependencies ?? []), r.fp,
      ];
      const size = r.attrs.length + text.reduce((n, t) => n + utf8Bytes(String(t)), 0) + 256;
      if (size > MAX_ROW_BYTES) {
        const address = keyAddress(r.key);
        throw new HttpError(413, `instance ${address} is larger than ${MAX_ROW_BYTES} bytes, the most a row can hold`, { address });
      }
    }
    return { rows, outputs };
  }

  /**
   * Writes a prepared state as the next revision and updates the graph.
   * Must run inside transactionSync.
   */
  private writeRevision(ref: StateRef, p: Prepared, g: GraphRows, tx: TxRow): Change[] {
    const now = Date.now();
    const m = this.meta();
    const rev = (m?.revision ?? 0) + 1;
    const live = !!m && !m.deleted;

    this.sql.exec(
      "INSERT INTO revisions (number, serial, lineage, size, sha256, tx_id, actor, created_at, chunks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      rev, p.state.serial, p.state.lineage, new TextEncoder().encode(p.text).length, p.sha256, tx.id, tx.actor, now, p.chunks.length,
    );
    p.chunks.forEach((c, i) => this.sql.exec("INSERT INTO revision_chunks (number, i, data) VALUES (?, ?, ?)", rev, i, c));

    // Instances: write only what changed; keep deleted ones as tombstones for conflict checks.
    const known = new Map(
      this.sql.exec<{ key: string; fp: string; deleted: number }>("SELECT key, fp, deleted FROM instances").toArray().map((r) => [r.key, r]),
    );
    const changes: Change[] = [];
    const touched = new Set<string>();
    for (const r of g.rows.values()) {
      const k = known.get(r.key);
      const isLive = live && k && !k.deleted;
      if (isLive && k!.fp === r.fp) continue;
      changes.push({ key: r.key, action: isLive ? "update" : "create" });
      touched.add(resourceAddress(r.entry.resource));
      const e = r.entry;
      const inst = e.instance;
      this.sql.exec(
        `INSERT INTO instances (key, address, resource, module, mode, type, name, provider, idx, deposed, status, schema_version, attrs, sensitive, deps, fp, last_rev, last_tx, deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT (key) DO UPDATE SET address = excluded.address, resource = excluded.resource, module = excluded.module,
           mode = excluded.mode, type = excluded.type, name = excluded.name, provider = excluded.provider, idx = excluded.idx,
           deposed = excluded.deposed, status = excluded.status, schema_version = excluded.schema_version, attrs = excluded.attrs,
           sensitive = excluded.sensitive, deps = excluded.deps, fp = excluded.fp, last_rev = excluded.last_rev,
           last_tx = excluded.last_tx, deleted = 0`,
        r.key, keyAddress(r.key), resourceAddress(e.resource), e.resource.module ?? "", e.resource.mode, e.resource.type,
        e.resource.name, entryProvider(e), inst.index_key === undefined || inst.index_key === null ? null : canonical(inst.index_key),
        inst.deposed ?? null, inst.status ?? null, typeof inst.schema_version === "number" ? inst.schema_version : 0,
        r.attrs ?? missingAttrs(), canonical(inst.sensitive_attributes ?? []), JSON.stringify(inst.dependencies ?? []), r.fp, rev, tx.id,
      );
    }
    for (const [key, k] of known) {
      if (k.deleted || g.rows.has(key)) continue;
      if (!live) continue;
      changes.push({ key, action: "delete" });
      const res = this.sql.exec<{ resource: string }>("SELECT resource FROM instances WHERE key = ?", key).one().resource;
      touched.add(res);
      this.sql.exec("UPDATE instances SET deleted = 1, last_rev = ?, last_tx = ? WHERE key = ?", rev, tx.id, key);
    }
    if (!live) {
      // A first write (or a write after a delete) rebuilds the whole graph.
      this.sql.exec("DELETE FROM edges");
      this.sql.exec("DELETE FROM outputs");
      for (const [key, k] of known) if (!k.deleted && !g.rows.has(key)) this.sql.exec("UPDATE instances SET deleted = 1 WHERE key = ?", key);
    }

    // Edges of resources whose instances changed.
    const all = edges(p.state);
    for (const res of touched) {
      this.sql.exec("DELETE FROM edges WHERE src = ?", res);
      for (const e of all) if (e.from === res) this.sql.exec("INSERT OR IGNORE INTO edges (src, dst) VALUES (?, ?)", e.from, e.to);
    }

    // Outputs.
    const oldOutputs = new Map(this.sql.exec<{ name: string; fp: string }>("SELECT name, fp FROM outputs").toArray().map((r) => [r.name, r.fp]));
    for (const [name, o] of g.outputs) {
      if (oldOutputs.get(name) === o.fp) continue;
      this.sql.exec(
        "INSERT INTO outputs (name, value, sensitive, fp) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, sensitive = excluded.sensitive, fp = excluded.fp",
        name, o.value, o.sensitive ? 1 : 0, o.fp,
      );
    }
    for (const name of oldOutputs.keys()) if (!g.outputs.has(name)) this.sql.exec("DELETE FROM outputs WHERE name = ?", name);

    changes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    tx.status = "committed";
    tx.revision = rev;
    tx.committed_at = now;
    tx.changes = JSON.stringify(changes);
    // A backend write is based on what was there; a native transaction keeps the revision it began on, 0 included.
    if (tx.kind === "backend") tx.base_revision = live ? m!.revision : 0;
    this.putTx(tx);

    this.putMeta({
      tenant: ref.tenant,
      state: ref.state,
      workspace: ref.workspace,
      revision: rev,
      serial: p.state.serial,
      lineage: p.state.lineage,
      terraform_version: p.state.terraform_version,
      resources: p.state.resources.length,
      instances: g.rows.size,
      deleted: false,
      created_at: m?.created_at ?? now,
      updated_at: now,
      retention: m?.retention ?? null,
      generation: m?.generation ?? 0,
    });
    return changes;
  }

  /** Tells the tenant about the new summary and makes sure the daily alarm is set. */
  private afterWrite(): void {
    // Raised with the write, before any await, so that it is stored with it: the catalog update it calls for is not
    // lost if sending it fails, and the alarm sends it again.
    this.sql.exec("INSERT INTO catalog_sync (id, seq, sent) VALUES (1, 1, 0) ON CONFLICT (id) DO UPDATE SET seq = seq + 1");
    this.updateCatalog();
    this.ensureAlarm();
  }

  private catalogSync(): { seq: number; sent: number; failed: number } {
    return this.sql.exec<{ seq: number; sent: number; failed: number }>("SELECT seq, sent, failed FROM catalog_sync WHERE id = 1").toArray()[0] ?? { seq: 0, sent: 0, failed: 0 };
  }

  /** Sends the state's summary to the tenant's catalog, in the background unless wait is set. A failed send is retried by the alarm. */
  private updateCatalog(wait = false): Promise<void> | void {
    const m = this.meta();
    if (!m) return;
    const summary = this.summary();
    const { seq } = this.catalogSync();
    const send = (async () => {
      try {
        const t = this.env.TENANT.getByName(m.tenant);
        await t.stateChanged({
          state: m.state,
          workspace: m.workspace,
          revision: m.revision,
          serial: m.serial,
          resources: m.resources,
          instances: m.instances,
          deleted: m.deleted,
          terraform_version: m.terraform_version,
          updated_at: m.updated_at,
          summary,
          seq,
        });
        // Failed stays set while an update is still outstanding, so that a send that repeats one already made does
        // not clear the retry of a newer one, nor set it when nothing is outstanding.
        this.sql.exec("UPDATE catalog_sync SET sent = MAX(sent, ?1), failed = CASE WHEN MAX(sent, ?1) >= seq THEN 0 ELSE failed END WHERE id = 1", seq);
      } catch (e) {
        console.error("updating tenant catalog", e);
        this.sql.exec("UPDATE catalog_sync SET failed = 1 WHERE id = 1 AND sent < seq");
        this.ensureAlarm();
      }
    })();
    if (wait) return send;
    this.ctx.waitUntil(send);
  }

  // ---- transactions ----------------------------------------------------

  private newTx(kind: string, actor: string): TxRow {
    return {
      id: randomId(),
      kind,
      status: "open",
      base_revision: 0,
      revision: null,
      changes: "[]",
      intent: null,
      actor,
      created_at: Date.now(),
      committed_at: null,
      aborted_at: null,
      expires_at: null,
      log: "[]",
      label: null,
      owner: null,
      frozen: 0,
      plan_sha256: null,
      apply_started_at: null,
      apply_started_by: null,
      fenced: "[]",
      attention: null,
      generation: this.meta()?.generation ?? 0,
      refused_at: null,
      unsaved_sha256: null,
      writes: 0,
      state_ticket: 0,
      write_pending: 0,
      intent_plan: null,
      legacy_wait: null,
    };
  }

  private putTx(t: TxRow): void {
    this.sql.exec(
      `INSERT INTO transactions (id, kind, status, base_revision, revision, changes, intent, actor, created_at, committed_at, aborted_at, expires_at, log, label,
         owner, frozen, plan_sha256, apply_started_at, apply_started_by, fenced, attention, generation, refused_at, unsaved_sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, base_revision = excluded.base_revision, revision = excluded.revision,
         changes = excluded.changes, intent = excluded.intent, actor = excluded.actor, committed_at = excluded.committed_at,
         aborted_at = excluded.aborted_at, expires_at = excluded.expires_at, log = excluded.log, frozen = excluded.frozen,
         plan_sha256 = excluded.plan_sha256, apply_started_at = excluded.apply_started_at, apply_started_by = excluded.apply_started_by,
         fenced = excluded.fenced, attention = excluded.attention, refused_at = excluded.refused_at, unsaved_sha256 = excluded.unsaved_sha256`,
      t.id, t.kind, t.status, t.base_revision, t.revision, t.changes, t.intent, t.actor, t.created_at, t.committed_at, t.aborted_at, t.expires_at, t.log, t.label,
      t.owner, t.frozen, t.plan_sha256, t.apply_started_at, t.apply_started_by, t.fenced, t.attention, t.generation, t.refused_at ?? null, t.unsaved_sha256 ?? null,
    );
  }

  private getTx(id: string): TxRow {
    const t = this.sql.exec<TxRow>("SELECT * FROM transactions WHERE id = ?", id).toArray()[0];
    if (!t) throw new HttpError(404, "no such transaction");
    return t;
  }

  private openTx(id: string): TxRow {
    const t = this.getTx(id);
    if (t.status !== "open") throw new HttpError(409, `transaction ${id} is ${t.status}`);
    return t;
  }

  /**
   * Checks that the caller may use transaction t: the key that opened it,
   * or anyone with the apply permission. A run token may use only its own
   * transaction. Once the plan is frozen for an apply, changing the
   * transaction needs the apply permission.
   */
  private mayUse(t: TxRow, c: Caller, change: boolean): void {
    if (c.boundTx !== null && c.boundTx !== t.id) throw new HttpError(403, "a run token can only use its own transaction");
    // An apply run from before runners asked first never says whether it started: using its own transaction counts as
    // applying it, unless someone else started an apply there, so that it is neither committed without state nor
    // aborted under the run, whether the run still reports or not.
    if (c.legacyRun && c.boundTx === t.id && t.status === "open" && t.apply_started_by === null) this.adoptLegacy(t, c.principal);
    // A run that stopped reporting, or whose runner is older than the server, may finish the apply it started, and
    // nothing else: whether it started one is settled here, not by the orchestrator.
    if (c.recoveryOnly && t.apply_started_by !== c.principal) {
      throw new HttpError(
        409,
        `the run may only finish an apply it started, and did not start the apply of transaction ${t.id}: it stopped reporting first, or its runner is older than the server; nothing was applied`,
      );
    }
    if (allows(c.role, "apply")) return;
    if (t.owner === null || t.owner !== c.principal) {
      throw new HttpError(403, `transaction ${t.id} was opened by another key; only that key, an applier or an admin can use it`);
    }
    if (change && t.frozen) throw new HttpError(403, `transaction ${t.id} is frozen for its apply; only an applier or an admin can change it now`);
  }

  /** Refuses to change the plan or the intent of a frozen transaction, whoever asks. */
  private notFrozen(t: TxRow): void {
    if (t.frozen) throw new HttpError(409, `the plan of transaction ${t.id} is frozen for its apply and cannot change; plan again in a new transaction`);
  }

  /**
   * What an apply may have left in a transaction: state written since its
   * apply started, or a started apply. State a planner wrote before any
   * apply does not count.
   */
  private appliedPart(t: TxRow): "state" | "apply" | null {
    if (t.apply_started_at === null) return null;
    return this.hasTxState(t.id) || this.hasUnsaved(t.id) ? "state" : "apply";
  }

  private hasTxState(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM tx_state WHERE tx_id = ? LIMIT 1", id).toArray().length > 0;
  }

  /** Refuses a transaction that began before the state was last deleted. */
  private sameGeneration(t: TxRow, what: string): void {
    const m = this.meta();
    if ((m?.generation ?? 0) !== t.generation || (this.head() === 0 && t.base_revision !== 0) || this.deletedAfter(t)) {
      throw new HttpError(409, `the state was deleted after this transaction began; ${what}`, { deleted: true });
    }
  }

  /**
   * Refuses a transaction whose state was replaced by one with another
   * lineage after it began: the state its apply would write could not be
   * committed. A transaction that began on an empty state takes the lineage
   * of a state written since when it commits, so it may start its apply.
   */
  private sameLineage(t: TxRow): void {
    if (t.base_revision === 0) return;
    const lineageAt = (n: number) => (n ? (this.sql.exec<{ lineage: string }>("SELECT lineage FROM revisions WHERE number = ?", n).toArray()[0]?.lineage ?? null) : null);
    const base = lineageAt(t.base_revision);
    const head = lineageAt(this.head());
    if (base !== head) {
      throw new HttpError(409, `the state was replaced after transaction ${t.id} began (lineage ${base ?? "none"}, now ${head ?? "none"}); nothing was applied, plan again`);
    }
  }

  /** Refuses a run token whose run timed out before it started the apply. */
  private notFenced(t: TxRow, c: Caller): void {
    if ((JSON.parse(t.fenced ?? "[]") as string[]).includes(c.principal)) {
      throw new HttpError(409, `the run timed out before it started the apply of transaction ${t.id}, so it may no longer start it; nothing was applied`);
    }
  }

  /**
   * Settles whether run principal started the apply of transaction id. If
   * no apply started, the run may no longer start one, so the orchestrator
   * can stop waiting for it. A run from before runners asked first (legacy)
   * may be applying without the server knowing, so its apply is recorded
   * as started instead: the transaction is then neither aborted nor
   * expired until someone commits or discards it. Only the orchestrator
   * calls this, as an admin.
   */
  private fenceTx(id: string, principal: unknown, legacy: boolean): { status: string; applied: "state" | "apply" | null; started_by_run: boolean } {
    if (typeof principal !== "string" || !/^run:[A-Za-z0-9_-]{1,64}$/.test(principal)) throw new HttpError(400, "principal must be run:ID");
    let out!: { status: string; applied: "state" | "apply" | null; started_by_run: boolean };
    this.ctx.storage.transactionSync(() => {
      const t = this.getTx(id);
      if (legacy && t.status === "open" && t.apply_started_by === null) this.adoptLegacy(t, principal);
      const startedByRun = t.apply_started_by === principal;
      if (t.status === "open" && t.apply_started_at === null) {
        const fenced = JSON.parse(t.fenced ?? "[]") as string[];
        if (!fenced.includes(principal)) {
          fenced.push(principal);
          t.fenced = JSON.stringify(fenced);
          this.log(t, "info", `${principal} timed out before it started the apply; it may no longer start it`);
          this.putTx(t);
        }
      }
      out = { status: t.status, applied: t.status === "open" ? this.appliedPart(t) : null, started_by_run: startedByRun };
    });
    return out;
  }

  /**
   * Records apply run principal, from before runners asked first, as the one
   * applying open transaction t, which it may be: also when the upgrade
   * found state in t but could not tell who wrote it. The transaction is
   * kept until someone commits or discards it.
   */
  private adoptLegacy(t: TxRow, principal: string): void {
    t.apply_started_at ??= Date.now();
    t.apply_started_by = principal;
    t.frozen = 1;
    t.attention ??= "an apply run from before the server was upgraded may have changed resources; commit it or discard it once it ended";
    this.log(t, "warn", `${principal} was applying when the server was upgraded and may be changing resources; the transaction is kept until someone commits or discards it`);
    this.putTx(t);
  }

  /** Moves the expiry of an open transaction out by the time-to-live, unless it has none. */
  private extendExpiry(t: TxRow): void {
    if (t.expires_at !== null) t.expires_at = Math.max(t.expires_at, Date.now() + this.txTtl());
  }

  private log(t: TxRow, level: TxLog["level"], message: string): void {
    const l = JSON.parse(t.log) as TxLog[];
    l.push({ time: new Date().toISOString(), level, message });
    t.log = JSON.stringify(l);
  }

  private txTtl(): number {
    const h = Number(this.env.TOFUGRAPH_TX_TTL_HOURS);
    return (Number.isFinite(h) && h > 0 ? h : 24) * 3_600_000;
  }

  /**
   * Opens a transaction owned by the caller. An admin, which the
   * orchestrator acts as, may name another owner: the run that will use it.
   */
  private beginTx(c: Caller, label: unknown = null, owner: unknown = null): TxRow {
    if (label !== null && label !== undefined && (typeof label !== "string" || !LABEL.test(label))) {
      throw new HttpError(400, "label must be 1 to 200 printable ASCII characters");
    }
    if (owner !== null && owner !== undefined) {
      if (typeof owner !== "string" || !OWNER.test(owner)) throw new HttpError(400, "owner must be a key id");
      if (!allows(c.role, "admin")) throw new HttpError(403, "only an admin can open a transaction for another key");
    }
    const t = this.newTx("native", c.actor);
    t.label = (label as string | null) ?? null;
    t.owner = (owner as string | null) ?? c.principal;
    t.base_revision = this.head();
    t.expires_at = t.created_at + this.txTtl();
    this.log(t, "info", t.base_revision ? `opened on revision ${t.base_revision}` : "opened on an empty state");
    this.putTx(t);
    this.ensureAlarm();
    return t;
  }

  /**
   * Whether the state was deleted after a transaction began, whether or not it was written again since. Rows
   * inserted later have a larger rowid while the earlier row exists, which holds for an open transaction.
   */
  private deletedAfter(t: TxRow): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM transactions WHERE kind = 'delete' AND rowid > (SELECT rowid FROM transactions WHERE id = ?) LIMIT 1", t.id)
        .toArray().length > 0
    );
  }

  /** The instances that other open transactions reserved, by address, and the transaction holding each. */
  private reservedByOthers(id: string): Map<string, string> {
    const rows = this.sql
      .exec<{ address: string; tx_id: string }>(
        "SELECT r.address, r.tx_id FROM reservations r JOIN transactions t ON t.id = r.tx_id WHERE r.tx_id != ? AND t.generation = ?",
        id, this.meta()?.generation ?? 0,
      )
      .toArray();
    return new Map(rows.map((r) => [r.address, r.tx_id]));
  }

  /**
   * Maps every address changed by a commit after revision base to the transaction that changed it. Tombstones that
   * older versions left on a state delete are skipped: a transaction that began before the delete is refused anyway.
   */
  private committedSince(base: number): Map<string, string> {
    const rows = this.sql
      .exec<{ address: string; last_tx: string }>("SELECT address, last_tx FROM instances WHERE last_rev > ? AND last_tx != 'delete'", base)
      .toArray();
    return new Map(rows.map((r) => [r.address, r.last_tx]));
  }

  private setIntent(id: string, keys: string[], c: Caller, planSha: unknown = undefined): TxRow {
    if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) throw new HttpError(400, "intent must be a list of instance addresses");
    if (planSha !== undefined && planSha !== null && !(typeof planSha === "string" && /^[0-9a-f]{64}$/.test(planSha))) {
      throw new HttpError(400, "plan_sha256 must be 64 lowercase hexadecimal digits");
    }
    const addrs = [...new Set(keys.map(keyAddress))].sort();
    try {
      return this.reserve(id, addrs, c, planSha);
    } catch (e) {
      // Kept for a pull request's run, whose plan is made again once these instances are free (see blockers).
      if (e instanceof ConflictError && c.boundTx === id) {
        try {
          this.sql.exec("UPDATE transactions SET refused_intent = ? WHERE id = ?", JSON.stringify(addrs), id);
        } catch (err) {
          // As when it does not fit in a row: the refusal is still what the caller is told.
          console.error("keeping the refused changes of transaction", id, err);
        }
      }
      throw e;
    }
  }

  /** Reserves the instances at addrs for transaction id, in place of those it had reserved. */
  private reserve(id: string, addrs: string[], c: Caller, planSha: unknown): TxRow {
    let t!: TxRow;
    let freed = false;
    this.ctx.storage.transactionSync(() => {
      t = this.openTx(id);
      this.mayUse(t, c, true);
      this.notFrozen(t);
      this.sameGeneration(t, "plan again in a new transaction");
      const committed = this.committedSince(t.base_revision);
      const conflicts: Conflict[] = [];
      for (const a of addrs) {
        const c = committed.get(a);
        if (c) {
          conflicts.push({ address: a, tx_id: c, reason: "committed" });
          continue;
        }
        // Reservations of transactions that began before the state was deleted do not count: those cannot commit.
        const r = this.sql
          .exec<{ tx_id: string }>("SELECT r.tx_id FROM reservations r JOIN transactions t ON t.id = r.tx_id WHERE r.address = ? AND t.generation = ?", a, t.generation)
          .toArray()[0];
        if (r && r.tx_id !== id) conflicts.push({ address: a, tx_id: r.tx_id, reason: "open" });
      }
      if (conflicts.length) throw new ConflictError("the plan changes resources that other transactions changed or reserved", this.labelled(conflicts));
      this.sql.exec("UPDATE transactions SET refused_intent = NULL WHERE id = ? AND refused_intent IS NOT NULL", id);
      const keep = new Set(addrs);
      freed = this.unreserve(id).some((a) => !keep.has(a));
      // What is left on these addresses belongs to transactions from before a delete.
      for (const a of addrs) this.sql.exec("INSERT INTO reservations (address, tx_id) VALUES (?, ?) ON CONFLICT (address) DO UPDATE SET tx_id = excluded.tx_id", a, id);
      t.intent = JSON.stringify(addrs);
      t.intent_plan = typeof planSha === "string" ? planSha : null;
      this.log(t, "info", `plan will change ${addrs.length} instances${t.intent_plan ? ` (plan sha256 ${t.intent_plan})` : ""}`);
      this.putTx(t);
      this.sql.exec("UPDATE transactions SET intent_plan = ? WHERE id = ?", t.intent_plan, id);
    });
    if (freed) this.released();
    return t;
  }

  /** Gives up the instances transaction id reserved, and returns their addresses. */
  private unreserve(id: string): string[] {
    return this.sql.exec<{ address: string }>("DELETE FROM reservations WHERE tx_id = ? RETURNING address", id).toArray().map((r) => r.address);
  }

  /**
   * What the plan of transaction id waits for: null when it was not refused because of other transactions, else the
   * open ones that reserve what it would change now, which may be none. While there are some, the tenant is told once
   * when any reservation is released, and asks again.
   */
  private blockers(id: string, ref: StateRef): Blocker[] | null {
    const row = this.sql.exec<{ label: string | null; refused_intent: string | null }>("SELECT label, refused_intent FROM transactions WHERE id = ?", id).toArray()[0];
    if (!row) throw new HttpError(404, "no such transaction");
    if (row.refused_intent === null) return null;
    const reserved = this.reservedByOthers(id);
    const by = new Map<string, Blocker>();
    for (const address of JSON.parse(row.refused_intent) as string[]) {
      const tx = reserved.get(address);
      if (!tx) continue;
      const b = by.get(tx);
      if (b) b.count++;
      else by.set(tx, { tx_id: tx, label: this.getTx(tx).label, address, count: 1 });
    }
    this.sql.exec("UPDATE transactions SET waiting = ? WHERE id = ?", by.size ? JSON.stringify(ref) : null, id);
    return [...by.values()];
  }

  /**
   * Tells the tenant that reservations were released, if a plan waits for any. Call it in the same step as the
   * release, so that both are stored together.
   */
  private released(): void {
    const row = this.sql.exec<{ waiting: string }>("SELECT waiting FROM transactions WHERE waiting IS NOT NULL LIMIT 1").toArray()[0];
    if (!row) return;
    // Told once: a plan that still waits then is asked about again, which marks it anew.
    this.sql.exec("UPDATE transactions SET waiting = NULL WHERE waiting IS NOT NULL");
    this.tell(RELEASED, JSON.parse(row.waiting) as StateRef);
    this.ensureAlarm();
  }

  /** Adds the other transactions' labels to conflicts. */
  private labelled(conflicts: Conflict[]): Conflict[] {
    const labels = new Map<string, string | null>();
    for (const c of conflicts) {
      if (!labels.has(c.tx_id)) labels.set(c.tx_id, this.sql.exec<{ label: string | null }>("SELECT label FROM transactions WHERE id = ?", c.tx_id).toArray()[0]?.label ?? null);
      const l = labels.get(c.tx_id);
      if (l) c.label = l;
    }
    return conflicts;
  }

  /**
   * Reads a request body a chunk at a time into an upload of its own, sealing each chunk, so that a large body is
   * never held in memory whole. Every chunk carries the time it arrived, and uploads that never finished are cleaned
   * up only once their newest chunk is old, so that one still arriving keeps all of its chunks. The caller moves the
   * chunks with takeUpload and deletes the upload in any case.
   */
  private async receive(req: Request, max: number, what: string): Promise<{ upload: string; size: number; parts: number; sha256: string }> {
    const declared = Number(req.headers.get("content-length"));
    if (declared > max) {
      await drainRefused(req.body?.getReader(), max, declared);
      throw new HttpError(413, `${what} are limited to ${max} bytes`);
    }
    const upload = randomId();
    const digest = new crypto.DigestStream("SHA-256");
    const hasher = digest.getWriter();
    let size = 0;
    let parts = 0;
    let buf = new Uint8Array(CHUNK);
    let used = 0;
    const flush = async () => {
      if (!used) return;
      const piece = buf.subarray(0, used);
      await hasher.write(piece);
      const sealed = await this.sealer.seal(piece);
      this.sql.exec("INSERT INTO plan_uploads (upload, i, data, created_at) VALUES (?, ?, ?, ?)", upload, parts++, sealed, Date.now());
      buf = new Uint8Array(CHUNK);
      used = 0;
    };
    try {
      const reader = req.body?.getReader();
      for (;;) {
        const r = reader ? await reader.read() : { done: true as const, value: undefined };
        if (r.done) break;
        let v = r.value;
        size += v.length;
        if (size > max) {
          await drainRefused(reader, max, null);
          throw new HttpError(413, `${what} are limited to ${max} bytes`);
        }
        while (v.length) {
          const n = Math.min(v.length, CHUNK - used);
          buf.set(v.subarray(0, n), used);
          used += n;
          v = v.subarray(n);
          if (used === CHUNK) await flush();
        }
      }
      await flush();
      await hasher.close();
    } catch (e) {
      this.sql.exec("DELETE FROM plan_uploads WHERE upload = ?", upload);
      throw e;
    }
    const sha256 = [...new Uint8Array(await digest.digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return { upload, size, parts, sha256 };
  }

  /** Moves a received upload into a transaction's rows of table, replacing what it held. Call inside transactionSync. */
  private takeUpload(up: { upload: string; parts: number }, table: "tx_plan" | "tx_unsaved", id: string): void {
    // Every chunk must still be there, in order: a cleanup must not leave a hole that reads as a shorter file.
    const got = this.sql.exec<{ n: number; last: number | null }>("SELECT COUNT(*) AS n, MAX(i) AS last FROM plan_uploads WHERE upload = ?", up.upload).one();
    if (got.n !== up.parts || (up.parts > 0 && got.last !== up.parts - 1)) throw new HttpError(503, "the upload was cleaned up while it arrived; send it again");
    if (table === "tx_plan") {
      this.sql.exec("DELETE FROM tx_plan WHERE tx_id = ?", id);
      this.sql.exec("INSERT INTO tx_plan (tx_id, i, data) SELECT ?, i, data FROM plan_uploads WHERE upload = ?", id, up.upload);
    } else {
      this.sql.exec("DELETE FROM tx_unsaved WHERE tx_id = ?", id);
      this.sql.exec("INSERT INTO tx_unsaved (tx_id, i, data) SELECT ?, i, data FROM plan_uploads WHERE upload = ?", id, up.upload);
    }
    this.sql.exec("DELETE FROM plan_uploads WHERE upload = ?", up.upload);
  }

  /**
   * Streams a transaction's rows of table, a chunk at a time as they are sent. version tells which file the rows
   * hold; if it changes while they are read, the stream fails rather than mix two files.
   */
  private streamRows(
    table: "tx_plan" | "tx_unsaved",
    id: string,
    version: () => string | null,
  ): { body: ReadableStream<Uint8Array>; sha256: string | null } | null {
    const count = () =>
      table === "tx_plan"
        ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tx_plan WHERE tx_id = ?", id).one().n
        : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tx_unsaved WHERE tx_id = ?", id).one().n;
    const n = count();
    if (!n) return null;
    const v = version();
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: async (ctl) => {
        if (i === n) return ctl.close();
        // The version and the chunk are read together, with no await between them, so they belong to the same file.
        if (version() !== v || count() !== n) return ctl.error(new Error("the file was replaced or removed while it was read"));
        const row =
          table === "tx_plan"
            ? this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM tx_plan WHERE tx_id = ? AND i = ?", id, i++).toArray()[0]
            : this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM tx_unsaved WHERE tx_id = ? AND i = ?", id, i++).toArray()[0];
        if (!row) return ctl.error(new Error("the file was replaced or removed while it was read"));
        ctl.enqueue(await this.sealer.open(new Uint8Array(row.data)));
      },
    });
    // The digest of the file the stream sends, so that a client can tell a complete download from a cut or mixed one.
    return { body, sha256: v };
  }

  /**
   * Stores the saved plan file of an open transaction, replacing any earlier one. The body is read a chunk at a
   * time into an upload of its own, which replaces the transaction's plan once it is complete, so that a large plan
   * is never held in memory whole.
   */
  private async writeTxPlan(id: string, req: Request, c: Caller): Promise<TxRow> {
    const first = this.openTx(id);
    this.mayUse(first, c, true);
    this.notFrozen(first);
    const up = await this.receive(req, MAX_PLAN_BYTES, "plan files");
    try {
      if (up.size === 0) throw new HttpError(400, "the plan file is empty");
      let t!: TxRow;
      this.ctx.storage.transactionSync(() => {
        // Read the row again: it may have changed while the body was read.
        t = this.openTx(id);
        this.mayUse(t, c, true);
        this.notFrozen(t);
        this.takeUpload(up, "tx_plan", id);
        t.plan_sha256 = up.sha256;
        this.log(t, "info", `plan file saved (${up.size} bytes, sha256 ${up.sha256})`);
        this.putTx(t);
      });
      return t;
    } finally {
      this.sql.exec("DELETE FROM plan_uploads WHERE upload = ?", up.upload);
    }
  }

  /** The saved plan file of a transaction, read a chunk at a time as it is sent, or null if it has none. */
  private readTxPlan(id: string, c: Caller): { body: ReadableStream<Uint8Array>; sha256: string | null } | null {
    this.mayUse(this.openTx(id), c, false);
    return this.streamRows("tx_plan", id, () => this.sql.exec<{ v: string | null }>("SELECT plan_sha256 AS v FROM transactions WHERE id = ?", id).toArray()[0]?.v ?? null);
  }

  /**
   * Keeps the state an apply wrote but could not save, for example because it is larger than the server takes, so
   * that it is not lost with the machine the apply ran on. The transaction stays open, and cannot be committed until
   * a state is written to it again or it is discarded.
   */
  private async writeTxUnsaved(id: string, req: Request, c: Caller): Promise<TxRow> {
    const first = this.openTx(id);
    this.mayUse(first, c, true);
    if (first.apply_started_at === null) throw new HttpError(409, `transaction ${id} is not being applied; only an apply can keep a state it could not save`);
    this.startedByCaller(first, c, "keep its state");
    const ticket = this.ticket(id);
    this.beginWrite(id, c, ticket);
    const up = await this.receive(req, MAX_UNSAVED_STATE_BYTES, "unsaved states");
    try {
      if (up.size === 0) throw new HttpError(400, "the state is empty");
      // In turn with commits, which must not record the older state the transaction holds once this is kept.
      return await this.serialize(async () => {
        let t!: TxRow;
        this.ctx.storage.transactionSync(() => {
          t = this.openTx(id);
          this.mayUse(t, c, true);
          this.startedByCaller(t, c, "keep its state");
          // A state sent before one the transaction took since is older than what it holds.
          if (ticket < t.state_ticket) throw new HttpError(409, `a state sent to transaction ${id} after this one was already received; this one is not kept`);
          this.takeUpload(up, "tx_unsaved", id);
          t.attention = UNSAVED_ATTENTION;
          t.refused_at = Math.max(Date.now(), t.refused_at ?? 0);
          t.unsaved_sha256 = up.sha256;
          this.log(
            t,
            "warn",
            `the apply could not save its state (${up.size} bytes, sha256 ${up.sha256}), so it is kept with the transaction: read it with ${txCommand("state", id, "--unsaved")}`,
          );
          this.putTx(t);
          this.sql.exec("UPDATE transactions SET state_ticket = ? WHERE id = ?", ticket, id);
        });
        return t;
      });
    } finally {
      this.sql.exec("DELETE FROM plan_uploads WHERE upload = ?", up.upload);
    }
  }

  /** The state an apply could not save, read a chunk at a time, or null. Kept as long as the transaction's state. */
  private readTxUnsaved(id: string, c: Caller): { body: ReadableStream<Uint8Array>; sha256: string | null } | null {
    this.mayUse(this.getTx(id), c, false);
    return this.streamRows("tx_unsaved", id, () => this.sql.exec<{ v: string | null }>("SELECT unsaved_sha256 AS v FROM transactions WHERE id = ?", id).toArray()[0]?.v ?? null);
  }

  private hasUnsaved(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM tx_unsaved WHERE tx_id = ? LIMIT 1", id).toArray().length > 0;
  }

  /** Numbers a state write to transaction id as it arrives, before its body is read: see TxRow.state_ticket. */
  private ticket(id: string): number {
    this.sql.exec("UPDATE transactions SET writes = writes + 1 WHERE id = ?", id);
    return this.sql.exec<{ n: number }>("SELECT writes AS n FROM transactions WHERE id = ?", id).one().n;
  }

  /**
   * Records, before a write's body is read, that a caller who may apply began to write the transaction's state: should
   * the write be cut off, or fail in a way nothing records, the transaction is not committed with the older state it
   * holds (see TxRow.write_pending). Such a write starts the apply, as one the server takes or refuses does. A caller
   * whose write would be refused whatever it sends, such as a run token of an apply someone else started, counts not.
   */
  private beginWrite(id: string, c: Caller, ticket: number): void {
    if (!allows(c.role, "apply")) return;
    this.ctx.storage.transactionSync(() => {
      const t = this.sql.exec<TxRow>("SELECT * FROM transactions WHERE id = ?", id).toArray()[0];
      if (!t || t.status !== "open") return;
      if (c.boundTx !== null && t.apply_started_by && t.apply_started_by !== c.principal) return;
      if (t.apply_started_at === null) {
        if (c.boundTx !== null && (JSON.parse(t.fenced) as string[]).includes(c.principal)) return;
        t.apply_started_at = Date.now();
        t.apply_started_by = c.principal;
        t.frozen = 1;
        this.log(t, "info", `apply started by ${c.actor}, who wrote state to the transaction`);
        this.putTx(t);
      }
      this.sql.exec("UPDATE transactions SET write_pending = MAX(write_pending, ?) WHERE id = ?", ticket, id);
    });
  }

  /** Refuses a run token whose transaction's apply someone else started: it may not write or keep that apply's state. */
  private startedByCaller(t: TxRow, c: Caller, what: string): void {
    if (c.boundTx !== null && t.apply_started_by && t.apply_started_by !== c.principal) {
      throw new HttpError(409, `the apply of transaction ${t.id} was started by someone else; this run may not ${what}`);
    }
  }

  /**
   * Records that the server refused a state the transaction's apply wrote, for example because it is larger than
   * the server takes: the transaction then holds an older state than the resources that exist, and is not committed
   * until a state written after this replaces it. Only a write that would have been taken but for its body counts.
   */
  private refusedWrite(id: string, c: Caller, why: string, ticket: number): void {
    if (!allows(c.role, "apply")) return;
    this.ctx.storage.transactionSync(() => {
      const t = this.sql.exec<TxRow>("SELECT * FROM transactions WHERE id = ?", id).toArray()[0];
      if (!t || t.status !== "open") return;
      if (c.boundTx !== null && t.apply_started_by && t.apply_started_by !== c.principal) return;
      // A state sent before one the transaction took since does not matter any more.
      if (ticket < t.state_ticket) return;
      if (t.apply_started_at === null) {
        if (c.boundTx !== null && (JSON.parse(t.fenced) as string[]).includes(c.principal)) return;
        t.apply_started_at = Date.now();
        t.apply_started_by = c.principal;
        t.frozen = 1;
        this.log(t, "info", `apply started by ${c.actor}, who wrote state to the transaction`);
      }
      t.refused_at = Math.max(Date.now(), t.refused_at ?? 0);
      if (t.attention === null) t.attention = REFUSED_ATTENTION;
      this.log(t, "warn", `the server refused a state the apply wrote (${why}); the transaction cannot be committed until a state written after this replaces it`);
      this.putTx(t);
      this.sql.exec("UPDATE transactions SET state_ticket = ? WHERE id = ?", ticket, id);
    });
  }

  /** Why a transaction cannot be committed now because its apply wrote a state the server did not take, or null. */
  private unsavedRefusal(id: string): HttpError | null {
    const t = this.openTx(id);
    if (this.hasUnsaved(id)) {
      return new HttpError(
        409,
        `the apply of transaction ${id} could not save its state, which is kept with the transaction (${txCommand("state", id, "--unsaved")}); committing now would record an older state. Write the full state to the transaction first, or discard it with ${txCommand("abort", id, "--discard-state")}`,
        { applied: "state" },
      );
    }
    if (t.refused_at !== null && t.refused_at !== undefined) {
      return new HttpError(
        409,
        `the server refused a state the apply of transaction ${id} wrote, at ${new Date(t.refused_at).toISOString()}, so the transaction holds an older state than the apply made; committing now would record it. Write the full state to the transaction first, or discard it with ${txCommand("abort", id, "--discard-state")}`,
        { applied: "state" },
      );
    }
    if ((t.write_pending ?? 0) > (t.state_ticket ?? 0)) {
      return new HttpError(
        409,
        `a state the apply of transaction ${id} was writing did not reach the server whole, or the server failed while it read it, so the transaction may hold an older state than the apply made; committing now could record it. Write the full state to the transaction first, or discard it with ${txCommand("abort", id, "--discard-state")}`,
        { applied: "state" },
      );
    }
    return null;
  }

  /**
   * Writes the state a transaction holds. Each write moves the transaction's
   * expiry out, since an apply is running. A write by an applier or an admin
   * is an apply: it marks the apply as started if nothing did before, so
   * the state is kept until someone commits or discards it. A planner may
   * write only before an apply starts, and that state counts as no apply's.
   */
  private async writeTxState(id: string, text: string, c: Caller, ticket: number): Promise<void> {
    this.mayUse(this.openTx(id), c, true);
    let s: State;
    try {
      s = parseState(text);
    } catch (e) {
      // A state the server cannot read is refused like one too large to take, in turn with commits. The reason can
      // quote the body, secrets included: only the writer is told it, and the log, which viewers read, says less.
      if (e instanceof StateError) this.refusedWrite(id, c, "the server could not read it as a state file", ticket);
      throw e;
    }
    const z = await gzip(new TextEncoder().encode(text));
    const parts: Uint8Array[] = [];
    for (let i = 0; i < z.length || i === 0; i += CHUNK) parts.push(await this.sealer.seal(z.subarray(i, i + CHUNK)));
    this.ctx.storage.transactionSync(() => {
      // Read the row again: it may have changed during the awaits above.
      const t = this.openTx(id);
      this.mayUse(t, c, true);
      // A run token writes only the state of the apply it started, not of one someone else started.
      this.startedByCaller(t, c, "write its state");
      // A state sent before one the transaction took, refused or kept since, such as a slow earlier write, is older
      // than what the apply made by then: it does not replace it.
      if (ticket < t.state_ticket) {
        throw new HttpError(409, `a state sent to transaction ${id} after this one was already received; this one does not replace it`);
      }
      if (t.apply_started_at === null && allows(c.role, "apply")) {
        this.notFenced(t, c);
        t.apply_started_at = Date.now();
        t.apply_started_by = c.principal;
        t.frozen = 1;
        this.log(t, "info", `apply started by ${c.actor}, who wrote state to the transaction`);
      }
      this.sql.exec("DELETE FROM tx_state WHERE tx_id = ?", id);
      parts.forEach((p, i) => this.sql.exec("INSERT INTO tx_state (tx_id, i, data) VALUES (?, ?, ?)", id, i, p));
      this.extendExpiry(t);
      this.log(t, "info", `state written (serial ${s.serial})`);
      // A state written after an apply could not save its own replaces it, for example once the limit was raised: it
      // was sent after the refused or kept one, or the check above refused it.
      if (this.hasUnsaved(id) || t.refused_at !== null) {
        this.sql.exec("DELETE FROM tx_unsaved WHERE tx_id = ?", id);
        t.refused_at = null;
        t.unsaved_sha256 = null;
        if (t.attention === UNSAVED_ATTENTION || t.attention === REFUSED_ATTENTION) t.attention = null;
        this.log(t, "info", "this state replaces the one the server did not take");
      }
      this.putTx(t);
      this.sql.exec("UPDATE transactions SET state_ticket = ? WHERE id = ?", ticket, id);
    });
  }

  /**
   * The state a transaction holds: what it wrote, else its base revision.
   * A committed transaction's is the revision it committed. An aborted
   * transaction's discarded state stays readable for DISCARDED_STATE_DAYS.
   */
  private async readTxState(id: string, c: Caller): Promise<Uint8Array | null> {
    const t = this.getTx(id);
    this.mayUse(t, c, false);
    const rows = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM tx_state WHERE tx_id = ? ORDER BY i", id).toArray();
    if (rows.length) return gunzip(concat(await Promise.all(rows.map((r) => this.sealer.open(new Uint8Array(r.data))))));
    if (t.status === "committed") {
      if (!t.revision) return this.readTxBase(t);
      const data = await this.readRevision(t.revision);
      if (!data) throw new HttpError(410, `revision ${t.revision}, which transaction ${id} committed, was pruned`);
      return data;
    }
    if (t.status === "aborted" && t.apply_started_at !== null) {
      throw new HttpError(410, `transaction ${id} was discarded, and the state its apply wrote is gone: it is kept for ${DISCARDED_STATE_DAYS} days, if the apply wrote any`);
    }
    return this.readTxBase(t);
  }

  /** The state a transaction began on, or null when it began on none. Retention keeps it while the transaction is open. */
  private async readTxBase(t: TxRow): Promise<Uint8Array | null> {
    if (!t.base_revision) return null;
    const data = await this.readRevision(t.base_revision);
    if (data) return data;
    if (t.status === "open") throw missingData(t.base_revision);
    throw new HttpError(410, `revision ${t.base_revision}, which transaction ${t.id} began on, was pruned`);
  }

  /**
   * Commits a native transaction. If nothing was committed since the
   * transaction began, its state becomes the next revision as written.
   * Otherwise it is merged into the head instance by instance:
   *  - an instance in the intent that another commit changed since the base is a conflict;
   *  - other instances in the intent take the transaction's version;
   *  - instances changed outside the intent (refresh drift) take the transaction's
   *    version unless another commit changed them, in which case the committed
   *    version is kept and a warning is logged;
   *  - root outputs merge three ways.
   */
  private async commitTx(ref: StateRef, id: string, c: Caller): Promise<TxRow> {
    const actor = c.actor;
    const first = this.getTx(id);
    this.mayUse(first, c, false);
    // Committing again is not an error, so a commit whose answer was lost can be retried.
    if (first.status === "committed") return first;
    const t = this.openTx(id);
    this.sameGeneration(t, "nothing was committed");
    const refused = this.unsavedRefusal(id);
    if (refused) throw refused;
    // A run token commits only the apply it started: the state someone else's apply wrote is theirs to commit, and
    // a commit before the apply started would end the transaction with its plan unapplied.
    if (c.boundTx !== null && t.apply_started_by !== c.principal) {
      throw new HttpError(
        409,
        t.apply_started_by
          ? `the apply of transaction ${id} was started by someone else; this run may not commit it`
          : `this run has not started the apply of transaction ${id}, so it may not commit it`,
      );
    }
    const pendingRaw = await this.readPendingTxState(id);
    // Without state, nothing is written to the state, so a lock does not matter; with state, it is checked first.
    if (pendingRaw && this.currentLock()) throw new LockedError(this.currentLock()!.info);
    if (!pendingRaw) {
      let freed = false;
      this.ctx.storage.transactionSync(() => {
        const now = this.openTx(id);
        const refusedNow = this.unsavedRefusal(id);
        if (refusedNow) throw refusedNow;
        // An apply that started but wrote no state may still have changed resources.
        if (now.apply_started_at !== null) {
          throw new HttpError(
            409,
            `the apply of transaction ${id} started but wrote no state, so resources it changed may not be recorded; check what exists, then discard it with ${txCommand("abort", id, "--discard-state")}`,
            { applied: "apply" },
          );
        }
        now.status = "committed";
        now.committed_at = Date.now();
        now.attention = null;
        this.log(now, "info", "committed with no state written");
        freed = this.unreserve(id).length > 0;
        this.sql.exec("DELETE FROM tx_plan WHERE tx_id = ?", id);
        this.putTx(now);
        Object.assign(t, now);
      });
      this.resolved(t, ref);
      if (freed) this.released();
      return t;
    }
    const pending = parseState(pendingRaw);
    const m = this.meta();
    const headRev = this.head();
    const head = await this.readRevisionState(headRev);
    // A transaction that began on an empty state takes the lineage of a state written since, and merges into it by instance.
    const adopt = head !== null && head.lineage !== pending.lineage && t.base_revision === 0;
    if (head && head.lineage !== pending.lineage && !adopt) {
      throw new ConflictError(`lineage ${pending.lineage} does not match the state's lineage ${head.lineage}`);
    }
    const moved = headRev !== t.base_revision;
    const base = moved ? await this.readRevisionState(t.base_revision) : head;
    const committed = moved ? this.committedSince(t.base_revision) : new Map<string, string>();
    const reserved = this.reservedByOthers(id);
    const intent = t.intent ? new Set(JSON.parse(t.intent) as string[]) : null;
    const take: string[] = [];
    // Unplanned changes that are kept; another transaction must not reserve them before the commit is written.
    const drift: string[] = [];
    const conflicts: Conflict[] = [];
    // Unplanned changes that are not kept, for one warning each: kept for what another commit wrote, or for what
    // another transaction reserved.
    const keptCommitted: string[] = [];
    const keptReserved: string[] = [];
    for (const ch of diff(base, pending)) {
      const addr = keyAddress(ch.key);
      const other = committed.get(addr);
      const holder = reserved.get(addr);
      const planned = !intent || intent.has(addr);
      if (planned && other) conflicts.push({ address: addr, tx_id: other, reason: "committed" });
      // Only a transaction without an intent can change an instance that another one reserved.
      else if (planned && holder) conflicts.push({ address: addr, tx_id: holder, reason: "open" });
      else if (planned) take.push(ch.key);
      else if (other) keptCommitted.push(`${ch.key} (transaction ${other})`);
      else if (holder) keptReserved.push(`${ch.key} (transaction ${holder})`);
      else {
        take.push(ch.key);
        drift.push(addr);
      }
    }
    if (conflicts.length) {
      conflicts.sort((a, b) => (a.address < b.address ? -1 : 1));
      throw new ConflictError("resources in this transaction were changed by other commits", this.labelled(conflicts));
    }
    const left = keptCommitted.length + keptReserved.length;
    if (keptCommitted.length) {
      this.log(t, "warn", `${listSome(keptCommitted)} changed outside the plan (refresh drift) and were also changed by other commits; keeping the committed versions`);
    }
    if (keptReserved.length) {
      this.log(t, "warn", `${listSome(keptReserved)} changed outside the plan (refresh drift) but are reserved by open transactions; keeping the current versions for them`);
    }
    let text = pendingRaw;
    if (moved || left) {
      const merged = applyInstances(head, pending, take);
      merged.version = SUPPORTED_VERSION;
      merged.lineage = head?.lineage ?? pending.lineage;
      merged.terraform_version = pending.terraform_version;
      merged.outputs = mergeOutputs(base, pending, head);
      for (const k of Object.keys(merged)) if (!["version", "terraform_version", "serial", "lineage", "outputs", "resources"].includes(k)) delete merged[k];
      for (const [k, v] of Object.entries(pending)) if (!(k in merged)) merged[k] = v;
      merged.serial = Math.max(pending.serial, head?.serial ?? 0) + 1;
      // A resource's provider configuration and for_each mode are shared by its instances, so taking one instance may
      // change others: refuse when that would change one this transaction did not take.
      const after = instances(merged);
      const mine = new Set(take);
      const shared: Conflict[] = [];
      for (const [k, e] of instances(head)) {
        const next = after.get(k);
        if (mine.has(k) || !next || entryFingerprint(next) === entryFingerprint(e)) continue;
        const addr = keyAddress(k);
        const other = committed.get(addr);
        shared.push({ address: addr, tx_id: other ?? reserved.get(addr) ?? "", reason: other || !reserved.has(addr) ? "committed" : "open" });
      }
      if (shared.length) {
        shared.sort((a, b) => (a.address < b.address ? -1 : 1));
        throw new ConflictError(
          "this transaction changes the provider or for_each mode of resources whose other instances it does not hold; plan them together, or after the other transactions finish",
          this.labelled(shared),
        );
      }
      text = encodeState(merged);
      if (adopt) this.log(t, "info", `the state was created after this transaction began; took its lineage ${head!.lineage}`);
      if (moved) this.log(t, "info", `merged with ${new Set(committed.values()).size} transactions committed since revision ${t.base_revision}`);
    }
    // A merge can make a state larger than any write the server takes, and the next apply could not write it back.
    const max = maxStateBytes(this.env);
    const size = utf8Bytes(text);
    if (size > max) {
      throw new HttpError(
        413,
        `committing transaction ${id} would make the state ${size} bytes, larger than the ${max} bytes the server takes; the transaction stays open: raise TOFUGRAPH_MAX_STATE_BYTES and commit it, or discard it with ${txCommand("abort", id, "--discard-state")}`,
        { applied: "state" },
      );
    }
    const prepared = await this.prepare(text);
    const graph = await this.prepareGraph(prepared.state);
    // Something else may have run during the awaits above.
    if (this.head() !== headRev) throw new HttpError(503, "the state changed during the commit; try again");
    t.actor = actor || t.actor;
    t.attention = null;
    this.log(t, "info", `committed as revision ${(m?.revision ?? 0) + 1}`);
    let freed = false;
    this.ctx.storage.transactionSync(() => {
      const l = this.currentLock();
      if (l) throw new LockedError(l.info);
      if (this.openTx(id).intent !== t.intent) throw new HttpError(503, "the transaction changed during the commit; try again");
      // The server may have refused a state the apply wrote, or kept one it could not save, during the awaits above.
      const refusedNow = this.unsavedRefusal(id);
      if (refusedNow) throw refusedNow;
      const now = this.reservedByOthers(id);
      if (drift.some((a) => now.has(a))) throw new HttpError(503, "another transaction reserved an instance this one changed outside its plan; try again");
      this.writeRevision(ref, prepared, graph, t);
      this.sql.exec("DELETE FROM tx_state WHERE tx_id = ?", id);
      freed = this.unreserve(id).length > 0;
      this.sql.exec("DELETE FROM tx_plan WHERE tx_id = ?", id);
    });
    this.afterWrite();
    const done = this.getTx(id);
    this.resolved(done, ref);
    if (freed) this.released();
    return done;
  }

  private async readPendingTxState(id: string): Promise<string | null> {
    const rows = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM tx_state WHERE tx_id = ? ORDER BY i", id).toArray();
    if (!rows.length) return null;
    const z = concat(await Promise.all(rows.map((r) => this.sealer.open(new Uint8Array(r.data)))));
    return new TextDecoder().decode(await gunzip(z));
  }

  /**
   * Aborts a transaction and releases its reservations. A transaction that
   * holds state an apply wrote, or whose apply started, may stand for
   * resources that now exist, so it is aborted only when discard is set,
   * by an applier or an admin; the state it held stays readable for
   * DISCARDED_STATE_DAYS. c is null for the object's own expiry.
   */
  private abortTx(id: string, reason: string, c: Caller | null, discard = false, ref: StateRef | null = null, audit: string | null = null): TxRow {
    let t!: TxRow;
    let freed = false;
    this.ctx.storage.transactionSync(() => {
      t = this.openTx(id);
      if (c) this.mayUse(t, c, true);
      const applied = this.appliedPart(t);
      if (applied && !discard) {
        const what = applied === "state" ? "holds state written by an apply" : "was being applied";
        throw new HttpError(409, `transaction ${id} ${what}, so the resources it changed may exist; commit it with ${txCommand("commit", id)}, or discard it with ${txCommand("abort", id, "--discard-state")}`, {
          applied,
        });
      }
      if (applied && c && !allows(c.role, "apply")) throw new HttpError(403, "only an applier or an admin can discard what an apply left in a transaction");
      t.status = "aborted";
      t.aborted_at = Date.now();
      t.attention = null;
      this.log(t, applied ? "warn" : "info", reason);
      if (applied) this.log(t, "warn", `what the apply left was discarded; the state stays readable for ${DISCARDED_STATE_DAYS} days with ${txCommand("state", id)}`);
      freed = this.unreserve(id).length > 0;
      this.sql.exec("DELETE FROM tx_plan WHERE tx_id = ?", id);
      this.putTx(t);
      if (audit !== null && c && ref) this.outbox(ref, c, "tx.abort", audit);
    });
    if (ref) this.resolved(t, ref);
    if (freed) this.released();
    return t;
  }

  /**
   * Tells the tenant that a transaction an apply started was committed or
   * discarded, so that the pull request that lists it is updated.
   */
  private resolved(t: TxRow, ref: StateRef): void {
    if (t.apply_started_at !== null) this.tell(t.id, ref);
  }

  /** Tells the tenant about a resolved transaction, or with RELEASED, that reservations were released. */
  private tell(id: string, ref: StateRef): void {
    // Kept until the tenant has it, so that a failed call is made again from the alarm. No two rows are the same, so
    // that a call that ends does not take off one that was added while it was made.
    this.sql.exec(
      "INSERT INTO tx_notify (tx_id, ref, tries, next_at) VALUES (?, ?, 0, ?) ON CONFLICT (tx_id) DO UPDATE SET ref = excluded.ref, tries = 0, next_at = excluded.next_at",
      id, JSON.stringify({ tenant: ref.tenant, state: ref.state, workspace: ref.workspace, n: randomId() }), Date.now(),
    );
    this.ctx.waitUntil(this.notify(id));
  }

  /** Makes a call to the tenant that tell recorded. A failure is tried again after 1, 2, 4 and up to 60 minutes, for about a day. */
  private async notify(id: string): Promise<void> {
    const row = this.sql.exec<{ ref: string; tries: number }>("SELECT ref, tries FROM tx_notify WHERE tx_id = ?", id).toArray()[0];
    if (!row) return;
    const ref = JSON.parse(row.ref) as StateRef;
    try {
      const tenant = this.env.TENANT.getByName(ref.tenant);
      if (id === RELEASED) await tenant.reservationsReleased(ref.state, ref.workspace);
      else await tenant.txResolved(ref.state, ref.workspace, id);
      this.sql.exec("DELETE FROM tx_notify WHERE tx_id = ? AND ref = ?", id, row.ref);
    } catch (e) {
      console.error("telling the tenant about transaction", id, e);
      const tries = row.tries + 1;
      if (tries >= NOTIFY_TRIES) this.sql.exec("DELETE FROM tx_notify WHERE tx_id = ? AND ref = ?", id, row.ref);
      else this.sql.exec("UPDATE tx_notify SET tries = ?, next_at = ? WHERE tx_id = ? AND ref = ?", tries, Date.now() + Math.min(60, 2 ** (tries - 1)) * 60_000, id, row.ref);
      this.ensureAlarm();
    }
  }

  /**
   * Freezes the plan and the intent of a transaction once its plan run has
   * reported. expect, when given, must be the SHA-256 of the saved plan.
   */
  private async freezeTx(id: string, expect: unknown, expectIntent: unknown): Promise<TxRow> {
    const hex = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
    if (!hex(expect)) throw new HttpError(400, "plan_sha256 must be 64 lowercase hexadecimal digits");
    if (!hex(expectIntent)) throw new HttpError(400, "intent_sha256 must be 64 lowercase hexadecimal digits");
    const intentSha = async (t: TxRow) => (t.intent === null ? null : sha256Hex(new TextEncoder().encode(t.intent)));
    const first = this.openTx(id);
    const before = await intentSha(first);
    let t!: TxRow;
    this.ctx.storage.transactionSync(() => {
      t = this.openTx(id);
      if (!t.plan_sha256 || !this.sql.exec("SELECT 1 FROM tx_plan WHERE tx_id = ? LIMIT 1", id).toArray().length) {
        throw new HttpError(409, `transaction ${id} has no saved plan`);
      }
      if (expect !== t.plan_sha256) throw new HttpError(409, `the saved plan of transaction ${id} is not the plan the run made`);
      // The intent hash was taken before the await above; the row must still hold that intent.
      if (t.intent === null || t.intent !== first.intent || before !== expectIntent) throw new HttpError(409, `the reserved changes of transaction ${id} are not the ones the run planned`);
      if (this.hasTxState(id)) throw new HttpError(409, `transaction ${id} holds state written before its apply, so its plan cannot be frozen; plan again`);
      if (t.frozen) return;
      t.frozen = 1;
      this.log(t, "info", `plan frozen for its apply (sha256 ${t.plan_sha256})`);
      this.putTx(t);
    });
    return t;
  }

  /** The transactions that last changed the instances transaction t plans to change, newest first. */
  private lastChangedBy(t: TxRow): LastChange[] {
    return this.sql
      .exec<{ tx_id: string; address: string; count: number }>(
        `SELECT last_tx AS tx_id, MIN(address) AS address, COUNT(DISTINCT address) AS count FROM instances
           WHERE address IN (SELECT value FROM json_each(?)) AND last_tx != 'delete' GROUP BY last_tx ORDER BY MAX(last_rev) DESC LIMIT 100`,
        t.intent ?? "[]",
      )
      .toArray();
  }

  /**
   * Called before an apply starts. Checks that the transaction can still be
   * committed: the state was not deleted and no planned instance was
   * changed by a commit since the base. Then marks the apply as started:
   * the plan is frozen, the expiry moves out, and the transaction is no
   * longer aborted unless someone discards it.
   */
  private startApply(id: string, c: Caller, recoveryKey: Uint8Array, planSha: unknown = undefined): TxRow {
    let t!: TxRow;
    this.ctx.storage.transactionSync(() => {
      t = this.openTx(id);
      this.mayUse(t, c, false);
      // An apply runs once: a second one could change resources again and overwrite the first one's state.
      if (t.apply_started_at !== null) {
        throw new HttpError(409, `an apply of transaction ${id} already started; commit it with ${txCommand("commit", id)}, or discard it with ${txCommand("abort", id, "--discard-state")}`, {
          applied: this.appliedPart(t),
        });
      }
      this.notFenced(t, c);
      this.sameGeneration(t, "nothing was applied");
      this.sameLineage(t);
      if (this.hasTxState(id)) throw new HttpError(409, `transaction ${id} holds state written before its apply; nothing was applied, plan again`);
      // The plan applied must be the one the intent was made from: a plan of another transaction, for example of
      // another state with a plan file that names no backend address, would be applied here otherwise.
      if (t.intent_plan && planSha !== t.intent_plan) {
        throw new HttpError(
          409,
          `the plan to apply (sha256 ${typeof planSha === "string" ? planSha : "not given"}) is not the plan transaction ${id} was planned with (sha256 ${t.intent_plan}); nothing was applied`,
        );
      }
      if (t.intent) {
        const committed = this.committedSince(t.base_revision);
        const conflicts: Conflict[] = (JSON.parse(t.intent) as string[])
          .filter((a) => committed.has(a))
          .map((a) => ({ address: a, tx_id: committed.get(a)!, reason: "committed" }));
        if (conflicts.length) throw new ConflictError("resources in this plan were changed after it was made; plan again", this.labelled(conflicts));
      }
      t.apply_started_at = Date.now();
      t.apply_started_by = c.principal;
      this.log(t, "info", `apply started by ${c.actor}`);
      t.frozen = 1;
      this.extendExpiry(t);
      this.putTx(t);
      this.sql.exec("UPDATE transactions SET recovery_key = ? WHERE id = ?", recoveryKey, id);
    });
    return t;
  }

  /**
   * Ends transaction id, which expired. One without state from before applies were marked is ended only once the
   * tenant says that no run of the older server is applying it; when one is, it is kept for a person.
   */
  private async expireDue(id: string): Promise<void> {
    const t = this.getTx(id);
    if (t.legacy_wait && t.apply_started_by === null) {
      let run: string | null;
      try {
        run = await this.legacyApplyRun(id);
      } catch (e) {
        console.error("asking the tenant about transaction", id, e);
        await this.serialize(async () => {
          const u = this.getTx(id);
          if (u.status === "open" && u.expires_at !== null) this.sql.exec("UPDATE transactions SET expires_at = ? WHERE id = ?", Date.now() + LEGACY_RETRY, id);
        });
        return;
      }
      await this.serialize(async () => {
        this.ctx.storage.transactionSync(() => {
          const u = this.getTx(id);
          if (u.status !== "open") return;
          if (run && u.apply_started_by === null) this.adoptLegacy(u, run);
          this.sql.exec("UPDATE transactions SET legacy_wait = NULL WHERE id = ?", id);
        });
        this.expireTx(id);
      });
      return;
    }
    await this.serialize(async () => this.expireTx(id));
  }

  /**
   * Settles whether a run of the older server may be applying transaction id, one without state from before applies
   * were marked, before anyone commits, aborts or applies it: one that may is taken as applying it, so that its
   * transaction is neither committed without state nor ended under it. Nothing is changed while the tenant cannot say.
   */
  private async settleLegacy(id: string, c: Caller): Promise<void> {
    const t = this.sql.exec<TxRow>("SELECT * FROM transactions WHERE id = ?", id).toArray()[0];
    if (!t || t.status !== "open" || !t.legacy_wait || t.apply_started_by !== null) return;
    // The run's own token takes it as applying it when it uses it (see mayUse).
    if (c.legacyRun && c.boundTx === id) return;
    let run: string | null;
    try {
      run = await this.legacyApplyRun(id);
    } catch (e) {
      console.error("asking the tenant about transaction", id, e);
      throw new HttpError(503, `could not ask whether a run from before the server was upgraded is applying transaction ${id}; nothing was changed, try again`);
    }
    await this.serialize(async () => {
      this.ctx.storage.transactionSync(() => {
        const u = this.getTx(id);
        if (u.status !== "open" || !u.legacy_wait) return;
        if (run && u.apply_started_by === null) this.adoptLegacy(u, run);
        this.sql.exec("UPDATE transactions SET legacy_wait = NULL WHERE id = ?", id);
      });
    });
  }

  /** Asks the tenant which apply run of the older server, run:ID, may be applying transaction id, if any. */
  private async legacyApplyRun(id: string): Promise<string | null> {
    const m = this.meta();
    const name = this.ctx.id.name ?? (m ? `${m.tenant}/${m.state}/${m.workspace}` : null);
    if (!name) throw new Error("this state object does not know its name");
    const [tenant, state, workspace] = name.split("/") as [string, string, string];
    return this.env.TENANT.getByName(tenant).legacyApplyRun(state, workspace, id);
  }

  /** Ends an expired transaction. One that an apply may have changed is kept and marked for a person instead. */
  private expireTx(id: string): void {
    const t = this.getTx(id);
    if (t.status !== "open" || t.expires_at === null || t.expires_at > Date.now()) return;
    const applied = this.appliedPart(t);
    if (!applied) {
      this.abortTx(id, "expired", null);
      return;
    }
    this.ctx.storage.transactionSync(() => {
      const what = applied === "state" ? "holds state written by an apply" : "was being applied";
      t.expires_at = null;
      t.attention = `expired while it ${what}; commit it or discard it`;
      this.log(t, "warn", `expired while it ${what}; it is kept open, with its reservations, until someone commits or discards it`);
      this.putTx(t);
    });
  }

  /** HTTP backend requests made on behalf of a transaction (password KEY#TXID). */
  private async txBackend(req: Request, op: string, txId: string, c: Caller): Promise<Response> {
    this.mayUse(this.getTx(txId), c, op === "put");
    switch (op) {
      case "lock":
      case "unlock":
        await req.arrayBuffer();
        return new Response(null, { status: 200 });
      case "getlock":
        return error(404, "state is not locked");
      case "get": {
        const data = await this.readTxState(txId, c);
        if (!data) return error(404, "no such state");
        return new Response(req.method === "HEAD" ? null : data, { headers: { "content-type": "application/json" } });
      }
      case "put": {
        // Numbered as it arrives, before its body is read, so that a state sent earlier never replaces one sent later:
        // also one that the run asked about below writes while this write waits for the answer.
        const ticket = this.ticket(txId);
        // Writing state starts the apply for an applier: a run from before the upgrade that may be applying it is asked
        // about first, so that the write does not take that run's apply.
        await this.settleLegacy(txId, c);
        this.beginWrite(txId, c, ticket);
        // OpenTofu and Terraform keep a refused state in errored.tfstate; the transaction must not pass for holding it.
        // The refusal is recorded as soon as it is known, before the rest of the body is read and dropped.
        const text = await this.readBody(req, (why) => this.refusedWrite(txId, c, why, ticket));
        await this.serialize(() => this.writeTxState(txId, text, c, ticket));
        return new Response(null, { status: 200 });
      }
    }
    return error(405, "method not allowed in a transaction");
  }

  // ---- REST API --------------------------------------------------------

  /** Runs a REST API operation; id is the second path segment (a revision or transaction id) where the route has one. */
  private async api(req: Request, url: URL, ref: StateRef, c: Caller, op: StateOp, id: string): Promise<Response> {
    const q = url.searchParams;
    switch (op) {
      case "meta": {
        const meta = this.meta();
        if (!meta) return error(404, "no such state");
        return json(this.metaView(meta));
      }
      case "revisions":
        return json(this.listRevisions(q, hidesSecrets(c)));
      case "revision": {
        const n = intParam(id, "revision")!;
        const data = await this.readRevision(n);
        return data ? new Response(data, { headers: { "content-type": "application/json" } }) : error(404, "no such revision");
      }
      case "outputs":
        return json(await this.listOutputs(q.get("show_sensitive") === "true", hidesSecrets(c)));
      case "resources":
        return json(await this.search(ref, q, hidesSecrets(c)));
      case "summary":
        // A state last written before the catalog held summaries fills it in now, tracked like a write, so that a
        // failed send is tried again.
        this.sql.exec("INSERT INTO catalog_sync (id, seq, sent) VALUES (1, 1, 0) ON CONFLICT (id) DO UPDATE SET seq = seq + 1");
        this.updateCatalog();
        this.ensureAlarm();
        return json(this.summary());
      case "diff":
        return json(await this.diffRevisions(q));
      case "blast-radius":
        return json(this.blastRadius(q.get("address") ?? ""));
      case "lock": {
        const l = this.currentLock();
        return l ? json({ id: l.lock_id, info: JSON.parse(l.info), actor: l.actor, created_at: iso(l.created_at) }) : error(404, "state is not locked");
      }
      case "retention.get":
        return json({ policy: this.meta()?.retention ?? null });
      case "retention.set": {
        const body = await jsonBody(req);
        return json(await this.serialize(async () => this.setRetention(body, c, ref)));
      }
      case "prune": {
        const body = await jsonBody(req, {});
        return json(await this.serialize(() => this.pruneNow(body, { ref, c })));
      }
      case "tx.list":
        return json(this.listTransactions(q, hidesSecrets(c)));
      case "tx.begin": {
        const body = (await req.json().catch(() => ({}))) as { label?: unknown; owner?: unknown } | null;
        return json(txView(this.beginTx(c, body?.label ?? null, body?.owner ?? null)), 201);
      }
      case "tx.get": {
        const t = this.getTx(id);
        // A run that stopped reporting may read only the apply it started, as it may use only that one: the same check.
        if (c.recoveryOnly) this.mayUse(t, c, false);
        // What an apply may have left in it, so that callers can tell whether it is safe to abort.
        return json({ ...(hidesSecrets(c) ? txQueryView(t) : txView(t)), applied: t.status === "open" ? this.appliedPart(t) : null });
      }
      case "tx.plan.get": {
        const file = this.readTxPlan(id, c);
        return file ? new Response(file.body, { headers: fileHeaders("application/octet-stream", file.sha256) }) : error(404, "this transaction has no saved plan");
      }
      case "tx.plan.put":
        return json(txView(await this.writeTxPlan(id, req, c)));
      case "tx.intent": {
        const body = (await req.json()) as { addresses?: string[]; plan_sha256?: unknown };
        return json(txView(await this.serialize(async () => this.setIntent(id, body.addresses ?? [], c, body.plan_sha256))));
      }
      case "tx.commit":
        await this.settleLegacy(id, c);
        return json(txView(await this.serialize(() => this.commitTx(ref, id, c))));
      case "tx.abort": {
        await this.settleLegacy(id, c);
        const body = (await req.json().catch(() => ({}))) as { reason?: unknown; discard_state?: unknown } | null;
        const why = typeof body?.reason === "string" ? body.reason.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 500) : "";
        const reason = `aborted by ${c.actor}${why ? `: ${why}` : ""}`;
        return await this.serialize(async () => {
          const before = this.getTx(id);
          const applied = before.status === "open" ? this.appliedPart(before) : null;
          // Aborting one's own transaction is routine; aborting another key's, or discarding what an apply left, is audited.
          const routine = !applied && !!before.owner && before.owner === c.principal;
          const audit = routine ? null : `${id}${applied ? " (discarded what an apply left)" : ""}${why ? `: ${why}` : ""}`;
          return json(txView(this.abortTx(id, reason, c, body?.discard_state === true, ref, audit)));
        });
      }
      case "tx.freeze": {
        const body = (await req.json().catch(() => ({}))) as { plan_sha256?: unknown; intent_sha256?: unknown } | null;
        const t = await this.serialize(() => this.freezeTx(id, body?.plan_sha256, body?.intent_sha256));
        return json({ ...txView(t), last_changed_by: this.lastChangedBy(t) });
      }
      case "tx.blockers":
        return json({ blockers: await this.serialize(async () => this.blockers(id, ref)) });
      case "tx.applying": {
        // A key for the copy of the state that a runner keeps encrypted when the server takes no copy of it; given only
        // to whoever starts the apply, and to those who may read the transaction's state.
        const body = (await req.json().catch(() => ({}))) as { plan_sha256?: unknown } | null;
        await this.settleLegacy(id, c);
        const key = crypto.getRandomValues(new Uint8Array(32));
        const sealed = await this.sealer.seal(key);
        const t = await this.serialize(async () => this.startApply(id, c, sealed, body?.plan_sha256));
        return json({ ...txView(t), recovery_key: base64(key) });
      }
      case "tx.recovery_key": {
        this.mayUse(this.getTx(id), c, false);
        const row = this.sql.exec<{ k: ArrayBuffer | null }>("SELECT recovery_key AS k FROM transactions WHERE id = ?", id).toArray()[0];
        if (!row?.k) return error(404, "this transaction has no recovery key: its apply was not started, or was started by an older server");
        return json({ recovery_key: base64(await this.sealer.open(new Uint8Array(row.k))) });
      }
      case "tx.fence": {
        const body = (await req.json().catch(() => ({}))) as { principal?: unknown; legacy?: unknown } | null;
        return json(await this.serialize(async () => this.fenceTx(id, body?.principal, body?.legacy === true)));
      }
      case "tx.state": {
        const data = await this.readTxState(id, c);
        return data ? new Response(data, { headers: { "content-type": "application/json" } }) : error(404, "no state");
      }
      case "tx.unsaved.get": {
        const file = this.readTxUnsaved(id, c);
        return file
          ? new Response(file.body, { headers: fileHeaders("application/json", file.sha256) })
          : error(404, "this transaction has no state that an apply could not save");
      }
      case "tx.unsaved.put":
        return json(txView(await this.writeTxUnsaved(id, req, c)));
    }
  }

  private metaView(m: Meta) {
    return {
      tenant: m.tenant,
      state: m.state,
      workspace: m.workspace,
      revision: m.revision,
      serial: m.serial,
      lineage: m.lineage,
      terraform_version: m.terraform_version,
      resources: m.resources,
      instances: m.instances,
      deleted: m.deleted,
      created_at: iso(m.created_at),
      updated_at: iso(m.updated_at),
      locked: !!this.currentLock(),
      retention: m.retention,
    };
  }

  /** Revisions, newest first. With hide, without the hash of each state file, which confirms a guess of a secret in it. */
  private listRevisions(q: URLSearchParams, hide: boolean) {
    const limit = Math.min(intParam(q.get("limit"), "limit", 100)!, 1000);
    const before = intParam(q.get("before"), "before");
    const rows = this.sql
      .exec<{ number: number; serial: number; lineage: string; size: number; sha256: string; tx_id: string; actor: string; created_at: number }>(
        `SELECT number, serial, lineage, size, sha256, tx_id, actor, created_at FROM revisions ${before ? "WHERE number < ?" : ""} ORDER BY number DESC LIMIT ?`,
        ...(before ? [before, limit] : [limit]),
      )
      .toArray();
    return {
      revisions: rows.map(({ sha256, ...r }) => ({ ...r, ...(hide ? {} : { sha256 }), created_at: iso(r.created_at) })),
    };
  }

  /** The root outputs. With hide, all are masked when an old version wrote the state, as its attributes are. */
  private async listOutputs(reveal: boolean, hide: boolean) {
    const all = hide && !recordsProviderSecrets(this.meta()?.terraform_version ?? "");
    const rows = this.sql.exec<{ name: string; value: ArrayBuffer; sensitive: number }>("SELECT name, value, sensitive FROM outputs ORDER BY name").toArray();
    const outputs = [];
    for (const r of rows) {
      const o = JSON.parse(await this.sealer.openText(new Uint8Array(r.value))) as { value: unknown; type?: unknown };
      outputs.push({ name: r.name, sensitive: !!r.sensitive, type: o.type ?? null, value: all || (r.sensitive && !reveal) ? MASKED : o.value });
    }
    return { outputs };
  }

  /**
   * Lists instances, narrowed by SQL and then filtered by a CEL expression, which sees what the caller is shown. With
   * hide, every value that may be a secret is masked, whatever the state records.
   */
  async search(ref: StateRef, q: URLSearchParams, hide: boolean): Promise<{ resources: SearchItem[]; next?: string }> {
    const where: string[] = ["deleted = 0"];
    const args: (string | number)[] = [];
    for (const f of ["type", "module", "provider", "mode"] as const) {
      const v = q.get(f);
      if (v !== null) {
        where.push(`${f} = ?`);
        args.push(v);
      }
    }
    // Matched here, not with SQL GLOB: SQLite's GLOB refuses patterns over 50 bytes on Cloudflare, and reads
    // "[...]" as a character class, while addresses such as aws_instance.web[0] hold brackets that must match themselves.
    const addr = q.get("address");
    let addrGlob: Glob | undefined;
    if (addr) {
      const msg = globError(addr);
      if (msg) throw new HttpError(400, `address: ${msg}`);
      addrGlob = new Glob(addr, false);
    }
    const after = q.get("after");
    if (after) {
      where.push("key > ?");
      args.push(after);
    }
    const limit = Math.min(intParam(q.get("limit"), "limit", 100)!, 1000);
    const filter = compileFilter(q.get("where") ?? "");
    const reveal = q.get("show_sensitive") === "true";
    const version = this.meta()?.terraform_version ?? "";
    const out: SearchItem[] = [];
    const cursor = this.sql.exec<InstanceSqlRow>(`SELECT * FROM instances WHERE ${where.join(" AND ")} ORDER BY key`, ...args);
    let last: string | undefined;
    for (const r of cursor) {
      if (addrGlob && !addrGlob.test(r.address)) continue;
      const item = await this.item(ref, r, hide ? { version } : reveal);
      last = r.key;
      if (filter && !filter(item)) continue;
      out.push(item);
      if (out.length >= limit) break;
    }
    const more = out.length >= limit && last !== undefined;
    return more ? { resources: out, next: last } : { resources: out };
  }

  private async item(ref: StateRef, r: InstanceSqlRow, show: boolean | { version: string }): Promise<SearchItem> {
    let attrs = r.attrs ? (JSON.parse(await this.sealer.openText(new Uint8Array(r.attrs))) as unknown) : {};
    attrs = plain(attrs as Json);
    const sensitive = JSON.parse(r.sensitive ?? "[]") as unknown;
    if (typeof show === "object") attrs = await maskSecrets(attrs, sensitive, r, show.version);
    else if (!show) attrs = maskSensitive(attrs, sensitive);
    return {
      tenant: ref.tenant,
      state: ref.state,
      workspace: ref.workspace,
      key: r.key,
      address: r.address,
      resource: r.resource,
      module: r.module,
      mode: r.mode,
      type: r.type,
      name: r.name,
      provider: r.provider,
      index: r.idx === null ? null : JSON.parse(r.idx),
      deposed: r.deposed ?? "",
      status: r.status ?? "",
      attrs,
      dependencies: JSON.parse(r.deps) as string[],
    };
  }

  private summary() {
    const by = (col: string) =>
      Object.fromEntries(
        this.sql
          .exec<{ k: string; n: number }>(`SELECT ${col} AS k, COUNT(*) AS n FROM instances WHERE deleted = 0 AND mode = 'managed' GROUP BY ${col} ORDER BY n DESC, k`)
          .toArray()
          .map((r) => [r.k, r.n]),
      );
    const total = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM instances WHERE deleted = 0 AND mode = 'managed'").one().n;
    return { instances: total, by_type: by("type"), by_module: by("module"), by_provider: by("provider") };
  }

  private async diffRevisions(q: URLSearchParams) {
    const head = this.head();
    const to = intParam(q.get("to"), "to", head)!;
    const from = intParam(q.get("from"), "from", Math.max(to - 1, 0))!;
    const read = async (n: number) => {
      if (!n) return null;
      const data = await this.readRevision(n);
      if (!data) throw new HttpError(404, n > head ? `revision ${n} does not exist` : `revision ${n} was pruned`, { revision: n });
      return parseState(new TextDecoder().decode(data));
    };
    const a = await read(from);
    const b = await read(to);
    return { from, to, changes: diff(a, b) };
  }

  /** Every resource that depends on address, directly or through others, with its distance. */
  private blastRadius(address: string) {
    if (!address) throw new HttpError(400, "address is required");
    const res = address.replace(/\[[^\]]*\]$/, "");
    const rows = this.sql
      .exec<{ address: string; distance: number }>(
        `WITH RECURSIVE dep(address, distance) AS (
           SELECT src, 1 FROM edges WHERE dst = ?
           UNION SELECT e.src, d.distance + 1 FROM edges e JOIN dep d ON e.dst = d.address WHERE d.distance < 100)
         SELECT address, MIN(distance) AS distance FROM dep WHERE address != ? GROUP BY address ORDER BY distance, address`,
        res, res,
      )
      .toArray();
    return { address: res, dependents: rows };
  }

  private listTransactions(q: URLSearchParams, hide: boolean) {
    const limit = Math.min(intParam(q.get("limit"), "limit", 50)!, 500);
    const status = q.get("status");
    const rows = this.sql
      .exec<TxRow>(`SELECT * FROM transactions ${status ? "WHERE status = ?" : ""} ORDER BY created_at DESC LIMIT ?`, ...(status ? [status, limit] : [limit]))
      .toArray();
    return { transactions: rows.map(hide ? txQueryView : txView) };
  }

  /**
   * Sets or, with null, removes the state's override of the tenant policy. Fields left out or null follow the
   * tenant, and the override may not lower the tenant's keep_days.
   */
  private async setRetention(body: unknown, c: Caller, ref: StateRef): Promise<{ policy: RetentionPolicy | null }> {
    if (!this.meta()) throw new HttpError(404, "no such state");
    let p: RetentionPolicy | null = null;
    if (body !== null) {
      const r = parsePolicy(body);
      if ("error" in r) throw new HttpError(400, r.error);
      p = r.policy;
      const tenant = await this.tenantPolicy();
      const msg = floorError(tenant, p, !c.scoped);
      if (msg) throw new HttpError(400, msg);
    }
    // Read again: the tenant call above may have let another request in.
    const m = this.meta();
    if (!m) throw new HttpError(404, "no such state");
    this.ctx.storage.transactionSync(() => {
      this.putMeta({ ...m, retention: p });
      this.outbox(ref, c, "state.retention", JSON.stringify(p));
    });
    return { policy: p };
  }

  private async tenantPolicy(): Promise<RetentionPolicy> {
    const m = this.meta();
    return m ? await this.env.TENANT.getByName(m.tenant).retention() : {};
  }

  /**
   * The policy this state's revisions are pruned by: the tenant's, with the state's override and then extra over
   * it. The daily prune and a prune someone asks for both use it.
   */
  private statePolicy(tenant: RetentionPolicy, extra: RetentionPolicy = {}): RetentionPolicy {
    return effectivePolicy(tenant, { ...(this.meta()?.retention ?? {}), ...extra });
  }

  /**
   * Prunes now. The fields given replace those of the state's policy for this run only; the tenant's keep_days
   * stays a floor, and a max_days given may not be less than the keep_days that applies.
   */
  private async pruneNow(body: unknown, by: { ref: StateRef; c: Caller }): Promise<{ policy?: RetentionPolicy; deleted: number[] }> {
    const r = parsePolicy(body ?? {});
    if ("error" in r) throw new HttpError(400, r.error);
    const tenant = await this.tenantPolicy();
    // A key limited to some states is not told the tenant's policy, neither in a refusal nor in the policy that applied.
    const show = !by.c.scoped;
    const msg = floorError(tenant, r.policy, show);
    if (msg) throw new HttpError(400, msg);
    const policy = this.statePolicy(tenant, r.policy);
    if (r.policy.max_days != null && policy.max_days !== r.policy.max_days) {
      throw new HttpError(400, show ? `max_days must not be less than keep_days (${policy.keep_days})` : "max_days must not be less than the keep_days that applies");
    }
    const done = await this.prune(policy, by);
    return show ? { policy, ...done } : done;
  }

  // ---- audit outbox ----------------------------------------------------

  /**
   * Puts an action in the audit outbox, in the same transaction as the
   * change it records, so that the change is not kept without its record.
   * The outbox is sent to the tenant's audit log after the request, and by
   * the alarm until the tenant has it. The orchestrator's own calls are not
   * recorded here: its pull requests record them.
   */
  private outbox(ref: StateRef, c: Caller | null, action: string, detail: string): void {
    if (c?.principal === ORCHESTRATOR) return;
    this.sql.exec(
      "INSERT INTO audit_outbox (id, tenant, target, time, actor, action, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
      randomId(16), ref.tenant, `${ref.state}/${ref.workspace}`, Date.now(), c?.actor ?? "retention", action, detail.slice(0, 1000),
    );
    this.auditPending = true;
    // The alarm is set with the record, not after the attempt to send it, so that a restart while it is being sent
    // cannot leave it behind. Once it is sent, the alarm finds nothing to send.
    const at = Date.now() + this.nextAlarmDelay();
    if (this.auditAlarm === null || this.auditAlarm < Date.now() || this.auditAlarm > at) {
      this.auditAlarm = at;
      this.ctx.storage.setAlarm(at).catch((e: unknown) => console.error("setting the alarm", e));
    }
  }

  /** Sends the audit outbox to the tenant, one sending at a time. After a failure the alarm tries again. */
  private sendAudit(): Promise<void> {
    this.auditSending ??= this.sendAuditOnce().finally(() => {
      this.auditSending = null;
    });
    return this.auditSending;
  }

  private async sendAuditOnce(): Promise<void> {
    this.auditPending = false;
    try {
      for (;;) {
        const rows = this.sql
          .exec<{ id: string; tenant: string; target: string; time: number; actor: string; action: string; detail: string }>("SELECT * FROM audit_outbox ORDER BY rowid LIMIT 50")
          .toArray();
        if (!rows.length) return;
        // A state object belongs to one tenant.
        await this.env.TENANT.getByName(rows[0]!.tenant).recordAudits(
          rows.map((r) => ({ ref: `${r.tenant}/${r.target}/${r.id}`, time: r.time, actor: r.actor, action: r.action, target: r.target, detail: r.detail })),
        );
        this.sql.exec("DELETE FROM audit_outbox WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map((r) => r.id)));
      }
    } catch (e) {
      console.error("sending audit events", e);
      this.ensureAlarm();
    }
  }

  // ---- retention and expiry --------------------------------------------

  private ensureAlarm(): void {
    this.ctx.waitUntil(
      (async () => {
        const cur = await this.ctx.storage.getAlarm();
        const next = Date.now() + this.nextAlarmDelay();
        if (cur === null || cur > next) await this.ctx.storage.setAlarm(next);
      })(),
    );
  }

  private nextAlarmDelay(): number {
    const e = this.sql.exec<{ t: number | null }>(
      "SELECT MIN(t) AS t FROM (SELECT MIN(expires_at) AS t FROM transactions WHERE status = 'open' UNION ALL SELECT MIN(next_at) AS t FROM tx_notify)",
    ).one().t;
    // Audit events and catalog updates that could not be sent are tried again soon.
    const sync = this.catalogSync();
    const daily = this.sql.exec("SELECT 1 FROM audit_outbox LIMIT 1").toArray().length || (sync.failed && sync.sent < sync.seq) ? AUDIT_RETRY : DAY;
    return e ? Math.max(Math.min(e - Date.now(), daily), 1000) : daily;
  }

  override async alarm(): Promise<void> {
    this.auditAlarm = null;
    await this.sendAudit();
    const sync = this.catalogSync();
    if (sync.sent < sync.seq) await this.updateCatalog(true);
    const now = Date.now();
    for (const t of this.sql.exec<{ id: string }>("SELECT id FROM transactions WHERE status = 'open' AND expires_at <= ?", now).toArray()) {
      await this.expireDue(t.id);
    }
    for (const n of this.sql.exec<{ tx_id: string }>("SELECT tx_id FROM tx_notify WHERE next_at <= ?", now).toArray()) await this.notify(n.tx_id);
    const m = this.meta();
    let pruned = false;
    if (m) {
      try {
        // Both policies are read in the same turn of the queue, so that a change that moves protection from the
        // state's override to the tenant's floor is seen whole or not at all.
        await this.serialize(async () => this.prune(this.statePolicy(await this.tenantPolicy())));
        pruned = true;
      } catch (e) {
        console.error("retention", e);
      }
    }
    // Pruning cleans up transactions too; without it, for example for a state that was never written,
    // since a discarded first apply leaves state behind, they are cleaned up here.
    if (!pruned) await this.serialize(async () => this.cleanTransactions());
    await this.sendAudit();
    await this.ctx.storage.setAlarm(Date.now() + this.nextAlarmDelay());
  }

  /**
   * Every stored revision with when it stopped being current: at the delete of the state it was the newest revision
   * of, else when the next revision was written. Of a state that is deleted, all of them had by the delete, which
   * updated_at tells. The value of a live state's head means nothing. A next revision that was pruned before its
   * predecessor, which an open transaction kept, only makes the predecessor look younger than it is.
   */
  private replacedRevisions(): RevisionInfo[] {
    const revs = this.sql.exec<{ number: number; created_at: number }>("SELECT number, created_at FROM revisions ORDER BY number").toArray();
    const deletes = new Map(
      this.sql
        .exec<{ base_revision: number; committed_at: number }>("SELECT base_revision, committed_at FROM transactions WHERE kind = 'delete'")
        .toArray()
        .map((d) => [d.base_revision, d.committed_at]),
    );
    const last = this.meta()?.updated_at ?? Date.now();
    return revs.map((r, i) => ({ number: r.number, replaced_at: deletes.get(r.number) ?? revs[i + 1]?.created_at ?? last }));
  }

  /**
   * Deletes revisions the policy no longer keeps. by is who asked; without
   * it, the daily alarm, which is recorded only when it deleted something.
   */
  async prune(policy: RetentionPolicy, by?: { ref: StateRef; c: Caller }): Promise<{ deleted: number[] }> {
    const head = this.head();
    const open = this.sql.exec<{ base_revision: number }>("SELECT base_revision FROM transactions WHERE status = 'open'").toArray();
    const protectedRevs = new Set(open.map((o) => o.base_revision));
    const m = this.meta();
    const lastRev = m?.revision ?? 0;
    const del = revisionsToDelete(this.replacedRevisions(), policy, head, protectedRevs, Date.now());
    this.ctx.storage.transactionSync(() => {
      for (const n of del) {
        this.sql.exec("DELETE FROM revision_chunks WHERE number = ?", n);
        this.sql.exec("DELETE FROM revisions WHERE number = ?", n);
      }
      // Tombstones are only needed while an open transaction is based on an older revision.
      const minBase = open.length ? Math.min(...open.map((o) => o.base_revision)) : lastRev;
      this.sql.exec("DELETE FROM instances WHERE deleted = 1 AND last_rev <= ?", minBase);
      const ref = by?.ref ?? (m ? { tenant: m.tenant, state: m.state, workspace: m.workspace } : null);
      if (ref && (by || del.length)) this.outbox(ref, by?.c ?? null, "state.prune", `${JSON.stringify(policy)}; deleted ${del.length} revisions`);
    });
    this.cleanTransactions();
    return { deleted: del };
  }

  /**
   * Deletes the state that discarded transactions held once it is
   * DISCARDED_STATE_DAYS old, and finished transactions 400 days after they
   * ended. A transaction whose state is still kept is not deleted, nor is a
   * delete's record while the revision it ended is kept, whose age it tells.
   */
  private cleanTransactions(): void {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "DELETE FROM tx_state WHERE tx_id IN (SELECT id FROM transactions WHERE status = 'aborted' AND aborted_at < ?)",
        now - DISCARDED_STATE_DAYS * DAY,
      );
      this.sql.exec(
        "DELETE FROM tx_unsaved WHERE tx_id IN (SELECT id FROM transactions WHERE status = 'aborted' AND aborted_at < ?)",
        now - DISCARDED_STATE_DAYS * DAY,
      );
      // Uploads that never finished: none of their chunks arrived for a day.
      this.sql.exec("DELETE FROM plan_uploads WHERE upload IN (SELECT upload FROM plan_uploads GROUP BY upload HAVING MAX(created_at) < ?)", now - DAY);
      this.sql.exec(
        `DELETE FROM transactions WHERE status != 'open' AND COALESCE(committed_at, aborted_at, created_at) < ?
           AND NOT EXISTS (SELECT 1 FROM tx_state WHERE tx_state.tx_id = transactions.id)
           AND NOT EXISTS (SELECT 1 FROM tx_unsaved WHERE tx_unsaved.tx_id = transactions.id)
           AND NOT (kind = 'delete' AND EXISTS (SELECT 1 FROM revisions WHERE revisions.number = transactions.base_revision))`,
        now - HISTORY_DAYS * DAY,
      );
      // Rows of transactions that are gone.
      this.sql.exec("DELETE FROM tx_state WHERE tx_id NOT IN (SELECT id FROM transactions)");
      this.sql.exec("DELETE FROM tx_unsaved WHERE tx_id NOT IN (SELECT id FROM transactions)");
      this.sql.exec("DELETE FROM tx_plan WHERE tx_id NOT IN (SELECT id FROM transactions WHERE status = 'open')");
    });
  }
}

// ---- helpers -------------------------------------------------------------

/** The length of s in UTF-8, as SQLite stores it. */
function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** The first of items, up to about 4 KB of them, and how many more there are. */
function listSome(items: string[]): string {
  const shown: string[] = [];
  let size = 0;
  for (const i of items) {
    if (shown.length && size + i.length > 4096) break;
    shown.push(i.length > 512 ? i.slice(0, 509) + "..." : i);
    size += i.length + 2;
  }
  const more = items.length - shown.length;
  return `${items.length} ${items.length === 1 ? "instance" : "instances"}: ${shown.join(", ")}${more ? `, and ${more} more` : ""}`;
}

/** A request's JSON body, or empty if there is none; 400 if it is not JSON. */
async function jsonBody(req: Request, empty?: unknown): Promise<unknown> {
  const text = await req.text();
  if (empty !== undefined && text.trim() === "") return empty;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body must be JSON");
  }
}

interface InstanceRow {
  key: string;
  entry: { resource: State["resources"][number]; instance: State["resources"][number]["instances"][number] };
  fp: string;
  attrs: Uint8Array | null;
}

interface GraphRows {
  rows: Map<string, InstanceRow>;
  outputs: Map<string, { value: Uint8Array; sensitive: boolean; fp: string }>;
}

interface InstanceSqlRow {
  key: string;
  address: string;
  resource: string;
  module: string;
  mode: string;
  type: string;
  name: string;
  provider: string;
  idx: string | null;
  deposed: string | null;
  status: string | null;
  attrs: ArrayBuffer | null;
  sensitive: string | null;
  deps: string;
  [k: string]: SqlStorageValue;
}

/** Changed rows always have sealed attributes; this marks a bug instead of storing bad data. */
function missingAttrs(): never {
  throw new Error("attributes were not sealed for a changed instance");
}

class LockedError extends HttpError {
  constructor(info: string) {
    super(423, "the state is locked");
    this.info = info;
  }
  info: string;
}


function lockResponse(status: number, info: string): Response {
  return new Response(info, { status, headers: { "content-type": "application/json" } });
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** The headers of a stored file's download: its type, and the sha256 of the whole file when it is known. */
function fileHeaders(type: string, sha256: string | null): Record<string, string> {
  return sha256 ? { "content-type": type, "x-tofugraph-sha256": sha256 } : { "content-type": type };
}

/**
 * Whether the caller must never be shown a secret, or anything that gives one away: its key may only query. Every
 * operation that needs only the query permission asks this before it returns values or hashes.
 */
function hidesSecrets(c: Caller): boolean {
  return !allows(c.role, "read");
}

/**
 * A transaction for a caller that may only query: without the hashes of its plan file and of a state it kept, which hold
 * secrets, so that a hash would confirm a guess of one. The log is left out because it names the same hashes.
 */
function txQueryView(t: TxRow) {
  const { log: _log, plan_sha256: _plan, unsaved_sha256: _unsaved, ...view } = txView(t);
  return view;
}

function txView(t: TxRow) {
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    base_revision: t.base_revision,
    revision: t.revision,
    changes: JSON.parse(t.changes) as Change[],
    intent: t.intent ? (JSON.parse(t.intent) as string[]) : null,
    actor: t.actor,
    created_at: iso(t.created_at),
    committed_at: iso(t.committed_at),
    aborted_at: iso(t.aborted_at),
    expires_at: iso(t.expires_at),
    log: JSON.parse(t.log) as TxLog[],
    label: t.label ?? null,
    owner: t.owner ?? null,
    frozen: !!t.frozen,
    plan_sha256: t.plan_sha256 ?? null,
    apply_started_at: iso(t.apply_started_at ?? null),
    apply_started_by: t.apply_started_by ?? null,
    attention: t.attention ?? null,
    unsaved_sha256: t.unsaved_sha256 ?? null,
  };
}

export { LockedError };
