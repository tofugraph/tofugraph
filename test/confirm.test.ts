// The confirmed requirement: a plan applies only after a person confirmed exactly that plan with a passkey, on a page
// of the server. A software authenticator plays the browser's part, and the test plays the GitHub Actions jobs, so it
// needs no OpenTofu. test/browser.test.ts does the same in a real browser.

import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Passkey, UP, UV, type Lies } from "./authenticator";
import { Harness, run, CLI, until } from "./harness";
import { Planned, YML } from "./planned";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
const pr = new Planned(h);
const ORCH = "/api/v1/tenants/acme/orchestration";
const KEYS = "/api/v1/tenants/acme/passkeys";
const CONFIRMED = { repos: ["acme/infra"], require: ["confirmed", "mergeable"] };
const ON_MERGE = YML + "apply: on_merge\n";
const EVIL = "<script>alert(1)</script>";
pr.prints = EVIL;

let laptop: Passkey;

const status = (sha: string) => gh.statuses.filter((s) => s.sha === sha && s.context === "tofugraph/apply").at(-1);
const released = () =>
  until("the plans released", async () => (await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions.length === 0);

async function close(n: number) {
  gh.pulls.get(n)!.state = "closed";
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
  await released();
}

const post = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
  const origin = new URL(url).origin;
  const res = await fetch(url, { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { error?: string; done?: string; kind?: string; options: { challenge: string }; next: { challenge: string } } };
};

async function open(url: string) {
  const res = await fetch(url);
  const html = await res.text();
  const body = /data-body="([^"]*)"/.exec(html)?.[1];
  return { res, html, body: body === undefined ? null : (JSON.parse(body.replace(/&#(\d+);/g, (_, c: string) => String.fromCharCode(Number(c)))) as Record<string, string>) };
}

/** Opens the confirmation page of a link and confirms what it shows. */
async function confirm(url: string, k = laptop, lies: Lies = {}) {
  const page = await open(url);
  expect(page.body, page.html).toBeTruthy();
  const asked = await post(`${url}/options`, page.body);
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  return post(`${url}/answer`, { answer: k.get(asked.body.options, lies) });
}

/** Opens a passkeys link and answers it: with a registered passkey, a new one, or first the one and then the other. */
async function follow(url: string, use: Passkey | null, make: Passkey | null) {
  const u = new URL(url);
  const base = u.origin + u.pathname;
  const ticket = u.searchParams.get("ticket")!;
  const asked = await post(`${base}/options`, { ticket });
  if (asked.status !== 200) return asked;
  const first = await post(`${base}/answer`, { ticket, answer: asked.body.kind === "create" ? make!.create(asked.body.options) : use!.get(asked.body.options) });
  if (first.status !== 200 || !first.body.next) return first;
  return post(`${base}/answer`, { ticket, answer: make!.create(first.body.next) });
}

const audit = async () => (await h.api<{ events: { action: string; actor: string; target: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey)).body.events;
const passkeys = async () => (await h.api<{ passkeys: { id: string; name: string }[] }>("GET", KEYS, h.adminKey)).body.passkeys;

beforeAll(async () => {
  await h.start();
  await h.installApp();
  gh.permissions.set("alice", "write");
  gh.onDispatch = () => undefined; // the test plays the jobs
  gh.configs.set("main", YML);
  expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
  laptop = new Passkey(h.url);
});

afterAll(() => h.stop());

describe("before any passkey is registered", () => {
  it("refuses applies, saying how to register one", async () => {
    await pr.opened(1, "s1");
    await pr.commented(1, "no passkey is registered");
    expect(status("s1")).toMatchObject({ state: "pending" });
    await pr.say(1, "tofugraph apply");
    await pr.commented(1, "`tofugraph apply` refused: Applies need a passkey confirmation, and no passkey is registered for this tenant; someone with the root key registers one with `tofugraph passkeys add`.");
    await close(1);
  });

  it("does not let a tenant's admin key register the first one or drop the requirement", async () => {
    expect(await h.api("POST", KEYS, h.adminKey, { name: "mine" })).toMatchObject({ status: 403, body: { error: expect.stringContaining("root key") } });
    expect(await h.api("PUT", ORCH, h.adminKey, { ...CONFIRMED, require: ["mergeable"] })).toMatchObject({ status: 403, body: { error: expect.stringContaining("root key") } });
    // An admin key of the deployment is not the root key either.
    const ops = (await h.api<{ secret: string }>("POST", "/api/v1/admin-keys", ROOT_KEY, { name: "ops" })).body.secret;
    expect((await h.api("POST", KEYS, ops, { name: "mine" })).status).toBe(403);
    expect((await h.api("PUT", ORCH, ops, { repos: ["acme/infra"] })).status).toBe(403);
    expect((await h.api<{ config: { require: string[] } }>("GET", ORCH, h.adminKey)).body.config.require).toEqual(["confirmed", "mergeable"]);
  });

  it("lets the root key's link register one, once", async () => {
    const env = { TOFUGRAPH_URL: h.url, TOFUGRAPH_API_KEY: ROOT_KEY };
    const r = await run(process.execPath, [CLI, "passkeys", "add", "--tenant", "acme", "--name", "laptop"], "/tmp", env);
    expect(r.code, r.stderr).toBe(0);
    const link = r.stdout.trim();
    const page = await open(link);
    expect(page.res.status).toBe(200);
    expect(page.html).toContain("laptop");
    expect(await follow(link, null, laptop)).toMatchObject({ status: 200, body: { done: "Passkey laptop was registered." } });
    expect(await follow(link, null, new Passkey(h.url))).toMatchObject({ status: 400, body: { error: expect.stringContaining("already used") } });
    expect((await open(link)).res.status).toBe(410);
    const list = await run(process.execPath, [CLI, "passkeys", "list", "--tenant", "acme"], "/tmp", env);
    expect(list.stdout).toMatch(/laptop/);
    expect((await audit())[0]).toMatchObject({ action: "passkey.add", actor: "root", detail: "laptop" });
  });
});

describe("a plan that needs a confirmation", () => {
  it("applies after a passkey confirmed it, and not before", async () => {
    const plan = await pr.opened(2, "s2");
    const link = await pr.linkOf(2);
    expect(link).toMatch(new RegExp(`^${h.url}/ui/confirm/acme/[A-Za-z0-9_-]{43}$`));
    expect(gh.comment(2)).toContain("waiting for a passkey confirmation");
    expect(status("s2")).toMatchObject({ state: "pending", description: "1 waiting for a passkey confirmation" });
    const seen = gh.dispatches.length;
    await pr.say(2, "tofugraph apply");
    await pr.commented(2, "`tofugraph apply` refused: These plans are not confirmed with a passkey: app. Confirm them on the page linked in this comment.");
    expect(gh.dispatches.length).toBe(seen);

    const page = await open(link);
    for (const text of ["acme/infra", "#2", "s2", "app", "Changes 1", "Confirm app with a passkey", `run ${plan.id}`, `${gh.url}/acme/infra/pull/2/files`]) expect(page.html).toContain(text);
    expect(await confirm(link)).toMatchObject({ status: 200, body: { done: expect.stringContaining("tofugraph apply") } });
    await pr.commented(2, "confirmed with passkey ` laptop ` on 20");
    // The refusal is over, and the comment says what to do next.
    expect(gh.comment(2)).not.toContain("refused");
    expect(gh.comment(2)).toContain("Comment `tofugraph apply` to apply these plans");
    expect(status("s2")).toMatchObject({ state: "pending", description: "1 waiting for tofugraph apply" });
    expect((await audit())[0]).toMatchObject({ action: "pull.confirm", actor: expect.stringMatching(/^passkey laptop \(.+\)$/), target: "acme/infra#2", detail: expect.stringContaining(plan.tx) });
    // Confirming applied nothing, and there is nothing left to confirm.
    expect(gh.dispatches.length).toBe(seen);
    expect((await open(link)).body).toBeNull();

    await pr.say(2, "tofugraph apply");
    const claimed = await pr.claim(await until("the apply's dispatch", async () => gh.dispatches[seen]));
    expect(claimed.status).toBe(201);
    expect(claimed.body.run.tx_id).toBe(plan.tx);
    await h.api("POST", `/api/v1/tenants/acme/runs/${claimed.id}/report`, claimed.body.token, { ok: false, error: "stopped by the test" });
    await close(2);
  });

  it("keeps the other reasons an apply was refused for", async () => {
    await pr.opened(16, "s16");
    gh.pulls.get(16)!.mergeable = false;
    await pr.say(16, "tofugraph apply");
    await pr.commented(16, "refused: The pull request has merge conflicts. These plans are not confirmed with a passkey: app.");
    expect((await confirm(await pr.linkOf(16))).status).toBe(200);
    await pr.commented(16, "confirmed with passkey");
    expect(gh.comment(16)).toContain("refused: The pull request has merge conflicts.\n");
    expect(gh.comment(16)).not.toContain("not confirmed");
    await close(16);
  });

  it("is refused by every check of the browser's answer", async () => {
    await pr.opened(3, "s3");
    const link = await pr.linkOf(3);
    const phone = new Passkey(h.url);
    const lies: [Lies, RegExp, Passkey?][] = [
      [{ type: "webauthn.create" }, /type/],
      [{ challenge: "bWFkZXVw" }, /already used/],
      [{ origin: "https://evil.example" }, /origin/],
      [{ rpId: "evil.example" }, /RP ID/],
      [{ flags: UV }, /present/i],
      [{ flags: UP }, /verif/i],
      [{ crossOrigin: true }, /frame/],
      [{ key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }, /signature/],
      [{}, /not registered/, phone],
    ];
    for (const [lie, why, k] of lies) {
      const r = await confirm(link, k, lie);
      expect(r, JSON.stringify(lie)).toMatchObject({ status: 400, body: { error: expect.stringMatching(why) } });
    }
    // A counter that goes back, as a copied passkey's would.
    laptop.counter = 9;
    expect((await confirm(link)).status).toBe(200);
    await pr.say(3, "tofugraph plan");
    await pr.planJob(gh.dispatches.length);
    await pr.commented(3, "waiting for a passkey confirmation");
    laptop.counter = 8;
    expect(await confirm(link)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/counter/) } });
    laptop.counter = 10;
    // The same answer twice.
    const page = await open(link);
    const asked = await post(`${link}/options`, page.body);
    const answer = laptop.get(asked.body.options);
    const twice = await Promise.all([post(`${link}/answer`, { answer }), post(`${link}/answer`, { answer })]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 400]);
    laptop.counter = 0;
    await h.api("DELETE", `${KEYS}/${(await passkeys())[0]!.id}`, ROOT_KEY);
    const again = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { name: "laptop" })).body.url;
    laptop = new Passkey(h.url);
    expect((await follow(again, null, laptop)).status).toBe(200);
    // What the removed passkey confirmed must be confirmed again.
    await pr.commented(3, "waiting for a passkey confirmation");
    await pr.say(3, "tofugraph apply");
    await pr.commented(3, "These plans are not confirmed with a passkey: app.");
    await close(3);
  });

  it("must be confirmed again after a push, a new plan or a change of settings", async () => {
    const seen = () => gh.dispatches.length;
    await pr.opened(4, "s4a");
    const link = await pr.linkOf(4);
    expect((await confirm(link)).status).toBe(200);
    await pr.commented(4, "confirmed with passkey");
    // A new plan of the same commit.
    let at = seen();
    await pr.say(4, "tofugraph plan");
    await pr.planJob(at);
    await pr.commented(4, "waiting for a passkey confirmation");
    await pr.say(4, "tofugraph apply");
    await pr.commented(4, "These plans are not confirmed with a passkey: app.");
    expect((await confirm(link)).status).toBe(200);
    // A push.
    h.commit("s4b", "a3", "b1", YML);
    gh.pulls.get(4)!.sha = "s4b";
    at = seen();
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 4));
    await pr.planJob(at);
    await until("the new head's status", async () => status("s4b")?.description === "1 waiting for a passkey confirmation");
    await pr.say(4, "tofugraph apply");
    await pr.commented(4, "These plans are not confirmed with a passkey: app.");
    expect((await confirm(link)).status).toBe(200);
    // A new plan of the same head, which waits while how the pull request applies changes.
    at = seen();
    await pr.say(4, "tofugraph plan");
    await pr.planJob(at);
    await until("the new plan to wait", async () => (await open(link)).body);
    expect((await h.api("PUT", ORCH, h.adminKey, { ...CONFIRMED, require: ["confirmed"] })).status).toBe(200);
    await pr.say(4, "tofugraph apply");
    await pr.commented(4, "how this pull request applies changed since these projects were planned");
    // The plan made under the old settings cannot be confirmed either.
    expect((await open(link)).body).toBeNull();
    at = seen();
    await pr.say(4, "tofugraph plan");
    await pr.planJob(at);
    await until("the new plan's status", async () => gh.comment(4).includes("waiting for a passkey confirmation"));
    await pr.say(4, "tofugraph apply");
    await pr.commented(4, "These plans are not confirmed with a passkey: app.");
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
    await close(4);
    expect((await open(link)).body).toBeNull();
  });

  it("is not confirmed by an answer about a plan that was replaced", async () => {
    await pr.opened(5, "s5");
    const link = await pr.linkOf(5);
    const page = await open(link);
    const asked = await post(`${link}/options`, page.body);
    const at = gh.dispatches.length;
    await pr.say(5, "tofugraph plan");
    const newer = await pr.planJob(at);
    await pr.commented(5, `run ${newer.id}`);
    // The page that was open before asks again, or answers what it was asked: both are refused.
    expect(await post(`${link}/options`, page.body)).toMatchObject({ status: 409 });
    expect(await post(`${link}/answer`, { answer: laptop.get(asked.body.options) })).toMatchObject({ status: 409, body: { error: expect.stringContaining("changed") } });
    await pr.say(5, "tofugraph apply");
    await pr.commented(5, "These plans are not confirmed with a passkey: app.");
    await close(5);
  });

  it("is not confirmed with a challenge of another pull request", async () => {
    await pr.opened(6, "s6");
    const six = await pr.linkOf(6);
    const asked = await post(`${six}/options`, (await open(six)).body);
    await close(6);
    await pr.opened(7, "s7");
    const seven = await pr.linkOf(7);
    expect(seven).not.toBe(six);
    expect((await post(`${seven}/answer`, { answer: laptop.get(asked.body.options) })).status).toBe(409);
    // Nor by an answer to a link that manages passkeys.
    const manage = (await h.api<{ url: string }>("POST", KEYS, h.adminKey, { name: "phone" })).body.url;
    const u = new URL(manage);
    const other = await post(`${u.origin}${u.pathname}/options`, { ticket: u.searchParams.get("ticket") });
    expect((await post(`${seven}/answer`, { answer: laptop.get(other.body.options) })).status).toBe(400);
    await pr.say(7, "tofugraph apply");
    await pr.commented(7, "These plans are not confirmed with a passkey: app.");
    await close(7);
  });

  it.each([
    ["before the apply's job claims its run", 8],
    ["while the apply's job claims its run", 14],
  ])("does not apply when the passkey that confirmed it is removed %s", async (when, n) => {
    await pr.opened(n, `s${n}`);
    expect((await confirm(await pr.linkOf(n))).status).toBe(200);
    const at = gh.dispatches.length;
    await pr.say(n, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[at]);
    const [key] = await passkeys();
    const remove = async () => expect((await h.api("DELETE", `${KEYS}/${key!.id}`, ROOT_KEY)).status).toBe(204);
    let last = "";
    if (when.startsWith("before")) await remove();
    else {
      // The claim reads the pull request again right after it checked the requirements.
      gh.onRequest = async (_, path) => {
        const checked = last.endsWith("/permission") && path === `/repos/acme/infra/pulls/${n}`;
        last = path;
        if (checked) await remove();
      };
    }
    const claimed = await pr.claim(d);
    gh.onRequest = () => undefined;
    expect(await passkeys()).toEqual([]);
    expect(claimed).toMatchObject({ status: 403, body: { error: expect.stringContaining("no passkey is registered") } });
    laptop = new Passkey(h.url);
    await follow((await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { name: "laptop" })).body.url, null, laptop);
    await pr.say(n, "tofugraph apply");
    await pr.commented(n, "These plans are not confirmed with a passkey: app.");
    await close(n);
  });

  it("is not applied once its transaction was discarded", async () => {
    const plan = await pr.opened(9, "s9");
    const link = await pr.linkOf(9);
    expect((await confirm(link)).status).toBe(200);
    expect((await h.api("POST", pr.tx(plan.tx, "/abort"), h.adminKey, { reason: "test" })).status).toBe(200);
    const at = gh.dispatches.length;
    await pr.say(9, "tofugraph apply");
    await pr.commented(9, "These plans are no longer open; plan again: app.");
    expect(gh.dispatches.length).toBe(at);
    await close(9);
  });

  it("cannot be confirmed once its transaction was discarded", async () => {
    const plan = await pr.opened(15, "s15");
    const link = await pr.linkOf(15);
    const page = await open(link);
    const asked = await post(`${link}/options`, page.body);
    expect((await h.api("POST", pr.tx(plan.tx, "/abort"), h.adminKey, { reason: "test" })).status).toBe(200);
    expect((await post(`${link}/answer`, { answer: laptop.get(asked.body.options) })).status).toBe(409);
    const after = await open(link);
    expect(after.body).toBeNull();
    expect(after.html).toContain("This plan is no longer open.");
    await close(15);
  });

  it("applies on merge only when it was confirmed before the merge", async () => {
    gh.configs.set("main", ON_MERGE);
    const merge = async (n: number) => {
      gh.configs.set(`merge${n}`, ON_MERGE);
      Object.assign(gh.pulls.get(n)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: `merge${n}` });
      await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
    };
    await pr.opened(10, "s10");
    // A required status keeps the merge back until the plan is confirmed.
    await until("the status", async () => status("s10")?.description === "1 waiting for a passkey confirmation");
    expect(status("s10")!.state).toBe("pending");
    const at = gh.dispatches.length;
    await merge(10);
    await pr.commented(10, "Nothing was applied on merge: These plans are not confirmed with a passkey: app. Plans can be confirmed only before the merge. Apply app from a new pull request.");
    expect(gh.comment(10)).not.toContain("linked in this comment");
    expect(gh.comment(10)).not.toContain("/ui/confirm/");
    expect(gh.dispatches.length).toBe(at);
    await released();

    const plan = await pr.opened(11, "s11");
    expect((await confirm(await pr.linkOf(11))).status).toBe(200);
    await until("the status", async () => status("s11")?.state === "success");
    const next = gh.dispatches.length;
    await merge(11);
    const claimed = await pr.claim(await until("the apply's dispatch", async () => gh.dispatches[next]));
    expect(claimed).toMatchObject({ status: 201, body: { run: { tx_id: plan.tx } } });
    await h.api("POST", `/api/v1/tenants/acme/runs/${claimed.id}/report`, claimed.body.token, { ok: false, error: "stopped by the test" });
    await until("the run to end", async () => (await h.runsOf(11)).every((r) => !["running", "dispatched"].includes(r.status)));
    // A failed apply on merge keeps its plan, for another try.
    expect((await h.api("POST", pr.tx(plan.tx, "/abort"), h.adminKey, { reason: "test", discard_state: true })).status).toBe(200);
    await released();
    gh.configs.set("main", YML);
  });

  it("is not asked for when a merge into another branch applies nothing", async () => {
    gh.configs.set("main", ON_MERGE);
    const seen = gh.dispatches.length;
    h.commit("s16", "a2", "b1", YML);
    gh.pulls.set(16, { number: 16, sha: "s16", ref: "pr16", base: "release", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 16));
    await pr.planJob(seen);
    await pr.commented(16, "| not applied on merge |");
    expect(gh.comment(16)).toContain("This pull request merges into `release`. Only a merge into the default branch, `main`, applies");
    expect(gh.comment(16)).not.toContain("passkey");
    await until("the status", async () => status("s16")?.state === "success");
    await close(16);
    gh.configs.set("main", YML);
  });

  it("may be asked for by the repository alone", async () => {
    expect((await h.api("PUT", ORCH, ROOT_KEY, { repos: ["acme/infra"], require: ["mergeable"] })).status).toBe(200);
    await pr.opened(12, "s12");
    expect(gh.comment(12)).not.toContain("passkey");
    await close(12);
    gh.configs.set("main", YML.replace("require: []", "require: [confirmed]"));
    await pr.opened(13, "s13");
    await pr.say(13, "tofugraph apply");
    await pr.commented(13, "These plans are not confirmed with a passkey: app.");
    expect((await confirm(await pr.linkOf(13))).status).toBe(200);
    const at = gh.dispatches.length;
    await pr.say(13, "tofugraph apply");
    const claimed = await pr.claim(await until("the apply's dispatch", async () => gh.dispatches[at]));
    expect(claimed.status).toBe(201);
    await h.api("POST", `/api/v1/tenants/acme/runs/${claimed.id}/report`, claimed.body.token, { ok: false, error: "stopped by the test" });
    await close(13);
    gh.configs.set("main", YML);
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
  });
});

