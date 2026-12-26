// The tenant's rules for who must confirm plans: how many people, from which teams, and whether the pull request's
// author counts. The test plays the browsers and the GitHub Actions jobs.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Passkey } from "./authenticator";
import { Harness, until } from "./harness";
import { confirmWith, follow, open, post, signInFor } from "./pages";
import { Planned, YML } from "./planned";
import { ROOT_KEY } from "./server";

const h = new Harness();
const gh = h.gh;
const pr = new Planned(h);
const ORCH = "/api/v1/tenants/acme/orchestration";
const KEYS = "/api/v1/tenants/acme/passkeys";
const BASE = { repos: ["acme/infra"], require: ["confirmed"] };
const TWO = { states: ["app"], people: 2, from: ["acme/platform"], author: false };
const NOT_AUTHOR = "Whoever opened this pull request or pushed to its branch does not count.";

const keys: Record<string, Passkey> = {};
/** Belongs to no account. */
let spare: Passkey;
let pulls = 0;
let txs: Record<string, string> = {};

const setRules = async (key: string, ...confirmations: object[]) => h.api<{ error: string; confirm_url: string; config: { confirmations?: object[] } }>("PUT", ORCH, key, { ...BASE, confirmations });
const audit = async () => (await h.api<{ events: { action: string; actor: string; target: string; detail: string }[] }>("GET", "/api/v1/tenants/acme/audit", h.adminKey)).body.events;

/** Registers a passkey for a GitHub account. */
async function join_(login: string) {
  gh.permissions.set(login, "write");
  const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { github: login })).body;
  const { signed } = await signInFor(gh, url, login);
  keys[login] = new Passkey(h.url);
  expect(await follow(url, null, keys[login]!, signed)).toMatchObject({ status: 200 });
}

/** Opens the next pull request, by alice, with its plans, once the one before is out of its way. */
async function planned(): Promise<{ n: number; link: string }> {
  for (const [state, tx] of Object.entries(txs)) expect((await h.api("POST", pr.tx(tx, "/abort", state), h.adminKey, { reason: "test", discard_state: true })).status).toBeLessThan(500);
  if (pulls) {
    gh.pulls.get(pulls)!.state = "closed";
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", pulls));
  }
  const n = ++pulls;
  const seen = gh.dispatches.length;
  const projects = pr.yml.split("- name:").length - 1;
  await pr.open(n, `s${n}`);
  txs = {};
  for (let i = 0; i < projects; i++) {
    const c = await pr.claim(await until("the plan's dispatch", async () => gh.dispatches[seen + i]));
    txs[c.body.run.state.state] = (await pr.plan(c)).tx;
  }
  return { n, link: await pr.linkOf(n) };
}

const confirm = (link: string, who: string) => confirmWith(link, keys[who]!);

async function applied(n: number) {
  const seen = gh.dispatches.length;
  await pr.say(n, "tofugraph apply");
  return pr.claim(await until("the apply's dispatch", async () => gh.dispatches[seen]));
}

beforeAll(async () => {
  await h.start({}, mkdtempSync(join(tmpdir(), "tofugraph-rules-")));
  await h.installApp();
  gh.onDispatch = () => undefined; // the test plays the jobs
  gh.configs.set("main", YML);
  expect((await h.api("PUT", ORCH, h.adminKey, BASE)).status).toBe(200);
  const { url } = (await h.api<{ url: string }>("POST", KEYS, ROOT_KEY, { name: "spare" })).body;
  spare = new Passkey(h.url);
  expect((await follow(url, null, spare)).status).toBe(200);
});

afterAll(() => h.stop());

