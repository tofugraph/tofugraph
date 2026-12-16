// TenantDO: one Durable Object per tenant. It holds the tenant's API keys
// and roles, its settings, the catalog of its states, its audit log, and
// the runs of its pull request orchestration.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { randomId, randomSecret, sha256Hex } from "../lib/crypto";
import type { RetentionPolicy } from "../lib/retention";
import { parsePolicy } from "../lib/retention";
import { isRole, type Principal, type Role } from "../lib/roles";
import type { ActionsClaims } from "../lib/github";
import { HttpError } from "../lib/http";
import type { CentralConfig } from "../lib/orch/config";
import { claimTimeoutOf, migrateOrchestration, ORCH_SCHEMA, Orchestrator, runView, type AgentInfo, type ClaimedRun, type Event, type RunReport } from "./orchestrator";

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
  /** "agent" for the keys of self-hosted agents, which can only claim pull request runs. */
  role: Role | "agent";
  states: string[] | null;
  repos?: string[];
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

/** Columns added after the tables were first created. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["keys", "repos", "TEXT"],
  // The id a state object gave an event it sends from its outbox, so that a retry does not record it twice.
  ["audit", "ref", "TEXT"],
];

/** Agent keys list at most this many repository globs, in at most this many bytes, so the agent fits in its WebSocket's 16 KiB attachment. */
const MAX_AGENT_REPOS = 50;
const MAX_AGENT_REPOS_BYTES = 8192;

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
    this.orch = new Orchestrator(this.sql, ctx, env, () => this.info()?.name ?? "", (a, b, c, d) => this.audit(a, b, c, d));
    ctx.blockConcurrencyWhile(async () => {
      for (const s of (SCHEMA + ORCH_SCHEMA).split(";").map((x) => x.trim()).filter(Boolean)) this.sql.exec(s);
      for (const [table, column, type] of ADDED_COLUMNS) {
        if (!this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column)) {
          this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
      }
      // Applies that were running when the server learned to fence them are listed until they are confirmed.
      const migrated = migrateOrchestration(this.sql, claimTimeoutOf(env));
      if (migrated.has("runs.protocol")) this.orch.adoptLegacyRuns();
      this.orch.adoptPendingCloses();
      if (migrated.has("runs.due")) await this.orch.armDue();
      this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS audit_by_ref ON audit (ref)");
    });
    // Agents ping to keep their connection open; the answer needs no wake-up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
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

  /** Resolves an agent key. Agent keys never authenticate anything else. */
  async authenticateAgent(hash: string): Promise<AgentInfo | null> {
    const k = this.sql.exec<{ id: string; name: string; role: string; repos: string | null }>("SELECT id, name, role, repos FROM keys WHERE hash = ?", hash).toArray()[0];
    if (!k || k.role !== "agent" || !this.info()) return null;
    return { id: k.id, name: k.name, repos: JSON.parse(k.repos ?? "[]") as string[] };
  }

  /**
   * Creates an API key with a role, or with role "agent" a key for a
   * self-hosted agent that may claim the runs of the repositories matching repos.
   */
  async createKey(
    name: string,
    role: string,
    states: string[] | null,
    actor: string,
    repos: string[] | null = null,
  ): Promise<{ key: KeyInfo; secret: string } | { error: string }> {
    const t = this.info();
    if (!t) return { error: "no such tenant" };
    if (!name || name.length > 128) return { error: "name must be 1 to 128 characters" };
    const agent = role === "agent";
    if (!agent && !isRole(role)) return { error: "role must be viewer, planner, applier, admin or agent" };
    const globs = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s !== "" && s.length <= 200);
    if (states !== null && (agent || !globs(states))) return { error: agent ? "agent keys take repos, not states" : "states must be a list of state name globs" };
    if (repos !== null && (!agent || !globs(repos) || repos.length > MAX_AGENT_REPOS || new TextEncoder().encode(JSON.stringify(repos)).length > MAX_AGENT_REPOS_BYTES)) {
      return { error: agent ? `repos must be a list of 1 to ${MAX_AGENT_REPOS} OWNER/REPO globs, ${MAX_AGENT_REPOS_BYTES} bytes in all` : "only agent keys take repos" };
    }
    if (agent) repos ??= ["*"];
    const secret = tenantKeySecret(t.name);
    const id = randomId(9);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO keys (id, name, hash, role, states, repos, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, name, await sha256Hex(secret), role, states ? JSON.stringify(states) : null, repos ? JSON.stringify(repos) : null, now, actor,
    );
    this.audit(actor, "key.create", id, `${name} (${role}${repos ? ` ${repos.join(",")}` : ""})`);
    const key: KeyInfo = { id, name, tenant: t.name, role: role as KeyInfo["role"], states, created_at: new Date(now).toISOString(), created_by: actor };
    if (repos) key.repos = repos;
    return { key, secret };
  }

  async listKeys(): Promise<KeyInfo[]> {
    const t = this.info();
    if (!t) return [];
    return this.sql
      .exec<{ id: string; name: string; role: string; states: string | null; repos: string | null; created_at: number; created_by: string }>(
        "SELECT id, name, role, states, repos, created_at, created_by FROM keys ORDER BY created_at",
      )
      .toArray()
      .map((k) => {
        const key: KeyInfo = {
          id: k.id,
          name: k.name,
          tenant: t.name,
          role: k.role as KeyInfo["role"],
          states: k.states ? (JSON.parse(k.states) as string[]) : null,
          created_at: new Date(k.created_at).toISOString(),
          created_by: k.created_by,
        };
        if (k.repos) key.repos = JSON.parse(k.repos) as string[];
        return key;
      });
  }

  async deleteKey(id: string, actor: string): Promise<boolean> {
    const n = this.sql.exec("DELETE FROM keys WHERE id = ?", id).rowsWritten;
    if (n) {
      this.audit(actor, "key.delete", id, "");
      // A deleted agent key loses its connections at once.
      for (const ws of this.ctx.getWebSockets()) {
        if ((ws.deserializeAttachment() as AgentInfo | null)?.id === id) ws.close(4001, "the agent key was deleted");
      }
      this.sql.exec("DELETE FROM agents WHERE id = ?", id);
    }
    return n > 0;
  }

  // ---- settings --------------------------------------------------------

  async retention(): Promise<RetentionPolicy> {
    const r = this.info()?.retention;
    return r ? (JSON.parse(r) as RetentionPolicy) : {};
  }

  /** Replaces the tenant's policy; fields left out or null are not set. */
  async setRetention(body: unknown, actor: string): Promise<{ policy: RetentionPolicy } | { error: string }> {
    const r = parsePolicy(body ?? {});
    if ("error" in r) return r;
    const clean = r.policy;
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

  /**
   * Records the events of an outbox: a state object's, or the root
   * object's. Each has the ref its sender gave it; one that was recorded
   * before is skipped, so the sender can send again whatever it is not sure
   * arrived.
   */
  async recordAudits(events: { ref: string; time: number; actor: string; action: string; target: string; detail: string }[]): Promise<void> {
    for (const e of events) {
      this.sql.exec("INSERT OR IGNORE INTO audit (time, actor, action, target, detail, ref) VALUES (?, ?, ?, ?, ?, ?)", e.time, e.actor, e.action, e.target, e.detail, e.ref);
    }
  }

  private audit(actor: string, action: string, target: string, detail: string): void {
    this.sql.exec("INSERT INTO audit (time, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)", Date.now(), actor, action, target, detail);
  }

  async listAudit(limit: number, before?: number): Promise<{ events: (AuditEvent & { seq: number })[] }> {
    const rows = this.sql
      .exec<{ seq: number; time: number; actor: string; action: string; target: string; detail: string }>(
        `SELECT seq, time, actor, action, target, detail FROM audit ${before ? "WHERE seq < ?" : ""} ORDER BY seq DESC LIMIT ?`,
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

  async claimRun(id: string, claims: ActionsClaims, logUrl: string | null, protocol: number | null): Promise<ClaimedRun | { status: number; error: string }> {
    return this.wrap(() => this.orch.claim(id, claims, logUrl, protocol));
  }

  async claimRunForAgent(id: string, agent: AgentInfo, protocol: number | null): Promise<ClaimedRun | { status: number; error: string }> {
    return this.wrap(() => this.orch.claimForAgent(id, agent, protocol));
  }

  async queuedForAgent(agent: AgentInfo) {
    return this.orch.queuedFor(agent);
  }

  async listAgents() {
    return this.orch.listAgents();
  }

  /**
   * Accepts an agent's WebSocket. The Worker has checked the agent key and
   * passes the agent in x-tg-agent. The socket hibernates between messages.
   */
  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected a WebSocket", { status: 426 });
    const agent = JSON.parse(req.headers.get("x-tg-agent") ?? "null") as AgentInfo | null;
    if (!agent) return new Response("no agent", { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [`agent:${agent.id}`]);
    server.serializeAttachment({ ...agent, connected_at: Date.now() });
    // Whatever is already waiting goes out at once.
    server.send(JSON.stringify({ type: "runs", runs: this.orch.queuedFor(agent) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    // Agents only listen; "ping" is answered without waking the object.
    if (msg !== "ping") ws.close(4000, "agents do not send messages");
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, "closed");
    } catch {
      // Already closed.
    }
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

  /** Called by a state when a transaction that started applying commits or is discarded. */
  async txResolved(state: string, workspace: string, txId: string): Promise<void> {
    await this.orch.txResolved(state, workspace, txId);
  }

  /** The apply run from before runners asked first that may be applying transaction txId, as run:ID, or null. */
  async legacyApplyRun(state: string, workspace: string, txId: string): Promise<string | null> {
    return this.orch.legacyApplyRun(state, workspace, txId);
  }

  async listRuns(q: { repo?: string | null; number?: number; limit: number; states?: string[] | null }) {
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