describe("the pages", () => {
  const strict = (r: Response) => {
    const csp = r.headers.get("content-security-policy")!;
    for (const d of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "connect-src 'self'"]) expect(csp).toContain(d);
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]{22,}'/);
    expect(csp).not.toMatch(/unsafe|\*|https:/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  };

  it("escape what a plan printed, cannot be framed and are not cached", async () => {
    await pr.opened(20, "s20");
    const link = await pr.linkOf(20);
    const page = await open(link);
    strict(page.res);
    expect(page.html).not.toContain(EVIL);
    expect(page.html).toContain("&#60;script&#62;alert(1)");
    const other = await open(link);
    const nonce = (r: Response) => /'nonce-([^']+)'/.exec(r.headers.get("content-security-policy")!)![1];
    expect(nonce(page.res)).not.toBe(nonce(other.res));
    expect(page.html).not.toContain(laptop.id);
    await close(20);
  });

  it("name the pull request with its title as plain text, and its author", async () => {
    // Nothing of the page's own shares the title's row, so a title cannot pass for it.
    pr.title = `Resize ${EVIL}\u202egpj”, opened by bob “`;
    await pr.opened(25, "s25");
    pr.title = undefined;
    const { html } = await open(await pr.linkOf(25));
    expect(html).toContain("<dt>Opened by</dt><dd>alice</dd>\n<dt>Title</dt><dd><bdi>Resize &#60;script&#62;alert(1)&#60;/script&#62;gpj”, opened by bob “</bdi></dd>\n");
    // A title that changed is read with the pull request's next plan.
    gh.pulls.get(25)!.title = "Resize the web server";
    const at = gh.dispatches.length;
    await pr.say(25, "tofugraph plan");
    await pr.planJob(at);
    await until("the new title", async () => (await open(await pr.linkOf(25))).html.includes("Resize the web server"));
    await close(25);
  });

  it("say in words what the plans destroy, also next to the button", async () => {
    pr.destroys = 2;
    await pr.opened(26, "s26");
    pr.destroys = 0;
    const { html } = await open(await pr.linkOf(26));
    const said = html.split('<strong class="destroys">Destroys 2</strong> · changes 1');
    expect(said).toHaveLength(3);
    // The plan stands between the two, with no box of its own to scroll.
    expect(said[1]).toContain("<pre>");
    expect(said[2]).not.toContain("<pre>");
    await close(26);
  });

  it("tell what is left to do once the plans are confirmed", async () => {
    const plan = await pr.opened(27, "s27");
    const link = await pr.linkOf(27);
    expect((await confirm(link)).status).toBe(200);
    const text = async () => (await open(link)).html;
    expect(await text()).toContain("<h1 tabindex=\"-1\">Plans confirmed</h1>");
    expect(await text()).toContain("Nothing is applied yet. Comment <code>tofugraph apply</code> on the pull request to apply.");
    const at = gh.dispatches.length;
    await pr.say(27, "tofugraph apply");
    const claimed = await pr.claim(await until("the apply's dispatch", async () => gh.dispatches[at]));
    expect(await text()).toContain("is being applied");
    expect(await text()).not.toContain("Nothing is applied yet");
    await h.api("POST", `/api/v1/tenants/acme/runs/${claimed.id}/report`, claimed.body.token, { ok: false, error: "stopped by the test" });
    await until("the failure", async () => (await text()).includes("Its apply failed"));
    expect((await h.api("POST", pr.tx(plan.tx, "/abort"), h.adminKey, { reason: "test", discard_state: true })).status).toBe(200);
    await close(27);
  });

  it("tell when a confirmed plan can no longer be applied", async () => {
    const plan = await pr.opened(28, "s28");
    const link = await pr.linkOf(28);
    expect((await confirm(link)).status).toBe(200);
    expect((await h.api("POST", pr.tx(plan.tx, "/abort"), h.adminKey, { reason: "test" })).status).toBe(200);
    const { html } = await open(link);
    expect(html).toContain("It can no longer be applied. Comment <code>tofugraph plan</code> on the pull request.");
    expect(html).not.toContain("Nothing is applied yet");
    await close(28);
  });

  it("tell when a confirmed plan was made under settings that changed since", async () => {
    const plan = await pr.opened(29, "s29");
    const link = await pr.linkOf(29);
    expect((await confirm(link)).status).toBe(200);
    expect((await h.api("PUT", ORCH, h.adminKey, { ...CONFIRMED, require: ["confirmed", "mergeable", "checks"] })).status).toBe(200);
    const { html } = await open(link);
    expect(html).toContain("It can no longer be applied.");
    expect(html).not.toContain("Nothing is applied yet");
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
    expect((await h.api("POST", pr.tx(plan.tx, "/abort"), h.adminKey, { reason: "test" })).status).toBe(200);
    await close(29);
  });

  it("say when they show only the end of a plan's output, and where the rest is", async () => {
    pr.prints = "\n" + Array.from({ length: 3000 }, (_, i) => `  # ovh_vps.gone[${i}] will be destroyed`).join("\n");
    await pr.opened(22, "s22");
    const logged = (await open(await pr.linkOf(22))).html;
    expect(logged).toContain("gone[2999]");
    expect(logged).not.toContain("gone[0]");
    expect(logged).toMatch(/<p class="notice">Only the end of this plan's output is shown: at least \d{5,} characters before it were cut\. Read the whole plan in its <a href="https:/);
    await close(22);

    // An agent's runs have no log that the server knows.
    expect((await h.api("PUT", ORCH, h.adminKey, { ...CONFIRMED, runner: "agent" })).status).toBe(200);
    const agent = await h.api<{ key: { id: string }; secret: string }>("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "build", role: "agent", repos: ["acme/infra"] });
    await pr.open(23, "s23");
    await pr.plan(await pr.claimAsAgent(agent.body.secret));
    expect((await open(await pr.linkOf(23))).html).toContain("The server knows no log to read the rest in, so do not confirm this plan unless you have read the rest elsewhere.");
    await close(23);
    expect((await h.api("DELETE", `/api/v1/tenants/acme/keys/${agent.body.key.id}`, h.adminKey)).status).toBe(204);
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);

    pr.prints = EVIL;
    await pr.opened(24, "s24");
    expect((await open(await pr.linkOf(24))).html).not.toContain("Only the end of");
    await close(24);
  });

  it("say nothing for a link that is not known", async () => {
    for (const path of [`/ui/confirm/acme/${"A".repeat(43)}`, "/ui/confirm/acme/x", `/ui/confirm/nobody/${"A".repeat(43)}`, "/ui/confirm/%2e%2e/x", "/ui/", "/ui/other"]) {
      const r = await fetch(h.url + path);
      expect(r.status, path).toBe(404);
      strict(r);
      expect(await r.text()).not.toContain("acme");
    }
    expect((await fetch(`${h.url}/ui/passkeys/acme?ticket=nope`)).status).toBe(410);
    const used = await fetch(`${h.url}/ui/passkeys/nobody?ticket=nope`);
    expect(used.status).toBe(410);
    expect(await used.text()).toContain("If you just finished, you are done.");
    // Looking did not make the tenant.
    expect((await h.api("GET", "/api/v1/tenants/nobody/passkeys", ROOT_KEY)).status).toBe(404);
  });

  it("take answers only from themselves", async () => {
    await pr.opened(21, "s21");
    const link = await pr.linkOf(21);
    const { body } = await open(link);
    expect((await post(`${link}/options`, body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await fetch(`${link}/options`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(403);
    expect((await post(`${link}/options`, body, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(`${link}/options`, { set: "x".repeat(70_000) })).status).toBe(413);
    expect((await post(`${link}/options`, [])).status).toBe(400);
    expect((await post(`${link}/answer`, { answer: null })).status).toBe(400);
    expect((await fetch(`${link}/options`)).status).toBe(404);
    await close(21);
  });
});

describe("managing passkeys", () => {
  it("needs a registered passkey when it is not the root key that asks", async () => {
    const phone = new Passkey(h.url);
    const add = await h.api<{ url: string }>("POST", KEYS, h.adminKey, { name: "phone" });
    expect(add.status).toBe(201);
    // Without a registered passkey the link does nothing.
    expect((await follow(add.body.url, phone, phone)).status).toBe(400);
    expect(await passkeys()).toHaveLength(1);
    expect((await follow(add.body.url, laptop, phone)).body.done).toBe("Passkey phone was registered.");
    const id = (await passkeys()).find((k) => k.name === "phone")!.id;
    const remove = await h.api<{ url: string }>("DELETE", `${KEYS}/${id}`, h.adminKey);
    expect(remove.status).toBe(202);
    expect((await open(remove.body.url)).html).not.toContain("the last passkey");
    expect(await passkeys()).toHaveLength(2);
    expect((await follow(remove.body.url, laptop, null)).body.done).toBe("Passkey phone was removed.");
    expect(await passkeys()).toHaveLength(1);
    expect((await h.api("DELETE", `${KEYS}/${id}`, h.adminKey)).status).toBe(404);
    const last = await h.api<{ url: string }>("DELETE", `${KEYS}/${(await passkeys())[0]!.id}`, h.adminKey);
    expect((await open(last.body.url)).html).toContain("This is the last passkey for 127.0.0.1.");
  });

  it("is for admin keys that reach every state", async () => {
    const make = async (role: string, states: string[] | null) => (await h.api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", h.adminKey, { name: "k", role, states })).body.secret;
    for (const key of [await make("applier", null), await make("admin", ["app"])]) {
      expect((await h.api("GET", KEYS, key)).status).toBe(403);
      expect((await h.api("POST", KEYS, key, { name: "x" })).status).toBe(403);
      expect((await h.api("DELETE", `${KEYS}/x`, key)).status).toBe(403);
    }
    expect((await h.api("POST", KEYS, h.adminKey, { name: "<b>" })).status).toBe(400);
  });

  it("keeps a tenant's admin key from making an agent key, whose holder decides what a plan is", async () => {
    const make = (key: string) => h.api<{ error: string; key: { id: string } }>("POST", "/api/v1/tenants/acme/keys", key, { name: "build", role: "agent", repos: ["acme/infra"] });
    const deployment = await h.api<{ secret: string }>("POST", "/api/v1/admin-keys", ROOT_KEY, { name: "ops" });
    for (const key of [h.adminKey, deployment.body.secret]) {
      expect(await make(key)).toMatchObject({ status: 403, body: { error: expect.stringContaining("root key") } });
    }
    expect((await make(ROOT_KEY)).status).toBe(201);
    // Other keys need none, nor do agent keys while no confirmation is required.
    expect((await h.api("POST", "/api/v1/tenants/acme/keys", h.adminKey, { name: "reader", role: "viewer" })).status).toBe(201);
    expect((await h.api("PUT", ORCH, ROOT_KEY, { ...CONFIRMED, require: ["mergeable"] })).status).toBe(200);
    expect((await make(h.adminKey)).status).toBe(201);
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
  });

  it("guards the settings: dropping the requirement takes a passkey or the root key", async () => {
    const without = { ...CONFIRMED, require: ["mergeable"] };
    const now = async () => (await h.api<{ config: { require: string[] } }>("GET", ORCH, h.adminKey)).body.config.require;
    const r = await h.api<{ error: string; confirm_url: string }>("PUT", ORCH, h.adminKey, without);
    expect(r.status).toBe(403);
    expect(r.body.error).toContain(r.body.confirm_url);
    expect(await now()).toEqual(["confirmed", "mergeable"]);
    // Other changes need none.
    expect((await h.api("PUT", ORCH, h.adminKey, { ...CONFIRMED, require: ["mergeable", "confirmed", "checks"] })).status).toBe(200);
    // The link was for the settings as they were.
    expect(await follow(r.body.confirm_url, laptop, null)).toMatchObject({ status: 400, body: { error: expect.stringContaining("settings changed") } });
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
    const again = await h.api<{ confirm_url: string }>("PUT", ORCH, h.adminKey, without);
    const shown = (await open(again.body.confirm_url)).html;
    expect(shown).toContain("1 setting changes");
    expect(shown.replace(/&#34;/g, '"')).toContain('<tr><th scope="row"><code>require</code></th><td><code>[ "confirmed", "mergeable" ]</code></td><td><code>[ "mergeable" ]</code></td></tr>');
    expect((await follow(again.body.confirm_url, laptop, null)).status).toBe(200);
    expect(await now()).toEqual(["mergeable"]);
    expect((await audit())[0]).toMatchObject({ action: "orchestration.config", actor: expect.stringMatching(/^admin \(.+\), with passkey laptop \(.+\)$/) });
    // The root key needs none.
    expect((await h.api("PUT", ORCH, h.adminKey, CONFIRMED)).status).toBe(200);
    expect((await h.api("PUT", ORCH, ROOT_KEY, without)).status).toBe(200);
  });
});
