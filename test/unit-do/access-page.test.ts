// What the page that lists who has access asks a passkey for and does with it, on an in-memory database, and which
// repositories it reads.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Access, ACCESS_SCHEMA } from "../../src/do/access";
import type { Reach } from "../../src/do/orchestrator";
import { PASSKEY_SCHEMA, Passkeys } from "../../src/do/passkeys";
import type { Env } from "../../src/env";
import { GitHubError } from "../../src/lib/github";
import { Passkey } from "../authenticator";
import { addPull, orchDb, sqlStorage } from "./orchdb";

const origin = "https://tofugraph.example";
const ALICE = { id: 501, login: "alice" };
const OPEN = { type: "open" };

function store() {
  const db = new DatabaseSync(":memory:");
  const sql = sqlStorage(db);
  for (const s of (PASSKEY_SCHEMA + ACCESS_SCHEMA).split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(s);
  const log: string[] = [];
  const audit = (actor: string, action: string, target: string, detail: string) => void log.push(`${actor} ${action} ${target} ${detail}`);
  const github = { needed: 0, reach: async (): Promise<Reach> => ({ repos: [{ name: "acme/infra", writers: [ALICE] }], unread: [], long: [] }) };
  const p = new Passkeys(sql, () => "acme", { audit, storedConfig: () => null, setConfig: () => undefined, peopleNeeded: () => github.needed, voided: () => undefined });
  const orch = { reach: () => github.reach(), storedCentral: () => ({ config: { require: ["confirmed"], apply_teams: [] } }) };
  const app = { public_url: origin, client_id: "x", client_secret: "y" };
  const env = { ROOT: { getByName: () => ({ listAdminKeys: async () => [], gitHubApp: async () => app }) } } as unknown as Env;
  const access = new Access(sql, p, orch as never, env, () => "acme", () => [], audit);
  return { db, p, access, log, github };
}
type Store = ReturnType<typeof store>;

/** Registers a passkey, as its row would be: of an account or none, an administrator's or not. */
async function enrol(s: Store, name: string, account: typeof ALICE | null = null, admin = false) {
  const k = new Passkey(origin);
  const secret = await s.p.createLink({ type: "add", name }, "root", true);
  await s.p.linkAnswer(secret, k.create((await s.p.linkOptions(secret, origin)).options), origin);
  const { id } = s.p.list().at(-1)!;
  if (account) s.db.prepare("UPDATE passkeys SET github_id = ?, github_login = ? WHERE id = ?").run(account.id, account.login, id);
  if (admin) s.p.setAdmin(id, true, "root");
  s.log.length = 0;
  return { k, id };
}

const use = async (s: Store, k: Passkey, action: unknown, lies = {}) => s.access.answer(action, k.get((await s.access.options(action, origin, false)).options, lies), origin, false);
const GONE = /expired or was already used/;

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("a challenge of the page", () => {
  it("works once, for five minutes", async () => {
    const s = store();
    const { k } = await enrol(s, "laptop");
    const { options } = await s.access.options(OPEN, origin, false);
    const answer = k.get(options);
    expect((await s.access.answer(OPEN, answer, origin, false)).view!.opened).toMatchObject({ passkey: "laptop", admin: false });
    await expect(s.access.answer(OPEN, answer, origin, false)).rejects.toThrow(GONE);
    // Also when both arrive at once.
    const twice = k.get((await s.access.options(OPEN, origin, false)).options);
    const both = await Promise.allSettled([s.access.answer(OPEN, twice, origin, false), s.access.answer(OPEN, twice, origin, false)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);

    const late = k.get((await s.access.options(OPEN, origin, false)).options);
    vi.setSystemTime(Date.now() + 5 * 60_000 - 1);
    const inTime = await s.access.options(OPEN, origin, false);
    expect((await s.access.answer(OPEN, late, origin, false)).view).toBeTruthy();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await expect(s.access.answer(OPEN, k.get(inTime.options), origin, false)).rejects.toThrow(GONE);
    expect(s.log.filter((x) => x.includes("access.view"))).toHaveLength(3);
  });

  it("is for one action, whole", async () => {
    const s = store();
    const { k, id } = await enrol(s, "laptop", null, true);
    const other = await enrol(s, "phone");
    const asks = [OPEN, { type: "remove", id }, { type: "remove", id: other.id }, { type: "withdraw", id }, { type: "approve", id }, { type: "invite", github: "bob" }, { type: "invite", github: "bob", name: "bob-laptop" }, { type: "invite", github: "eve" }];
    for (const asked of asks) {
      const { options } = await s.access.options(asked, origin, false);
      for (const done of asks) if (done !== asked) await expect(s.access.answer(done, k.get(options), origin, false)).rejects.toThrow(GONE);
    }
    expect(s.p.list()).toHaveLength(2);
    expect(s.p.invitations()).toEqual([]);
    expect(s.log).toEqual([]);
  });

  it("must be one that this tenant made, as it made it", async () => {
    const s = store();
    const { k } = await enrol(s, "laptop");
    const { challenge } = (await s.access.options(OPEN, origin, false)).options;
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{72}$/);
    const flip = (i: number) => challenge.slice(0, i) + (challenge[i] === "A" ? "B" : "A") + challenge.slice(i + 1);
    const elsewhere = (await store().access.options(OPEN, origin, false)).options.challenge;
    const nobody = (await s.access.options(OPEN, origin, true)).options.challenge;
    expect(nobody).toMatch(/^[A-Za-z0-9_-]{72}$/);
    for (const c of ["", "A", "!", flip(0), flip(22), flip(29), flip(71), `${challenge}=`, `${challenge}AAAA`, elsewhere, nobody]) {
      await expect(s.access.answer(OPEN, k.get({ challenge: c }), origin, false), c).rejects.toThrow(GONE);
    }
    // The other spelling of base64 decodes to the same bytes.
    vi.setSystemTime(Date.now() + 1);
    let spelled = "";
    while (!/[-_]/.test(spelled)) spelled = (await s.access.options(OPEN, origin, false)).options.challenge;
    await expect(s.access.answer(OPEN, k.get({ challenge: spelled.replace(/-/g, "+").replace(/_/g, "/") }), origin, false)).rejects.toThrow(GONE);
    expect((await s.access.answer(OPEN, k.get({ challenge: spelled }), origin, false)).view).toBeTruthy();
  });

  it("stores nothing until a registered passkey answered it", async () => {
    const s = store();
    const { k } = await enrol(s, "laptop");
    const link = await s.p.createLink({ type: "add", name: "phone" }, "admin (a)", false);
    const waiting = await s.p.linkOptions(link, origin);
    const stranger = new Passkey(origin);
    for (let i = 0; i < 1100; i++) await s.access.options(OPEN, origin, false);
    await expect(use(s, stranger, OPEN)).rejects.toThrow("not registered for this tenant");
    await expect(use(s, k, OPEN, { origin: "https://evil.example" })).rejects.toThrow();
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM access_used").get()).toEqual({ n: 0 });
    // Nor does it push out the challenges of the other pages.
    expect(await s.p.linkAnswer(link, k.get(waiting.options), origin)).toMatchObject({ next: {} });
    await use(s, k, OPEN);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM access_used").get()).toEqual({ n: 1 });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await use(s, k, OPEN);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM access_used").get()).toEqual({ n: 1 });
  });

  it("is refused without a known action", async () => {
    const s = store();
    for (const a of [undefined, null, "open", {}, { type: "admin", id: "x" }, { type: "remove" }, { type: "remove", id: "a b" }, { type: "invite" }, { type: "invite", github: "a/b" }, { type: "invite", github: "bob", name: "<b>" }]) {
      await expect(s.access.options(a, origin, false), JSON.stringify(a)).rejects.toThrow();
      await expect(s.access.options(a, origin, true), JSON.stringify(a)).rejects.toThrow();
    }
  });

  it("gets a stranger the same answer whether the tenant exists or not", async () => {
    const s = store();
    await enrol(s, "laptop");
    const k = new Passkey(origin);
    const good = k.get((await s.access.options(OPEN, origin, false)).options);
    for (const answer of [undefined, null, {}, { id: 1 }, k.get({ challenge: "x" }), good]) {
      const says = await Promise.all([false, true].map((fresh) => s.access.answer(OPEN, answer, origin, fresh).catch((e: Error) => e.message)));
      expect(says[0]).toBe("this passkey is not registered for this tenant");
      expect(says[1]).toBe(says[0]);
    }
  });
});

