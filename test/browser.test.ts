// The passkey pages in a real Chrome or Chromium, with its virtual authenticator: what the pages' own script and
// policy do, which test/confirm.test.ts cannot tell. Skipped where no browser is found, except in CI.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Chrome, CHROME } from "./chrome";
import { Harness, until } from "./harness";
import { Planned } from "./planned";
import { ROOT_KEY } from "./server";

const KEYS = "/api/v1/tenants/acme/passkeys";

describe.skipIf(!CHROME && !process.env.CI)("the passkey pages in a browser", () => {
  const h = new Harness();
  const pr = new Planned(h);
  const chrome = new Chrome();
  const link = async (key: string, name: string) => (await h.api<{ url: string }>("POST", KEYS, key, { name })).body.url;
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
    await chrome.open(url);
    await chrome.shows("Link expired");
  });

  it("does not register the same device twice", async () => {
    await chrome.open(await link(ROOT_KEY, "again"));
    await chrome.press("Create the passkey");
    await chrome.shows("This device already has a registered passkey.");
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
    await chrome.press("Confirm with a passkey");
    await chrome.shows("The passkey was not used. Try again.");
    await pr.say(1, "tofugraph apply");
    await pr.commented(1, "These plans are not confirmed with a passkey: app.");

    await chrome.verifies(true);
    await chrome.press("Confirm with a passkey");
    await chrome.shows("Confirmed app at ");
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
    await chrome.press("Confirm with a passkey");
    await chrome.shows("The plans changed since you opened this page.");
    await chrome.shows("SECOND");
    await chrome.press("Confirm with a passkey");
    await chrome.shows("Confirmed app at ");
  });

  it("registers another device's passkey after a registered one was used", async () => {
    await chrome.open(await link(h.adminKey, "phone"));
    await chrome.press("Continue with a passkey");
    await chrome.shows("Now create the new passkey.");
    await chrome.otherDevice();
    await chrome.press("Create the new passkey");
    await chrome.shows("Passkey phone was registered.");
    expect((await names()).sort()).toEqual(["laptop", "phone"]);
  });

  it("loads nothing that the pages' policy blocks", () => {
    expect(chrome.logged.filter((l) => !/status of 4\d\d/.test(l))).toEqual([]);
  });
});
