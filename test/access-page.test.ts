// The page that lists who has access to a tenant: who may open it, what it says, and what an administrator does on it.

import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Passkey } from "./authenticator";
import { CLI, Harness, run } from "./harness";
import { follow, open, signInFor } from "./pages";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
const KEYS = "/api/v1/tenants/acme/passkeys";
const CONFIG = "/api/v1/tenants/acme/orchestration";
const persist = mkdtempSync(join(tmpdir(), "tofugraph-access-"));

let alice: Passkey;
let bob: Passkey;
let spare: Passkey;

const cli = (key: string, ...args: string[]) => run(process.execPath, [CLI, "passkeys", ...args, "--tenant", "acme"], "/tmp", { TOFUGRAPH_URL: h.url, TOFUGRAPH_API_KEY: key });
const audit = async () => (await h.api<{ events: { action: string; actor: string; target: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey)).body.events;
const passkeys = async () => (await h.api<{ passkeys: { id: string; name: string; github: string | null; admin: boolean; created_by: string }[] }>("GET", KEYS, h.adminKey)).body.passkeys;
const idOf = async (name: string) => (await passkeys()).find((k) => k.name === name)!.id;

const send = async (step: string, body: unknown, tenant = "acme", headers: Record<string, string> = {}) => {
  const res = await fetch(`${h.url}/ui/access/${tenant}/${step}`, { method: "POST", headers: { origin: h.url, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { error: string; html: string; kind: string; options: { challenge: string } } };
};
/** Does something on the page with a passkey, and returns what the page then shows. */
async function use(k: Passkey, action: object, tenant = "acme") {
  const asked = await send("options", { action }, tenant);
  expect(asked.status, asked.body.error).toBe(200);
  return send("answer", { action, answer: k.get(asked.body.options) }, tenant);
}
const OPEN = { type: "open" };
/** The rows of a table, without tags. */
const rows = (html: string, label: string) =>
  (new RegExp(`aria-label="${label}">.*?<tbody>(.*?)</tbody>`, "s").exec(html)?.[1] ?? "")
    .split("</tr>")
    .slice(0, -1)
    .map((r) => r.replace(/<dialog.*?<\/dialog>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

beforeAll(async () => {
  await h.start({}, persist);
  await h.installApp();
  gh.permissions.set("alice", "write");
  gh.permissions.set("bob", "write");
  gh.permissions.set("carol", "admin");
  gh.permissions.set("dan", "read");
  [alice, bob, spare] = [new Passkey(h.url), new Passkey(h.url), new Passkey(h.url)];
  for (const [k, name] of [[alice, "alice"], [spare, ""]] as const) {
    const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, name ? { github: name, name: `${name}-laptop` } : { name: "spare" })).body;
    expect(await follow(url, null, k, name ? (await signInFor(gh, url, name)).signed : "")).toMatchObject({ status: 200 });
  }
  expect((await h.api("PUT", CONFIG, h.adminKey, { repos: ["acme/infra"], require: ["confirmed"] })).status).toBe(200);
});

afterAll(() => h.stop());

describe("before a passkey is used", () => {
  it("says the same of every tenant, and stores nothing for one that does not exist", async () => {
    const page = async (t: string) => {
      const { res, html } = await open(`${h.url}/ui/access/${t}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(res.headers.get("cache-control")).toBe("no-store");
      return html.replaceAll(t, "T").replace(/nonce="[^"]+"/g, "");
    };
    expect(await page("ghost")).toBe(await page("acme"));
    const stranger = new Passkey(h.url);
    const [ghost, acme] = [await send("options", { action: OPEN }, "ghost"), await send("options", { action: OPEN })];
    expect(ghost.body.options.challenge).toHaveLength(acme.body.options.challenge.length);
    expect({ ...ghost.body.options, challenge: "" }).toEqual({ ...acme.body.options, challenge: "" });
    for (const action of [OPEN, { type: "invite", github: "bob" }, { type: "remove", id: "x" }]) {
      const said = await use(stranger, action, "ghost");
      expect(said).toEqual({ status: 400, body: { error: "this passkey is not registered for this tenant" } });
      expect(await use(stranger, action)).toEqual(said);
    }
    // One that is registered for a tenant opens no other's page.
    expect(await use(alice, OPEN, "ghost")).toMatchObject({ status: 400 });
    const ns = await h.mf.getDurableObjectNamespace("TENANT");
    const id = ns.idFromName("ghost").toString();
    const dir = readdirSync(join(persist, "do")).find((d) => d.endsWith("TenantDO"))!;
    expect(readdirSync(join(persist, "do", dir)).filter((f) => f.startsWith(id) && f.endsWith("-wal")).reduce((n, f) => n + statSync(join(persist, "do", dir, f)).size, 0)).toBe(0);
  });

  it("takes requests only from the page itself", async () => {
    expect((await send("options", { action: OPEN }, "acme", { origin: "https://evil.example" })).status).toBe(403);
    expect((await send("options", { action: { type: "admin" } })).status).toBe(400);
    for (const [method, path] of [["GET", "acme/options"], ["POST", "acme"], ["GET", ""], ["GET", "a%2fb"], ["GET", "acme/x"]]) expect((await fetch(`${h.url}/ui/access/${path}`, { method, headers: { origin: h.url } })).status).toBe(404);
  });
});

describe("the list", () => {
  it("shows everyone who can write or has a passkey, the invitations and the keys", async () => {
    expect((await h.api("POST", "/api/v1/tenants/acme/keys", h.adminKey, { name: `<img src=x>\u202e`, role: "viewer", states: ["prod-*"] })).status).toBe(201);
    expect((await h.api("POST", "/api/v1/admin-keys", ROOT_KEY, { name: "ops" })).status).toBe(201);
    await h.api("POST", `${KEYS}/invitations`, h.adminKey, { github: "erin", name: "erin-laptop" });
    const { status, body } = await use(alice, OPEN);
    expect(status, body.error).toBe(200);
    const { html } = body;
    expect(rows(html, "People")).toEqual([
      expect.stringMatching(/^@alice alice-laptop last used \d{4}-\d\d-\d\d acme\/infra Confirm plans Apply$/),
      "No account spare never used Not known Confirm any plan",
      "@bob None acme/infra Apply what others confirm",
      "@carol None acme/infra Apply what others confirm",
    ]);
    expect(html).toContain("Passkey <bdi>spare</bdi> belongs to no GitHub account");
    expect(rows(html, "Invitations")).toEqual([expect.stringMatching(/^@erin erin-laptop Not used yet until .* UTC admin \(.*\) \d/)]);
    expect(rows(html, "API keys")).toEqual([expect.stringMatching(/^admin admin manages keys and settings Every state .* by root$/), expect.stringMatching(/^&#60;img src=x&#62; viewer reads states States prod-\* /)]);
    expect(html).toContain("The root key and 1 admin key for the whole server also reach this tenant.");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("\u202e");
    // Nobody who is not an administrator is shown what one can do.
    expect(html).not.toContain("<dialog");
    expect(html).toContain("takes an administrator's passkey");
    for (const secret of [h.adminKey, h.adminKey.slice(-20), alice.id, spare.id]) expect(html).not.toContain(secret);
    expect((await audit())[0]).toMatchObject({ action: "access.view", target: "acme", actor: `passkey alice-laptop (${await idOf("alice-laptop")}) of github:alice` });
  });

  it("does not open for an account that lost its access, or while GitHub cannot say", async () => {
    gh.permissions.set("alice", "read");
    expect(await use(alice, OPEN)).toMatchObject({ status: 403, body: { error: expect.stringContaining("can write to none of the repositories of acme") } });
    // Another passkey shows whose access is gone.
    expect((await use(spare, OPEN)).body.html).toMatch(/@alice can write to no repository of acme, but still has passkey <bdi>alice-laptop<\/bdi>/);
    gh.outage = true;
    expect(await use(alice, OPEN)).toMatchObject({ status: 502, body: { error: expect.stringContaining("GitHub did not say whether @alice can write") } });
    const blind = await use(spare, OPEN);
    expect(blind.status).toBe(200);
    expect(rows(blind.body.html, "People")[0]).toContain("Not known Not known");
    expect(blind.body.html).not.toContain("can write to no repository");
    gh.outage = false;
    gh.permissions.set("alice", "write");
    expect((await use(alice, OPEN)).status).toBe(200);
  });

  it("says what the settings ask of an apply", async () => {
    const rules = [{ states: ["prod-*"], people: 1, from: ["acme/platform", "alice"], author: false }];
    expect((await h.api("PUT", CONFIG, ROOT_KEY, { repos: ["acme/infra"], require: ["confirmed"], confirmations: rules, apply_teams: ["acme/ops"] })).status).toBe(200);
    const { html } = (await use(alice, OPEN)).body;
    expect(html).toContain("<code>prod-*</code>: 1 person from acme/platform or @alice, without whoever opened the pull request or pushed to its branch");
    expect(rows(html, "People")).toEqual([expect.stringContaining("Confirm plans, where the rules count them Apply, if in acme/ops"), expect.stringContaining("Confirm plans that no rule covers"), expect.stringContaining("Apply what others confirm, if in acme/ops"), expect.anything()]);
    // Several repositories without repo_states reach no state, which says nothing about who left.
    expect((await h.api("PUT", CONFIG, ROOT_KEY, { repos: ["acme/*"], require: ["confirmed"], apply_teams: ["acme/o\u202eps"] })).status).toBe(200);
    expect(await use(alice, OPEN)).toMatchObject({ status: 403, body: { error: expect.stringContaining("no repository with the GitHub App may reach") } });
    const none = (await use(spare, OPEN)).body.html;
    expect(none).toContain("No repository with the GitHub App may reach the states of acme");
    expect(none).not.toContain("If they left");
    expect(none).toContain("is in acme/ops");
    expect((await h.api("PUT", CONFIG, ROOT_KEY, { repos: ["acme/infra"], require: ["confirmed"] })).status).toBe(200);
  });
});

describe("an administrator", () => {
  it("is made with the root key only", async () => {
    const id = await idOf("alice-laptop");
    expect(await h.api("PUT", `${KEYS}/${id}/admin`, h.adminKey, { admin: true })).toMatchObject({ status: 403 });
    expect(await h.api("PUT", `${KEYS}/${id}/admin`, ROOT_KEY, { admin: "yes" })).toMatchObject({ status: 400 });
    expect(await h.api("PUT", `${KEYS}/nope/admin`, ROOT_KEY, { admin: true })).toMatchObject({ status: 404 });
    expect((await cli(h.adminKey, "admin", id)).code).not.toBe(0);
    expect((await passkeys()).map((k) => k.admin)).toEqual([false, false]);
    expect(await use(alice, { type: "invite", github: "bob" })).toMatchObject({ status: 403, body: { error: expect.stringContaining(`tofugraph passkeys admin ${id}`) } });

    const made = await cli(ROOT_KEY, "admin", id);
    expect(made).toMatchObject({ code: 0, stdout: `${h.url}/ui/access/acme\n`, stderr: expect.stringContaining("Passkey alice-laptop is an administrator's now") });
    await cli(ROOT_KEY, "admin", id);
    expect((await passkeys()).map((k) => k.admin)).toEqual([true, false]);
    expect((await cli(h.adminKey, "list")).stdout).toMatch(/^ID +NAME +GITHUB +ADMIN .*\n.* alice-laptop +alice +true /);
    expect((await audit()).filter((e) => e.action.startsWith("passkey.admin"))).toMatchObject([{ actor: "root", target: id, detail: "alice-laptop" }]);
  });

  it("invites a teammate and approves their passkey, on the page alone", async () => {
    const invited = await use(alice, { type: "invite", github: "@bob", name: "bob-laptop" });
    expect(invited.status, invited.body.error).toBe(200);
    const link = /<code id="link">([^<]+)<\/code>/.exec(invited.body.html)![1]!.replace(/&#(\d+);/g, (_, c: string) => String.fromCharCode(Number(c)));
    expect(link).toMatch(new RegExp(`^${h.url}/ui/passkeys/acme\\?ticket=`));
    expect(invited.body.html).not.toContain('id="approve-');
    // The link is shown only then.
    expect((await use(alice, OPEN)).body.html).not.toContain("ticket=");

    const made = await follow(link, null, bob, (await signInFor(gh, link, "bob")).signed);
    expect(made.status).toBe(200);
    const { html } = (await use(alice, OPEN)).body;
    expect(html).toContain(made.body.code);
    const id = /id="approve-([^"]+)"/.exec(html)![1]!;
    // Until then it counts for nothing, and only an administrator is shown the code.
    expect((await use(bob, OPEN)).status).toBe(400);
    const others = await use(spare, OPEN);
    expect(others.body.html).toContain("Waits for an approval");
    expect(others.body.html).not.toContain(made.body.code);
    expect((await use(spare, { type: "approve", id })).status).toBe(403);

    const approved = await use(alice, { type: "approve", id });
    expect(approved.body.html).toContain("Passkey bob-laptop of @bob was approved.");
    expect((await use(alice, { type: "approve", id })).status).toBe(400);
    const actor = `passkey alice-laptop (${await idOf("alice-laptop")}) of github:alice`;
    expect((await passkeys()).at(-1)).toMatchObject({ name: "bob-laptop", github: "bob", admin: false, created_by: actor });
    expect((await audit()).slice(0, 8).map((e) => [e.action, e.actor])).toContainEqual(["passkey.invite", actor]);
    // The new one opens the page, and no more.
    expect((await use(bob, OPEN)).status).toBe(200);
    expect((await use(bob, { type: "remove", id: await idOf("alice-laptop") })).status).toBe(403);
  });

  it("withdraws invitations and removes passkeys", async () => {
    const erin = (await h.api<{ invitations: { id: string; github: string }[] }>("GET", `${KEYS}/invitations`, h.adminKey)).body.invitations.find((i) => i.github === "erin")!.id;
    expect((await use(alice, { type: "withdraw", id: erin })).body.html).toContain("Invitation withdrawn");
    expect(await use(alice, { type: "withdraw", id: erin })).toMatchObject({ status: 404 });
    const id = await idOf("bob-laptop");
    // An invitation is not removed as a passkey, nor the other way around.
    expect((await use(alice, { type: "withdraw", id })).status).toBe(404);
    const removed = await use(alice, { type: "remove", id });
    expect(removed.body.html).toContain("Passkey bob-laptop was removed.");
    expect(rows(removed.body.html, "People")).toContain("@bob None acme/infra Apply what others confirm");
    expect(await use(alice, { type: "remove", id })).toMatchObject({ status: 404 });
    expect((await use(bob, OPEN)).status).toBe(400);
    expect((await audit()).find((e) => e.action === "passkey.remove")).toMatchObject({ target: id, detail: "bob-laptop", actor: expect.stringMatching(/^passkey alice-laptop /) });
  });

  it("does nothing once the mark is taken away, even while GitHub is asked", async () => {
    const id = await idOf("alice-laptop");
    const victim = await idOf("spare");
    gh.onRequest = async (_, path) => {
      if (path.endsWith("/collaborators")) await h.api("PUT", `${KEYS}/${id}/admin`, ROOT_KEY, { admin: false });
    };
    expect(await use(alice, { type: "remove", id: victim })).toMatchObject({ status: 403 });
    gh.onRequest = () => undefined;
    expect(await passkeys()).toHaveLength(2);
    expect((await use(alice, OPEN)).body.html).not.toContain("<dialog");
    expect((await cli(ROOT_KEY, "admin", id, "--remove")).stderr).toContain("no longer an administrator's");
    expect((await audit()).filter((e) => e.action === "passkey.admin.remove")).toHaveLength(1);
  });
});