describe("what a passkey may do on the page", () => {
  it("is only opening it, unless it is an administrator's", async () => {
    const s = store();
    const { k, id } = await enrol(s, "laptop");
    const other = await enrol(s, "phone");
    const reach = vi.spyOn(s.github, "reach");
    for (const a of [{ type: "remove", id: other.id }, { type: "remove", id }, { type: "invite", github: "bob" }, { type: "approve", id: "x" }, { type: "withdraw", id: "x" }]) {
      await expect(use(s, k, a)).rejects.toThrow("not an administrator's");
    }
    expect(reach).not.toHaveBeenCalled();
    expect(s.p.list()).toHaveLength(2);
    expect(s.p.invitations()).toEqual([]);
  });

  it("is checked again after GitHub was asked", async () => {
    const s = store();
    const { k, id } = await enrol(s, "laptop", ALICE, true);
    const other = await enrol(s, "phone");
    const reached = await s.github.reach();
    const meanwhile = (f: () => void) => (s.github.reach = async () => (f(), reached));
    for (const a of [{ type: "remove", id: other.id }, { type: "invite", github: "bob" }]) {
      meanwhile(() => s.p.setAdmin(id, false, "root"));
      await expect(use(s, k, a)).rejects.toThrow("not an administrator's");
      s.p.setAdmin(id, true, "root");
    }
    expect(s.p.list()).toHaveLength(2);
    expect(s.p.invitations()).toEqual([]);
    // Also while the secrets of an invitation are hashed, the last wait before it is made.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let asked = false;
    meanwhile(() => (asked = true));
    const hashing = vi.spyOn(crypto.subtle, "digest").mockImplementation((...a) => {
      if (asked) s.p.setAdmin(id, false, "root");
      return digest(...a);
    });
    await expect(use(s, k, { type: "invite", github: "bob" })).rejects.toThrow("not an administrator's");
    hashing.mockRestore();
    expect(s.p.invitations()).toEqual([]);
    meanwhile(() => s.p.remove(id, "root"));
    await expect(use(s, k, OPEN)).rejects.toThrow("was removed");
  });

  it("needs write access to a repository for a passkey of an account, as GitHub says it", async () => {
    const s = store();
    const { k } = await enrol(s, "laptop", ALICE, true);
    const spare = await enrol(s, "spare");
    s.github.reach = async () => ({ repos: [{ name: "acme/infra", writers: [{ id: 999, login: "alice" }] }], unread: [], long: [] });
    for (const a of [OPEN, { type: "invite", github: "bob" }]) await expect(use(s, k, a)).rejects.toMatchObject({ status: 403, message: "this passkey belongs to @alice, who can write to none of the repositories of acme" });
    // Where the settings let no repository in, that is the reason, and not that the account lost its access.
    s.github.reach = async () => ({ repos: [], unread: [], long: [] });
    await expect(use(s, k, OPEN)).rejects.toMatchObject({ status: 403, message: expect.stringContaining("no repository with the GitHub App may reach the states of acme") });
    expect((await use(s, spare.k, OPEN)).view).toMatchObject({ unreached: true });
    s.github.reach = async () => ({ repos: [], unread: ["acme/infra"], long: [] });
    await expect(use(s, k, OPEN)).rejects.toMatchObject({ status: 502 });
    expect((await use(s, spare.k, OPEN)).view).toMatchObject({ unreached: false });
    s.github.reach = async () => Promise.reject(new Error("secret detail"));
    await expect(use(s, k, OPEN)).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining("secret detail") });
    // One that belongs to no account still opens it, and is told.
    expect((await use(s, spare.k, OPEN)).view).toMatchObject({ failed: "it could not be read who can write to the tenant's repositories" });
    expect(s.p.invitations()).toEqual([]);
  });

  it("shows the code of an invited passkey to administrators only", async () => {
    const s = store();
    const { k, id } = await enrol(s, "laptop");
    const i = await s.p.createInvite("bob", "bob", "admin (a)");
    const signed = (await s.p.signedIn(i.ticket, { id: 502, login: "bob" })) as { signed: string };
    const made = await s.p.linkAnswer(i.ticket, new Passkey(origin).create((await s.p.linkOptions(i.ticket, origin, signed.signed)).options), origin, signed.signed);
    expect((await use(s, k, OPEN)).view!.invitations).toMatchObject([{ used: true, made: null }]);
    s.p.setAdmin(id, true, "root");
    expect((await use(s, k, OPEN)).view!.invitations).toMatchObject([{ used: true, made: { login: "bob", code: (made as { code: string }).code } }]);
  });

  it("ends when it removes itself, and says before what is lost with each passkey", async () => {
    const s = store();
    const { k, id } = await enrol(s, "laptop", ALICE, true);
    s.github.needed = 1;
    const { view } = await use(s, k, OPEN);
    expect(view!.people[0]!.passkeys).toMatchObject([{ name: "laptop", mine: true, only_admin: true, last: "tofugraph.example", short: 1 }]);
    await enrol(s, "phone", ALICE, true);
    const more = (await use(s, k, OPEN)).view!.people[0]!.passkeys;
    expect(more).toMatchObject([{ mine: true, only_admin: false, last: null, short: null }, { mine: false }]);
    expect(await use(s, k, { type: "remove", id })).toMatchObject({ did: { title: "Passkey removed" }, view: null });
    await expect(use(s, k, OPEN)).rejects.toThrow("not registered");
  });
});

