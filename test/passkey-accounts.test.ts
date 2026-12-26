// Passkeys that belong to GitHub accounts: signing in to show whose one is, inviting a teammate to make one, and
// counting a confirmation only while its account can write to the repository.

import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Passkey } from "./authenticator";
import { CLI, Harness, run, until } from "./harness";
import { confirmWith, follow, open, post, signInFor, startSignIn } from "./pages";
import { Planned, YML } from "./planned";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
const pr = new Planned(h);
const KEYS = "/api/v1/tenants/acme/passkeys";
const INVITES = `${KEYS}/invitations`;

let alice: Passkey;
let bob: Passkey;
/** Belongs to no account. */
let spare: Passkey;
let pulls = 0;
/** The transaction of the last pull request's plan. */
let tx = "";

const cli = (key: string, ...args: string[]) => run(process.execPath, [CLI, "passkeys", ...args, "--tenant", "acme"], "/tmp", { TOFUGRAPH_URL: h.url, TOFUGRAPH_API_KEY: key });
const audit = async () => (await h.api<{ events: { action: string; actor: string; target: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey)).body.events;
const passkeys = async () => (await h.api<{ passkeys: { id: string; name: string; github: string | null }[] }>("GET", KEYS, h.adminKey)).body.passkeys;
const idOf = async (name: string) => (await passkeys()).find((k) => k.name === name)!.id;

/** Opens the next pull request, with its plan, once the one before is out of its way: closed, and its plan discarded. */
async function planned(): Promise<{ n: number; link: string }> {
  if (tx) {
    expect((await h.api("POST", pr.tx(tx, "/abort"), h.adminKey, { reason: "test", discard_state: true })).status).toBeLessThan(500);
    gh.pulls.get(pulls)!.state = "closed";
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", pulls));
  }
  const n = ++pulls;
  ({ tx } = await pr.opened(n, `s${n}`));
  return { n, link: await pr.linkOf(n) };
}

/** Comments an apply, and claims it as its job. */
async function applied(n: number) {
  const seen = gh.dispatches.length;
  await pr.say(n, "tofugraph apply");
  return pr.claim(await until("the apply's dispatch", async () => gh.dispatches[seen]));
}

beforeAll(async () => {
  await h.start({}, mkdtempSync(join(tmpdir(), "tofugraph-accounts-")));
  gh.permissions.set("alice", "write");
  gh.onDispatch = () => undefined; // the test plays the jobs
  gh.configs.set("main", YML);
  [alice, bob, spare] = [new Passkey(h.url), new Passkey(h.url), new Passkey(h.url)];
});

afterAll(() => h.stop());

describe("without a GitHub App that people can sign in with", () => {
  it("names no accounts, and says how to set one up", async () => {
    for (const [path, body] of [[KEYS, { github: "alice" }], [INVITES, { github: "alice" }], [`${KEYS}/x/link`, {}]] as const) {
      expect(await h.api("POST", path, ROOT_KEY, body)).toMatchObject({ status: 409, body: { error: expect.stringContaining("tofugraph github setup") } });
    }
    gh.appWithoutClient = true;
    await h.installApp().catch(() => undefined); // linking the installation needs the sign-in too
    expect(await h.api("POST", KEYS, ROOT_KEY, { github: "alice" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("--replace") } });
    gh.appWithoutClient = false;
    const setup = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-test", replace: true });
    await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(new URL(setup.body.url).searchParams.get("ticket")!)}`);
    const install = await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account: "acme" });
    expect((await h.finishInstall(new URL(install.body.url).searchParams.get("state")!, gh.installation, "acme-owner")).status).toBe(200);
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["confirmed"] })).status).toBe(200);
  });
});

describe("registering a passkey for a GitHub account", () => {
  it("takes a sign-in as that account, in the browser that makes the passkey", async () => {
    expect((await h.api("POST", INVITES, ROOT_KEY, { github: "bob" }))).toMatchObject({ status: 403, body: { error: expect.stringContaining("none is registered") } });
    expect((await cli(ROOT_KEY, "add")).stderr).toContain("--name, --github or both");
    const added = await cli(ROOT_KEY, "add", "--github", "@Alice");
    expect(added.code, added.stderr).toBe(0);
    const link = added.stdout.trim();
    const page = await open(link);
    expect(page.html).toContain("as <strong>@Alice</strong>");
    expect(page.body).toBeNull();
    expect(await follow(link, null, alice)).toMatchObject({ status: 400, body: { error: expect.stringContaining("sign in to GitHub") } });

    const { to, cookie } = await startSignIn(link);
    expect(`${to.origin}${to.pathname}`).toBe(`${gh.url}/login/oauth/authorize`);
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ client_id: gh.clientId, redirect_uri: `${h.url}/github/authorized`, login: "Alice", allow_signup: "false", code_challenge_method: "S256" });
    // Neither the link's secret nor the cookie goes to GitHub.
    expect(to.toString()).not.toContain(new URL(link).searchParams.get("ticket")!);
    expect(cookie).toMatch(/^tg_passkey=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);

    const signed = await signInFor(gh, link, "alice");
    expect(signed.res.status).toBe(302);
    expect(signed.res.headers.get("location")).toBe(link);
    expect(signed.res.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^tg_signed=[A-Za-z0-9_-]{43}; Path=\/ui\/passkeys\/acme; HttpOnly; SameSite=Lax; Max-Age=600$/),
      "tg_passkey=; Path=/github; HttpOnly; SameSite=Lax; Max-Age=0",
    ]);
    expect((await open(link, signed.signed)).html).toContain("<dd>@alice</dd>");
    // Another browser, without the cookie, is still asked to sign in.
    expect((await open(link)).html).toContain("Sign in to GitHub");
    expect(await follow(link, null, alice, signed.signed)).toMatchObject({ status: 200, body: { done: "Passkey Alice was registered for @alice." } });
    expect(await passkeys()).toMatchObject([{ name: "Alice", github: "alice" }]);
    expect((await cli(h.adminKey, "list")).stdout).toMatch(/^ID +NAME +GITHUB .*\n.* Alice +alice /);
    expect((await audit())[0]).toMatchObject({ action: "passkey.add", actor: "root", detail: `Alice, of github:alice (${gh.idOf("alice")})` });
  });

  it("refuses another account, a sign-in that was cancelled, and one that another browser started", async () => {
    const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { github: "alice", name: "x" })).body;
    const wrong = await signInFor(gh, url, "mallory");
    expect(wrong.res.status).toBe(403);
    expect(await wrong.res.text()).toMatch(/for <strong>@alice<\/strong>, and you are signed in to GitHub as <strong>@mallory<\/strong>/);
    expect(wrong.signed).toBe("");

    const cancelled = await startSignIn(url);
    const denied = await fetch(`${h.url}/github/authorized?error=access_denied&state=${encodeURIComponent(cancelled.to.searchParams.get("state")!)}`, { headers: { cookie: cancelled.cookie } });
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("Try again");

    const started = await startSignIn(url);
    const back = `${h.url}/github/authorized?code=${gh.signInCode("alice", started.to.searchParams.get("code_challenge")!)}&state=${encodeURIComponent(started.to.searchParams.get("state")!)}`;
    const elsewhere = await fetch(back, { redirect: "manual", headers: { cookie: cancelled.cookie } });
    expect(elsewhere.status).toBe(403);
    expect(await elsewhere.text()).toContain("another browser");
    // That used the sign-in up.
    expect((await fetch(back, { redirect: "manual", headers: { cookie: started.cookie } })).status).toBe(400);

    // A code that GitHub gave for another sign-in.
    const stolen = await startSignIn(url);
    const other = `${h.url}/github/authorized?code=${gh.signInCode("alice", "A".repeat(43))}&state=${encodeURIComponent(stolen.to.searchParams.get("state")!)}`;
    expect((await fetch(other, { redirect: "manual", headers: { cookie: stolen.cookie } })).status).toBe(403);
    expect((await open(url)).html).toContain("Sign in to GitHub");
  });

  it("does not link an installation with a sign-in for a passkey, or the other way around", async () => {
    const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { github: "alice", name: "x" })).body;
    const s = await startSignIn(url);
    const value = s.cookie.slice("tg_passkey=".length);
    const code = gh.signInCode("alice", s.to.searchParams.get("code_challenge")!);
    const res = await fetch(`${h.url}/github/authorized?code=${code}&state=${encodeURIComponent(s.to.searchParams.get("state")!)}`, { redirect: "manual", headers: { cookie: `tg_link=${value}` } });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("Link this installation");
  });

  it("happens at the address the GitHub App was set up with", async () => {
    // The same server under another name.
    const other = h.url.replace("127.0.0.1", "localhost");
    const ask = async (body: object) => ((await (await fetch(other + KEYS, { method: "POST", headers: { authorization: `Bearer ${ROOT_KEY}` }, body: JSON.stringify(body) })).json()) as { url: string }).url;
    expect(new URL(await ask({ name: "x" })).origin).toBe(other);
    const url = await ask({ github: "alice" });
    expect(new URL(url).origin).toBe(h.url);
    const there = `/github/passkey?tenant=acme&${new URL(url).search.slice(1)}`;
    const res = await fetch(other + there, { redirect: "manual" });
    expect(res.headers.get("location")).toBe(h.url + there);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("says when the link is not good any more", async () => {
    for (const q of ["", "?tenant=acme&ticket=x", "?tenant=nobody&ticket=x", "?tenant=../x&ticket=x"]) {
      expect((await fetch(`${h.url}/github/passkey${q}`, { redirect: "manual" })).status).toBe(410);
    }
  });

  it("checks its input", async () => {
    for (const body of [{ github: "a b" }, { github: 1 }, { github: "alice", name: "<b>" }, {}]) expect((await h.api("POST", KEYS, ROOT_KEY, body)).status).toBe(400);
    expect((await h.api("POST", INVITES, h.adminKey, {})).status).toBe(400);
    expect((await h.api("POST", `${KEYS}/nope/link`, h.adminKey, {})).status).toBe(404);
  });
});

describe("a confirmation with a linked passkey", () => {
  it("names the account in the comment, on the page and in the audit log", async () => {
    const { n, link } = await planned();
    expect(await confirmWith(link, alice)).toMatchObject({ status: 200 });
    await pr.commented(n, "app: confirmed by @alice with passkey ` Alice ` on 20");
    expect((await open(link)).html).toContain("<strong>app</strong> was confirmed by @alice with passkey Alice on 20");
    expect((await audit())[0]).toMatchObject({ action: "pull.confirm", actor: expect.stringMatching(/^passkey Alice \(.+\) of github:alice$/) });
    expect((await applied(n)).status).toBe(201);
  });
});

describe("an invitation", () => {
  let link = "";
  let approval = "";
  let code = "";

  it("is made with an admin key, and used after a sign-in", async () => {
    const r = await cli(h.adminKey, "invite", "--github", "bob", "--name", "bob-phone");
    expect(r.code, r.stderr).toBe(0);
    [link, approval] = r.stdout.match(/^http.+$/gm)! as [string, string];
    expect(r.stdout).toContain("Send this link to @bob.");
    expect((await cli(h.adminKey, "invitations")).stdout).toMatch(/bob-phone +bob +false/);
    expect((await open(approval)).html).toContain("@bob has not used the invitation yet");

    expect((await open(link)).html).toContain("as <strong>@bob</strong>");
    expect((await signInFor(gh, link, "mallory")).res.status).toBe(403);
    const { signed } = await signInFor(gh, link, "bob");
    expect((await open(link, signed)).body).toMatchObject({ ticket: expect.any(String) });
    const made = await follow(link, null, bob, signed);
    expect(made).toMatchObject({ status: 200, body: { code: expect.stringMatching(/^\w{3}-\w{3}$/) } });
    code = made.body.code!;

    // Opened again, by whoever, the link does not show the code.
    const again = await open(link, signed);
    expect(again.res.status).toBe(410);
    expect(again.html).toContain("If you did not make it, tell them now");
    expect(again.html).not.toContain(code);
    expect((await fetch(`${h.url}/github/passkey${new URL(link).search}&tenant=acme`, { redirect: "manual" })).status).toBe(410);
  });

  it("makes a passkey that confirms nothing before it is approved", async () => {
    gh.permissions.set("bob", "write");
    expect(await passkeys()).toHaveLength(1);
    expect((await h.api<{ invitations: unknown[] }>("GET", INVITES, h.adminKey)).body.invitations).toMatchObject([{ name: "bob-phone", github: "bob", used: true }]);
    const { link: confirm } = await planned();
    expect(await confirmWith(confirm, bob)).toMatchObject({ status: 400, body: { error: expect.stringContaining("not registered") } });
    expect(await follow(approval, bob, null)).toMatchObject({ status: 400, body: { error: expect.stringContaining("not registered") } });
    const page = await open(approval);
    expect(page.html).toContain(`<p class="code">${code}</p>`);
    expect(page.html).toContain("<dd>@bob</dd>");

    expect(await follow(approval, alice, null)).toMatchObject({ status: 200, body: { done: "Passkey bob-phone of @bob was approved. It can now confirm plans." } });
    expect((await audit())[0]).toMatchObject({ action: "passkey.add", actor: expect.stringMatching(/^admin \(.+\), with passkey Alice \(.+\) of github:alice$/), detail: expect.stringContaining("bob-phone, of github:bob") });
    expect((await open(approval)).res.status).toBe(410);
    expect(await confirmWith(confirm, bob)).toMatchObject({ status: 200 });
  });

  it("is withdrawn with an admin key", async () => {
    const i = (await h.api<{ id: string; url: string }>("POST", INVITES, h.adminKey, { github: "carol" })).body;
    expect((await cli(h.adminKey, "remove", i.id)).stderr).toContain(`Removed ${i.id}.`);
    expect((await open(i.url)).res.status).toBe(410);
    expect((await audit())[0]).toMatchObject({ action: "passkey.invite.cancel", target: i.id });
    expect((await h.api("DELETE", `${KEYS}/${i.id}`, h.adminKey)).status).toBe(404);
  });

  it("is for admin keys that reach every state", async () => {
    const viewer = (await h.api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "v", role: "viewer" })).body.secret;
    const some = (await h.api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "s", role: "admin", states: ["app"] })).body.secret;
    for (const key of [viewer, some]) {
      expect((await h.api("GET", INVITES, key)).status).toBe(403);
      expect((await h.api("POST", INVITES, key, { github: "carol" })).status).toBe(403);
      expect((await h.api("POST", `${KEYS}/${await idOf("Alice")}/link`, key, {})).status).toBe(403);
    }
  });
});

describe("an account that cannot write to the repository", () => {
  it("confirms nothing", async () => {
    const { n, link } = await planned();
    for (const p of ["read", undefined]) {
      if (p) gh.permissions.set("bob", p);
      else gh.permissions.delete("bob");
      expect(await confirmWith(link, bob)).toMatchObject({ status: 403, body: { error: "this passkey belongs to @bob, who cannot write to acme/infra, so it cannot confirm these plans" } });
    }
    gh.outage = true;
    expect(await confirmWith(link, alice)).toMatchObject({ status: 502, body: { error: expect.stringContaining("GitHub did not say whether @alice may confirm plans of acme/infra") } });
    gh.outage = false;
    expect(gh.comment(n)).toContain("Not confirmed: app.");
    gh.permissions.set("bob", "maintain");
    expect(await confirmWith(link, bob)).toMatchObject({ status: 200 });
  });

  it("no longer confirms what it confirmed before, and someone else can", async () => {
    const { n, link } = await planned();
    await confirmWith(link, bob);
    await pr.commented(n, "confirmed by @bob");
    gh.permissions.set("bob", "read");
    await pr.say(n, "tofugraph apply");
    await pr.commented(n, "refused: These plans are not confirmed with a passkey: app. Confirm them on the page linked in this comment. `@bob`, whose passkey confirmed them, can no longer write to this repository.");
    await pr.commented(n, "Not confirmed: app.");
    expect(gh.comment(n)).not.toContain("confirmed by @bob");
    expect((await audit()).find((e) => e.action === "pull.unconfirm")).toMatchObject({ actor: "tofugraph", target: `acme/infra#${n}`, detail: expect.stringContaining("github:bob") });
    expect(await confirmWith(link, alice)).toMatchObject({ status: 200 });
    await pr.commented(n, "confirmed by @alice");
    expect(gh.comment(n)).not.toContain("refused");
    expect(gh.comment(n)).not.toContain("bob");
    expect((await applied(n)).status).toBe(201);
  });

  it("stops an apply that was dispatched before it lost its access", async () => {
    gh.permissions.set("bob", "write");
    const { n, link } = await planned();
    await confirmWith(link, bob);
    const seen = gh.dispatches.length;
    await pr.say(n, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    gh.permissions.delete("bob");
    expect(await pr.claim(d)).toMatchObject({ status: 403, body: { error: expect.stringContaining("`@bob`, whose passkey confirmed them, can no longer write") } });
    gh.permissions.set("bob", "write");
  });

  it("is told by its id, whatever its login is", async () => {
    const { n, link } = await planned();
    await confirmWith(link, bob);
    gh.rename("bob", "robert");
    // Someone else takes the old login, without access.
    gh.permissions.set("bob", "read");
    expect((await applied(n)).status).toBe(201);
    expect(await passkeys()).toMatchObject([{ github: "alice" }, { github: "robert" }]);

    // The other way around, the old login's new owner has access, and the account does not.
    const next = await planned();
    gh.permissions.set("bob", "admin");
    gh.permissions.delete("robert");
    expect(await confirmWith(next.link, bob)).toMatchObject({ status: 403, body: { error: expect.stringContaining("@robert") } });
    gh.permissions.delete("bob");
    gh.permissions.set("robert", "write");
  });

  it("is asked for by itself when the repository has more collaborators than are listed", async () => {
    gh.readers = 500;
    const { n, link } = await planned();
    gh.permissions.set("robert", "read");
    expect((await confirmWith(link, bob)).status).toBe(403);
    // An account that GitHub no longer knows.
    gh.ids.delete("robert");
    expect((await confirmWith(link, bob)).status).toBe(403);
    expect(await confirmWith(link, alice)).toMatchObject({ status: 200 });
    expect((await applied(n)).status).toBe(201);
    gh.readers = 0;
  });
});

describe("a passkey registered before it could belong to an account", () => {
  /** Runs fn on the stopped server's database of the tenant. */
  const onTenant = (persist: string, fn: (db: DatabaseSync) => void) => {
    const root = join(persist, "do");
    const dir = readdirSync(root).find((d) => d.endsWith("TenantDO"))!;
    for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
      const db = new DatabaseSync(join(root, dir, f));
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'passkeys'").get()) fn(db);
      db.close();
    }
  };

  it("keeps working after an upgrade", async () => {
    const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { name: "spare" })).body;
    expect(await follow(url, null, spare)).toMatchObject({ status: 200, body: { done: "Passkey spare was registered." } });
    const before = await planned();
    expect(await confirmWith(before.link, spare)).toMatchObject({ status: 200 });
    // The storage as the version before made it.
    await h.restart((persist) =>
      onTenant(persist, (db) => {
        for (const c of ["github_id", "github_login", "admin"]) db.exec(`ALTER TABLE passkeys DROP COLUMN ${c}`);
        db.exec("INSERT INTO confirmations SELECT repo, number, project, tx_id, sha, plan_sha256, policy, passkey_id, at FROM plan_confirmations");
        for (const t of ["passkey_signins", "passkey_invites", "plan_confirmations"]) db.exec(`DROP TABLE ${t}`);
      }),
    );
    expect((await passkeys()).map((k) => k.github)).toEqual([null, null, null]);
    expect((await applied(before.n)).status).toBe(201);
    const { n, link } = await planned();
    expect(await confirmWith(link, spare)).toMatchObject({ status: 200 });
    await pr.commented(n, "app: confirmed with passkey ` spare ` on 20");
    // No account, no access to lose.
    expect((await applied(n)).status).toBe(201);
  });

  it("is linked by its owner, once", async () => {
    const id = await idOf("spare");
    const r = await cli(h.adminKey, "link", id);
    expect(r.code, r.stderr).toBe(0);
    const link = r.stdout.trim();
    const { to, signed } = await signInFor(gh, link, "alice");
    expect(to.searchParams.get("prompt")).toBe("select_account");
    expect(to.searchParams.has("login")).toBe(false);
    expect((await open(link, signed)).html).toContain("Link it to @alice");
    expect(await follow(link, alice, null, signed)).toMatchObject({ status: 400, body: { error: expect.stringContaining("the link is for another one") } });
    expect(await follow(link, spare, null, signed)).toMatchObject({ status: 200, body: { done: "Passkey spare now belongs to @alice." } });
    expect((await audit())[0]).toMatchObject({ action: "passkey.link", target: id });
    expect(await h.api("POST", `${KEYS}/${id}/link`, h.adminKey, {})).toMatchObject({ status: 409, body: { error: expect.stringContaining("belongs to the GitHub account alice already") } });
  });
});

describe("replacing the GitHub App", () => {
  it("ends a sign-in that was started with the one before", async () => {
    const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { github: "alice", name: "x" })).body;
    const s = await startSignIn(url);
    gh.nextApp = 43;
    const setup = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-next", replace: true });
    await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(new URL(setup.body.url).searchParams.get("ticket")!)}`);
    const code = gh.signInCode("alice", s.to.searchParams.get("code_challenge")!);
    const res = await fetch(`${h.url}/github/authorized?code=${code}&state=${encodeURIComponent(s.to.searchParams.get("state")!)}`, { redirect: "manual", headers: { cookie: s.cookie } });
    expect(res.status).toBe(400);
    // The passkey's link itself is still good, with the new App.
    expect((await signInFor(gh, url, "alice")).res.status).toBe(302);
    expect((await post(`${h.url}/ui/passkeys/acme/options`, { ticket: "x" })).status).toBe(400);
  });
});
