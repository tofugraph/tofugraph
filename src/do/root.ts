// RootDO: a single Durable Object that lists tenants and holds admin keys,
// which can reach every tenant.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { randomId, randomSecret, Sealer, sha256Hex } from "../lib/crypto";
import { validTenant } from "../lib/names";
import type { Principal } from "../lib/roles";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS github_app (id INTEGER PRIMARY KEY CHECK (id = 1), app_id INTEGER NOT NULL, slug TEXT NOT NULL, owner TEXT NOT NULL,
  html_url TEXT NOT NULL, public_url TEXT NOT NULL, private_key BLOB NOT NULL, webhook_secret BLOB NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS installations (id INTEGER PRIMARY KEY, tenant TEXT NOT NULL, account TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS replaced_apps (app_id INTEGER PRIMARY KEY, slug TEXT NOT NULL, replaced_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit_outbox (ref TEXT PRIMARY KEY, tenant TEXT NOT NULL, time INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  target TEXT NOT NULL, detail TEXT NOT NULL);
`;

/** How soon sending the audit outbox is tried again after it failed. */
const AUDIT_RETRY = 60_000;

/** The GitHub App, with its secrets opened. */
export interface GitHubApp {
  app_id: number;
  slug: string;
  owner: string;
  html_url: string;
  public_url: string;
  private_key: string;
  webhook_secret: string;
  /** The App's OAuth client, with which the person linking an installation proves they administer it. Null for an App created before it was kept. */
  client_id: string | null;
  client_secret: string | null;
}

/**
 * The kinds of single-use ticket: creating the App, installing it for a
 * tenant, signing in to show who links an installation, confirming the
 * link once they have, and signing in to show whose passkey one is.
 */
export type TicketKind = "setup" | "install" | "authorize" | "confirm" | "passkey";

export interface Installation {
  id: number;
  tenant: string;
  account: string;
  created_at: string;
}

const TICKET_MS = 10 * 60_000;

/** Admin keys look like tga_<43 characters>. */
export function adminKeySecret(): string {
  return `tga_${randomSecret()}`;
}

export class RootDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private sealer: Sealer;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sealer = new Sealer(env.TOFUGRAPH_ENCRYPTION_KEY);
    ctx.blockConcurrencyWhile(async () => {
      for (const s of SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) this.sql.exec(s);
      const cols = this.sql.exec<{ name: string }>("PRAGMA table_info(github_app)").toArray();
      if (!cols.some((c) => c.name === "client_id")) {
        this.sql.exec("ALTER TABLE github_app ADD COLUMN client_id TEXT");
        this.sql.exec("ALTER TABLE github_app ADD COLUMN client_secret BLOB");
      }
    });
  }

  async authenticate(hash: string): Promise<Principal | null> {
    const k = this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM admin_keys WHERE hash = ?", hash).toArray()[0];
    return k ? { id: k.id, name: k.name, tenant: "*", role: "admin" } : null;
  }

  async createTenant(name: string, actor: string): Promise<{ name: string; created_at: string } | { error: string; status: number }> {
    if (!validTenant(name)) return { error: "tenant names are 1 to 128 letters, digits, '.', '-' and '_', and some names are reserved", status: 400 };
    if (this.sql.exec("SELECT 1 FROM tenants WHERE name = ?", name).toArray().length) return { error: "tenant already exists", status: 409 };
    const now = Date.now();
    await this.env.TENANT.getByName(name).init(name, actor);
    // Another request may have created the same tenant while this one waited for the tenant object.
    const n = this.sql.exec("INSERT INTO tenants (name, created_at, created_by) VALUES (?, ?, ?) ON CONFLICT (name) DO NOTHING", name, now, actor).rowsWritten;
    if (n === 0) return { error: "tenant already exists", status: 409 };
    return { name, created_at: new Date(now).toISOString() };
  }

  async listTenants(): Promise<{ name: string; created_at: string; created_by: string }[]> {
    return this.sql
      .exec<{ name: string; created_at: number; created_by: string }>("SELECT * FROM tenants ORDER BY name")
      .toArray()
      .map((t) => ({ ...t, created_at: new Date(t.created_at).toISOString() }));
  }

  async createAdminKey(name: string, actor: string): Promise<{ key: { id: string; name: string; created_at: string }; secret: string } | { error: string }> {
    if (!name || name.length > 128) return { error: "name must be 1 to 128 characters" };
    const secret = adminKeySecret();
    const id = randomId(9);
    const now = Date.now();
    this.sql.exec("INSERT INTO admin_keys (id, name, hash, created_at, created_by) VALUES (?, ?, ?, ?, ?)", id, name, await sha256Hex(secret), now, actor);
    return { key: { id, name, created_at: new Date(now).toISOString() }, secret };
  }

  async listAdminKeys(): Promise<{ id: string; name: string; created_at: string; created_by: string }[]> {
    return this.sql
      .exec<{ id: string; name: string; created_at: number; created_by: string }>("SELECT id, name, created_at, created_by FROM admin_keys ORDER BY created_at")
      .toArray()
      .map((k) => ({ ...k, created_at: new Date(k.created_at).toISOString() }));
  }

  async deleteAdminKey(id: string): Promise<boolean> {
    return this.sql.exec("DELETE FROM admin_keys WHERE id = ?", id).rowsWritten > 0;
  }

  // ---- GitHub App ------------------------------------------------------

  /** Creates a single-use ticket for the setup, install or authorize flow and returns its secret. */
  async createTicket(kind: TicketKind, data: Record<string, unknown>): Promise<string> {
    const secret = randomSecret();
    const now = Date.now();
    this.sql.exec("DELETE FROM tickets WHERE expires_at < ?", now);
    this.sql.exec("INSERT INTO tickets (hash, kind, data, expires_at) VALUES (?, ?, ?, ?)", await sha256Hex(secret), kind, JSON.stringify(data), now + TICKET_MS);
    return secret;
  }

  /** Returns the data (JSON) of a valid ticket by the SHA-256 of its secret, without using it up. */
  async ticketByHash(hash: string, kind: TicketKind): Promise<string | null> {
    const t = this.sql.exec<{ data: string; expires_at: number }>("SELECT data, expires_at FROM tickets WHERE hash = ? AND kind = ?", hash, kind).toArray()[0];
    return t && t.expires_at >= Date.now() ? t.data : null;
  }

  /** Returns a ticket's data (JSON) if it is valid, and deletes it when consume is set. */
  async takeTicket(secret: string, kind: TicketKind, consume: boolean): Promise<string | null> {
    const hash = await sha256Hex(secret);
    const t = this.sql.exec<{ data: string; expires_at: number }>("SELECT data, expires_at FROM tickets WHERE hash = ? AND kind = ?", hash, kind).toArray()[0];
    if (!t || t.expires_at < Date.now()) return null;
    if (consume) this.sql.exec("DELETE FROM tickets WHERE hash = ?", hash);
    return t.data;
  }

  /**
   * Saves the App that GitHub created. replace is the id of the App it
   * replaces, as it was when the setup link was made, or null: an App that
   * is not the one the person agreed to replace is kept.
   */
  async saveGitHubApp(app: GitHubApp, actor: string, replace: number | null): Promise<{ ok: true } | { error: string }> {
    const key = await this.sealer.sealText(app.private_key);
    const secret = await this.sealer.sealText(app.webhook_secret);
    const clientSecret = app.client_secret === null ? null : await this.sealer.sealText(app.client_secret);
    const cur = this.sql.exec<{ app_id: number; slug: string }>("SELECT app_id, slug FROM github_app WHERE id = 1").toArray()[0];
    if (cur && cur.app_id !== replace) return { error: "a GitHub App was set up since this link was made" };
    // The statuses the replaced App set stay on the commits it set them on; they are still known for its own.
    if (cur && cur.app_id !== app.app_id) {
      this.sql.exec("INSERT OR REPLACE INTO replaced_apps (app_id, slug, replaced_at) VALUES (?, ?, ?)", cur.app_id, cur.slug, Date.now());
    }
    this.sql.exec(
      `INSERT INTO github_app (id, app_id, slug, owner, html_url, public_url, private_key, webhook_secret, client_id, client_secret, created_at, created_by)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET app_id = excluded.app_id, slug = excluded.slug, owner = excluded.owner, html_url = excluded.html_url,
         public_url = excluded.public_url, private_key = excluded.private_key, webhook_secret = excluded.webhook_secret,
         client_id = excluded.client_id, client_secret = excluded.client_secret, created_at = excluded.created_at, created_by = excluded.created_by`,
      app.app_id, app.slug, app.owner, app.html_url, app.public_url, key, secret, app.client_id, clientSecret, Date.now(), actor,
    );
    // Installations belong to the App; a new App starts without any, and links made for the old one stop working.
    this.sql.exec("DELETE FROM installations");
    this.sql.exec("DELETE FROM tickets WHERE kind IN ('install', 'authorize', 'confirm', 'passkey')");
    return { ok: true };
  }

  /**
   * The logins of the bot users that the App, and the Apps it replaced,
   * set commit statuses as. Apps replaced before this list was kept are not
   * in it.
   */
  async gitHubAppLogins(): Promise<string[]> {
    const rows = this.sql.exec<{ slug: string }>("SELECT slug FROM github_app UNION SELECT slug FROM replaced_apps").toArray();
    return [...new Set(rows.map((r) => `${r.slug}[bot]`))];
  }

  /** The id of the App, without opening its secrets. */
  async gitHubAppId(): Promise<number | null> {
    return this.sql.exec<{ app_id: number }>("SELECT app_id FROM github_app WHERE id = 1").toArray()[0]?.app_id ?? null;
  }

  async gitHubApp(): Promise<GitHubApp | null> {
    const r = this.sql
      .exec<{
        app_id: number;
        slug: string;
        owner: string;
        html_url: string;
        public_url: string;
        private_key: ArrayBuffer;
        webhook_secret: ArrayBuffer;
        client_id: string | null;
        client_secret: ArrayBuffer | null;
      }>("SELECT app_id, slug, owner, html_url, public_url, private_key, webhook_secret, client_id, client_secret FROM github_app WHERE id = 1")
      .toArray()[0];
    if (!r) return null;
    return {
      app_id: r.app_id,
      slug: r.slug,
      owner: r.owner,
      html_url: r.html_url,
      public_url: r.public_url,
      private_key: await this.sealer.openText(new Uint8Array(r.private_key)),
      webhook_secret: await this.sealer.openText(new Uint8Array(r.webhook_secret)),
      client_id: r.client_id,
      client_secret: r.client_secret === null ? null : await this.sealer.openText(new Uint8Array(r.client_secret)),
    };
  }

  /**
   * Links the installation that a confirm ticket names to the tenant of its
   * install ticket, and uses up both, in one step: of two requests with the
   * same tickets, one links and the other is refused. bind is the SHA-256 of
   * the browser's link cookie, which must be the one that started the
   * sign-in; app_id the App that signed the person in, which must still be
   * this server's.
   */
  async completeLink(
    confirm: string,
    bind: string,
  ): Promise<{ tenant: string; account: string; user: string; actor: string; installation_id: number } | { error: string; status: number }> {
    const hash = await sha256Hex(confirm);
    const now = Date.now();
    let out!: { tenant: string; account: string; user: string; actor: string; installation_id: number } | { error: string; status: number };
    let linked = false;
    this.ctx.storage.transactionSync(() => {
      const c = this.sql.exec<{ data: string; expires_at: number }>("SELECT data, expires_at FROM tickets WHERE hash = ? AND kind = 'confirm'", hash).toArray()[0];
      if (!c || c.expires_at < now) return void (out = { error: "this link has expired", status: 400 });
      const d = JSON.parse(c.data) as { install: string; installation_id: number; account: string; user: string; bind: string; app_id: number };
      if (d.bind !== bind) return void (out = { error: "this link was opened in another browser", status: 403 });
      const app = this.sql.exec<{ app_id: number }>("SELECT app_id FROM github_app WHERE id = 1").toArray()[0];
      if (!app || app.app_id !== d.app_id) return void (out = { error: "the GitHub App was replaced since you signed in", status: 409 });
      const i = this.sql.exec<{ data: string; expires_at: number }>("SELECT data, expires_at FROM tickets WHERE hash = ? AND kind = 'install'", d.install).toArray()[0];
      if (!i || i.expires_at < now) return void (out = { error: "this link has expired", status: 400 });
      const t = JSON.parse(i.data) as { tenant: string; actor: string; account: string; app_id?: number };
      if (t.app_id !== d.app_id) return void (out = { error: "the GitHub App was replaced since this link was made", status: 409 });
      if (t.account.toLowerCase() !== d.account.toLowerCase()) return void (out = { error: "this link is for another account", status: 403 });
      const cur = this.sql.exec<{ tenant: string }>("SELECT tenant FROM installations WHERE id = ?", d.installation_id).toArray()[0];
      if (cur && cur.tenant !== t.tenant) return void (out = { error: `this installation already belongs to tenant ${cur.tenant}`, status: 409 });
      if (!cur) this.sql.exec("INSERT INTO installations (id, tenant, account, created_at) VALUES (?, ?, ?, ?)", d.installation_id, t.tenant, d.account, now);
      this.sql.exec("DELETE FROM tickets WHERE hash IN (?, ?)", hash, d.install);
      // The link is recorded in the tenant's audit log through the outbox, which is kept with the link itself.
      this.sql.exec(
        "INSERT OR IGNORE INTO audit_outbox (ref, tenant, time, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
        `root/github.install/${hash}`, t.tenant, now, t.actor, "github.install", String(d.installation_id), `${d.account}, confirmed by github:${d.user}`,
      );
      linked = true;
      out = { tenant: t.tenant, account: d.account, user: d.user, actor: t.actor, installation_id: d.installation_id };
    });
    // Set before the outbox is sent, so that a failure or a restart while it is sent leaves the alarm to send it.
    if (linked) this.ctx.storage.setAlarm(Date.now() + AUDIT_RETRY).catch((e: unknown) => console.error("setting the alarm", e));
    return out;
  }

  /** Sends the audit outbox to the tenants' audit logs, in the order recorded. The alarm tries again after a failure. */
  async sendAudit(): Promise<void> {
    try {
      for (const r of this.sql
        .exec<{ ref: string; tenant: string; time: number; actor: string; action: string; target: string; detail: string }>("SELECT * FROM audit_outbox ORDER BY rowid")
        .toArray()) {
        // The ref is stable, so a record sent twice is kept once.
        await this.env.TENANT.getByName(r.tenant).recordAudits([{ ref: r.ref, time: r.time, actor: r.actor, action: r.action, target: r.target, detail: r.detail }]);
        this.sql.exec("DELETE FROM audit_outbox WHERE ref = ?", r.ref);
      }
    } catch (e) {
      console.error("sending audit events", e);
      await this.ctx.storage.setAlarm(Date.now() + AUDIT_RETRY);
    }
  }

  override async alarm(): Promise<void> {
    await this.sendAudit();
  }

  async installationTenant(id: number): Promise<string | null> {
    return this.sql.exec<{ tenant: string }>("SELECT tenant FROM installations WHERE id = ?", id).toArray()[0]?.tenant ?? null;
  }

  async removeInstallation(id: number): Promise<void> {
    this.sql.exec("DELETE FROM installations WHERE id = ?", id);
  }

  /** The installations of a tenant, or without one, of every tenant. */
  async listInstallations(tenant?: string): Promise<Installation[]> {
    return this.sql
      .exec<{ id: number; tenant: string; account: string; created_at: number }>(
        `SELECT * FROM installations ${tenant === undefined ? "" : "WHERE tenant = ?"} ORDER BY account`,
        ...(tenant === undefined ? [] : [tenant]),
      )
      .toArray()
      .map((i) => ({ ...i, created_at: new Date(i.created_at).toISOString() }));
  }
}
