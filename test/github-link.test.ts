// Linking a GitHub App installation to a tenant: the person who links it
// must administer the installation's account, finish in the browser that
// started, and confirm the tenant; and replacing the App is never silent.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness } from "./harness";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;

beforeAll(async () => {
  await h.start();
  const setup = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-test" });
  const ticket = new URL(setup.body.url).searchParams.get("ticket")!;
  expect((await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`)).status).toBe(200);
});

afterAll(() => h.stop());

async function installLink(account = "acme"): Promise<string> {
  const r = await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account });
  expect(r.status).toBe(201);
  return new URL(r.body.url).searchParams.get("state")!;
}

async function linked(): Promise<number[]> {
  return (await h.api<{ installations: { id: number }[] }>("GET", "/api/v1/tenants/acme/github", h.adminKey)).body.installations.map((i) => i.id);
}

describe("linking an installation", () => {
  it("links only after the person confirms the tenant, in the browser that started", async () => {
    const state = await installLink();
    const s = await h.signIn(state, gh.installation, "acme-owner");
    if ("response" in s) throw new Error(`sign-in stopped with ${s.response.status}`);
    expect(s.authorized.status).toBe(200);
    const page = await s.authorized.text();
    // The page names the account, the tenant and who signed in, and nothing is linked yet.
    expect(page).toContain("Link acme to acme");
    expect(page).toContain("<code>@acme-owner</code>");
    expect(await linked()).toEqual([]);

    // Not from another browser: without the cookie, or with another one.
    const form = `confirm=${encodeURIComponent(/name="confirm" value="([^"]+)"/.exec(page)![1]!)}`;
    const post = (cookie?: string) =>
      fetch(`${h.url}/github/link`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body: form });
    expect((await post()).status).toBe(403);
    expect((await post(`tg_link=${"x".repeat(43)}`)).status).toBe(403);
    expect(await linked()).toEqual([]);

    // Two confirmations at once: one links, the other is refused.
    const both = await Promise.all([post(s.cookie), post(s.cookie)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(both.find((r) => r.status === 200)!.headers.get("set-cookie")).toMatch(/^tg_link=; Path=\/github; HttpOnly; SameSite=Lax; Max-Age=0/);
    expect(await linked()).toEqual([gh.installation]);
    const audit = await h.api<{ events: { action: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey);
    expect(audit.body.events.filter((e) => e.action === "github.install").map((e) => e.detail)).toEqual(["acme, confirmed by github:acme-owner"]);
    // The install link was used up with it.
    expect((await h.finishInstall(state, gh.installation, "acme-owner")).status).toBe(400);
  });

  it("does not finish a sign-in that another browser started", async () => {
    gh.installations.set(20, { login: "acme", type: "Organization" });
    const state = await installLink();
    const installed = await fetch(`${h.url}/github/installed?installation_id=20&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    const to = new URL(installed.headers.get("location")!);
    gh.oauthCodes.set("c-other", "acme-owner");
    gh.oauthChallenges.set("c-other", to.searchParams.get("code_challenge")!);
    const res = await fetch(`${h.url}/github/authorized?code=c-other&state=${encodeURIComponent(to.searchParams.get("state")!)}`);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("acme");
    expect(await linked()).toEqual([gh.installation]);
  });

  it("needs the code verifier of the sign-in it started", async () => {
    gh.installations.set(21, { login: "acme", type: "Organization" });
    const state = await installLink();
    const installed = await fetch(`${h.url}/github/installed?installation_id=21&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    const cookie = installed.headers.get("set-cookie")!.split(";")[0]!;
    const to = new URL(installed.headers.get("location")!);
    // A code that GitHub gave for another sign-in, with another challenge.
    gh.oauthCodes.set("c-stolen", "acme-owner");
    gh.oauthChallenges.set("c-stolen", "A".repeat(43));
    const res = await fetch(`${h.url}/github/authorized?code=c-stolen&state=${encodeURIComponent(to.searchParams.get("state")!)}`, { headers: { cookie } });
    expect(res.status).toBe(403);
    expect(await linked()).toEqual([gh.installation]);
  });

  it("says nothing about an installation before the person is shown to administer it", async () => {
    const state = await installLink();
    // An installation that the App cannot see: GitHub's error names the path, which must not be shown.
    const s = await h.signIn(state, 99, "acme-owner");
    if ("response" in s) throw new Error(`sign-in stopped with ${s.response.status}`);
    expect(s.authorized.status).toBe(403);
    const text = await s.authorized.text();
    expect(text).not.toContain("installations/99");
    expect(text).not.toContain("Not Found");
  });
});

describe("replacing the App", () => {
  it("ends links that were started for the App it replaces", async () => {
    gh.installations.set(22, { login: "acme", type: "Organization" });
    const started = await installLink();
    const s = await h.signIn(started, 22, "acme-owner");
    if ("response" in s) throw new Error(`sign-in stopped with ${s.response.status}`);
    const confirm = /name="confirm" value="([^"]+)"/.exec(await s.authorized.text())![1]!;
    const unused = await installLink();

    const setup = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-next", replace: true });
    const ticket = new URL(setup.body.url).searchParams.get("ticket")!;
    expect((await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`)).status).toBe(200);

    // Neither the confirmation nor the unused link reaches the new App.
    const res = await fetch(`${h.url}/github/link`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: s.cookie },
      body: `confirm=${encodeURIComponent(confirm)}`,
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await h.finishInstall(unused, 22, "acme-owner")).status).toBeGreaterThanOrEqual(400);
    expect(await linked()).toEqual([]);
    const audit = await h.api<{ events: { action: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey);
    expect(audit.body.events.filter((e) => e.action === "github.install")).toHaveLength(1);
  });

  it("needs replace, and asks for it when the App cannot confirm who links", async () => {
    const again = await h.api<{ error: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-test2" });
    expect(again.status).toBe(409);
    expect(again.body.error).toContain("tofugraph github setup --replace");

    // A setup link made before the App existed does not replace it either.
    const stale = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-test3", replace: true });
    const staleTicket = new URL(stale.body.url).searchParams.get("ticket")!;

    // An App without an OAuth client, as Apps made by older versions are.
    gh.appWithoutClient = true;
    const setup = await h.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-old", replace: true });
    expect(setup.status).toBe(201);
    const ticket = new URL(setup.body.url).searchParams.get("ticket")!;
    expect((await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`)).status).toBe(200);
    // The new App starts without installations.
    expect(await linked()).toEqual([]);
    const install = await h.api<{ error: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account: "acme" });
    expect(install.status).toBe(409);
    expect(install.body.error).toContain("tofugraph github setup --replace");

    // The setup link made for the first App finds another App now.
    gh.appWithoutClient = false;
    const res = await fetch(`${h.url}/github/created?code=abc&state=${encodeURIComponent(staleTicket)}`);
    expect(res.status).toBe(409);
    expect((await h.api<{ app: { app_id: number } }>("GET", "/api/v1/github", ROOT_KEY)).body.app.app_id).toBe(44);
  });
});
