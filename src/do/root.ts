// RootDO: a single Durable Object that lists tenants and holds admin keys,
// which can reach every tenant.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { randomId, randomSecret, sha256Hex } from "../lib/crypto";
import { validTenant } from "../lib/names";
import type { Principal } from "../lib/roles";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
`;

/** Admin keys look like tga_<43 characters>. */
export function adminKeySecret(): string {
  return `tga_${randomSecret()}`;
}

export class RootDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      for (const s of SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) this.sql.exec(s);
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
    this.sql.exec("INSERT INTO tenants (name, created_at, created_by) VALUES (?, ?, ?)", name, now, actor);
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
}
