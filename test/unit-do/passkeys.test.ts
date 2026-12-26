// Passkeys, the links that manage them, and the challenges they answer, on an in-memory database.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moveConfirmations, PASSKEY_SCHEMA, Passkeys } from "../../src/do/passkeys";
import { Passkey } from "../authenticator";
import { sqlStorage } from "./orchdb";

const origin = "https://tofugraph.example";

function store() {
  const sql = sqlStorage(new DatabaseSync(":memory:"));
  for (const s of PASSKEY_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(s);
  const log: string[] = [];
  const settings = { stored: '{"require":["confirmed"]}' as string | null, removed: [] as string[], needed: 0 };
  const p = new Passkeys(sql, () => "acme", {
    audit: (actor, action, target, detail) => void log.push(`${actor} ${action} ${target} ${detail}`),
    storedConfig: () => settings.stored,
    setConfig: (v) => void (settings.stored = JSON.stringify(v)),
    peopleNeeded: () => settings.needed,
    voided: (repo, number) => void settings.removed.push(`${repo}#${number}`),
  });
  return { p, sql, log, settings };
}

type Store = ReturnType<typeof store>;

/** Registers a passkey with a link from the root key. */
async function enrol(s: Store, name = "laptop", k = new Passkey(origin)) {
  const secret = await s.p.createLink({ type: "add", name }, "root", true);
  const asked = await s.p.linkOptions(secret, origin);
  expect(asked.kind).toBe("create");
  expect(await s.p.linkAnswer(secret, k.create(asked.options), origin)).toMatchObject({ done: expect.stringContaining(name) });
  return { k, id: s.p.list().at(-1)!.id };
}

const ALICE = { id: 501, login: "alice" };
const BOB = { id: 502, login: "bob" };
/** What the rules know of a passkey without an account. */
const NOBODY = { from: [], author: true };

/** Signs an account in for a link, and returns the browser's proof. */
async function signIn(s: Store, secret: string, a = ALICE): Promise<string> {
  const r = await s.p.signedIn(secret, a);
  if (!r || !("signed" in r)) throw new Error(`not signed in: ${JSON.stringify(r)}`);
  return r.signed;
}

/** Makes a passkey with an invitation, and returns the code its page shows. */
async function accept(s: Store, ticket: string, signed: string, k = new Passkey(origin)) {
  const asked = await s.p.linkOptions(ticket, origin, signed);
  expect(asked.kind).toBe("create");
  const r = (await s.p.linkAnswer(ticket, k.create(asked.options), origin, signed)) as { title: string; done: string; code: string };
  expect(r.code).toMatch(/^[A-HJKMNP-TV-Z2-9]{3}-[A-HJKMNP-TV-Z2-9]{3}$/);
  return { k, code: r.code };
}

const approve = async (s: Store, secret: string, k: Passkey) => s.p.linkAnswer(secret, k.get((await s.p.linkOptions(secret, origin)).options), origin);

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("a link to register a passkey", () => {
  it("from the root key registers one, once", async () => {
    const s = store();
    const secret = await s.p.createLink({ type: "add", name: "laptop" }, "root", true);
    const first = await s.p.linkOptions(secret, origin);
    const second = await s.p.linkOptions(secret, origin);
    expect(first.options.challenge).not.toBe(second.options.challenge);
    await s.p.linkAnswer(secret, new Passkey(origin).create(first.options), origin);
    expect(s.p.list()).toMatchObject([{ name: "laptop", rp_id: "tofugraph.example", created_by: "root", last_used_at: null }]);
    expect(s.log).toEqual([`root passkey.add ${s.p.list()[0]!.id} laptop`]);
    // The link is used up, also for a page that was already open.
    await expect(s.p.linkAnswer(secret, new Passkey(origin).create(second.options), origin)).rejects.toThrow(/expired or was already used/);
    await expect(s.p.linkOptions(secret, origin)).rejects.toThrow(/expired or was already used/);
    expect(s.p.list()).toHaveLength(1);
  });

  it("expires after 10 minutes", async () => {
    const s = store();
    const secret = await s.p.createLink({ type: "add", name: "laptop" }, "root", true);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(await s.p.linkView(secret, origin)).toBeNull();
    await expect(s.p.linkOptions(secret, origin)).rejects.toThrow(/expired/);
  });

  it("from an admin key first needs a passkey that is registered already", async () => {
    const s = store();
    const { k } = await enrol(s);
    const secret = await s.p.createLink({ type: "add", name: "phone" }, "ops (k1)", false);
    const asked = await s.p.linkOptions(secret, origin);
    expect(asked.kind).toBe("get");
    const phone = new Passkey(origin);
    // Registering at once, without the first step, is refused.
    await expect(s.p.linkAnswer(secret, phone.create(asked.options), origin)).rejects.toThrow();
    const again = await s.p.linkOptions(secret, origin);
    const next = await s.p.linkAnswer(secret, k.get(again.options), origin);
    if (!("next" in next)) throw new Error("expected a second step");
    // The first step used the link up; only this browser goes on.
    await expect(s.p.linkOptions(secret, origin)).rejects.toThrow(/already used/);
    await s.p.linkAnswer(secret, phone.create(next.next), origin);
    expect(s.p.list().map((x) => x.name)).toEqual(["laptop", "phone"]);
    expect(s.log.at(-1)).toMatch(/^ops \(k1\), with passkey laptop \(.+\) passkey\.add .+ phone$/);
  });

  it("from an admin key registers nothing if the passkey that allowed it was removed meanwhile", async () => {
    const s = store();
    const { k, id } = await enrol(s);
    const secret = await s.p.createLink({ type: "add", name: "phone" }, "ops (k1)", false);
    const next = await s.p.linkAnswer(secret, k.get((await s.p.linkOptions(secret, origin)).options), origin);
    s.p.remove(id, "root");
    await expect(s.p.linkAnswer(secret, new Passkey(origin).create((next as { next: { challenge: string } }).next), origin)).rejects.toThrow(/was removed/);
    expect(s.p.list()).toEqual([]);
  });

  it("does not register a passkey twice", async () => {
    const s = store();
    const { k } = await enrol(s);
    const secret = await s.p.createLink({ type: "add", name: "again" }, "root", true);
    await expect(s.p.linkAnswer(secret, k.create((await s.p.linkOptions(secret, origin)).options), origin)).rejects.toThrow(/already registered/);
  });
});

describe("a link to remove a passkey or change the settings", () => {
  it("acts once a registered passkey is used, and only once", async () => {
    const s = store();
    const { k } = await enrol(s);
    const { id: phone } = await enrol(s, "phone");
    const secret = await s.p.createLink({ type: "remove", id: phone }, "ops (k1)", false);
    expect(await s.p.linkView(secret, origin)).toMatchObject({ action: { type: "remove", id: phone }, name: "phone", actor: "ops (k1)" });
    const a = (await s.p.linkOptions(secret, origin)).options;
    const b = (await s.p.linkOptions(secret, origin)).options;
    await expect(s.p.linkAnswer(secret, new Passkey(origin).get(a), origin)).rejects.toThrow(/not registered/);
    expect(await s.p.linkAnswer(secret, k.get(b), origin)).toMatchObject({ done: expect.stringContaining("phone") });
    expect(s.p.list().map((x) => x.name)).toEqual(["laptop"]);
    expect(s.log.at(-1)).toMatch(/^ops \(k1\), with passkey laptop \(.+\) passkey\.remove .+ phone$/);
  });

  it("does not take a challenge that was asked for another link", async () => {
    const s = store();
    const { k, id } = await enrol(s);
    const mild = await s.p.createLink({ type: "add", name: "phone" }, "ops (k1)", false);
    const drastic = await s.p.createLink({ type: "remove", id }, "ops (k1)", false);
    const asked = (await s.p.linkOptions(mild, origin)).options;
    await expect(s.p.linkAnswer(drastic, k.get(asked), origin)).rejects.toThrow(/expired or was already used/);
    expect(s.p.list()).toHaveLength(1);
  });

  it("changes the settings only while they are those it replaces", async () => {
    const s = store();
    const { k } = await enrol(s);
    const config = { require: ["mergeable"] } as never;
    const secret = await s.p.createLink({ type: "config", config, replaces: s.settings.stored }, "ops (k1)", false);
    const was = s.settings.stored;
    s.settings.stored = '{"require":["confirmed","checks"]}';
    await expect(s.p.linkAnswer(secret, k.get((await s.p.linkOptions(secret, origin)).options), origin)).rejects.toThrow(/settings changed/);
    s.settings.stored = was;
    const again = await s.p.createLink({ type: "config", config, replaces: was }, "ops (k1)", false);
    expect(await s.p.linkAnswer(again, k.get((await s.p.linkOptions(again, origin)).options), origin)).toMatchObject({ done: expect.any(String) });
    expect(s.settings.stored).toBe('{"require":["mergeable"]}');
  });

  it("cannot be opened on an address no passkey was registered on", async () => {
    const s = store();
    const { id } = await enrol(s);
    const secret = await s.p.createLink({ type: "remove", id }, "ops (k1)", false);
    await expect(s.p.linkOptions(secret, "https://other.example")).rejects.toThrow(/no passkey is registered for other\.example/);
  });
});

describe("a challenge", () => {
  it("is taken once, for what it was made for, within 5 minutes", async () => {
    const s = store();
    const { k } = await enrol(s);
    const c = () => s.p.challenge("confirm", { x: 1 });
    const one = k.get({ challenge: c() });
    expect(s.p.take(one, "confirm")).toMatchObject({ data: { x: 1 } });
    expect(() => s.p.take(one, "confirm")).toThrow(/expired or was already used/);
    const other = k.get({ challenge: c() });
    expect(() => s.p.take(other, "link")).toThrow(/expired or was already used/);
    expect(() => s.p.take(other, "confirm")).toThrow(/expired or was already used/);
    const late = k.get({ challenge: c() });
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(() => s.p.take(late, "confirm")).toThrow(/expired or was already used/);
    expect(() => s.p.take(k.get({ challenge: "bWFkZXVw" }), "confirm")).toThrow(/expired or was already used/);
  });

  it("is random", () => {
    const { p } = store();
    const seen = new Set(Array.from({ length: 50 }, () => p.challenge("confirm", {})));
    expect(seen.size).toBe(50);
    for (const c of seen) expect(Buffer.from(c, "base64url")).toHaveLength(32);
  });

  it("does not pile up", () => {
    const { p } = store();
    let last = "";
    for (let i = 0; i < 1100; i++) last = p.challenge("confirm", {});
    expect(p.pending()).toBe(1000);
    expect(p.take(new Passkey(origin).get({ challenge: last }), "confirm")).toBeTruthy();
  });
});

describe("a passkey", () => {
  it("is refused once its counter goes back, also when two answers arrive together", async () => {
    const s = store();
    const { k } = await enrol(s);
    const use = (counter: number) => {
      const t = s.p.take(k.get({ challenge: s.p.challenge("confirm", {}) }), "confirm");
      return s.p.assert(k.get({ challenge: t.challenge }, { counter }), t.challenge, origin);
    };
    expect(await use(5)).toMatchObject({ name: "laptop" });
    expect(s.p.list()[0]!.last_used_at).toBe(new Date().toISOString());
    await expect(use(5)).rejects.toThrow(/counter/);
    const both = await Promise.allSettled([use(6), use(6)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("is used only on the address it was registered on", async () => {
    const s = store();
    const { k } = await enrol(s);
    const challenge = s.p.challenge("confirm", {});
    await expect(s.p.assert(k.get({ challenge }, { origin: "https://other.example", rpId: "other.example" }), challenge, "https://other.example")).rejects.toThrow(/not registered/);
  });

  it("needs a plain name", () => {
    const { p } = store();
    for (const bad of ["", " x", "a`b", "a|b", "<b>", "x".repeat(65), "a\nb"]) expect(() => p.checkName(bad)).toThrow(/name/);
    expect(p.checkName("Dana's laptop 2")).toBe("Dana's laptop 2");
  });
});

describe("a confirmation", () => {
  const plan = { repo: "acme/infra", number: 7, project: "app", state: "app", tx_id: "tx1", sha: "s1", plan_sha256: "p1", policy: "d1" };

  it("holds for exactly the plan it was given for, while its passkey is registered", async () => {
    const s = store();
    const { id } = await enrol(s);
    s.p.confirm([plan], s.p.get(id)!, NOBODY);
    expect(s.p.confirmers(plan)).toEqual([{ passkey: id, name: "laptop", at: Date.now(), account: null, ...NOBODY }]);
    for (const other of [{ repo: "acme/web" }, { number: 8 }, { project: "db" }, { tx_id: "tx2" }, { sha: "s2" }, { plan_sha256: "p2" }, { policy: "d2" }]) {
      expect(s.p.confirmers({ ...plan, ...other })).toEqual([]);
    }
    expect(s.p.remove(id, "root")).toBe(true);
    expect(s.p.confirmers(plan)).toEqual([]);
    expect(s.settings.removed).toEqual(["acme/infra#7"]);
    expect(s.p.remove(id, "root")).toBe(false);
  });

  it("of an earlier version is moved to where a plan can have several, once", async () => {
    const s = store();
    const { id } = await enrol(s);
    const old = (tx: string) =>
      s.sql.exec("INSERT INTO confirmations (repo, number, project, tx_id, sha, plan_sha256, policy, passkey_id, at) VALUES ('acme/infra', 7, 'app', ?, 's1', 'p1', 'd1', ?, 5)", tx, id);
    old("tx1");
    moveConfirmations(s.sql);
    expect(s.p.confirmers(plan)).toEqual([{ passkey: id, name: "laptop", at: 5, account: null, from: [], author: true }]);
    // One that was ended does not come back.
    s.p.unconfirm(plan, id, "test");
    moveConfirmations(s.sql);
    expect(s.p.confirmers(plan)).toEqual([]);
  });
});

describe("a link that ties a passkey to a GitHub account", () => {
  it("registers one only for who signed in, in the same browser", async () => {
    const s = store();
    const secret = await s.p.createLink({ type: "add", name: "laptop", github: "Alice" }, "root", true);
    expect(await s.p.signInFor(secret)).toEqual({ wants: "Alice" });
    expect(await s.p.linkView(secret, origin)).toMatchObject({ signIn: { wants: "Alice", as: null } });
    await expect(s.p.linkOptions(secret, origin)).rejects.toThrow(/sign in to GitHub/);
    // Another account is told which one the link is for.
    expect(await s.p.signedIn(secret, BOB)).toEqual({ wants: "Alice" });

    const signed = await signIn(s, secret);
    expect(await s.p.linkView(secret, origin, signed)).toMatchObject({ signIn: { as: "alice" } });
    expect(await s.p.linkView(secret, origin, "guess")).toMatchObject({ signIn: { as: null } });
    const asked = await s.p.linkOptions(secret, origin, signed);
    // A browser that did not sign in cannot answer for the one that did.
    await expect(s.p.linkAnswer(secret, new Passkey(origin).create(asked.options), origin)).rejects.toThrow(/sign in to GitHub/);
    const again = await s.p.linkOptions(secret, origin, signed);
    expect(await s.p.linkAnswer(secret, new Passkey(origin).create(again.options), origin, signed)).toMatchObject({ done: "Passkey laptop was registered for @alice." });
    expect(s.p.list()).toMatchObject([{ name: "laptop", github: "alice" }]);
    expect(s.log.at(-1)).toMatch(/^root passkey\.add .+ laptop, of github:alice \(501\)$/);
  });

  it("does not take the sign-in of another link, or an old one", async () => {
    const s = store();
    const add = () => s.p.createLink({ type: "add", name: "laptop", github: "alice" }, "root", true);
    const [one, two] = [await add(), await add()];
    const signed = await signIn(s, one);
    await expect(s.p.linkOptions(two, origin, signed)).rejects.toThrow(/sign in to GitHub/);
    vi.setSystemTime(Date.now() + 9 * 60_000);
    const late = await add();
    const old = await signIn(s, late);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await s.p.signInFor(one)).toBeNull();
    expect(await s.p.signedIn(one, ALICE)).toBeNull();
    vi.setSystemTime(Date.now() + 7 * 60_000);
    await expect(s.p.linkOptions(late, origin, old)).resolves.toMatchObject({ kind: "create" });
  });

  it("asks for no sign-in when it names no account", async () => {
    const s = store();
    const secret = await s.p.createLink({ type: "add", name: "laptop" }, "root", true);
    expect(await s.p.signInFor(secret)).toBeNull();
    expect(await s.p.signedIn(secret, ALICE)).toBeNull();
    expect(await s.p.signInFor("unknown")).toBeNull();
  });

  it("keeps the account through the second step of a link from an admin key", async () => {
    const s = store();
    const { k } = await enrol(s);
    const secret = await s.p.createLink({ type: "add", name: "phone", github: "alice" }, "ops (k1)", false);
    await expect(s.p.linkOptions(secret, origin)).rejects.toThrow(/sign in to GitHub/);
    const signed = await signIn(s, secret);
    const next = await s.p.linkAnswer(secret, k.get((await s.p.linkOptions(secret, origin, signed)).options), origin, signed);
    if (!("next" in next)) throw new Error("expected a second step");
    await s.p.linkAnswer(secret, new Passkey(origin).create(next.next), origin, signed);
    expect(s.p.list()).toMatchObject([{ name: "laptop", github: null }, { name: "phone", github: "alice" }]);
  });

  it("links the passkey it is for, and no other", async () => {
    const s = store();
    const { k, id } = await enrol(s);
    const { k: phone } = await enrol(s, "phone");
    const secret = await s.p.createLink({ type: "link", id }, "ops (k1)", false);
    expect(await s.p.signInFor(secret)).toEqual({ wants: null });
    await expect(s.p.linkOptions(secret, origin)).rejects.toThrow(/sign in to GitHub/);
    const signed = await signIn(s, secret);
    const ask = async () => (await s.p.linkOptions(secret, origin, signed)).options;
    // The wrong passkey does not use the link up, and neither does a browser that did not sign in.
    await expect(s.p.linkAnswer(secret, phone.get(await ask()), origin, signed)).rejects.toThrow(/this is passkey phone/);
    await expect(s.p.linkAnswer(secret, k.get(await ask()), origin)).rejects.toThrow(/sign in to GitHub/);
    const both = [k.get(await ask(), { counter: 5 }), k.get(await ask(), { counter: 6 })];
    expect(await s.p.linkAnswer(secret, both[0], origin, signed)).toEqual({ title: "Passkey linked", done: "Passkey laptop now belongs to @alice." });
    await expect(s.p.linkAnswer(secret, both[1], origin, signed)).rejects.toThrow(/already used|sign in/);
    expect(s.p.list()).toMatchObject([{ name: "laptop", github: "alice" }, { name: "phone", github: null }]);
    expect(s.log.at(-1)).toMatch(/^ops \(k1\), with passkey laptop \(.+\) passkey\.link .+ laptop, to github:alice \(501\)$/);
  });

  it("does not give a passkey another account", async () => {
    const s = store();
    const { k, id } = await enrol(s);
    const [one, two] = [await s.p.createLink({ type: "link", id }, "ops", false), await s.p.createLink({ type: "link", id }, "ops", false)];
    const a = await signIn(s, one);
    await s.p.linkAnswer(one, k.get((await s.p.linkOptions(one, origin, a)).options), origin, a);
    const b = await signIn(s, two, BOB);
    await expect(s.p.linkAnswer(two, k.get((await s.p.linkOptions(two, origin, b)).options), origin, b)).rejects.toThrow(/linked to a GitHub account already/);
    expect(s.p.list()).toMatchObject([{ github: "alice" }]);
  });
});

describe("an invitation", () => {
  it("makes a passkey that counts only once a registered one approved it", async () => {
    const s = store();
    const { k: mine } = await enrol(s);
    const i = await s.p.createInvite("alice-phone", "alice", "ops (k1)");
    expect(s.log.at(-1)).toBe(`ops (k1) passkey.invite ${i.id} alice-phone, for github:alice`);
    expect(await s.p.linkView(i.approve, origin)).toMatchObject({ type: "approve", github: "alice", made: null });
    await expect(s.p.linkOptions(i.approve, origin)).rejects.toThrow(/expired/);
    // Only for that account, after a sign-in.
    await expect(s.p.linkOptions(i.ticket, origin)).rejects.toThrow(/sign in to GitHub/);
    expect(await s.p.signedIn(i.ticket, BOB)).toEqual({ wants: "alice" });
    const signed = await signIn(s, i.ticket);
    // Who is invited is not told the ids of others' passkeys.
    expect((await s.p.linkOptions(i.ticket, origin, signed)).options).toMatchObject({ excludeCredentials: [] });
    const { k: hers, code } = await accept(s, i.ticket, signed);

    expect(s.log.at(-1)).toBe(`github:alice (501) passkey.invite.use ${i.id} alice-phone`);
    expect(s.p.list().map((x) => x.name)).toEqual(["laptop"]);
    expect(s.p.count()).toBe(1);
    expect(s.p.invitations()).toMatchObject([{ id: i.id, github: "alice", used: true }]);
    const challenge = s.p.challenge("confirm", {});
    await expect(s.p.assert(hers.get({ challenge }), challenge, origin)).rejects.toThrow(/not registered/);
    // It does not approve itself.
    await expect(approve(s, i.approve, hers)).rejects.toThrow(/not registered/);

    expect(await s.p.linkView(i.approve, origin)).toMatchObject({ made: { login: "alice", code } });
    expect(await approve(s, i.approve, mine)).toEqual({ title: "Passkey approved", done: "Passkey alice-phone of @alice was approved. It can now confirm plans." });
    expect(s.p.list()).toMatchObject([{ name: "laptop" }, { name: "alice-phone", github: "alice" }]);
    expect(s.log.at(-1)).toMatch(/^ops \(k1\), with passkey laptop \(.+\) passkey\.add .+ alice-phone, of github:alice \(501\)$/);
    expect(s.p.invitations()).toEqual([]);
    expect(await s.p.linkView(i.approve, origin)).toBeNull();
    const now = s.p.challenge("confirm", {});
    expect(await s.p.assert(hers.get({ challenge: now }), now, origin)).toMatchObject({ github_id: 501 });
  });

  it("makes one passkey, and shows its code to nobody else", async () => {
    const s = store();
    await enrol(s);
    const i = await s.p.createInvite("alice", "alice", "ops");
    const signed = await signIn(s, i.ticket);
    const [a, b] = [await s.p.linkOptions(i.ticket, origin, signed), await s.p.linkOptions(i.ticket, origin, signed)];
    const both = await Promise.allSettled([a, b].map((x) => s.p.linkAnswer(i.ticket, new Passkey(origin).create(x.options), origin, signed)));
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const seen = await s.p.linkView(i.ticket, origin, signed);
    expect(seen).toEqual({ type: "invite", actor: "ops", name: "alice", signIn: null });
    expect(await s.p.signInFor(i.ticket)).toBeNull();
    await expect(s.p.linkOptions(i.ticket, origin, signed)).rejects.toThrow(/already used/);
  });

  it("is approved as the passkey that the page showed, or not at all", async () => {
    const s = store();
    const { k: mine } = await enrol(s);
    const i = await s.p.createInvite("alice", "alice", "ops");
    await accept(s, i.ticket, await signIn(s, i.ticket));
    const other = await s.p.createInvite("bob", "bob", "ops");
    await accept(s, other.ticket, await signIn(s, other.ticket, BOB));
    const asked = (await s.p.linkOptions(i.approve, origin)).options;
    await expect(s.p.linkAnswer(other.approve, mine.get(asked), origin)).rejects.toThrow(/expired or was already used/);
    // The link to use the invitation does not approve it.
    await expect(s.p.linkAnswer(i.ticket, mine.get((await s.p.linkOptions(i.approve, origin)).options), origin)).rejects.toThrow(/expired or was already used/);
    expect(s.p.count()).toBe(1);
  });

  it("ends after a day, or a day after it was used", async () => {
    const s = store();
    const { k: mine } = await enrol(s);
    const day = 24 * 3600_000;
    const [unused, used] = [await s.p.createInvite("bob", "bob", "ops"), await s.p.createInvite("alice", "alice", "ops")];
    vi.setSystemTime(Date.now() + day - 1000);
    await accept(s, used.ticket, await signIn(s, used.ticket));
    vi.setSystemTime(Date.now() + 1000);
    expect(await s.p.linkView(unused.ticket, origin)).toBeNull();
    expect(s.p.invitations().map((x) => x.name)).toEqual(["alice"]);
    vi.setSystemTime(Date.now() + day - 1000);
    await expect(approve(s, used.approve, mine)).rejects.toThrow(/expired/);
    expect(s.p.count()).toBe(1);
  });

  it("can be withdrawn, with the passkey made with it", async () => {
    const s = store();
    const { k: mine } = await enrol(s);
    const i = await s.p.createInvite("alice", "alice", "ops");
    await accept(s, i.ticket, await signIn(s, i.ticket));
    const asked = (await s.p.linkOptions(i.approve, origin)).options;
    expect(s.p.cancelInvite(i.id, "ops")).toBe(true);
    await expect(s.p.linkAnswer(i.approve, mine.get(asked), origin)).rejects.toThrow(/expired/);
    expect(s.p.cancelInvite(i.id, "ops")).toBe(false);
    expect(s.p.count()).toBe(1);
    expect(s.log.at(-1)).toBe(`ops passkey.invite.cancel ${i.id} alice, for github:alice`);
  });

  it("does not take a passkey that is registered", async () => {
    const s = store();
    const { k } = await enrol(s);
    const i = await s.p.createInvite("alice", "alice", "ops");
    const signed = await signIn(s, i.ticket);
    await expect(s.p.linkAnswer(i.ticket, k.create((await s.p.linkOptions(i.ticket, origin, signed)).options), origin, signed)).rejects.toThrow(/already registered/);
  });

  it("asks for a new sign-in after 10 minutes", async () => {
    const s = store();
    await enrol(s);
    const i = await s.p.createInvite("alice", "alice", "ops");
    const signed = await signIn(s, i.ticket);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(await s.p.linkView(i.ticket, origin, signed)).toMatchObject({ signIn: { as: null } });
    await expect(s.p.linkOptions(i.ticket, origin, signed)).rejects.toThrow(/sign in to GitHub/);
  });

  it("does not register one passkey twice", async () => {
    const s = store();
    const { k: mine } = await enrol(s);
    const [a, b] = [await s.p.createInvite("a", "alice", "ops"), await s.p.createInvite("b", "alice", "ops")];
    const { k } = await accept(s, a.ticket, await signIn(s, a.ticket));
    await accept(s, b.ticket, await signIn(s, b.ticket), k);
    await approve(s, a.approve, mine);
    await expect(approve(s, b.approve, mine)).rejects.toThrow(/already registered/);
    expect(s.p.count()).toBe(2);
  });

  it("has an id that a command line does not take for an option", async () => {
    const s = store();
    for (let n = 0; n < 600; n++) {
      const { id } = await s.p.createInvite("x", "x", "ops");
      expect(id).not.toMatch(/^-/);
      s.p.cancelInvite(id, "ops");
    }
  });

  it("is one of at most 100", async () => {
    const s = store();
    for (let n = 0; n < 100; n++) await s.p.createInvite("x", "x", "ops");
    await expect(s.p.createInvite("x", "x", "ops")).rejects.toThrow(/100 invitations/);
  });
});

describe("removing a passkey that a rule needs", () => {
  it("says so on the link's page, where enough people had one", async () => {
    const s = store();
    const ids: string[] = [];
    for (const a of [ALICE, ALICE, BOB]) {
      const secret = await s.p.createLink({ type: "add", name: a.login, github: a.login }, "root", true);
      const signed = await signIn(s, secret, a);
      await s.p.linkAnswer(secret, new Passkey(origin).create((await s.p.linkOptions(secret, origin, signed)).options), origin, signed);
      ids.push(s.p.list().at(-1)!.id);
    }
    expect([s.p.people(), s.p.people(ids[0]), s.p.people(ids[2])]).toEqual([2, 2, 1]);
    const short = async (id: string) => ((await s.p.linkView(await s.p.createLink({ type: "remove", id }, "ops", false), origin)) as { short: number | null }).short;
    expect(await short(ids[2]!)).toBeNull();
    s.settings.needed = 2;
    expect(await short(ids[2]!)).toBe(2);
    // Alice has another one.
    expect(await short(ids[0]!)).toBeNull();
    s.settings.needed = 3;
    expect(await short(ids[2]!)).toBeNull();
  });
});

describe("the login of a GitHub user", () => {
  it("is taken with or without an @", () => {
    const { p } = store();
    expect(p.checkGitHub("@alice-b")).toBe("alice-b");
    expect(p.checkGitHub("Alice_corp")).toBe("Alice_corp");
    for (const bad of ["", "@", "@@a", "-a", "a b", "a/b", "<a>", 1, null, undefined, "x".repeat(101)]) expect(() => p.checkGitHub(bad)).toThrow(/login of a GitHub user/);
  });
});

describe("a confirmation of a linked passkey", () => {
  const plan = { repo: "acme/infra", number: 7, project: "app", state: "app", tx_id: "tx1", sha: "s1", plan_sha256: "p1", policy: "d1" };

  it("names its account, by the login it has now, and can be ended", async () => {
    const s = store();
    const { id } = await enrol(s);
    s.p.confirm([plan], { id }, NOBODY);
    const secret = await s.p.createLink({ type: "add", name: "phone", github: "alice" }, "root", true);
    const signed = await signIn(s, secret);
    await s.p.linkAnswer(secret, new Passkey(origin).create((await s.p.linkOptions(secret, origin, signed)).options), origin, signed);
    const phone = s.p.list().at(-1)!.id;
    s.p.confirm([plan], { id: phone }, { from: ["acme/platform"], author: false });
    s.p.renamed({ id: 501, login: "alicia" });
    s.p.renamed({ id: 999, login: "nobody" });
    expect(s.p.loginOf(501)).toBe("alicia");
    expect(s.p.confirmers(plan)).toMatchObject([
      { name: "laptop", account: null },
      { passkey: phone, name: "phone", account: { id: 501, login: "alicia" }, from: ["acme/platform"], author: false },
    ]);
    // Another passkey's confirmation stays.
    s.p.unconfirm(plan, id, "test");
    expect(s.p.confirmers(plan)).toMatchObject([{ name: "phone" }]);
    s.p.unconfirm(plan, phone, "test");
    expect(s.p.confirmers(plan)).toEqual([]);
    expect(s.settings.removed.at(-1)).toBe("acme/infra#7");
    expect(s.log.at(-1)).toBe("tofugraph pull.unconfirm acme/infra#7 app (transaction tx1): test");
  });
});