describe("setting rules", () => {
  it("is refused when fewer people than a rule asks for have a passkey", async () => {
    expect(await setRules(ROOT_KEY, { states: ["app"] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("asks for 1 person, and no GitHub accounts have a passkey") } });
    await join_("alice");
    expect(await setRules(ROOT_KEY, TWO)).toMatchObject({ status: 400, body: { error: expect.stringContaining("asks for 2 people, and 1 GitHub account has a passkey") } });
    for (const who of ["bob", "carol", "dave"]) await join_(who);
    gh.teams.set("acme/platform", new Set(["alice", "bob", "carol"]));
  });

  it("needs a passkey or the root key, and so does every change of them", async () => {
    const asked = await setRules(h.adminKey, TWO);
    expect(asked).toMatchObject({ status: 403, body: { error: expect.stringContaining("change who must confirm plans") } });
    expect((await h.api<{ config: object }>("GET", ORCH, h.adminKey)).body.config).not.toHaveProperty("confirmations");
    const page = await open(asked.body.confirm_url);
    expect(page.html).toContain("<h1 tabindex=\"-1\">Change who must confirm</h1>");
    expect(page.html).toContain("acme/platform");
    expect(await follow(asked.body.confirm_url, spare, null)).toMatchObject({ status: 200, body: { done: "The settings were changed." } });
    expect((await h.api("GET", ORCH, h.adminKey)).body).toMatchObject({ config: { confirmations: [TWO] } });

    // The same rules, with another setting changed.
    expect((await h.api("PUT", ORCH, h.adminKey, { ...BASE, apply_teams: ["acme/ops"], confirmations: [TWO] })).status).toBe(200);
    expect((await setRules(h.adminKey, TWO)).status).toBe(200);
    expect((await setRules(h.adminKey, { ...TWO, people: 3 })).status).toBe(403);
    expect((await setRules(h.adminKey)).status).toBe(403);
    expect((await h.api("PUT", ORCH, h.adminKey, { repos: ["acme/infra"], require: [] })).body).toMatchObject({ error: expect.stringContaining("no longer require passkey confirmations") });
    expect((await setRules(ROOT_KEY, TWO)).status).toBe(200);
  });
});

