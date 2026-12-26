// The page that lists who has access to a tenant, kept in its TenantDO: what it asks a passkey for, and what it shows
// and does once one was used. There is no session: each thing it does takes the passkey again.

import type { Env } from "../env";
import { base64url, fromBase64, randomSecret, timingSafeEqual } from "../lib/crypto";
import { HttpError } from "../lib/http";
import type { ConfirmationRule } from "../lib/orch/config";
import { signInOrigin } from "../lib/signin";
import { answeredChallenge, PasskeyError, requestOptions } from "../lib/webauthn";
import type { Orchestrator, Reach } from "./orchestrator";
import { GONE, passkeyActor, UNREGISTERED, type Account, type InvitationInfo, type PasskeyRow, type Passkeys, type Removal } from "./passkeys";
import type { KeyInfo } from "./tenant";

export const ACCESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS access_secret (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_used (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
`;

/** What the page does with a passkey. Everything but opening it needs an administrator's. */
export type AccessAction =
  | { type: "open" }
  | { type: "invite"; github: string; name: string }
  /** Registers the passkey that was made with an invitation. */
  | { type: "approve"; id: string }
  | { type: "withdraw"; id: string }
  | { type: "remove"; id: string };

/** A passkey as the page lists it. */
export interface AccessPasskey extends Removal {
  id: string;
  name: string;
  /** The host name it works on, when that is not the page's. */
  host: string | null;
  last_used_at: number | null;
  admin: boolean;
  /** Whether it is the only administrator's. */
  only_admin: boolean;
  /** Whether it is the one that was just used. */
  mine: boolean;
}

/** Someone with a passkey, or who can write to a repository; or, without an account, the owner of one passkey. */
export interface AccessPerson {
  account: Account | null;
  passkeys: AccessPasskey[];
  /** The repositories the account can write to, as far as they were read. */
  repos: string[];
}

export interface AccessView {
  opened: { passkey: string; github: string | null; admin: boolean; at: number };
  people: AccessPerson[];
  /** What GitHub did not say, or why it could not be asked; see Reach. */
  unread: string[];
  long: string[];
  failed: string | null;
  /** Whether GitHub was asked, and there is no repository whose pull requests may reach the tenant's states. */
  unreached: boolean;
  /** What the tenant's settings ask of an apply, or null when they cannot be read. */
  settings: { confirmed: boolean; teams: string[]; rules: ConfirmationRule[] } | null;
  /** made is the passkey that waits for an approval, which only an administrator is shown. */
  invitations: (InvitationInfo & { made: { login: string; code: string; at: number } | null })[];
  keys: KeyInfo[];
  /** How many admin keys there are for every tenant of the server. */
  server_keys: number;
}

/** What was done, if anything, and who has access now: null once the passkey that asked removed itself. */
export interface AccessAnswer {
  did: { title: string; done: string; ticket?: { origin: string; secret: string; login: string } } | null;
  view: AccessView | null;
}

const CHALLENGE_MS = 5 * 60_000;
const NONCE = 16;
const STAMP = 6;
const MAC = 32;

const enc = new TextEncoder();

export class Access {
  constructor(
    private readonly sql: SqlStorage,
    private readonly passkeys: Passkeys,
    private readonly orch: Orchestrator,
    private readonly env: Env,
    private readonly tenant: () => string,
    private readonly keys: () => KeyInfo[],
    private readonly audit: (actor: string, action: string, target: string, detail: string) => void,
  ) {}

  /** Checks what a page asks for, and leaves out what is not part of it, so that a challenge is for all of it. */
  private action(v: unknown): AccessAction {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    if (o.type === "open") return { type: "open" };
    if (o.type === "invite") {
      const github = this.passkeys.checkGitHub(o.github);
      return { type: "invite", github, name: this.passkeys.checkName(o.name === undefined || o.name === "" ? github : o.name) };
    }
    if (o.type === "approve" || o.type === "withdraw" || o.type === "remove") {
      if (typeof o.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(o.id)) throw new HttpError(400, "id must be the id of a passkey or an invitation");
      return { type: o.type, id: o.id };
    }
    throw new HttpError(400, "unknown action");
  }

  // ---- challenges --------------------------------------------------------

  // Anyone can guess the page's address, so asking for a challenge stores nothing: that would let them push the ones
  // of others out. A challenge instead carries when it ends and a MAC over that and what it is for, and only one that
  // a registered passkey answered is remembered as used.

  private async mac(head: Uint8Array, a: AccessAction): Promise<Uint8Array> {
    this.sql.exec("INSERT OR IGNORE INTO access_secret (id, secret) VALUES (1, ?)", randomSecret());
    const { secret } = this.sql.exec<{ secret: string }>("SELECT secret FROM access_secret WHERE id = 1").one();
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${base64url(head)}.${JSON.stringify(a)}`)));
  }

  private async challenge(a: AccessAction): Promise<string> {
    const head = crypto.getRandomValues(new Uint8Array(NONCE + STAMP));
    const expires_at = Date.now() + CHALLENGE_MS;
    const view = new DataView(head.buffer);
    view.setUint16(NONCE, Math.floor(expires_at / 2 ** 32));
    view.setUint32(NONCE + 2, expires_at % 2 ** 32);
    const out = new Uint8Array(NONCE + STAMP + MAC);
    out.set(head);
    out.set(await this.mac(head, a), NONCE + STAMP);
    return base64url(out);
  }

  /** The challenge that an answer names, if this object made it for this action and its time is not over. */
  private async answered(answer: unknown, a: AccessAction): Promise<{ challenge: string; nonce: string; expires_at: number }> {
    const challenge = answeredChallenge(answer);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(fromBase64(challenge));
    } catch {
      throw new PasskeyError(GONE);
    }
    // Decoding takes other spellings of the same bytes too, and one of them would be used once more.
    if (bytes.length !== NONCE + STAMP + MAC || base64url(bytes) !== challenge) throw new PasskeyError(GONE);
    const head = bytes.slice(0, NONCE + STAMP);
    const view = new DataView(head.buffer);
    const expires_at = view.getUint16(NONCE) * 2 ** 32 + view.getUint32(NONCE + 2);
    if (!timingSafeEqual(base64url(await this.mac(head, a)), base64url(bytes.slice(NONCE + STAMP))) || expires_at <= Date.now()) throw new PasskeyError(GONE);
    return { challenge, nonce: base64url(head.slice(0, NONCE)), expires_at };
  }

  /** Remembers that a challenge was used, until its time is over. Throws when it was before. */
  private use(nonce: string, expires_at: number): void {
    const now = Date.now();
    this.sql.exec("DELETE FROM access_used WHERE expires_at <= ?", now);
    if (expires_at <= now || this.sql.exec("SELECT 1 FROM access_used WHERE nonce = ?", nonce).toArray().length) throw new PasskeyError(GONE);
    this.sql.exec("INSERT INTO access_used (nonce, expires_at) VALUES (?, ?)", nonce, expires_at);
  }

  // ---- asking and answering ------------------------------------------------

  /** fresh is set for a tenant that does not exist, whose challenge looks the same. */
  async options(v: unknown, origin: string, fresh: boolean) {
    const a = this.action(v);
    const challenge = fresh ? base64url(crypto.getRandomValues(new Uint8Array(NONCE + STAMP + MAC))) : await this.challenge(a);
    return { kind: "get" as const, options: requestOptions({ challenge, rpId: new URL(origin).hostname }) };
  }

  /**
   * Does what a page asked for, once a passkey signed it. The passkey is known first, so that the answer to anyone
   * without one is the same for a tenant that does not exist. Everything that waits comes before what is done, and
   * whether the passkey still may is checked again after it.
   */
  async answer(v: unknown, answer: unknown, origin: string, fresh: boolean): Promise<AccessAnswer> {
    const a = this.action(v);
    if (fresh) throw new PasskeyError(UNREGISTERED);
    const rpId = new URL(origin).hostname;
    this.passkeys.claimed(answer, rpId);
    const c = await this.answered(answer, a);
    const { id } = await this.passkeys.assert(answer, c.challenge, origin);
    this.use(c.nonce, c.expires_at);
    // Before GitHub is asked for it.
    if (a.type !== "open") this.administrator(id);
    const root = this.env.ROOT.getByName("root");
    const serverKeys = (await root.listAdminKeys()).length;
    const inviteAt = a.type === "invite" ? await signInOrigin(this.env) : "";
    let reach: Reach = { repos: [], unread: [], long: [] };
    let failed: string | null = null;
    try {
      reach = await this.orch.reach();
    } catch (e) {
      if (!(e instanceof HttpError)) console.error("reading who can write to a tenant's repositories", e);
      failed = e instanceof HttpError ? e.message : "it could not be read who can write to the tenant's repositories";
    }
    const allowed = () => {
      const k = a.type === "open" ? this.registered(id) : this.administrator(id);
      this.writes(k, reach, failed);
      return k;
    };
    const did = await this.act(a, allowed, inviteAt);
    const now = this.passkeys.get(id);
    return { did, view: now && this.view(now, rpId, reach, failed, serverKeys) };
  }

  private registered(id: string): PasskeyRow {
    const k = this.passkeys.get(id);
    if (!k) throw new PasskeyError("this passkey was removed");
    return k;
  }

  private administrator(id: string): PasskeyRow {
    const k = this.registered(id);
    if (k.admin !== 1) throw new HttpError(403, `passkey ${k.name} is not an administrator's, so it can only open this page; the root key makes it one with tofugraph passkeys admin ${k.id}`);
    return k;
  }

  /** Refuses the passkey of an account that can write to none of the tenant's repositories, or when GitHub did not say so. */
  private writes(k: PasskeyRow, reach: Reach, failed: string | null): void {
    if (k.github_id === null || reach.repos.some((r) => r.writers.some((w) => w.id === k.github_id))) return;
    const t = this.tenant();
    if (failed !== null || reach.unread.length) {
      throw new HttpError(502, `GitHub did not say whether @${k.github_login} can write to a repository of ${t}${failed === null ? "" : ` (${failed})`}; until it does, use the tofugraph passkeys commands`);
    }
    if (!reach.repos.length) throw new HttpError(403, `this passkey belongs to @${k.github_login}, and no repository with the GitHub App may reach the states of ${t}; the settings repos and repo_states say which may`);
    throw new HttpError(403, `this passkey belongs to @${k.github_login}, who can write to none of the repositories of ${t}`);
  }

  /** allowed is called right before anything is done, and throws when the passkey may not do it. */
  private async act(a: AccessAction, allowed: () => PasskeyRow, inviteAt: string): Promise<AccessAnswer["did"]> {
    if (a.type === "invite") {
      const actor = passkeyActor(allowed());
      const { ticket } = await this.passkeys.createInvite(a.name, a.github, actor, () => {
        allowed();
        this.passkeys.checkInvite(inviteAt);
      });
      return { title: `@${a.github} is invited`, done: "", ticket: { origin: inviteAt, secret: ticket, login: a.github } };
    }
    const k = allowed();
    const actor = passkeyActor(k);
    if (a.type === "open") {
      this.audit(actor, "access.view", this.tenant(), "");
      return null;
    }
    if (a.type === "approve") return this.passkeys.approve("id", a.id, k);
    if (a.type === "withdraw") {
      if (!this.passkeys.cancelInvite(a.id, actor)) throw new HttpError(404, "that invitation was already used, withdrawn or expired");
      return { title: "Invitation withdrawn", done: "Its link does nothing any more." };
    }
    const name = this.passkeys.get(a.id)?.name;
    if (!this.passkeys.remove(a.id, actor)) throw new HttpError(404, "that passkey was already removed");
    return { title: "Passkey removed", done: `Passkey ${name} was removed. Access to the repositories on GitHub stays as it is.` };
  }

  // ---- what the page shows ---------------------------------------------------

  private view(k: PasskeyRow, rpId: string, reach: Reach, failed: string | null, serverKeys: number): AccessView {
    const admin = k.admin === 1;
    const rows = this.passkeys.rows();
    const admins = rows.filter((x) => x.admin === 1).length;
    const people = new Map<number, AccessPerson>();
    const person = (a: Account) => {
      const p = people.get(a.id) ?? { account: a, passkeys: [], repos: [] };
      people.set(a.id, p);
      return p;
    };
    const strangers: AccessPerson[] = [];
    for (const x of rows) {
      const shown: AccessPasskey = {
        id: x.id,
        name: x.name,
        host: x.rp_id === rpId ? null : x.rp_id,
        last_used_at: x.last_used_at,
        admin: x.admin === 1,
        only_admin: x.admin === 1 && admins === 1,
        mine: x.id === k.id,
        ...this.passkeys.removal(x),
      };
      if (x.github_id === null) strangers.push({ account: null, passkeys: [shown], repos: [] });
      else person({ id: x.github_id, login: x.github_login! }).passkeys.push(shown);
    }
    for (const r of reach.repos) for (const w of r.writers) person(w).repos.push(r.name);
    const by = (p: AccessPerson) => p.account!.login.toLowerCase();
    const listed = [...people.values()].sort((a, b) => Number(!a.passkeys.length) - Number(!b.passkeys.length) || (by(a) < by(b) ? -1 : 1));
    const waiting = this.passkeys.waiting();
    const central = this.orch.storedCentral();
    return {
      opened: { passkey: k.name, github: k.github_login, admin, at: Date.now() },
      people: [...listed.filter((p) => p.passkeys.length), ...strangers, ...listed.filter((p) => !p.passkeys.length)],
      unread: reach.unread,
      long: reach.long,
      failed,
      unreached: failed === null && !reach.repos.length && !reach.unread.length,
      settings: "error" in central ? null : { confirmed: central.config.require.includes("confirmed"), teams: central.config.apply_teams, rules: central.config.confirmations ?? [] },
      invitations: this.passkeys.invitations().map((i) => ({ ...i, made: admin ? (waiting.get(i.id) ?? null) : null })),
      keys: this.keys(),
      server_keys: serverKeys,
    };
  }
}
