// TenantDO: one Durable Object per tenant. It holds the tenant's API keys
// and roles, its settings, the catalog of its states, its audit log, and
// the runs of its pull request orchestration.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { randomId, randomSecret, sha256Hex } from "../lib/crypto";
import type { RetentionPolicy } from "../lib/retention";
import { parsePolicy } from "../lib/retention";
import { globError, globMatch } from "../lib/glob";
import { isRole, type Principal, type Role } from "../lib/roles";
import type { ActionsClaims } from "../lib/github";
import { HttpError } from "../lib/http";
import type { CentralConfig } from "../lib/orch/config";
import { PasskeyError } from "../lib/webauthn";
import { moveConfirmations, PASSKEY_COLUMNS, PASSKEY_SCHEMA, Passkeys, type Account, type InvitationInfo, type PasskeyInfo } from "./passkeys";
import { Access, ACCESS_SCHEMA, type AccessAnswer } from "./access";
import { claimTimeoutOf, migrateOrchestration, ORCH_SCHEMA, Orchestrator, type AgentInfo, type ClaimedRun, type ConfirmPage, type Event, type RunReport } from "./orchestrator";

/** The managed instances of a state, counted by type, module and provider. */
export interface InstanceSummary {
  instances: number;
  by_type: Record<string, number>;
  by_module: Record<string, number>;
  by_provider: Record<string, number>;
}

/** The summed summaries of a tenant's states, and the states that are not in them. */
export interface SummaryTotals extends InstanceSummary {
  by_state: Record<string, number>;
  /** States whose summary the catalog does not hold, to be asked directly. */
  missing: { state: string; workspace: string }[];
  /** States that are not counted at all, up to MAX_UNCOUNTED; uncounted_more counts the others. */
  uncounted: { state: string; workspace: string }[];
  uncounted_more: number;
  /** Set when the totals cover only the states up to this one, given as STATE/WORKSPACE: ask again after it. */
  next: string | null;
}

/** At most this many states that were not counted are named. */
export const MAX_UNCOUNTED = 100;

/** Roughly how large the names in one answer of summarize may grow before the rest is left for another one. */
export const SUMMARY_PAGE_BYTES = 2 * 1024 * 1024;

/** Adds one state's summary to totals. Returns roughly how many bytes of new names it added. */
export function addSummary(total: InstanceSummary & { by_state: Record<string, number> }, s: { state: string; workspace: string }, sum: InstanceSummary): number {
  total.instances += sum.instances;
  const name = `${s.state}/${s.workspace}`;
  total.by_state[name] = sum.instances;
  let added = name.length + 16;
  for (const k of ["by_type", "by_module", "by_provider"] as const) {
    for (const [n, c] of Object.entries(sum[k])) {
      if (total[k][n] === undefined) added += n.length + 16;
      total[k][n] = (total[k][n] ?? 0) + c;
    }
  }
  return added;
}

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
  summary?: InstanceSummary;
  /** The state object's update counter; absent from state objects of earlier versions. */
  seq?: number;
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
  ["catalog", "summary", "TEXT"],
  // A counter the state object raises with each write and delete, so that updates that arrive out of order are told apart.
  ["catalog", "seq", "INTEGER"],
  // The id a state object gave an event it sends from its outbox, so that a retry does not record it twice.
  ["audit", "ref", "TEXT"],
  ...PASSKEY_COLUMNS,
];