describe("a plan under a rule", () => {
  it("applies once enough of the right people confirmed it, and a plan under none after anyone did", async () => {
    pr.yml = `${YML}  - name: web\n    dir: infra/app\n    state: web\n`;
    const { n, link } = await planned();
    await pr.commented(n, `app: 0 of 2 confirmed. 2 people from acme/platform must confirm. ${NOT_AUTHOR}`);
    expect(gh.comment(n)).toContain("Not confirmed: app, web.");
    expect((await open(link)).html).toContain(`<p>0 of 2 confirmed. 2 people from acme/platform must confirm. ${NOT_AUTHOR}</p>`);

    // One passkey for both plans counts for the one without a rule.
    expect(await confirmWith(link, spare)).toMatchObject({
      status: 200,
      body: { title: "Some plans confirmed", done: `Confirmed web at s${n}. Your confirmation does not count for app: this passkey belongs to no GitHub account; link it to yours with \`tofugraph passkeys link\`.` },
    });
    await pr.commented(n, "web: confirmed with passkey ` spare `");
    expect(gh.comment(n)).toContain("Not confirmed: app.");

    expect(await confirm(link, "dave")).toMatchObject({ status: 403, body: { error: "this confirmation does not count for app: @dave is not in acme/platform" } });
    expect(await confirm(link, "alice")).toMatchObject({ status: 403, body: { error: "this confirmation does not count for app: @alice opened this pull request or pushed to its branch" } });
    expect(await confirm(link, "bob")).toMatchObject({ status: 200, body: { done: `Confirmed app at s${n}. app: 1 of 2 confirmed, by @bob. One more person from acme/platform must confirm. ${NOT_AUTHOR}` } });
    await pr.commented(n, "app: 1 of 2 confirmed, by @bob. One more person from acme/platform must confirm.");
    expect((await open(link)).html).toContain("1 of 2 confirmed, by @bob. One more person");
    expect(gh.comment(n)).not.toContain("app: confirmed");
    expect(await confirm(link, "bob")).toMatchObject({ status: 403, body: { error: "this confirmation does not count for app: @bob confirmed it already, and someone else must" } });

    await pr.say(n, "tofugraph apply -p app");
    await pr.commented(n, "refused: These plans are not confirmed with a passkey: app. Confirm them on the page linked in this comment. app: 1 of 2 confirmed, by @bob.");
    expect(await confirm(link, "carol")).toMatchObject({ status: 200, body: { done: `Confirmed app at s${n}. Comment tofugraph apply on the pull request to apply them.` } });
    await pr.commented(n, "app: confirmed by @bob with passkey ` bob ` on ");
    expect(gh.comment(n)).toMatch(/app: confirmed by @bob with passkey ` bob ` on [^,]+, and by @carol with passkey ` carol ` on /);
    expect(gh.comment(n)).not.toContain("refused");
    expect((await open(link)).html).toMatch(/<strong>app<\/strong> was confirmed by @bob with passkey bob on [^,]+, and by @carol/);
    expect((await applied(n)).status).toBe(201);
    pr.yml = YML;
  });

  it("does not count a confirmation of someone who left the team since", async () => {
    const { n, link } = await planned();
    expect((await confirm(link, "bob")).status).toBe(200);
    expect((await confirm(link, "carol")).status).toBe(200);
    gh.teams.get("acme/platform")!.delete("bob");
    await pr.say(n, "tofugraph apply");
    await pr.commented(n, "`@bob`, whose passkey confirmed them, is no longer in acme/platform.");
    await pr.commented(n, "app: 1 of 2 confirmed, by @carol.");
    expect((await audit()).find((e) => e.action === "pull.unconfirm")).toMatchObject({ actor: "tofugraph", detail: expect.stringContaining("github:bob is no longer in acme/platform") });
    gh.teams.get("acme/platform")!.add("dave");
    expect((await confirm(link, "dave")).status).toBe(200);

    // Checked again when the job claims the apply.
    const seen = gh.dispatches.length;
    await pr.say(n, "tofugraph apply");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    gh.teams.get("acme/platform")!.delete("dave");
    expect(await pr.claim(d)).toMatchObject({ status: 403, body: { error: expect.stringContaining("no longer in acme/platform") } });
    await pr.commented(n, "app: 1 of 2 confirmed, by @carol.");
    expect(gh.comment(n)).not.toContain("app: confirmed");
    gh.teams.get("acme/platform")!.add("bob").add("dave");
  });

  it("keeps a confirmation of someone who left a team that another plan's rule names", async () => {
    gh.teams.set("acme/web", new Set(["carol"]));
    expect((await setRules(ROOT_KEY, { states: ["app"], from: ["acme/platform"] }, { states: ["web"], from: ["acme/web"] })).status).toBe(200);
    pr.yml = `${YML}  - name: web\n    dir: infra/app\n    state: web\n`;
    const { n, link } = await planned();
    expect((await confirm(link, "carol")).status).toBe(200);
    gh.teams.get("acme/web")!.clear();
    await pr.say(n, "tofugraph apply");
    await pr.commented(n, "These plans are not confirmed with a passkey: web.");
    expect(gh.comment(n)).toContain("app: confirmed by @carol");
    pr.yml = YML;
    expect((await setRules(ROOT_KEY, TWO)).status).toBe(200);
  });

  it("that waited for someone is not applied by a merge, nor shown as confirmed", async () => {
    expect((await h.api("PUT", ORCH, ROOT_KEY, { ...BASE, apply: "on_merge", confirmations: [TWO] })).status).toBe(200);
    const { n, link } = await planned();
    expect((await confirm(link, "bob")).status).toBe(200);
    Object.assign(gh.pulls.get(n)!, { state: "closed", merged: true, mergedBy: "dave", mergeCommit: "m" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
    await pr.commented(n, "Plans can be confirmed only before the merge. app: 1 of 2 confirmed, by @bob.");
    expect(gh.comment(n)).not.toContain("app: confirmed");
    expect((await open(link)).html).not.toContain("was confirmed");
    expect((await setRules(ROOT_KEY, TWO)).status).toBe(200);
  });

  it("cannot be confirmed while GitHub does not answer", async () => {
    const { link } = await planned();
    gh.outage = true;
    expect(await confirm(link, "bob")).toMatchObject({ status: 502, body: { error: "GitHub did not say whether @bob may confirm plans of acme/infra" } });
    gh.outage = false;
    expect((await confirm(link, "bob")).status).toBe(200);
  });

  it("must be planned and confirmed again after the rules change", async () => {
    const { n, link } = await planned();
    expect((await confirm(link, "bob")).status).toBe(200);
    expect((await setRules(ROOT_KEY, { ...TWO, people: 1 })).status).toBe(200);
    await pr.say(n, "tofugraph apply");
    await pr.commented(n, "refused");
    expect((await open(link)).body).toBeNull();
    expect((await setRules(ROOT_KEY, TWO)).status).toBe(200);
  });
});

describe("whoever pushed to the branch", () => {
  const at = (n: number) => `s${n}`;
  const refused = (who: string) => ({ status: 403, body: { error: `this confirmation does not count for app: @${who} opened this pull request or pushed to its branch` } });
  const unsure = { status: 403, body: { error: expect.stringContaining("GitHub does not say who pushed all of") } };

  it("does not count, however long ago they did and whoever deleted the branch in between", async () => {
    const { n, link } = await planned();
    gh.activityPage = 1;
    gh.activity.set(`pr${n}`, [
      // Another branch of that name, before.
      { type: "branch_creation", after: "x0", actor: "dave" },
      { type: "branch_deletion", before: "x0", after: "0", actor: "dave" },
      { type: "branch_creation", after: "x1", actor: "alice" },
      { type: "push", before: "x1", after: "x2", actor: "bob" },
      { type: "branch_deletion", before: "x2", after: "0", actor: "carol" },
      { type: "branch_creation", after: "x2", actor: "alice" },
      { type: "force_push", before: "x2", after: at(n), actor: "alice" },
      // After the head that is confirmed.
      { type: "push", before: at(n), after: "x9", actor: "carol" },
    ]);
    expect(await confirm(link, "bob")).toMatchObject(refused("bob"));
    expect((await confirm(link, "carol")).status).toBe(200);
    expect((await confirm(link, "dave")).status).toBe(200);
    gh.activityPage = 100;
    expect((await applied(n)).status).toBe(201);
  });

  it("is not guessed when GitHub's list does not say", async () => {
    const { n, link } = await planned();
    const made = { type: "branch_creation", after: "x1", actor: "alice" };
    for (const list of [
      [],
      // The latest push is not listed yet.
      [made],
      // The list does not go back to where the branch was made.
      [{ type: "push", before: "x1", after: at(n), actor: "alice" }],
      [made, { type: "push", before: "x1", after: at(n), actor: null }],
      // One in between is not listed, before a push or before the branch was made again.
      [made, { type: "push", before: "x1", after: "x2", actor: "alice" }, { type: "push", before: "x3", after: at(n), actor: "alice" }],
      [made, { type: "branch_deletion", before: "x2", after: "0", actor: "alice" }, { type: "branch_creation", after: "x2", actor: "alice" }, { type: "push", before: "x2", after: at(n), actor: "alice" }],
      [made, { type: "branch_deletion", before: at(n), after: "0", actor: "alice" }, { type: "branch_creation", after: at(n), actor: "alice" }],
      [made, { type: "branch_deletion", before: "x1", after: "0", actor: "alice" }, { type: "push", before: "x1", after: at(n), actor: "alice" }],
    ]) {
      gh.activity.set(`pr${n}`, list);
      expect(await confirm(link, "bob")).toMatchObject(unsure);
    }
    // Ten pages are read: the branch was made at the end of the tenth, but what came before it is on the next.
    const pushes = Array.from({ length: 9 }, (_, i) => ({ type: "push", before: `y${i}`, after: i === 8 ? at(n) : `y${i + 1}`, actor: "alice" }));
    gh.activityPage = 1;
    gh.activity.set(`pr${n}`, [{ type: "branch_deletion", before: "y0", after: "0", actor: "alice" }, { type: "branch_creation", after: "y0", actor: "alice" }, ...pushes]);
    expect(await confirm(link, "bob")).toMatchObject(unsure);
    gh.activityPage = 100;
    gh.activity.set(`pr${n}`, [{ type: "branch_creation", after: at(n), actor: "alice" }]);
    gh.pulls.get(n)!.author = null;
    expect(await confirm(link, "bob")).toMatchObject(unsure);
    gh.pulls.get(n)!.author = "alice";
    // Those known to have pushed are told that.
    gh.activity.set(`pr${n}`, [{ type: "push", before: "x1", after: at(n), actor: "alice" }]);
    expect(await confirm(link, "alice")).toMatchObject(refused("alice"));
    gh.activity.set(`pr${n}`, [made, { type: "push", before: "x1", after: at(n), actor: "alice" }]);
    expect((await confirm(link, "bob")).status).toBe(200);
  });

  it("does not count when another confirmation ends while theirs is checked", async () => {
    expect((await setRules(ROOT_KEY, { ...TWO, people: 1 })).status).toBe(200);
    pr.yml = `${YML}  - name: web\n    dir: infra/app\n    state: web\n`;
    const { link } = await planned();
    pr.yml = YML;
    const asked = await post(`${link}/options`, (await open(link)).body);
    expect((await confirm(link, "bob")).status).toBe(200);
    // Nothing waits when alice's answer comes, and both plans do again once GitHub was asked about her.
    const bob = (await h.api<{ passkeys: { id: string; github: string }[] }>("GET", KEYS, ROOT_KEY)).body.passkeys.find((k) => k.github === "bob")!.id;
    let removed = false;
    const remove = async () => {
      if (removed) return;
      removed = true;
      expect((await h.api("DELETE", `${KEYS}/${bob}`, ROOT_KEY)).status).toBe(204);
    };
    gh.onRequest = (_, path) => (path.endsWith("/collaborators") ? remove() : undefined);
    expect(await post(`${link}/answer`, { answer: keys.alice!.get(asked.body.options) })).toMatchObject({ status: 409 });
    gh.onRequest = () => undefined;
    await remove();
    expect(await confirm(link, "alice")).toMatchObject({ status: 200, body: { done: expect.stringContaining("does not count for app: @alice opened this pull request") } });
    await join_("bob");
  });

  it("counts for a rule of the same state that lets them, and not for one that does not", async () => {
    expect((await setRules(ROOT_KEY, { states: ["app"], from: ["alice"] }, { states: ["app"], author: false })).status).toBe(200);
    const { n, link } = await planned();
    expect((await confirm(link, "alice")).status).toBe(200);
    await pr.commented(n, `app: 0 of 1 confirmed. One person must confirm. ${NOT_AUTHOR}`);
    await pr.say(n, "tofugraph apply");
    await pr.commented(n, "refused");
    expect((await confirm(link, "carol")).status).toBe(200);
    expect((await applied(n)).status).toBe(201);
  });

  it("counts by the name that the account has now", async () => {
    expect((await setRules(ROOT_KEY, { states: ["app"], from: ["acme/platform"] })).status).toBe(200);
    const { n, link } = await planned();
    gh.rename("bob", "bobby");
    const team = gh.teams.get("acme/platform")!;
    team.delete("bob");
    team.add("bobby");
    expect((await confirm(link, "bob")).status).toBe(200);
    await pr.commented(n, "app: confirmed by @bobby");
    gh.rename("bobby", "bob");
    team.delete("bobby");
    team.add("bob");
  });

  it("counts where the rule lets the author confirm, without asking GitHub who that is", async () => {
    expect((await setRules(ROOT_KEY, { states: ["app"], from: ["alice"] })).status).toBe(200);
    const { n, link } = await planned();
    await pr.commented(n, "app: 0 of 1 confirmed. alice must confirm.");
    expect(await confirm(link, "bob")).toMatchObject({ status: 403, body: { error: expect.stringContaining("@bob is not alice") } });
    const asked = gh.requests.length;
    expect((await confirm(link, "alice")).status).toBe(200);
    expect(gh.requests.slice(asked).some((r) => r.includes("/activity"))).toBe(false);
    // The name is checked again, and is the one that the account has now.
    gh.rename("alice", "alicia");
    const seen = gh.dispatches.length;
    await gh.webhook(h.url, "issue_comment", gh.commentEvent(n, "alicia", "tofugraph apply"));
    await pr.commented(n, "`@alicia`, whose passkey confirmed them, is no longer named alice.");
    expect(gh.dispatches).toHaveLength(seen);
    gh.rename("alicia", "alice");
  });
});

describe("without any passkey", () => {
  it("the rules are changed with the root key alone", async () => {
    const all = (await h.api<{ passkeys: { id: string }[] }>("GET", KEYS, ROOT_KEY)).body.passkeys;
    for (const k of all) expect((await h.api("DELETE", `${KEYS}/${k.id}`, ROOT_KEY)).status).toBe(204);
    expect(await setRules(h.adminKey)).toMatchObject({ status: 403, body: { error: "changing who must confirm needs the root key, because no passkey is registered for this tenant" } });
    expect((await setRules(ROOT_KEY)).status).toBe(200);
  });
});
