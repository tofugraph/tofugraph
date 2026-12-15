// TenantDO: one Durable Object per tenant. It holds the tenant's API keys
// and roles, its settings, the catalog of its states, its audit log, and
// the runs of its pull request orchestration.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { randomId, randomSecret, sha256Hex } from "../lib/crypto";
import type { RetentionPolicy } from "../lib/retention";
import { validatePolicy } from "../lib/retention";
import { isRole, type Principal, type Role } from "../lib/roles";
import type { ActionsClaims } from "../lib/github";
import { HttpError } from "../lib/http";
import type { CentralConfig } from "../lib/orch/config";
import { ORCH_SCHEMA, Orchestrator, runView, type ClaimedRun, type Event, type RunReport } from "./orchestrator";

export interface StateSummary {
  state: string;
  workspace: string;
  revision: number;
  serial: number;
  resources: number;
  instances: number;
  deleted: boolean;
  terraform_version: string;
  updated_at: number;
}

export interface KeyInfo {
  id: string;
  name: string;
  tenant: string;
  role: Role;
  states: string[] | null;
  created_at: string;
  created_by: string;
}

export interface AuditEvent {
  time: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS info (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, created_at INTEGER NOT NULL, retention TEXT);
CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
  states TEXT, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS catalog (state TEXT NOT NULL, workspace TEXT NOT NULL, revision INTEGER NOT NULL, serial INTEGER NOT NULL,
  resources INTEGER NOT NULL, instances INTEGER NOT NULL, deleted INTEGER NOT NULL, terraform_version TEXT NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY (state, workspace));
CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL);
`;

/** Tenant keys look like tgk_<tenant>_<43 characters>. */
export function tenantKeySecret(tenant: string): string {
  return `tgk_${tenant}_${randomSecret()}`;
}

export class TenantDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private orch: Orchestrator;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      for (const s of (SCHEMA + ORCH_SCHEMA).split(";").map((x) => x.trim()).filter(Boolean)) this.sql.exec(s);
    });
    this.orch = new Orchestrator(this.sql, ctx, env, () => this.info()?.name ?? "", (a, b, c, d) => this.audit(a, b, c, d));
  }

  private info(): { name: string; created_at: number; retention: string | null } | null {
    return this.sql.exec<{ name: string; created_at: number; retention: string | null }>("SELECT name, created_at, retention FROM info WHERE id = 1").toArray()[0] ?? null;
  }

  /** Creates the tenant record. Called by the RootDO when a tenant is created. */
  async init(name: string, actor: string): Promise<void> {
    if (this.info()) return;
    this.sql.exec("INSERT INTO info (id, name, created_at) VALUES (1, ?, ?)", name, Date.now());
    this.audit(actor, "tenant.create", name, "");
  }

  async exists(): Promise<boolean> {
    return this.info() !== null;
  }

  // ---- keys ------------------------------------------------------------

  async authenticate(hash: string): Promise<Principal | null> {
    const t = this.info();
    if (!t) return null;
    const k = this.sql.exec<{ id: string; name: string; role: string; states: string | null }>("SELECT id, name, role, states FROM keys WHERE hash = ?", hash).toArray()[0];
    if (!k || !isRole(k.role)) return null;
    const p: Principal = { id: k.id, name: k.name, tenant: t.name, role: k.role };
    if (k.states) p.states = JSON.parse(k.states) as string[];
    return p;
  }

  async createKey(name: string, role: string, states: string[] | null, actor: string): Promise<{ key: KeyInfo; secret: string } | { error: string }> {
    const t = this.info();
    if (!t) return { error: "no such tenant" };
    if (!name || name.length > 128) return { error: "name must be 1 to 128 characters" };
    if (!isRole(role)) return { error: "role must be viewer, planner, applier or admin" };
    if (states !== null && (!Array.isArray(states) || states.some((s) => typeof s !== "string" || s === ""))) {
      return { error: "states must be a list of state name globs" };
    }
    const secret = tenantKeySecret(t.name);
    const id = randomId(9);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO keys (id, name, hash, role, states, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, name, await sha256Hex(secret), role, states ? JSON.stringify(states) : null, now, actor,
    );
    this.audit(actor, "key.create", id, `${name} (${role})`);
    return { key: { id, name, tenant: t.name, role, states, created_at: new Date(now).toISOString(), created_by: actor }, secret };
  }

  async listKeys(): Promise<KeyInfo[]> {
    const t = this.info();
    if (!t) return [];
    return this.sql
      .exec<{ id: string; name: string; role: string; states: string | null; created_at: number; created_by: string }>(
        "SELECT id, name, role, states, created_at, created_by FROM keys ORDER BY created_at",
      )
      .toArray()
      .map((k) => ({
        id: k.id,
        name: k.name,
        tenant: t.name,
        role: k.role as Role,
        states: k.states ? (JSON.parse(k.states) as string[]) : null,
        created_at: new Date(k.created_at).toISOString(),
        created_by: k.created_by,
      }));
  }

  async deleteKey(id: string, actor: string): Promise<boolean> {
    const n = this.sql.exec("DELETE FROM keys WHERE id = ?", id).rowsWritten;
    if (n) this.audit(actor, "key.delete", id, "");
    return n > 0;
  }

  // ---- settings --------------------------------------------------------

  async retention(): Promise<RetentionPolicy> {
    const r = this.info()?.retention;
    return r ? (JSON.parse(r) as RetentionPolicy) : {};
  }

  async setRetention(p: RetentionPolicy, actor: string): Promise<{ policy: RetentionPolicy } | { error: string }> {
    const msg = validatePolicy(p);
    if (msg) return { error: msg };
    const clean: RetentionPolicy = {};
    for (const k of ["keep_days", "keep_versions", "max_days"] as const) if (p[k]) clean[k] = p[k];
    this.sql.exec("UPDATE info SET retention = ? WHERE id = 1", JSON.stringify(clean));
    this.audit(actor, "tenant.retention", "", JSON.stringify(clean));
    return { policy: clean };
  }

  // ---- catalog ---------------------------------------------------------

  async stateChanged(s: StateSummary): Promise<void> {
    this.sql.exec(
      `INSERT INTO catalog (state, workspace, revision, serial, resources, instances, deleted, terraform_version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (state, workspace) DO UPDATE SET revision = excluded.revision, serial = excluded.serial, resources = excluded.resources,
         instances = excluded.instances, deleted = excluded.deleted, terraform_version = excluded.terraform_version, updated_at = excluded.updated_at`,
      s.state, s.workspace, s.revision, s.serial, s.resources, s.instances, s.deleted ? 1 : 0, s.terraform_version, s.updated_at,
    );
  }

  async listStates(includeDeleted = false): Promise<(Omit<StateSummary, "updated_at"> & { updated_at: string })[]> {
    return this.sql
      .exec<{ state: string; workspace: string; revision: number; serial: number; resources: number; instances: number; deleted: number; terraform_version: string; updated_at: number }>(
        `SELECT * FROM catalog ${includeDeleted ? "" : "WHERE deleted = 0"} ORDER BY state, workspace`,
      )
      .toArray()
      .map((r) => ({ ...r, deleted: !!r.deleted, updated_at: new Date(r.updated_at).toISOString() }));
  }

  // ---- audit -----------------------------------------------------------

  async recordAudit(actor: string, action: string, target: string, detail: string): Promise<void> {
    this.audit(actor, action, target, detail);
  }

  private audit(actor: string, action: string, target: string, detail: string): void {
    this.sql.exec("INSERT INTO audit (time, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)", Date.now(), actor, action, target, detail);
  }

  async listAudit(limit: number, before?: number): Promise<{ events: (AuditEvent & { seq: number })[] }> {
    const rows = this.sql
      .exec<{ seq: number; time: number; actor: string; action: string; target: string; detail: string }>(
        `SELECT * FROM audit ${before ? "WHERE seq < ?" : ""} ORDER BY seq DESC LIMIT ?`,
        ...(before ? [before, limit] : [limit]),
      )
      .toArray();
    return { events: rows.map((r) => ({ ...r, time: new Date(r.time).toISOString() })) };
  }

  // ---- pull request orchestration --------------------------------------

  async orchestrationConfig(): Promise<CentralConfig> {
    return this.orch.central();
  }

  async setOrchestrationConfig(v: unknown, actor: string): Promise<CentralConfig | { error: string }> {
    try {
      return this.orch.setCentral(v, actor);
    } catch (e) {
      if (e instanceof HttpError) return { error: e.message };
      throw e;
    }
  }

  async githubEvent(delivery: string, e: Event): Promise<void> {
    if (!this.info()) return;
    await this.orch.event(delivery, e);
  }

  /** RPC results cannot carry HttpError, so failures come back as { status, error }. */
  private async wrap<T>(fn: () => Promise<T>): Promise<T | { status: number; error: string }> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, error: e.message };
      throw e;
    }
  }

  async claimRun(id: string, claims: ActionsClaims, logUrl: string | null): Promise<ClaimedRun | { status: number; error: string }> {
    return this.wrap(() => this.orch.claim(id, claims, logUrl));
  }

  async authenticateRunner(hash: string): Promise<Principal | null> {
    return this.orch.authenticateRunner(hash);
  }

  async runHeartbeat(id: string): Promise<{ status: string } | { status: number; error: string }> {
    return this.wrap(() => this.orch.heartbeat(id));
  }

  async runReport(id: string, r: RunReport): Promise<{ status: string } | { status: number; error: string }> {
    return this.wrap(() => this.orch.report(id, r));
  }

  async listRuns(q: { repo?: string | null; number?: number; limit: number }) {
    return this.orch.listRuns(q).map(runView);
  }

  async getRun(id: string) {
    const r = this.orch.getRun(id);
    return r ? runView(r) : null;
  }

  override async alarm(): Promise<void> {
    await this.orch.alarm();
  }
}
