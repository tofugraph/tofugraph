// A tenant's passkeys, kept in its TenantDO: the registered ones, the single-use links that add or remove them or
// change the settings they protect, the challenges sent to browsers, and the plans that passkeys confirmed.

import { base64url, randomId, randomSecret, sha256Hex } from "../lib/crypto";
import { HttpError } from "../lib/http";
import type { CentralConfig } from "../lib/orch/config";
import { answeredChallenge, creationOptions, PasskeyError, requestOptions, verifyAssertion, verifyRegistration, type PasskeyCredential } from "../lib/webauthn";

export const PASSKEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, alg INTEGER NOT NULL,
  counter INTEGER NOT NULL, name TEXT NOT NULL, rp_id TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, last_used_at INTEGER);
CREATE TABLE IF NOT EXISTS passkey_links (hash TEXT PRIMARY KEY, action TEXT NOT NULL, actor TEXT NOT NULL, root INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_challenges (challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS confirmations (repo TEXT NOT NULL, number INTEGER NOT NULL, project TEXT NOT NULL, tx_id TEXT NOT NULL, sha TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL, policy TEXT NOT NULL, passkey_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, number, project, tx_id));
CREATE INDEX IF NOT EXISTS confirmations_by_passkey ON confirmations (passkey_id);
`;

const LINK_MS = 10 * 60_000;
const CHALLENGE_MS = 5 * 60_000;
/** The most links, and the most challenges, kept at once; the oldest go first. */
const MAX_PENDING = 1000;

/** What a link does once it is authorized. */
export type LinkAction =
  | { type: "add"; name: string }
  | { type: "remove"; id: string }
  /** Replaces the settings stored as replaces, which require confirmations, by ones that do not. */
  | { type: "config"; config: CentralConfig; replaces: string | null };

/** What a challenge was sent for: a pull request's plans, a link's action, or a new passkey. */
export type ChallengeKind = "confirm" | "link" | "create";

interface PasskeyRow extends PasskeyCredential {
  id: string;
  name: string;
  rp_id: string;
  created_at: number;
  created_by: string;
  last_used_at: number | null;
  [k: string]: SqlStorageValue;
}

/** A passkey as the API lists it. */
export interface PasskeyInfo {
  id: string;
  name: string;
  /** The host name the passkey was registered on, which is the only one it works on. */
  rp_id: string;
  created_at: string;
  created_by: string;
  last_used_at: string | null;
}

/** A plan that a passkey confirms: exactly this saved plan, at this commit, under these settings. */
export interface ConfirmedPlan {
  repo: string;
  number: number;
  project: string;
  tx_id: string;
  sha: string;
  plan_sha256: string;
  policy: string;
}

interface Link {
  hash: string;
  action: LinkAction;
  actor: string;
  /** Whether the root key made it: it registers a passkey without another one. */
  root: boolean;
}

/** What a create challenge registers, and what allows it: a link not used yet, or a passkey that was just used. */
interface CreateData {
  link: string;
  allowed?: { name: string; actor: string; passkey: string };
}

/** What the passkeys need of the tenant's object. */
export interface PasskeyHooks {
  audit(actor: string, action: string, target: string, detail: string): void;
  /** The tenant's pull request settings as they are stored, or null when none are. */
  storedConfig(): string | null;
  setConfig(c: CentralConfig, actor: string): void;
  /** Called for each pull request with a confirmation that no longer counts. */
  voided(repo: string, number: number): void;
}

const GONE = "this request expired or was already used";

export class Passkeys {
  constructor(
    private readonly sql: SqlStorage,
    private readonly tenant: () => string,
    private readonly hooks: PasskeyHooks,
  ) {}

  // ---- passkeys ----------------------------------------------------------

  /** How many passkeys are registered, for one host name or for any. */
  count(rpId?: string): number {
    return rpId === undefined
      ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM passkeys").one().n
      : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM passkeys WHERE rp_id = ?", rpId).one().n;
  }

  list(): PasskeyInfo[] {
    return this.sql
      .exec<PasskeyRow>("SELECT * FROM passkeys ORDER BY created_at, rowid")
      .toArray()
      .map((k) => ({
        id: k.id,
        name: k.name,
        rp_id: k.rp_id,
        created_at: new Date(k.created_at).toISOString(),
        created_by: k.created_by,
        last_used_at: k.last_used_at === null ? null : new Date(k.last_used_at).toISOString(),
      }));
  }

  get(id: string): PasskeyRow | null {
    return this.sql.exec<PasskeyRow>("SELECT * FROM passkeys WHERE id = ?", id).toArray()[0] ?? null;
  }

  /** A passkey's name goes into comments and pages, so it is kept plain. */
  checkName(name: unknown): string {
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._'-]{0,63}$/.test(name)) {
      throw new HttpError(400, "name must be 1 to 64 letters, digits, spaces, '.', '-', '_' and apostrophes, and start with a letter or digit");
    }
    return name;
  }

  /** Removes a passkey. What it confirmed and was not applied yet must be confirmed again. */
  remove(id: string, actor: string): boolean {
    const k = this.get(id);
    if (!k) return false;
    const pulls = this.sql.exec<{ repo: string; number: number }>("SELECT DISTINCT repo, number FROM confirmations WHERE passkey_id = ?", id).toArray();
    this.sql.exec("DELETE FROM passkeys WHERE id = ?", id);
    this.sql.exec("DELETE FROM confirmations WHERE passkey_id = ?", id);
    this.hooks.audit(actor, "passkey.remove", id, k.name);
    for (const p of pulls) this.hooks.voided(p.repo, p.number);
    return true;
  }

  /**
   * Checks that a registered passkey signed the challenge on this address, and records its use. The passkey is read
   * again after the signature is checked: it may have been removed or used meanwhile.
   */
  async assert(answer: unknown, challenge: string, origin: string): Promise<PasskeyRow> {
    const rpId = new URL(origin).hostname;
    const credential = (answer as { id?: unknown } | null)?.id;
    const find = () =>
      typeof credential === "string" ? this.sql.exec<PasskeyRow>("SELECT * FROM passkeys WHERE credential_id = ? AND rp_id = ?", credential, rpId).toArray()[0] : undefined;
    const k = find();
    if (!k) throw new PasskeyError("this passkey is not registered for this tenant");
    const counter = await verifyAssertion(answer, { challenge, origin, rpId, passkey: k });
    const now = find();
    if (!now || now.id !== k.id) throw new PasskeyError("this passkey was removed");
    // As the library checks it, against the counter as it is now.
    if ((counter > 0 || now.counter > 0) && counter <= now.counter) throw new PasskeyError("the passkey's signature counter did not go up, so it may have been copied");
    this.sql.exec("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?", counter, Date.now(), k.id);
    return now;
  }

  // ---- challenges --------------------------------------------------------

  /** Makes a random challenge that is answered at most once, within five minutes, and only for this. */
  challenge(kind: ChallengeKind, data: unknown): string {
    const now = Date.now();
    const c = base64url(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec("DELETE FROM passkey_challenges WHERE expires_at <= ?", now);
    this.sql.exec("INSERT INTO passkey_challenges (challenge, kind, data, expires_at) VALUES (?, ?, ?, ?)", c, kind, JSON.stringify(data), now + CHALLENGE_MS);
    this.sql.exec("DELETE FROM passkey_challenges WHERE rowid <= (SELECT MAX(rowid) FROM passkey_challenges) - ?", MAX_PENDING);
    return c;
  }

  pending(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM passkey_challenges").one().n;
  }

  /** Takes the challenge that an answer names, before anything about the answer is checked: it is gone whatever comes of it. */
  take<T>(answer: unknown, ...kinds: ChallengeKind[]): { challenge: string; kind: ChallengeKind; data: T } {
    const challenge = answeredChallenge(answer);
    const r = this.sql.exec<{ kind: ChallengeKind; data: string; expires_at: number }>("SELECT kind, data, expires_at FROM passkey_challenges WHERE challenge = ?", challenge).toArray()[0];
    this.sql.exec("DELETE FROM passkey_challenges WHERE challenge = ?", challenge);
    if (!r || r.expires_at <= Date.now() || !kinds.includes(r.kind)) throw new PasskeyError(GONE);
    return { challenge, kind: r.kind, data: JSON.parse(r.data) as T };
  }

  // ---- links ---------------------------------------------------------------

  /** Makes a single-use link's secret. Only its hash is stored. */
  async createLink(action: LinkAction, actor: string, root: boolean): Promise<string> {
    const secret = randomSecret();
    const hash = await sha256Hex(secret);
    const now = Date.now();
    this.sql.exec("DELETE FROM passkey_links WHERE expires_at <= ?", now);
    this.sql.exec("INSERT INTO passkey_links (hash, action, actor, root, expires_at) VALUES (?, ?, ?, ?, ?)", hash, JSON.stringify(action), actor, root ? 1 : 0, now + LINK_MS);
    this.sql.exec("DELETE FROM passkey_links WHERE rowid <= (SELECT MAX(rowid) FROM passkey_links) - ?", MAX_PENDING);
    return secret;
  }

  private link(hash: string): Link | null {
    const r = this.sql.exec<{ action: string; actor: string; root: number }>("SELECT action, actor, root FROM passkey_links WHERE hash = ? AND expires_at > ?", hash, Date.now()).toArray()[0];
    return r ? { hash, action: JSON.parse(r.action) as LinkAction, actor: r.actor, root: !!r.root } : null;
  }

  /** Uses a link up. */
  private takeLink(hash: string): Link {
    const l = this.link(hash);
    if (!l) throw new PasskeyError(GONE);
    this.sql.exec("DELETE FROM passkey_links WHERE hash = ?", hash);
    return l;
  }

  /**
   * What a link's page shows, or null when the link is no longer good. Looking does not use the link up. last is the
   * host name that is left without a passkey when the link removes one.
   */
  async linkView(secret: string, origin: string): Promise<{ action: LinkAction; actor: string; root: boolean; name: string | null; passkeys: number; last: string | null } | null> {
    const l = this.link(await sha256Hex(secret));
    if (!l) return null;
    const removes = l.action.type === "remove" ? this.get(l.action.id) : null;
    const name = l.action.type === "add" ? l.action.name : (removes?.name ?? null);
    const last = removes && this.count(removes.rp_id) === 1 ? removes.rp_id : null;
    return { action: l.action, actor: l.actor, root: l.root, name, passkeys: this.count(new URL(origin).hostname), last };
  }

  private createOptions(name: string, rpId: string, data: CreateData) {
    return creationOptions({
      challenge: this.challenge("create", data),
      rpId,
      // A new id each time: a passkey for the same id would replace the one an authenticator already has.
      userId: randomSecret(),
      userName: `${this.tenant()}: ${name}`,
      exclude: this.sql.exec<{ credential_id: string }>("SELECT credential_id FROM passkeys WHERE rp_id = ?", rpId).toArray().map((k) => k.credential_id),
    });
  }

  /** What the browser is asked first: a new passkey for a link of the root key that adds one, else a registered passkey. */
  async linkOptions(secret: string, origin: string): Promise<{ kind: "create" | "get"; options: { challenge: string } }> {
    const rpId = new URL(origin).hostname;
    const hash = await sha256Hex(secret);
    const l = this.link(hash);
    if (!l) throw new PasskeyError(GONE);
    if (l.root && l.action.type === "add") return { kind: "create", options: this.createOptions(l.action.name, rpId, { link: hash }) };
    if (!this.count(rpId)) throw new PasskeyError(`no passkey is registered for ${rpId}`);
    return { kind: "get", options: requestOptions({ challenge: this.challenge("link", { link: hash }), rpId }) };
  }

  /**
   * Takes the browser's answer to a link's page, and returns what was done, with a title for it. A registered
   * passkey's answer uses the link up and does what it is for; to add a passkey, that is a second question, which only
   * this answer's browser gets.
   */
  async linkAnswer(secret: string, answer: unknown, origin: string): Promise<{ title: string; done: string } | { next: { challenge: string } }> {
    const rpId = new URL(origin).hostname;
    const hash = await sha256Hex(secret);
    const t = this.take<CreateData>(answer, "link", "create");
    if (t.data.link !== hash) throw new PasskeyError(GONE);
    if (t.kind === "create") {
      const c = await verifyRegistration(answer, { challenge: t.challenge, origin, rpId });
      return { title: "Passkey registered", done: this.register(c, rpId, t.data) };
    }
    const k = await this.assert(answer, t.challenge, origin);
    const l = this.takeLink(hash);
    const actor = `${l.actor}, with passkey ${k.name} (${k.id})`;
    const a = l.action;
    if (a.type === "add") return { next: this.createOptions(a.name, rpId, { link: hash, allowed: { name: a.name, actor, passkey: k.id } }) };
    if (a.type === "remove") {
      const name = this.get(a.id)?.name;
      if (!this.remove(a.id, actor)) throw new PasskeyError("that passkey was already removed");
      return { title: "Passkey removed", done: `Passkey ${name} was removed.` };
    }
    if (this.hooks.storedConfig() !== a.replaces) throw new PasskeyError("the tenant's settings changed after this link was made");
    this.hooks.setConfig(a.config, actor);
    return { title: "Settings changed", done: "The settings were changed. Applies no longer need a passkey confirmation." };
  }

  /** Stores a new passkey, if what allows it still stands. Nothing is awaited here, so a link registers only one. */
  private register(c: PasskeyCredential & { alg: number }, rpId: string, d: CreateData): string {
    let by = d.allowed;
    if (by && !this.get(by.passkey)) throw new PasskeyError("the passkey that allowed this was removed");
    if (this.sql.exec("SELECT 1 FROM passkeys WHERE credential_id = ?", c.credential_id).toArray().length) throw new PasskeyError("this passkey is already registered");
    if (!by) {
      const l = this.takeLink(d.link);
      if (!l.root || l.action.type !== "add") throw new PasskeyError(GONE);
      by = { name: l.action.name, actor: l.actor, passkey: "" };
    }
    const id = randomId(9);
    this.sql.exec(
      "INSERT INTO passkeys (id, credential_id, public_key, alg, counter, name, rp_id, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, c.credential_id, c.public_key, c.alg, c.counter, by.name, rpId, Date.now(), by.actor,
    );
    this.hooks.audit(by.actor, "passkey.add", id, by.name);
    return `Passkey ${by.name} was registered.`;
  }

  // ---- confirmations -------------------------------------------------------

  /** Records that a passkey confirmed these plans. */
  confirm(plans: ConfirmedPlan[], k: { id: string }): void {
    for (const p of plans) {
      this.sql.exec(
        `INSERT INTO confirmations (repo, number, project, tx_id, sha, plan_sha256, policy, passkey_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, number, project, tx_id) DO UPDATE SET sha = excluded.sha, plan_sha256 = excluded.plan_sha256, policy = excluded.policy,
           passkey_id = excluded.passkey_id, at = excluded.at`,
        p.repo, p.number, p.project, p.tx_id, p.sha, p.plan_sha256, p.policy, k.id, Date.now(),
      );
    }
  }

  /** Who confirmed exactly this plan, and when, or null. A passkey that was removed since confirms nothing. */
  confirmation(p: ConfirmedPlan): { by: string; at: number } | null {
    return (
      this.sql
        .exec<{ by: string; at: number }>(
          `SELECT k.name AS "by", c.at AS at FROM confirmations c JOIN passkeys k ON k.id = c.passkey_id
             WHERE c.repo = ? AND c.number = ? AND c.project = ? AND c.tx_id = ? AND c.sha = ? AND c.plan_sha256 = ? AND c.policy = ?`,
          p.repo, p.number, p.project, p.tx_id, p.sha, p.plan_sha256, p.policy,
        )
        .toArray()[0] ?? null
    );
  }
}