describe("reading who can write to the repositories", () => {
  /** Plays GitHub for these repositories, whose collaborators can all write. */
  function reading(settings: object, repos: Record<string, { id: number; login: string }[] | Error>, installations = 1) {
    const t = orchDb(() => new Response());
    const asked: string[] = [];
    const list = async (path: string, max: number, key?: string) => {
      asked.push(path);
      const found = key ? Object.keys(repos).map((full_name) => ({ full_name, archived: full_name.endsWith("-old") })) : repos[path.split("/").slice(2, 4).join("/")]!;
      if (found instanceof Error) throw found;
      for (let page = 1; page < max && found.length >= page * 100; page++) asked.push(path);
      return key ? found.slice(0, max * 100) : (found as { id: number; login: string }[]).slice(0, max * 100).map((c) => ({ ...c, permissions: { push: c.login !== "reader" } }));
    };
    const json = async (_: string, path: string) => {
      asked.push(path);
      if (path === "/user/501") return { login: "alice2" };
      if (path === "/user/503") throw new GitHubError(503, "unavailable");
      if (path.startsWith("/user/")) throw new GitHubError(404, "gone");
      return { permission: "write" };
    };
    t.o.gh = async (id: number) => (asked.push(`token ${id}`), { list, json });
    const all = Array.from({ length: installations }, (_, i) => ({ id: 7 + i, account: i ? `acme-${i}` : "acme" }));
    t.o.env = { ROOT: { getByName: () => ({ listInstallations: async () => all }) } };
    t.db.prepare("INSERT INTO orch_config (id, data) VALUES (1, ?)").run(JSON.stringify(settings));
    return { t, asked };
  }
  const enrolled = (t: ReturnType<typeof orchDb>, id: number, login: string) =>
    t.db.prepare("INSERT INTO passkeys (id, credential_id, public_key, alg, counter, name, rp_id, created_at, created_by, github_id, github_login) VALUES (?, ?, '', -7, 0, ?, 'x', 0, '', ?, ?)").run(login, login, login, id, login);
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 1000 + i, login: "reader" }));

  it("reads those that may reach the tenant's states", async () => {
    const repos = { "acme/infra": [ALICE], "acme/site": [ALICE], "acme/infra-old": [ALICE] };
    const reached = async (settings: object) => (await reading(settings, repos).t.orch.reach()).repos.map((r) => r.name);
    expect(await reached({})).toEqual([]);
    expect(await reached({ repos: ["Acme/Infra"] })).toEqual(["acme/infra"]);
    expect(await reached({ repos: ["acme/*"] })).toEqual([]);
    expect(await reached({ repo_states: { "acme/*": ["*"] } })).toEqual(["acme/infra", "acme/site"]);
    expect(await reached({ repos: ["acme/site"], repo_states: { "acme/infra": ["*"] } })).toEqual([]);
  });

  it("stops at its limit of requests, after the repositories used last, and names the others", async () => {
    const repos = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`acme/r${String(i).padStart(2, "0")}`, [ALICE]]));
    const { t, asked } = reading({ repo_states: { "acme/*": ["*"] } }, repos);
    addPull(t, 1, "s1");
    t.db.prepare("UPDATE pulls SET repo = 'acme/r59', updated_at = 5").run();
    const r = await t.orch.reach();
    expect(r.repos[0]!.name).toBe("acme/r59");
    expect(r.repos.length).toBeGreaterThan(30);
    expect(asked.length).toBeLessThanOrEqual(40);
    expect(r.repos.length + r.unread.length).toBe(60);
    expect(new Set([...r.repos.map((x) => x.name), ...r.unread]).size).toBe(60);
  });

  it("looks the accounts of passkeys up where the list is too long, and names what failed", async () => {
    const { t } = reading({ repo_states: { "acme/*": ["*"] } }, { "acme/big": many(700), "acme/bad": new Error("no") });
    enrolled(t, 501, "alice");
    enrolled(t, 502, "bob");
    expect(await t.orch.reach()).toEqual({ repos: [{ name: "acme/big", writers: [{ id: 501, login: "alice2" }] }], unread: ["acme/bad"], long: ["acme/big"] });
    expect(t.passkeys.loginOf(501)).toBe("alice2");
  });

  it("names a repository whose list is too long when an account could not be looked up", async () => {
    const { t } = reading({ repos: ["acme/big"] }, { "acme/big": many(700) });
    enrolled(t, 503, "carol");
    expect(await t.orch.reach()).toEqual({ repos: [{ name: "acme/big", writers: [] }], unread: ["acme/big"], long: ["acme/big"] });
  });

  it("says that an installation has more repositories than it reads", async () => {
    const all = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`acme/r${i}`, [ALICE]]));
    const unread = async (n: number) => (await reading({ repos: ["acme/r0"] }, all(n)).t.orch.reach()).unread;
    expect(await unread(299)).toEqual([]);
    expect(await unread(320)).toEqual(["the repositories of acme after the first 300"]);
  });

  it("keeps to its limit when it looks many accounts up", async () => {
    const { t, asked } = reading({ repo_states: { "acme/*": ["*"] } }, Object.fromEntries(["a", "b", "c", "d"].map((r) => [`acme/${r}`, many(700)])));
    for (let i = 0; i < 6; i++) enrolled(t, 510 + i, `user-${i}`);
    enrolled(t, 501, "alice");
    const r = await t.orch.reach();
    expect(asked.length).toBeLessThanOrEqual(40);
    expect(r.repos).toHaveLength(4);
    expect(r.unread).toContain("acme/d");
  });

  it("keeps to its limit when the App has many installations", async () => {
    const { t, asked } = reading({}, {}, 60);
    const { unread } = await t.orch.reach();
    expect(asked.length).toBeLessThanOrEqual(40);
    expect(asked.length).toBeGreaterThan(30);
    expect(unread).toHaveLength(60 - asked.length / 2);
    expect(unread.at(-1)).toBe("the repositories of acme-59");
  });
});