const NO_PAGE = { status: 404, error: "no such page" };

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
  private passkeys: Passkeys;
  private access: Access;

  /**
   * True while the object has no tables. Keys name their tenant, so anyone can
   * make the Worker call the object of a tenant that does not exist; checking
   * such a key must not create the object's storage.
   */
  private fresh: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.fresh = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'info'").toArray().length === 0;
    const name = () => this.info()?.name ?? "";
    this.passkeys = new Passkeys(this.sql, name, {
      audit: (a, b, c, d) => this.audit(a, b, c, d),
      storedConfig: () => this.orch.storedSettings(),
      setConfig: (c, actor) => void this.orch.setCentral(c, actor),
      peopleNeeded: () => this.orch.peopleNeeded(),
      voided: (repo, number) => this.orch.confirmationVoided(repo, number),
    });
    this.orch = new Orchestrator(this.sql, ctx, env, name, (a, b, c, d) => this.audit(a, b, c, d), this.passkeys);
    this.access = new Access(this.sql, this.passkeys, this.orch, env, name, () => this.keyInfos(), (a, b, c, d) => this.audit(a, b, c, d));
    if (!this.fresh) {
      ctx.blockConcurrencyWhile(async () => {
        this.migrate();
        // Run output stored before the deployment had an encryption key is sealed now.
        await this.orch.sealTextOutputs();
      });
    }
    // Agents ping to keep their connection open; the answer needs no wake-up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private migrate(): void {
    for (const s of (SCHEMA + ORCH_SCHEMA + PASSKEY_SCHEMA + ACCESS_SCHEMA).split(";").map((x) => x.trim()).filter(Boolean)) this.sql.exec(s);
    for (const [table, column, type] of ADDED_COLUMNS) {
      if (!this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column)) {
        this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
    moveConfirmations(this.sql);
    // Applies that were running when the server learned to fence them are listed until they are confirmed.
    const migrated = migrateOrchestration(this.sql, claimTimeoutOf(this.env));
    if (migrated.has("runs.protocol")) this.orch.adoptLegacyRuns();
    this.orch.adoptPendingCloses();
    // The alarm hands over the runs a repair made due.
    if (migrated.has("runs.due")) void this.orch.armDue();
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS audit_by_ref ON audit (ref)");
  }

  /** Creates the tables of an object that has none. Every method that may write calls it first. */
  private ready(): void {
    if (!this.fresh) return;
    this.migrate();
    this.fresh = false;
  }

  private info(): { name: string; created_at: number; retention: string | null } | null {
    if (this.fresh) return null;
    return this.sql.exec<{ name: string; created_at: number; retention: string | null }>("SELECT name, created_at, retention FROM info WHERE id = 1").toArray()[0] ?? null;
  }

  /** Creates the tenant record. Called by the RootDO when a tenant is created. */
  async init(name: string, actor: string): Promise<void> {
    this.ready();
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
    if (this.fresh) return null;
    const k = this.sql.exec<{ id: string; name: string; role: string; repos: string | null }>("SELECT id, name, role, repos FROM keys WHERE hash = ?", hash).toArray()[0];
    if (!k || k.role !== "agent" || !this.info()) return null;
    return { id: k.id, name: k.name, repos: JSON.parse(k.repos ?? "[]") as string[] };
  }

  /**
   * Creates an API key with a role, or with role "agent" a key for a
   * self-hosted agent that may claim the runs of the repositories matching repos.
   * Whoever holds an agent key decides what its plans contain and print, so while
   * applies need a passkey confirmation, only the root key makes one.
   */
  async createKey(
    name: string,
    role: string,
    states: string[] | null,
    actor: string,
    repos: string[] | null = null,
    root = false,
  ): Promise<{ key: KeyInfo; secret: string } | { error: string; status?: number }> {
    this.ready();
    const t = this.info();
    if (!t) return { error: "no such tenant" };
    if (!name || name.length > 128) return { error: "name must be 1 to 128 characters" };
    const agent = role === "agent";
    if (!agent && !isRole(role)) return { error: "role must be querier, viewer, planner, applier, admin or agent" };
    const globs = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 100 && v.every((s) => typeof s === "string" && s !== "" && s.length <= 200 && globError(s) === null);
    if (states !== null && (agent || !globs(states))) return { error: agent ? "agent keys take repos, not states" : "states must be a list of state name globs" };
    if (repos !== null && (!agent || !globs(repos) || repos.length > MAX_AGENT_REPOS || new TextEncoder().encode(JSON.stringify(repos)).length > MAX_AGENT_REPOS_BYTES)) {
      return { error: agent ? `repos must be a list of 1 to ${MAX_AGENT_REPOS} OWNER/REPO globs, ${MAX_AGENT_REPOS_BYTES} bytes in all` : "only agent keys take repos" };
    }
    if (agent) repos ??= ["*"];
    const secret = tenantKeySecret(t.name);
    const hash = await sha256Hex(secret);
    // Nothing is awaited between this check and the insert: the settings can change while the key is hashed.
    if (agent && !root && this.orch.requiresConfirmation()) {
      return { status: 403, error: "this tenant requires passkey confirmations, so creating an agent key needs the root key: whoever holds one decides what a plan contains and what its confirmation page shows" };
    }
    const id = randomId(9);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO keys (id, name, hash, role, states, repos, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, name, hash, role, states ? JSON.stringify(states) : null, repos ? JSON.stringify(repos) : null, now, actor,
    );
    this.audit(actor, "key.create", id, `${name} (${role}${repos ? ` ${repos.join(",")}` : ""})`);
    const key: KeyInfo = { id, name, tenant: t.name, role: role as KeyInfo["role"], states, created_at: new Date(now).toISOString(), created_by: actor };
    if (repos) key.repos = repos;
    return { key, secret };
  }

  async listKeys(): Promise<KeyInfo[]> {
    this.ready();
    return this.keyInfos();
  }

  private keyInfos(): KeyInfo[] {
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
    this.ready();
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
    this.ready();
    const r = this.info()?.retention;
    return r ? (JSON.parse(r) as RetentionPolicy) : {};
  }

  /** Replaces the tenant's policy; fields left out or null are not set. */
  async setRetention(body: unknown, actor: string): Promise<{ policy: RetentionPolicy } | { error: string }> {
    this.ready();
    const r = parsePolicy(body ?? {});
    if ("error" in r) return r;
    const clean = r.policy;
    this.sql.exec("UPDATE info SET retention = ? WHERE id = 1", JSON.stringify(clean));
    this.audit(actor, "tenant.retention", "", JSON.stringify(clean));
    return { policy: clean };
  }

  // ---- catalog ---------------------------------------------------------

  async stateChanged(s: StateSummary): Promise<void> {
    this.ready();
    // Updates are sent in the background, retried, and can arrive out of order; an older one never replaces a newer
    // one. Each carries the state object's counter, which a delete raises too, though it keeps the revision number.
    // Rows from before the counter are compared by revision, then by time; on a tie a deletion, then a row with the
    // counter, wins.
    this.sql.exec(
      `INSERT INTO catalog (state, workspace, revision, serial, resources, instances, deleted, terraform_version, updated_at, summary, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (state, workspace) DO UPDATE SET revision = excluded.revision, serial = excluded.serial, resources = excluded.resources,
         instances = excluded.instances, deleted = excluded.deleted, terraform_version = excluded.terraform_version, updated_at = excluded.updated_at,
         summary = excluded.summary, seq = excluded.seq
       WHERE CASE WHEN excluded.seq IS NOT NULL AND catalog.seq IS NOT NULL THEN excluded.seq > catalog.seq
                  WHEN excluded.revision != catalog.revision THEN excluded.revision > catalog.revision
                  WHEN excluded.updated_at != catalog.updated_at THEN excluded.updated_at > catalog.updated_at
                  WHEN excluded.deleted != catalog.deleted THEN excluded.deleted > catalog.deleted
                  ELSE excluded.seq IS NOT NULL OR catalog.seq IS NULL END`,
      s.state, s.workspace, s.revision, s.serial, s.resources, s.instances, s.deleted ? 1 : 0, s.terraform_version, s.updated_at,
      s.summary ? JSON.stringify(s.summary) : null, s.seq ?? null,
    );
  }

  /**
   * Adds up the instance summaries of the states that are not deleted and that every glob list matches: the
   * caller's key's states (null for all) and an optional state name glob. The sums are made here, so that what
   * crosses to the Worker stays small however many states there are. States whose summary the catalog does not
   * hold are returned, up to maxMissing, for the Worker to ask directly; the rest are only counted, and up to
   * MAX_UNCOUNTED of them are named. Once the names in the answer reach SUMMARY_PAGE_BYTES, the rest is left for
   * another call: next says after which state to continue, and the caller adds up the answers.
   */
  async summarize(scope: string[] | null, stateGlob: string | null, maxMissing: number, after: string | null = null): Promise<SummaryTotals> {
    this.ready();
    const total: SummaryTotals = { instances: 0, by_type: {}, by_module: {}, by_provider: {}, by_state: {}, missing: [], uncounted: [], uncounted_more: 0, next: null };
    const [afterState, afterWorkspace] = after ? (after.split("/") as [string, string?]) : [null, null];
    const rows =
      afterState !== null
        ? this.sql.exec<{ state: string; workspace: string; summary: string | null }>(
            "SELECT state, workspace, summary FROM catalog WHERE deleted = 0 AND (state > ?1 OR (state = ?1 AND workspace > ?2)) ORDER BY state, workspace",
            afterState,
            afterWorkspace ?? "",
          )
        : this.sql.exec<{ state: string; workspace: string; summary: string | null }>("SELECT state, workspace, summary FROM catalog WHERE deleted = 0 ORDER BY state, workspace");
    let size = 0;
    let last: string | null = null;
    for (const r of rows) {
      if (scope && !scope.some((g) => globMatch(g, r.state))) continue;
      if (stateGlob && !globMatch(stateGlob, r.state)) continue;
      if (size >= SUMMARY_PAGE_BYTES) {
        total.next = last;
        break;
      }
      last = `${r.state}/${r.workspace}`;
      size += 64;
      if (r.summary) size += addSummary(total, r, JSON.parse(r.summary) as InstanceSummary);
      else if (total.missing.length < maxMissing) total.missing.push({ state: r.state, workspace: r.workspace });
      else if (total.uncounted.length < MAX_UNCOUNTED) total.uncounted.push({ state: r.state, workspace: r.workspace });
      else total.uncounted_more++;
    }
    return total;
  }

  async listStates(includeDeleted = false): Promise<(Omit<StateSummary, "updated_at" | "summary" | "seq"> & { updated_at: string })[]> {
    this.ready();
    return this.sql
      .exec<{ state: string; workspace: string; revision: number; serial: number; resources: number; instances: number; deleted: number; terraform_version: string; updated_at: number }>(
        `SELECT state, workspace, revision, serial, resources, instances, deleted, terraform_version, updated_at FROM catalog ${includeDeleted ? "" : "WHERE deleted = 0"} ORDER BY state, workspace`,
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
    this.ready();
    for (const e of events) {
      this.sql.exec("INSERT OR IGNORE INTO audit (time, actor, action, target, detail, ref) VALUES (?, ?, ?, ?, ?, ?)", e.time, e.actor, e.action, e.target, e.detail, e.ref);
    }
  }

  private audit(actor: string, action: string, target: string, detail: string): void {
    this.sql.exec("INSERT INTO audit (time, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)", Date.now(), actor, action, target, detail);
  }

  async listAudit(limit: number, before?: number): Promise<{ events: (AuditEvent & { seq: number })[] }> {
    this.ready();
    const rows = this.sql
      .exec<{ seq: number; time: number; actor: string; action: string; target: string; detail: string }>(
        `SELECT seq, time, actor, action, target, detail FROM audit ${before ? "WHERE seq < ?" : ""} ORDER BY seq DESC LIMIT ?`,
        ...(before ? [before, limit] : [limit]),
      )
      .toArray();
    return { events: rows.map((r) => ({ ...r, time: new Date(r.time).toISOString() })) };
  }

  // ---- pull request orchestration --------------------------------------

  async orchestrationConfig(): Promise<{ config: CentralConfig } | { error: string; stored: string }> {
    this.ready();
    return this.orch.storedCentral();
  }

  /**
   * Replaces the settings. Where the ones they replace require confirmations, settings that no longer do or that change
   * who must confirm need the root key or a passkey: anyone else gets the ticket of a link that makes the change once a
   * passkey is used. drops says that they no longer require confirmations.
   */
  async setOrchestrationConfig(v: unknown, actor: string, root: boolean): Promise<{ config: CentralConfig } | { ticket: string; drops: boolean } | { status: number; error: string }> {
    this.ready();
    return this.wrap(async () => {
      const replaces = this.orch.storedSettings();
      if (!root && this.orch.requiresConfirmation()) {
        const config = this.orch.checkCentral(v);
        const drops = !config.require.includes("confirmed");
        if (drops || this.orch.changesRules(config)) {
          const what = drops ? "removing the confirmed requirement" : "changing who must confirm";
          if (!this.passkeys.count()) throw new HttpError(403, `${what} needs the root key, because no passkey is registered for this tenant`);
          return { ticket: await this.passkeys.createLink({ type: "config", config, replaces }, actor, false), drops };
        }
      }
      return { config: this.orch.setCentral(v, actor) };
    });
  }

  // ---- passkeys ----------------------------------------------------------

  async listPasskeys(): Promise<PasskeyInfo[]> {
    this.ready();
    return this.passkeys.list();
  }

  /**
   * Makes the ticket of a link that registers a passkey. The first one needs the root key; after that, a passkey does
   * too. With github, the link asks for a sign-in to GitHub as that user, whose passkey it then is.
   */
  async addPasskey(name: unknown, github: unknown, actor: string, root: boolean): Promise<{ ticket: string } | { status: number; error: string }> {
    this.ready();
    return this.wrap(async () => {
      const login = github === undefined ? undefined : this.passkeys.checkGitHub(github);
      const checked = this.passkeys.checkName(name === undefined ? login : name);
      if (!root && !this.passkeys.count()) throw new HttpError(403, "registering a tenant's first passkey needs the root key");
      return { ticket: await this.passkeys.createLink({ type: "add", name: checked, ...(login === undefined ? {} : { github: login }) }, actor, root) };
    });
  }

  /** Makes the ticket of a link that ties a registered passkey to the GitHub account that its owner signs in with. */
  async linkPasskey(id: string, actor: string): Promise<{ ticket: string } | { status: number; error: string }> {
    this.ready();
    return this.wrap(async () => {
      const k = this.passkeys.get(id);
      if (!k) throw new HttpError(404, "no such passkey");
      if (k.github_id !== null) throw new HttpError(409, `passkey ${k.name} belongs to the GitHub account ${k.github_login} already; to change that, remove it and register a new one`);
      return { ticket: await this.passkeys.createLink({ type: "link", id }, actor, false) };
    });
  }

  /** Makes a passkey an administrator's, or no longer one. The caller has checked that this is the root key. */
  async setPasskeyAdmin(id: string, admin: unknown, actor: string): Promise<PasskeyInfo | { status: number; error: string }> {
    this.ready();
    return this.wrap(async () => {
      if (typeof admin !== "boolean") throw new HttpError(400, "admin must be true or false");
      const k = this.passkeys.setAdmin(id, admin, actor);
      if (!k) throw new HttpError(404, "no such passkey");
      return k;
    });
  }

  /** Invites a GitHub user to make a passkey, which a registered passkey of the same host name must then approve. */
  async invitePasskey(name: unknown, github: unknown, actor: string, origin: string): Promise<{ id: string; ticket: string; approve: string; expires_at: string } | { status: number; error: string }> {
    this.ready();
    return this.wrap(() => {
      const login = this.passkeys.checkGitHub(github);
      return this.passkeys.createInvite(this.passkeys.checkName(name === undefined ? login : name), login, actor, () => this.passkeys.checkInvite(origin));
    });
  }

  async listInvitations(): Promise<InvitationInfo[]> {
    this.ready();
    return this.passkeys.invitations();
  }

  /**
   * Removes a passkey for the root key. Anyone else gets the ticket of a link that removes it once a passkey is used.
   * An invitation, whose passkey counts for nothing yet, is withdrawn with any key.
   */
  async removePasskey(id: string, actor: string, root: boolean): Promise<{ removed: true } | { ticket: string } | { status: number; error: string }> {
    this.ready();
    return this.wrap(async () => {
      if (this.passkeys.cancelInvite(id, actor)) return { removed: true as const };
      if (root ? !this.passkeys.remove(id, actor) : !this.passkeys.get(id)) throw new HttpError(404, "no such passkey");
      return root ? { removed: true as const } : { ticket: await this.passkeys.createLink({ type: "remove", id }, actor, false) };
    });
  }

  // The pages below are open to anyone, for any tenant name, so they never create the object's storage.

  /** What the page of a passkey link shows, or null when the link is not good. signed is the browser's proof of a sign-in to GitHub, if any. */
  async passkeyPage(ticket: string, origin: string, signed: string) {
    return this.fresh ? null : this.passkeys.linkView(ticket, origin, signed);
  }

  async passkeyOptions(ticket: string, origin: string, signed: string) {
    return this.fresh ? NO_PAGE : this.wrap(() => this.passkeys.linkOptions(ticket, origin, signed));
  }

  async passkeyAnswer(ticket: string, answer: unknown, origin: string, signed: string) {
    return this.fresh ? NO_PAGE : this.wrap(() => this.passkeys.linkAnswer(ticket, answer, origin, signed));
  }

  /** The sign-in to GitHub that a passkey link asks for, or null when it asks for none. */
  async passkeySignIn(ticket: string) {
    return this.fresh ? null : this.passkeys.signInFor(ticket);
  }

  /** Records who signed in to GitHub for a passkey link. */
  async passkeySignedIn(ticket: string, account: Account) {
    return this.fresh ? null : this.passkeys.signedIn(ticket, account);
  }

  /** What the browser is asked before the page that lists who has access does something. It says nothing about the tenant, so that nobody learns whether it exists. */
  async accessOptions(action: unknown, origin: string) {
    return this.wrap(() => this.access.options(action, origin, this.fresh));
  }

  async accessAnswer(action: unknown, answer: unknown, origin: string): Promise<AccessAnswer | { status: number; error: string }> {
    return this.wrap(() => this.access.answer(action, answer, origin, this.fresh));
  }

  async confirmPage(id: string, origin: string): Promise<ConfirmPage | null | { status: number; error: string }> {
    return this.fresh ? null : this.wrap(() => this.orch.confirmPage(id, new URL(origin).hostname));
  }

  async confirmOptions(id: string, set: unknown, origin: string) {
    return this.fresh ? NO_PAGE : this.wrap(() => this.orch.confirmOptions(id, set, origin));
  }

  async confirmAnswer(id: string, answer: unknown, origin: string) {
    return this.fresh ? NO_PAGE : this.wrap(() => this.orch.confirm(id, answer, origin));
  }

  // ---- pull request events and runs ---------------------------------------

  async githubEvent(delivery: string, e: Event): Promise<void> {
    this.ready();
    if (!this.info()) return;
    await this.orch.event(delivery, e);
  }

  /** RPC results cannot carry HttpError, so failures come back as { status, error }. */
  private async wrap<T>(fn: () => Promise<T>): Promise<T | { status: number; error: string }> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, error: e.message };
      if (e instanceof PasskeyError) return { status: 400, error: e.message };
      throw e;
    }
  }

  async claimRun(id: string, claims: ActionsClaims, protocol: number | null): Promise<ClaimedRun | { status: number; error: string }> {
    // Any GitHub Actions job can ask, for any tenant name.
    if (this.fresh) return { status: 404, error: "no such run" };
    return this.wrap(() => this.orch.claim(id, claims, protocol));
  }

  async claimRunForAgent(id: string, agent: AgentInfo, protocol: number | null): Promise<ClaimedRun | { status: number; error: string }> {
    this.ready();
    return this.wrap(() => this.orch.claimForAgent(id, agent, protocol));
  }

  async queuedForAgent(agent: AgentInfo) {
    this.ready();
    return this.orch.queuedFor(agent);
  }

  async listAgents() {
    this.ready();
    return this.orch.listAgents();
  }

  /**
   * Accepts an agent's WebSocket. The Worker has checked the agent key and
   * passes the agent in x-tg-agent. The socket hibernates between messages.
   */
  override async fetch(req: Request): Promise<Response> {
    this.ready();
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
    this.ready();
    // Agents only listen; "ping" is answered without waking the object.
    if (msg !== "ping") ws.close(4000, "agents do not send messages");
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.ready();
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, "closed");
    } catch {
      // Already closed.
    }
  }

  async authenticateRunner(hash: string): Promise<Principal | null> {
    if (this.fresh) return null;
    return this.orch.authenticateRunner(hash);
  }

  async runHeartbeat(id: string): Promise<{ status: string } | { status: number; error: string }> {
    this.ready();
    return this.wrap(() => this.orch.heartbeat(id));
  }

  async runReport(id: string, r: RunReport): Promise<{ status: string } | { status: number; error: string }> {
    this.ready();
    return this.wrap(() => this.orch.report(id, r));
  }

  /** Called by a state when a transaction that started applying commits or is discarded. */
  async txResolved(state: string, workspace: string, txId: string): Promise<void> {
    await this.orch.txResolved(state, workspace, txId);
  }

  /** Called by a state when reservations were released that a pull request's plan waits for. */
  async reservationsReleased(state: string, workspace: string): Promise<void> {
    await this.orch.reservationsReleased(state, workspace);
  }

  /** The apply run from before runners asked first that may be applying transaction txId, as run:ID, or null. */
  async legacyApplyRun(state: string, workspace: string, txId: string): Promise<string | null> {
    return this.orch.legacyApplyRun(state, workspace, txId);
  }

  async listRuns(q: { repo?: string | null; number?: number; limit: number; states?: string[] | null }) {
    this.ready();
    return Promise.all(this.orch.listRuns(q).map((r) => this.orch.openRunView(r)));
  }

  async getRun(id: string) {
    this.ready();
    const r = this.orch.getRun(id);
    return r ? this.orch.openRunView(r) : null;
  }

  override async alarm(): Promise<void> {
    this.ready();
    await this.orch.alarm();
  }
}
