// The passkey pages in a real Chrome or Chromium, with its virtual authenticator: what the pages' own script and
// policy do, which test/confirm.test.ts cannot tell. Skipped where no browser is found, except in CI.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Chrome, CHROME } from "./chrome";
import { Harness, until } from "./harness";
import { Planned, YML } from "./planned";
import { ROOT_KEY } from "./server";

const KEYS = "/api/v1/tenants/acme/passkeys";

describe.skipIf(!CHROME && !process.env.CI)("the passkey pages in a browser", () => {
  const h = new Harness();
  const pr = new Planned(h);
  const chrome = new Chrome();
  const link = async (key: string, name: string) => (await h.api<{ url: string }>("POST", KEYS, key, { name })).body.url;
  /** The text of what has the keyboard's focus; the button is focused before it is pressed, as a person's press does. */
  const focused = () => chrome.evaluate<string>("document.activeElement.textContent");
  const names = async () => (await h.api<{ passkeys: { name: string }[] }>("GET", KEYS, h.adminKey)).body.passkeys.map((k) => k.name);

  beforeAll(async () => {
    await h.start();
    // A passkey belongs to a host name, which an IP address is not.
    h.url = h.url.replace("127.0.0.1", "localhost");
    await h.installApp();
    h.gh.permissions.set("alice", "write");
    h.gh.onDispatch = () => undefined; // the test plays the jobs
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/infra"], require: ["confirmed"] })).status).toBe(200);
    await chrome.start();
  });

  afterAll(async () => {
    await chrome.stop();
    await h.stop();
  });

  it("registers a passkey, once per link", async () => {
    const url = await link(ROOT_KEY, "laptop");
    await chrome.open(url);
    await chrome.press("Create the passkey");
    await chrome.shows("Passkey laptop was registered.");
    expect(await names()).toEqual(["laptop"]);
    expect(await chrome.credentials()).toMatchObject([{ isResidentCredential: true }]);
    expect(await focused()).toBe("Passkey registered");
    expect(await chrome.text()).not.toContain("will confirm");
    await chrome.open(url);
    await chrome.shows("Link used or expired");
  });

  it("does not register the same device twice", async () => {
    await chrome.open(await link(ROOT_KEY, "again"));
    await chrome.press("Create the passkey");
    await chrome.shows("Nothing more to do here.");
    expect(await focused()).toBe("Already registered");
    expect(await chrome.evaluate("document.querySelector('button')")).toBeNull();
    expect(await names()).toEqual(["laptop"]);
  });

  it("confirms the plan it shows, which then applies", async () => {
    pr.prints = `<img src=x onerror="document.title='run'">`;
    const plan = await pr.opened(1, "s1");
    await chrome.open(await pr.linkOf(1));
    await chrome.shows(pr.prints);
    expect(await chrome.evaluate("document.title")).toBe("Confirm plans · Tofugraph");

    // Without the person's fingerprint, nothing is confirmed, and they can try again.
    await chrome.verifies(false);
    await chrome.press("Confirm app with a passkey");
    await chrome.shows("No passkey was used. Try again, or open this page on a device that has one.");
    expect(await focused()).toBe("Confirm app with a passkey");
    await pr.say(1, "tofugraph apply");
    await pr.commented(1, "These plans are not confirmed with a passkey: app.");

    await chrome.verifies(true);
    // Presses while one is handled do nothing.
    await chrome.evaluate(`window.fetch = ((f) => (...a) => (sessionStorage.asked = (sessionStorage.asked ?? "") + " " + a[0].split("/").pop(), f(...a)))(window.fetch)`);
    await chrome.evaluate("(() => { const b = document.querySelector('button'); b.focus(); b.click(); b.click(); b.click(); })()");
    await chrome.shows("Plans confirmed");
    expect(await chrome.evaluate("sessionStorage.asked")).toBe(" options answer");
    await chrome.shows("Comment tofugraph apply on the pull request to apply.");
    expect(await focused()).toBe("Plans confirmed");
    await pr.commented(1, "confirmed with passkey ` laptop `");
    const seen = h.gh.dispatches.length;
    await pr.say(1, "tofugraph apply");
    expect(await pr.claim(await until("the apply's dispatch", async () => h.gh.dispatches[seen]))).toMatchObject({ status: 201, body: { run: { tx_id: plan.tx } } });
  });

  it("shows the new plan when it changed while the page was open", async () => {
    // Another project's state, so that the first pull request's apply does not hold it.
    pr.prints = "FIRST";
    await h.api("POST", pr.tx((await h.runsOf(1))[0]!.tx_id!, "/abort"), h.adminKey, { reason: "test", discard_state: true });
    await pr.opened(2, "s2");
    await chrome.open(await pr.linkOf(2));
    await chrome.shows("FIRST");
    pr.prints = "SECOND";
    const seen = h.gh.dispatches.length;
    await pr.say(2, "tofugraph plan");
    await pr.planJob(seen);
    await chrome.press("Confirm app with a passkey");
    await chrome.shows("The plans changed since you opened this page.");
    await chrome.shows("SECOND");
    // The notice is for this once.
    expect(await chrome.evaluate("location.search")).toBe("");
    await chrome.press("Confirm app with a passkey");
    await chrome.shows("Plans confirmed");
  });

  it("registers another device's passkey after a registered one was used", async () => {
    await chrome.open(await link(h.adminKey, "phone"));
    await chrome.press("Continue with a passkey");
    await chrome.shows("Step 2 of 2");
    expect(await chrome.text()).not.toContain("Step 1 of 2");
    await chrome.otherDevice();
    await chrome.press("Create the new passkey");
    await chrome.shows("Passkey phone was registered.");
    expect((await names()).sort()).toEqual(["laptop", "phone"]);
  });

  it("invites a teammate, whose passkey the inviter approves", async () => {
    const mine = await chrome.credentials();
    const i = (await h.api<{ url: string; approve_url: string }>("POST", `${KEYS}/invitations`, h.adminKey, { github: "bob" })).body;
    await chrome.otherDevice();
    h.gh.browserUser = null;
    await chrome.open(i.url);
    await chrome.shows("First sign in to GitHub as @bob.");
    await chrome.follow("Sign in to GitHub");
    await chrome.shows("GitHub did not confirm who you are.");
    h.gh.browserUser = "mallory";
    await chrome.follow("Try again");
    await chrome.shows("This link is for @bob, and you are signed in to GitHub as @mallory.");
    h.gh.browserUser = "bob";
    await chrome.follow("Try again");
    await chrome.shows("Create your passkey");
    await chrome.shows("Signed in as");
    // The page's script cannot read what proves the sign-in.
    expect(await chrome.evaluate("document.cookie")).toBe("");
    await chrome.press("Create the passkey");
    await chrome.shows("Tell the person who invited you this code");
    const code = await chrome.evaluate<string>("document.querySelector('.code').textContent");
    expect(code).toMatch(/^\w{3}-\w{3}$/);
    expect(await focused()).toBe("Passkey created");
    expect(await names()).not.toContain("bob");
    await chrome.open(i.url);
    await chrome.shows("Invitation used");
    expect(await chrome.text()).not.toContain(code);

    await chrome.otherDevice(mine);
    await chrome.open(i.approve_url);
    await chrome.shows(code);
    await chrome.press("Approve with your passkey");
    await chrome.shows("Passkey bob of @bob was approved.");
    expect(await names()).toContain("bob");
  });

  it("links a passkey to its owner's GitHub account", async () => {
    const id = (await h.api<{ passkeys: { id: string; name: string }[] }>("GET", KEYS, h.adminKey)).body.passkeys.find((k) => k.name === "phone")!.id;
    await chrome.open((await h.api<{ url: string }>("POST", `${KEYS}/${id}/link`, h.adminKey, {})).body.url);
    h.gh.browserUser = "alice";
    await chrome.follow("Sign in to GitHub");
    await chrome.press("Link it to @alice");
    await chrome.shows("Passkey phone now belongs to @alice.");
  });

  it("changes who must confirm, and says which plans a confirmation counts for", async () => {
    const rules = { repos: ["acme/infra"], require: ["confirmed"], confirmations: [{ states: ["app"], from: ["bob"] }] };
    const asked = await h.api<{ confirm_url: string }>("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, rules);
    await chrome.open(asked.body.confirm_url);
    await chrome.shows("Change who must confirm");
    await chrome.press("Change it with a passkey");
    await chrome.shows("The settings were changed.");

    pr.yml = `${YML}  - name: web\n    dir: infra/app\n    state: web\n`;
    const seen = h.gh.dispatches.length;
    await h.api("POST", pr.tx((await h.runsOf(2))[0]!.tx_id!, "/abort"), h.adminKey, { reason: "test" });
    await pr.open(3, "s3");
    for (const i of [0, 1]) await pr.plan(await pr.claim(await until("the plan's dispatch", async () => h.gh.dispatches[seen + i])));
    await chrome.open(await pr.linkOf(3));
    await chrome.shows("0 of 1 confirmed. bob must confirm.");
    await chrome.press("Confirm 2 plans with a passkey");
    // Said on this page, which opened again would not say it.
    await chrome.shows("Your confirmation does not count for app: @alice is not bob.");
    expect(await focused()).toBe("Some plans confirmed");
    await pr.commented(3, "Not confirmed: app.");
    pr.yml = YML;
  });

  it("shows a long plan whole, on a narrow screen too", async () => {
    await chrome.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    pr.prints = `${"line\n".repeat(200)}${"wide ".repeat(60)}`;
    for (const r of await h.runsOf(3)) await h.api("POST", pr.tx(r.tx_id!, "/abort", r.project), h.adminKey, { reason: "test" });
    await pr.opened(4, "s4");
    await chrome.open(await pr.linkOf(4));
    expect(await chrome.evaluate("[document.documentElement, document.querySelector('pre')].map((e) => [e.scrollWidth > e.clientWidth, e.matches('pre') && e.scrollHeight > e.clientHeight])")).toEqual([[false, false], [false, false]]);
  });

  it("lists who has access, and invites and removes people with an administrator's passkey", async () => {
    const wide = () => chrome.evaluate<boolean>("document.documentElement.scrollWidth > document.documentElement.clientWidth");
    const dialog = () => chrome.evaluate<string>("document.querySelector('dialog[open] h2')?.textContent ?? ''");
    const keys = (await h.api<{ passkeys: { id: string; github: string | null }[] }>("GET", KEYS, h.adminKey)).body.passkeys;
    let page = "";
    for (const k of keys.filter((x) => x.github !== "bob")) page = (await h.api<{ url: string }>("PUT", `${KEYS}/${k.id}/admin`, ROOT_KEY, { admin: true })).body.url;
    await chrome.open(page);
    expect(await chrome.text()).not.toContain("bob");
    await chrome.verifies(false);
    await chrome.pressNamed("Open with a passkey");
    await chrome.shows("No passkey was used.");
    await chrome.verifies(true);
    await chrome.pressNamed("Open with a passkey");
    await chrome.shows("Opened with passkey");
    expect(await focused()).toBe("Who has access");
    await chrome.shows("Passkey laptop belongs to no GitHub account");
    expect(await wide()).toBe(false);

    // A dialog closed before the passkey is used does nothing.
    await chrome.pressNamed("Remove passkey bob");
    expect(await dialog()).toBe("Remove passkey bob of @bob from acme?");
    expect(await focused()).toBe("Cancel");
    await chrome.pressNamed("Cancel");
    expect(await dialog()).toBe("");
    expect(await focused()).toBe("Remove");
    expect(await names()).toContain("bob");

    await chrome.pressNamed("Invite someone");
    await chrome.evaluate("document.querySelector('#invite-github').value = 'erin'");
    await chrome.evaluate("document.querySelector('#invite-name').value = 'not <ok>'");
    await chrome.pressNamed("Invite with your passkey");
    await chrome.shows("Name must be 1 to 64 letters");
    await chrome.evaluate("document.querySelector('#invite-name').value = ''");
    await chrome.pressNamed("Invite with your passkey");
    await chrome.shows("@erin is invited");
    expect(await dialog()).toBe("");
    expect(await chrome.evaluate("document.activeElement.id")).toBe("did");
    const link = await chrome.evaluate<string>("document.querySelector('#link').textContent");
    expect(await wide()).toBe(false);

    const mine = await chrome.credentials();
    await chrome.otherDevice();
    h.gh.browserUser = "erin";
    await chrome.open(link);
    await chrome.follow("Sign in to GitHub");
    await chrome.press("Create the passkey");
    await chrome.shows("Tell the person who invited you this code");
    const code = await chrome.evaluate<string>("document.querySelector('.code').textContent");

    await chrome.otherDevice(mine);
    await chrome.open(page);
    await chrome.pressNamed("Open with a passkey");
    await chrome.shows("Waits for an approval");
    expect(await chrome.text()).not.toContain(code);
    await chrome.pressNamed("Approve the passkey of @erin");
    await chrome.shows(code);
    await chrome.pressNamed("Approve it with your passkey");
    await chrome.shows("Passkey erin of @erin was approved.");
    expect(await names()).toContain("erin");

    await chrome.pressNamed("Remove passkey erin");
    // Presses while one is handled do nothing.
    await chrome.evaluate("(() => { const b = document.querySelector('dialog[open] [data-act]'); b.click(); b.click(); })()");
    await chrome.shows("Passkey erin was removed.");
    expect(await names()).not.toContain("erin");
    // Nothing is kept: the page opened again shows nothing.
    await chrome.open(page);
    expect(await chrome.text()).not.toContain("laptop");
  });

  it("loads nothing that the pages' policy blocks", () => {
    expect(chrome.logged.filter((l) => !/status of 4\d\d/.test(l))).toEqual([]);
  });
});
