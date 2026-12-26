// A tenant's passkeys, kept in its TenantDO: the registered ones with their GitHub accounts, the single-use links that
// add, link or remove them or change the settings they protect, the invitations of teammates, the challenges sent to
// browsers, and the plans that passkeys confirmed.

import { base64url, randomId, randomSecret, sha256Hex } from "../lib/crypto";
import { HttpError } from "../lib/http";
import type { CentralConfig } from "../lib/orch/config";
import type { Person } from "../lib/orch/rules";
import { answeredChallenge, creationOptions, PasskeyError, requestOptions, verifyAssertion, verifyRegistration, type PasskeyCredential } from "../lib/webauthn";

export const PASSKEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, alg INTEGER NOT NULL,
  counter INTEGER NOT NULL, name TEXT NOT NULL, rp_id TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, last_used_at INTEGER,
  github_id INTEGER, github_login TEXT, admin INTEGER);
CREATE TABLE IF NOT EXISTS passkey_links (hash TEXT PRIMARY KEY, action TEXT NOT NULL, actor TEXT NOT NULL, root INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_challenges (challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_signins (hash TEXT PRIMARY KEY, link TEXT NOT NULL, github_id INTEGER NOT NULL, github_login TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passkey_invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, approve_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  github TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, made TEXT);
CREATE TABLE IF NOT EXISTS confirmations (repo TEXT NOT NULL, number INTEGER NOT NULL, project TEXT NOT NULL, tx_id TEXT NOT NULL, sha TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL, policy TEXT NOT NULL, passkey_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, number, project, tx_id));
CREATE TABLE IF NOT EXISTS plan_confirmations (repo TEXT NOT NULL, number INTEGER NOT NULL, project TEXT NOT NULL, tx_id TEXT NOT NULL, sha TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL, policy TEXT NOT NULL, passkey_id TEXT NOT NULL, at INTEGER NOT NULL, from_list TEXT NOT NULL, author INTEGER NOT NULL,
  PRIMARY KEY (repo, number, project, tx_id, passkey_id));
CREATE INDEX IF NOT EXISTS plan_confirmations_by_passkey ON plan_confirmations (passkey_id);
`;

/**
 * Moves the confirmations of an earlier version, which kept one for each plan, to where a plan can have several. That
 * version finds none if it runs again, so it asks for them again.
 */
export function moveConfirmations(sql: SqlStorage): void {
  sql.exec(`INSERT OR IGNORE INTO plan_confirmations (repo, number, project, tx_id, sha, plan_sha256, policy, passkey_id, at, from_list, author)
    SELECT repo, number, project, tx_id, sha, plan_sha256, policy, passkey_id, at, '[]', 1 FROM confirmations`);
  sql.exec("DELETE FROM confirmations");
}

/** Columns added after the table was first created. */
export const PASSKEY_COLUMNS: [table: string, column: string, type: string][] = [
  ["passkeys", "github_id", "INTEGER"],
  ["passkeys", "github_login", "TEXT"],
  // 1 for an administrator's.
  ["passkeys", "admin", "INTEGER"],
];

const LINK_MS = 10 * 60_000;
const CHALLENGE_MS = 5 * 60_000;
/** How long an invitation can be used, and after that, how long the passkey made with it can be approved. */
const INVITE_MS = 24 * 3600_000;
/** The most links, and the most challenges, kept at once; the oldest go first. */
const MAX_PENDING = 1000;
/** The most invitations open at once. */
const MAX_INVITES = 100;

/** A GitHub account, as its owner showed by signing in. The id stays when the login changes. */
export interface Account {
  id: number;
  login: string;
}

/** What a link does once it is authorized. */
export type LinkAction =
  /** With github, for a person who signs in to GitHub with that login, whose passkey it then is. */
  | { type: "add"; name: string; github?: string }
  /** Ties a registered passkey to the GitHub account its owner signs in with. */
  | { type: "link"; id: string }
  | { type: "remove"; id: string }
  /** Replaces the settings stored as replaces, which require confirmations, by ones that do not or that change who must confirm. */
  | { type: "config"; config: CentralConfig; replaces: string | null };

/** What a challenge was sent for: a pull request's plans, a link's action, a new passkey, or approving an invited one. */
export type ChallengeKind = "confirm" | "link" | "create" | "approve";

export interface PasskeyRow extends PasskeyCredential {
  id: string;
  name: string;
  rp_id: string;
  created_at: number;
  created_by: string;
  last_used_at: number | null;
  /** The GitHub account of its owner; null for a passkey that was not linked to one. */
  github_id: number | null;
  github_login: string | null;
  /** 1 when it is an administrator's, which may invite and remove people on the page that lists who has access. */
  admin: number | null;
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
  /** The login of the GitHub account it belongs to. */
  github: string | null;
  /** Whether it is an administrator's: with it alone, people are invited and removed on the page that lists who has access. */
  admin: boolean;
}

/** An invitation as the API lists it. */
export interface InvitationInfo {
  id: string;
  name: string;
  /** The login of the GitHub account it is for. */
  github: string;
  created_at: string;
  created_by: string;
  expires_at: string;
  /** Whether its passkey was made, and waits for an approval. */
  used: boolean;
}

/** Who confirmed a plan: the passkey, by its id and name, and what the tenant's rules ask of its account. */
export interface Confirmer extends Person {
  passkey: string;
  name: string;
  at: number;
}

/** A plan that a passkey confirms: exactly this saved plan, at this commit, under these settings. */
export interface ConfirmedPlan {
  repo: string;
  number: number;
  project: string;
  state: string;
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

/** The passkey made with an invitation, which counts for nothing until it is approved. */
interface MadePasskey extends PasskeyCredential {
  alg: number;
  rp_id: string;
  account: Account;
  /** Shown once to the person who made it, and to whoever approves it. */
  code: string;
  at: number;
}

interface Invite {
  id: string;
  name: string;
  /** The login it is for. */
  github: string;
  actor: string;
  created_at: number;
  expires_at: number;
  /** The passkey made with it, or null until then. */
  made: MadePasskey | null;
}

type InviteRow = { [K in Exclude<keyof Invite, "made">]: Invite[K] } & { made: string | null };

/**
 * What a create challenge registers, and what allows it: a link or invitation not used yet, or a passkey that was just
 * used. account is the GitHub account that signed in for it.
 */
interface CreateData {
  link: string;
  allowed?: { name: string; actor: string; passkey: string };
  account?: Account;
}

/** The sign-in a link asks for: with this login, or with any account when it is null. as is who signed in for it. */
export interface SignIn {
  wants: string | null;
  as: string | null;
}

/** What the page of a link, an invitation or its approval shows. */
export type LinkView =
  | {
      type: "link";
      action: LinkAction;
      actor: string;
      root: boolean;
      name: string | null;
      passkeys: number;
      last: string | null;
      short: number | null;
      signIn: SignIn | null;
    }
  /** signIn is null once the invitation was used. */
  | { type: "invite"; actor: string; name: string; signIn: SignIn | null }
  | { type: "approve"; id: string; actor: string; name: string; github: string; passkeys: number; made: { login: string; code: string; at: number } | null };

/** What is lost with a passkey. */
export interface Removal {
  /** The host name that is left without a passkey, or null. */
  last: string | null;
  /** How many people a rule needs, when fewer are left with a passkey; otherwise null. */
  short: number | null;
}

/** What the passkeys need of the tenant's object. */
export interface PasskeyHooks {
  audit(actor: string, action: string, target: string, detail: string): void;
  /** The tenant's pull request settings as they are stored, or null when none are. */
  storedConfig(): string | null;
  setConfig(c: CentralConfig, actor: string): void;
  /** The most people that one of the tenant's rules needs to confirm a plan; 0 without rules. */
  peopleNeeded(): number;
  /** Called for each pull request with a confirmation that no longer counts. */
  voided(repo: string, number: number): void;
}

export const GONE = "this request expired or was already used";
/** Said for a tenant that does not exist too. */
export const UNREGISTERED = "this passkey is not registered for this tenant";
const SIGN_IN = "sign in to GitHub on this page first; a sign-in lasts 10 minutes";

/** Letters and digits that are not taken for one another when read out. */
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** A random code of six characters, to be read out. */
function randomCode(): string {
  let code = "";
  while (code.length < 6) {
    const [b] = crypto.getRandomValues(new Uint8Array(1));
    // Bytes past the last whole multiple would make some characters likelier.
    if (b! < 240) code += CODE_LETTERS[b! % CODE_LETTERS.length];
  }
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** The id of a passkey or an invitation, which a command line does not take for an option. */
function newId(): string {
  for (;;) {
    const id = randomId(9);
    if (!id.startsWith("-")) return id;
  }
}

/** A passkey in the audit log. */
export const passkeyActor = (k: { id: string; name: string; github_login: string | null }): string =>
  `passkey ${k.name} (${k.id})${k.github_login === null ? "" : ` of github:${k.github_login}`}`;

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

  /** How many GitHub accounts have a passkey, without the passkey except. */
  people(except = ""): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(DISTINCT github_id) AS n FROM passkeys WHERE id <> ?", except).one().n;
  }

  list(): PasskeyInfo[] {
    return this.rows().map((k) => ({
      id: k.id,
      name: k.name,
      rp_id: k.rp_id,
      created_at: new Date(k.created_at).toISOString(),
      created_by: k.created_by,
      last_used_at: k.last_used_at === null ? null : new Date(k.last_used_at).toISOString(),
      github: k.github_login,
      admin: k.admin === 1,
    }));
  }

  rows(): PasskeyRow[] {
    return this.sql.exec<PasskeyRow>("SELECT * FROM passkeys ORDER BY created_at, rowid").toArray();
  }

  /** The GitHub accounts, by id, that have a passkey. */
  accounts(): Set<number> {
    return new Set(this.rows().flatMap((k) => (k.github_id === null ? [] : [k.github_id])));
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

  /** The login of a GitHub user, without the @ that people write before it. */
  checkGitHub(login: unknown): string {
    const name = typeof login === "string" ? login.replace(/^@/, "") : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(name)) throw new HttpError(400, "github must be the login of a GitHub user");
    return name;
  }

  /** The login of a GitHub account that has a passkey. */
  loginOf(id: number): string {
    return this.sql.exec<{ login: string }>("SELECT github_login AS login FROM passkeys WHERE github_id = ?", id).toArray()[0]?.login ?? "";
  }

  /** Records the login that a GitHub account has now. */
  renamed(a: Account): void {
    this.sql.exec("UPDATE passkeys SET github_login = ? WHERE github_id = ?", a.login, a.id);
  }

  /** Removes a passkey. What it confirmed and was not applied yet must be confirmed again. */
  remove(id: string, actor: string): boolean {
    const k = this.get(id);
    if (!k) return false;
    const pulls = this.sql.exec<{ repo: string; number: number }>("SELECT DISTINCT repo, number FROM plan_confirmations WHERE passkey_id = ?", id).toArray();
    this.sql.exec("DELETE FROM passkeys WHERE id = ?", id);
    this.sql.exec("DELETE FROM plan_confirmations WHERE passkey_id = ?", id);
    this.hooks.audit(actor, "passkey.remove", id, k.name);
    for (const p of pulls) this.hooks.voided(p.repo, p.number);
    return true;
  }

  /** Makes a passkey an administrator's, or no longer one. Returns null when there is no such passkey. */
  setAdmin(id: string, admin: boolean, actor: string): PasskeyInfo | null {
    const k = this.get(id);
    if (!k) return null;
    if ((k.admin === 1) !== admin) {
      this.sql.exec("UPDATE passkeys SET admin = ? WHERE id = ?", admin ? 1 : null, id);
      this.hooks.audit(actor, admin ? "passkey.admin" : "passkey.admin.remove", id, k.name);
    }
    return this.list().find((x) => x.id === id)!;
  }

  /** What removing a passkey takes away that a warning should say. */
  removal(k: { id: string; rp_id: string }): Removal {
    // More than are left without the passkey, where there were enough with it.
    const needed = this.hooks.peopleNeeded();
    return { last: this.count(k.rp_id) === 1 ? k.rp_id : null, short: this.people(k.id) < needed && this.people() >= needed ? needed : null };
  }

  /** The registered passkey that an answer says it is of, before anything about the answer is checked. */
  claimed(answer: unknown, rpId: string): PasskeyRow {
    const credential = (answer as { id?: unknown } | null)?.id;
    const k = typeof credential === "string" ? this.sql.exec<PasskeyRow>("SELECT * FROM passkeys WHERE credential_id = ? AND rp_id = ?", credential, rpId).toArray()[0] : undefined;
    if (!k) throw new PasskeyError(UNREGISTERED);
    return k;
  }

  /**
   * Checks that a registered passkey signed the challenge on this address, and records its use. The passkey is read
   * again after the signature is checked: it may have been removed or used meanwhile.
   */
  async assert(answer: unknown, challenge: string, origin: string): Promise<PasskeyRow> {
    const rpId = new URL(origin).hostname;
    const k = this.claimed(answer, rpId);
    const counter = await verifyAssertion(answer, { challenge, origin, rpId, passkey: k });
    const now = this.get(k.id);
    if (!now) throw new PasskeyError("this passkey was removed");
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
   * What the page of a link, an invitation or its approval shows, or null when the link is no longer good. Looking
   * does not use it up. last and short say what is lost when the link removes a passkey (see Removal). signed is the
   * proof of a sign-in that the browser holds, if any.
   */
  async linkView(secret: string, origin: string, signed = ""): Promise<LinkView | null> {
    const hash = await sha256Hex(secret);
    const proof = await sha256Hex(signed);
    const wanted = this.signInOf(hash);
    const signIn = wanted && { ...wanted, as: this.account(proof, hash)?.login ?? null };
    const passkeys = this.count(new URL(origin).hostname);
    const l = this.link(hash);
    if (l) {
      const k = l.action.type === "remove" || l.action.type === "link" ? this.get(l.action.id) : null;
      const name = l.action.type === "add" ? l.action.name : (k?.name ?? null);
      const { last, short } = l.action.type === "remove" && k ? this.removal(k) : { last: null, short: null };
      return { type: "link", action: l.action, actor: l.actor, root: l.root, name, passkeys, last, short, signIn };
    }
    const i = this.invite("hash", hash);
    if (i) return { type: "invite", actor: i.actor, name: i.name, signIn };
    const a = this.invite("approve_hash", hash);
    return a && { type: "approve", id: a.id, actor: a.actor, name: a.name, github: a.github, passkeys, made: a.made && { login: a.made.account.login, code: a.made.code, at: a.made.at } };
  }

  // ---- signing in to GitHub ------------------------------------------------

  /** The login that a link or invitation, by its hash, asks to sign in with, null for any; or null when it asks for none. */
  private signInOf(hash: string): { wants: string | null } | null {
    const l = this.link(hash);
    if (l?.action.type === "add" && l.action.github) return { wants: l.action.github };
    if (l?.action.type === "link") return { wants: null };
    const i = this.invite("hash", hash);
    return i && !i.made ? { wants: i.github } : null;
  }

  /** The sign-in that the page of a link asks for, or null. */
  async signInFor(secret: string): Promise<{ wants: string | null } | null> {
    return this.signInOf(await sha256Hex(secret));
  }

  /**
   * Records that a person signed in to GitHub for a link, and returns the proof their browser keeps, which counts for
   * that link only; or the login that the link wants instead. null when the link asks for no sign-in any more.
   */
  async signedIn(secret: string, account: Account): Promise<{ signed: string } | { wants: string } | null> {
    const hash = await sha256Hex(secret);
    const signed = randomSecret();
    const proof = await sha256Hex(signed);
    const s = this.signInOf(hash);
    if (!s) return null;
    if (s.wants !== null && s.wants.toLowerCase() !== account.login.toLowerCase()) return { wants: s.wants };
    const now = Date.now();
    this.sql.exec("DELETE FROM passkey_signins WHERE expires_at <= ?", now);
    this.sql.exec("INSERT INTO passkey_signins (hash, link, github_id, github_login, expires_at) VALUES (?, ?, ?, ?, ?)", proof, hash, account.id, account.login, now + LINK_MS);
    this.sql.exec("DELETE FROM passkey_signins WHERE rowid <= (SELECT MAX(rowid) FROM passkey_signins) - ?", MAX_PENDING);
    return { signed };
  }

  /** The account that signed in for a link, by the hashes of the browser's proof and of the link. */
  private account(proof: string, link: string): Account | null {
    return (
      this.sql
        .exec<{ id: number; login: string }>("SELECT github_id AS id, github_login AS login FROM passkey_signins WHERE hash = ? AND link = ? AND expires_at > ?", proof, link, Date.now())
        .toArray()[0] ?? null
    );
  }

  // ---- invitations -----------------------------------------------------------

  /**
   * Invites the owner of a GitHub account to make a passkey, from anywhere. It is made with one link and approved with
   * the other, by someone with a registered passkey; until then it counts for nothing, so it is not in passkeys. still
   * is asked after the last wait, and throws when the invitation may not be made any more.
   */
  async createInvite(name: string, github: string, actor: string, still: () => void = () => undefined): Promise<{ id: string; ticket: string; approve: string; expires_at: string }> {
    const [ticket, approve, id] = [randomSecret(), randomSecret(), newId()];
    const [hash, approveHash] = [await sha256Hex(ticket), await sha256Hex(approve)];
    const now = Date.now();
    still();
    if (this.invitations().length >= MAX_INVITES) throw new HttpError(409, `${MAX_INVITES} invitations are open, the most there can be; remove some first`);
    this.sql.exec(
      "INSERT INTO passkey_invites (id, hash, approve_hash, name, github, actor, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, hash, approveHash, name, github, actor, now, now + INVITE_MS,
    );
    this.hooks.audit(actor, "passkey.invite", id, `${name}, for github:${github}`);
    return { id, ticket, approve, expires_at: new Date(now + INVITE_MS).toISOString() };
  }

  /** Throws when nobody could approve a passkey that an invitation of this origin makes. */
  checkInvite(origin: string): void {
    const { hostname } = new URL(origin);
    if (!this.count(hostname)) throw new HttpError(403, `an invited passkey is approved with a registered one, and none is registered for ${hostname}; register the first with tofugraph passkeys add, using the root key`);
  }

  invitations(): InvitationInfo[] {
    this.sql.exec("DELETE FROM passkey_invites WHERE expires_at <= ?", Date.now());
    return this.sql
      .exec<InviteRow>("SELECT * FROM passkey_invites ORDER BY created_at, rowid")
      .toArray()
      .map((i) => ({
        id: i.id,
        name: i.name,
        github: i.github,
        created_at: new Date(i.created_at).toISOString(),
        created_by: i.actor,
        expires_at: new Date(i.expires_at).toISOString(),
        used: i.made !== null,
      }));
  }

  /** The passkeys that were made with invitations and wait for an approval, by the invitation's id. */
  waiting(): Map<string, { login: string; code: string; at: number }> {
    const rows = this.sql.exec<{ id: string; made: string }>("SELECT id, made FROM passkey_invites WHERE made IS NOT NULL AND expires_at > ?", Date.now()).toArray();
    return new Map(
      rows.map((r) => {
        const made = JSON.parse(r.made) as MadePasskey;
        return [r.id, { login: made.account.login, code: made.code, at: made.at }];
      }),
    );
  }

  /** Withdraws an invitation, with the passkey made with it that was not approved. */
  cancelInvite(id: string, actor: string): boolean {
    const i = this.invite("id", id);
    if (!i) return false;
    this.sql.exec("DELETE FROM passkey_invites WHERE id = ?", id);
    this.hooks.audit(actor, "passkey.invite.cancel", id, `${i.name}, for github:${i.github}`);
    return true;
  }

  private invite(by: "id" | "hash" | "approve_hash", value: string): Invite | null {
    const r = this.sql.exec<InviteRow>(`SELECT * FROM passkey_invites WHERE ${by} = ? AND expires_at > ?`, value, Date.now()).toArray()[0];
    return r ? { ...r, made: r.made === null ? null : (JSON.parse(r.made) as MadePasskey) } : null;
  }

  private known(credential: string): boolean {
    return this.sql.exec("SELECT 1 FROM passkeys WHERE credential_id = ?", credential).toArray().length > 0;
  }

  /** Keeps the passkey made with an invitation until it is approved. Nothing is awaited here, so an invitation makes only one. */
  private made(c: PasskeyCredential & { alg: number }, rpId: string, hash: string, account: Account): { title: string; done: string; code: string } {
    const i = this.invite("hash", hash);
    if (!i || i.made) throw new PasskeyError(GONE);
    if (this.known(c.credential_id)) throw new PasskeyError("this passkey is already registered");
    const made: MadePasskey = { ...c, rp_id: rpId, account, code: randomCode(), at: Date.now() };
    this.sql.exec("UPDATE passkey_invites SET made = ?, expires_at = ? WHERE id = ?", JSON.stringify(made), made.at + INVITE_MS, i.id);
    this.hooks.audit(`github:${account.login} (${account.id})`, "passkey.invite.use", i.id, i.name);
    return {
      title: "Passkey created",
      done: "One step is left. Tell the person who invited you this code, in a call or in person, so that they can approve your passkey. It is shown only now.",
      code: made.code,
    };
  }

  /** Registers the passkey made with an invitation, by its id or the hash of its link's secret, once a registered passkey approved it. */
  approve(by: "id" | "approve_hash", value: string, k: PasskeyRow): { title: string; done: string } {
    const i = this.invite(by, value);
    if (!i?.made) throw new PasskeyError(GONE);
    if (this.known(i.made.credential_id)) throw new PasskeyError("this passkey is already registered");
    this.sql.exec("DELETE FROM passkey_invites WHERE id = ?", i.id);
    const approver = passkeyActor(k);
    this.insert(i.made, i.made.rp_id, i.name, i.actor === approver ? approver : `${i.actor}, with ${approver}`, i.made.account);
    return { title: "Passkey approved", done: `Passkey ${i.name} of @${i.made.account.login} was approved. It can now confirm plans.` };
  }

  // ---- what a link's page asks and is answered -----------------------------------

  /** exclude names the passkeys that the browser must not make again: of the rpId, or only the account's when mine is set. */
  private createOptions(name: string, rpId: string, data: CreateData, mine = false) {
    return creationOptions({
      challenge: this.challenge("create", data),
      rpId,
      // A new id each time: a passkey for the same id would replace the one an authenticator already has.
      userId: randomSecret(),
      userName: `${this.tenant()}: ${name}`,
      exclude: this.sql
        .exec<{ credential_id: string }>("SELECT credential_id FROM passkeys WHERE rp_id = ? AND (? = 0 OR github_id = ?)", rpId, mine ? 1 : 0, data.account?.id ?? null)
        .toArray()
        .map((k) => k.credential_id),
    });
  }

  /** The account that a link's page has to show a sign-in of, or undefined when the link asks for none. */
  private signedAccount(proof: string, hash: string): Account | undefined {
    if (!this.signInOf(hash)) return undefined;
    const a = this.account(proof, hash);
    if (!a) throw new PasskeyError(SIGN_IN);
    return a;
  }

  /**
   * What the browser is asked first: a new passkey for an invitation or a link of the root key that adds one, else a
   * registered passkey. Where the link asks for a sign-in to GitHub, signed is its proof.
   */
  async linkOptions(secret: string, origin: string, signed = ""): Promise<{ kind: "create" | "get"; options: { challenge: string } }> {
    const rpId = new URL(origin).hostname;
    const hash = await sha256Hex(secret);
    const proof = await sha256Hex(signed);
    const invited = this.invite("hash", hash);
    // An invited person is not told of the passkeys of others.
    if (invited && !invited.made) return { kind: "create", options: this.createOptions(invited.name, rpId, { link: hash, account: this.signedAccount(proof, hash) }, true) };
    const l = this.link(hash);
    const approves = !!this.invite("approve_hash", hash)?.made;
    if (!l && !approves) throw new PasskeyError(GONE);
    const account = this.signedAccount(proof, hash);
    if (l?.root && l.action.type === "add") return { kind: "create", options: this.createOptions(l.action.name, rpId, { link: hash, account }) };
    if (!this.count(rpId)) throw new PasskeyError(`no passkey is registered for ${rpId}`);
    return { kind: "get", options: requestOptions({ challenge: this.challenge(approves ? "approve" : "link", { link: hash }), rpId }) };
  }

  /**
   * Takes the browser's answer to a link's page, and returns what was done, with a title for it. A registered
   * passkey's answer uses the link up and does what it is for; to add a passkey, that is a second question, which only
   * this answer's browser gets.
   */
  async linkAnswer(secret: string, answer: unknown, origin: string, signed = ""): Promise<{ title: string; done: string; code?: string } | { next: { challenge: string } }> {
    const rpId = new URL(origin).hostname;
    const hash = await sha256Hex(secret);
    const proof = await sha256Hex(signed);
    const t = this.take<CreateData>(answer, "link", "create", "approve");
    if (t.data.link !== hash) throw new PasskeyError(GONE);
    if (t.kind === "create") {
      const c = await verifyRegistration(answer, { challenge: t.challenge, origin, rpId });
      const { account } = t.data;
      // The browser that signed in is the one that makes the passkey.
      if (account && this.account(proof, hash)?.id !== account.id) throw new PasskeyError(SIGN_IN);
      if (account && this.invite("hash", hash)) return this.made(c, rpId, hash, account);
      return { title: "Passkey registered", done: this.register(c, rpId, t.data) };
    }
    const k = await this.assert(answer, t.challenge, origin);
    if (t.kind === "approve") return this.approve("approve_hash", hash, k);
    const account = this.signedAccount(proof, hash);
    const asked = this.link(hash)?.action;
    // The link stays good for the passkey it is for.
    if (asked?.type === "link" && asked.id !== k.id) throw new PasskeyError(`this is passkey ${k.name}, and the link is for another one`);
    const l = this.takeLink(hash);
    const actor = `${l.actor}, with ${passkeyActor(k)}`;
    const a = l.action;
    if (a.type === "add") return { next: this.createOptions(a.name, rpId, { link: hash, account, allowed: { name: a.name, actor, passkey: k.id } }) };
    if (a.type === "link") {
      if (!account || this.get(k.id)?.github_id !== null) throw new PasskeyError("this passkey is linked to a GitHub account already");
      this.sql.exec("UPDATE passkeys SET github_id = ?, github_login = ? WHERE id = ?", account.id, account.login, k.id);
      this.hooks.audit(actor, "passkey.link", k.id, `${k.name}, to github:${account.login} (${account.id})`);
      return { title: "Passkey linked", done: `Passkey ${k.name} now belongs to @${account.login}.` };
    }
    if (a.type === "remove") {
      const name = this.get(a.id)?.name;
      if (!this.remove(a.id, actor)) throw new PasskeyError("that passkey was already removed");
      return { title: "Passkey removed", done: `Passkey ${name} was removed.` };
    }
    if (this.hooks.storedConfig() !== a.replaces) throw new PasskeyError("the tenant's settings changed after this link was made");
    this.hooks.setConfig(a.config, actor);
    return { title: "Settings changed", done: `The settings were changed.${a.config.require.includes("confirmed") ? "" : " Applies no longer need a passkey confirmation."}` };
  }

  /** Stores a new passkey, if what allows it still stands. Nothing is awaited here, so a link registers only one. */
  private register(c: PasskeyCredential & { alg: number }, rpId: string, d: CreateData): string {
    let by = d.allowed;
    if (by && !this.get(by.passkey)) throw new PasskeyError("the passkey that allowed this was removed");
    if (this.known(c.credential_id)) throw new PasskeyError("this passkey is already registered");
    if (!by) {
      const l = this.takeLink(d.link);
      if (!l.root || l.action.type !== "add") throw new PasskeyError(GONE);
      by = { name: l.action.name, actor: l.actor, passkey: "" };
    }
    this.insert(c, rpId, by.name, by.actor, d.account);
    return `Passkey ${by.name} was registered${d.account ? ` for @${d.account.login}` : ""}.`;
  }

  private insert(c: PasskeyCredential & { alg: number }, rpId: string, name: string, actor: string, account?: Account): void {
    const id = newId();
    this.sql.exec(
      `INSERT INTO passkeys (id, credential_id, public_key, alg, counter, name, rp_id, created_at, created_by, github_id, github_login)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, c.credential_id, c.public_key, c.alg, c.counter, name, rpId, Date.now(), actor, account?.id ?? null, account?.login ?? null,
    );
    this.hooks.audit(actor, "passkey.add", id, `${name}${account ? `, of github:${account.login} (${account.id})` : ""}`);
  }

  // ---- confirmations -------------------------------------------------------

  /** Records that a passkey confirmed these plans, and what the rules ask of its account. */
  confirm(plans: ConfirmedPlan[], k: { id: string }, p: Pick<Person, "from" | "author">): void {
    for (const w of plans) {
      this.sql.exec(
        `INSERT INTO plan_confirmations (repo, number, project, tx_id, sha, plan_sha256, policy, passkey_id, at, from_list, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, number, project, tx_id, passkey_id) DO UPDATE SET sha = excluded.sha, plan_sha256 = excluded.plan_sha256, policy = excluded.policy,
           at = excluded.at, from_list = excluded.from_list, author = excluded.author`,
        w.repo, w.number, w.project, w.tx_id, w.sha, w.plan_sha256, w.policy, k.id, Date.now(), JSON.stringify(p.from), p.author ? 1 : 0,
      );
    }
  }

  /** Ends the confirmation that a passkey gave of a plan. why is for the audit log. */
  unconfirm(p: ConfirmedPlan, passkey: string, why: string): void {
    this.sql.exec("DELETE FROM plan_confirmations WHERE repo = ? AND number = ? AND project = ? AND tx_id = ? AND passkey_id = ?", p.repo, p.number, p.project, p.tx_id, passkey);
    this.hooks.audit("tofugraph", "pull.unconfirm", `${p.repo}#${p.number}`, `${p.project} (transaction ${p.tx_id}): ${why}`);
    this.hooks.voided(p.repo, p.number);
  }

  /** Who confirmed exactly this plan, the first one first. A passkey that was removed since confirms nothing. */
  confirmers(p: ConfirmedPlan): Confirmer[] {
    return this.sql
      .exec<{ id: string; name: string; github_id: number | null; github_login: string | null; at: number; from_list: string; author: number }>(
        `SELECT k.id, k.name, k.github_id, k.github_login, c.at, c.from_list, c.author FROM plan_confirmations c JOIN passkeys k ON k.id = c.passkey_id
           WHERE c.repo = ? AND c.number = ? AND c.project = ? AND c.tx_id = ? AND c.sha = ? AND c.plan_sha256 = ? AND c.policy = ? ORDER BY c.at, c.rowid`,
        p.repo, p.number, p.project, p.tx_id, p.sha, p.plan_sha256, p.policy,
      )
      .toArray()
      .map((r) => ({
        passkey: r.id,
        name: r.name,
        at: r.at,
        account: r.github_id === null ? null : { id: r.github_id, login: r.github_login! },
        from: JSON.parse(r.from_list) as string[],
        author: r.author !== 0,
      }));
  }
}
