// Passkeys, the links that manage them, and the challenges they answer, on an in-memory database.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PASSKEY_SCHEMA, Passkeys } from "../../src/do/passkeys";
import { Passkey } from "../authenticator";
import { sqlStorage } from "./orchdb";

const origin = "https://tofugraph.example";

function store() {
  const sql = sqlStorage(new DatabaseSync(":memory:"));
  for (const s of PASSKEY_SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) sql.exec(s);
  const log: string[] = [];
  const settings = { stored: '{"require":["confirmed"]}' as string | null, removed: [] as string[] };
  const p = new Passkeys(sql, () => "acme", {
    audit: (actor, action, target, detail) => void log.push(`${actor} ${action} ${target} ${detail}`),
    storedConfig: () => settings.stored,
    setConfig: (v) => void (settings.stored = JSON.stringify(v)),
    voided: (repo, number) => void settings.removed.push(`${repo}#${number}`),
  });
  return { p, log, settings };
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
  const plan = { repo: "acme/infra", number: 7, project: "app", tx_id: "tx1", sha: "s1", plan_sha256: "p1", policy: "d1" };

  it("holds for exactly the plan it was given for, while its passkey is registered", async () => {
    const s = store();
    const { id } = await enrol(s);
    s.p.confirm([plan], s.p.get(id)!);
    expect(s.p.confirmation(plan)).toEqual({ by: "laptop", at: Date.now() });
    for (const other of [{ repo: "acme/web" }, { number: 8 }, { project: "db" }, { tx_id: "tx2" }, { sha: "s2" }, { plan_sha256: "p2" }, { policy: "d2" }]) {
      expect(s.p.confirmation({ ...plan, ...other })).toBeNull();
    }
    expect(s.p.remove(id, "root")).toBe(true);
    expect(s.p.confirmation(plan)).toBeNull();
    expect(s.settings.removed).toEqual(["acme/infra#7"]);
    expect(s.p.remove(id, "root")).toBe(false);
  });
});
