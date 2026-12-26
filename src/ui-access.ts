// The page that lists who has access to a tenant, on which an administrator invites and removes people. Its address
// is easy to guess, so it says nothing of the tenant until a registered passkey was used, not even whether it exists.
// There is no session: the list is gone when the page is reloaded, and each change takes the passkey again.

import type { AccessAnswer, AccessPasskey, AccessPerson, AccessView } from "./do/access";
import type { KeyInfo } from "./do/tenant";
import type { Env } from "./env";
import { githubUrls } from "./lib/github";
import { HttpError, json } from "./lib/http";
import { validTenant } from "./lib/names";
import type { ConfirmationRule } from "./lib/orch/config";
import { beside, esc, page, pageBody, passkeyLink, plain, when } from "./ui";

const TITLE = "Who has access";

/** The page that lists who has access to a tenant. */
export const accessLink = (origin: string, tenant: string) => `${origin}/ui/access/${encodeURIComponent(tenant)}`;

const STYLE = `
.rows{margin:.75rem 0}.rows ul{list-style:none;margin:0;padding:0}.rows li+li{margin-top:.5rem}.small{font-weight:400}
ul{max-width:70ch;padding-left:1.2rem}.notice ul{margin:.25rem 0}#did{margin:1rem 0}#did:focus{outline:none}#did p{margin:.25rem 0}#link{overflow-wrap:anywhere}
.badge{display:inline-block;padding:0 .45rem;border:1px solid var(--rule);border-radius:1rem;background:var(--wash);color:var(--soft);font-size:.8rem}
.quiet{padding:.3rem .7rem;border:1px solid var(--rule);background:transparent;color:var(--link);font-size:.9rem}.quiet:hover{background:var(--wash)}
.danger{background:var(--red)}.danger:hover{background:var(--red);text-decoration:underline}.acts{display:flex;flex-wrap:wrap;gap:.5rem;margin:.4rem 0 0}
dialog{box-sizing:border-box;width:min(36rem,calc(100% - 2rem));padding:1.25rem;border:1px solid var(--rule);border-radius:.6rem;background:var(--paper);color:var(--ink)}dialog::backdrop{background:#0008}
dialog h2{margin-top:0}dialog .acts{margin-top:1.25rem}dialog .quiet{padding:.7rem 1.3rem;font-size:1rem}
label{display:block;margin:.9rem 0 .25rem;font-weight:600}input{box-sizing:border-box;width:100%;font:inherit;padding:.55rem .7rem;border:1px solid var(--soft);border-radius:.4rem;background:var(--paper);color:var(--ink)}
input:focus-visible{outline:3px solid var(--focus);outline-offset:1px}
.says:empty{display:none}.says{font-weight:600}.says[data-state=waiting]{color:var(--soft)}.says[data-state=failed]{color:var(--red)}
@media (max-width:40rem){.rows thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}.rows,.rows tbody,.rows tr,.rows :is(td,th[scope=row]){display:block}.rows tr{padding:.6rem 0;border-bottom:1px solid var(--rule)}
.rows :is(td,th[scope=row]){padding:.2rem 0;border:0}.rows td::before{content:attr(data-label);display:block;color:var(--soft);font-size:.85rem}}`;

/**
 * Uses the passkey for what a button does, and shows the list that the server answers with, which is HTML it made.
 * Closing a dialog gives up the wait for the passkey, but not a request that the passkey already signed.
 */
const SCRIPT = `
let running = null, sent = false;
const say = (says, state, s) => { says.dataset.state = state; says.textContent = s; };
async function act(action, button, says) {
  if (running) return;
  running = new AbortController();
  button.setAttribute("aria-disabled", "true");
  say(says, "waiting", "Waiting for the passkey…");
  try {
    const answer = await ask(await send("options", { action }), running.signal);
    sent = true;
    say(says, "waiting", "Asking GitHub who can write to the repositories…");
    const r = await send("answer", { action, answer });
    for (const d of document.querySelectorAll("dialog[open]")) d.close();
    $("#ask")?.remove();
    $("#list").innerHTML = r.html;
    ($("#did") ?? $("h1")).focus();
  } catch (e) {
    if (e.name === "AbortError") say(says, "", "");
    else say(says, "failed", e.name === "NotAllowedError" ? "No passkey was used. Try again, or open this page on a device that has one." : e.message);
  } finally {
    running = null;
    sent = false;
    button.removeAttribute("aria-disabled");
  }
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.closest("dialog");
  if (b.dataset.opens) {
    const o = document.getElementById(b.dataset.opens);
    o.showModal();
    // Not on the button that takes something away.
    if (o.querySelector(".danger")) o.querySelector("[data-closes]").focus();
  }
  else if (b.dataset.closes !== undefined) sent || d.close();
  else if (b.dataset.act) act(JSON.parse(b.dataset.act), b, (d ?? $("#ask")).querySelector(".says"));
  else if (b.dataset.copies) {
    const from = document.getElementById(b.dataset.copies);
    getSelection().selectAllChildren(from);
    await navigator.clipboard.writeText(from.textContent).then(() => { b.textContent = "Copied"; }, () => { b.textContent = "Selected; copy it"; });
  }
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  act({ type: "invite", github: f.get("github").trim(), name: f.get("name").trim() }, e.submitter, e.target.querySelector(".says"));
});
// These events do not bubble.
document.addEventListener("cancel", (e) => { if (sent) e.preventDefault(); }, true);
document.addEventListener("close", (e) => {
  if (!sent) running?.abort();
  if (!running) say(e.target.querySelector(".says"), "", "");
}, true);`;

export async function handleAccess(req: Request, url: URL, env: Env): Promise<Response> {
  const m = /^\/ui\/access\/([A-Za-z0-9._-]+)(?:\/(options|answer))?$/.exec(url.pathname);
  const tenant = m?.[1];
  const step = m?.[2];
  if (!tenant || !validTenant(tenant) || req.method !== (step ? "POST" : "GET")) return page("Page not found", "<p>The address of this page ends in the name of a tenant.</p>", { status: 404 });
  if (!step) {
    const body = `<dl><dt>Tenant</dt><dd>${esc(tenant)}</dd></dl>
<div id="ask"><p>This page lists the people, invitations and API keys that can reach a tenant. It opens with a passkey that is registered for it.</p>
<p><button type="button" data-act="${esc(JSON.stringify({ type: "open" }))}">Open with a passkey</button></p>
<p class="says" role="status"></p></div>
<div id="list"></div>`;
    return page(TITLE, body, { own: { post: accessLink(url.origin, tenant), recover: "Try again, or reload the page.", script: SCRIPT, style: STYLE } });
  }
  const body = await pageBody(req, url);
  const t = env.TENANT.getByName(tenant);
  const headers = { "cache-control": "no-store" };
  if (step === "options") {
    const r = await t.accessOptions(body.action, url.origin);
    if ("error" in r) throw new HttpError(r.status, r.error);
    return json(r, 200, headers);
  }
  const r = (await t.accessAnswer(body.action, body.answer, url.origin)) as AccessAnswer | { status: number; error: string };
  if ("error" in r) throw new HttpError(r.status, r.error);
  return json({ html: answerHtml(r, tenant, githubUrls(env).web) }, 200, headers);
}

// ---- what the page shows -------------------------------------------------------

/** What was done, and who has access now. */
export function answerHtml(r: AccessAnswer, tenant: string, github: string): string {
  const did = r.did && didHtml(r.did, tenant);
  const gone = r.view ? "" : "<p>That was the passkey you used, so it opens this page no more.</p>";
  return [did, gone, r.view && listHtml(r.view, tenant, github)].filter(Boolean).join("\n");
}

function didHtml(did: NonNullable<AccessAnswer["did"]>, tenant: string): string {
  const t = did.ticket;
  const text = t
    ? `<p>Send this link to @${esc(t.login)}. It works once, for 24 hours, and only for that GitHub account. It is shown only now.</p>
<p><code id="link">${esc(passkeyLink(t.origin, tenant, t.secret))}</code></p>
<p class="acts"><button type="button" class="quiet" data-copies="link">Copy the link</button></p>
<p>Once they made their passkey, they tell you a code. Then open this page again to compare the code and approve the passkey.</p>`
    : `<p>${esc(did.done)}</p>`;
  return `<div class="notice" id="did" tabindex="-1" role="group" aria-labelledby="did-title"><strong id="did-title">${esc(did.title)}</strong>${text}</div>`;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const small = (html: string) => `<div class="small">${html}</div>`;
const either = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
/** A name that someone chose, which must not read as the page's own words. */
const named = (s: string) => `<bdi>${esc(plain(s))}</bdi>`;
/** What an admin key set, of which not every character is checked. */
const set = (s: string) => esc(plain(s));
const act = (v: object) => esc(JSON.stringify(v));

/** A table whose cells say what they are where the screen is too narrow for columns. The first cell is the row's heading. */
function table(label: string, heads: string[], rows: string[][]): string {
  const row = (cells: string[]) => `<tr>${cells.map((c, i) => (i ? `<td data-label="${esc(heads[i]!)}">${c}</td>` : `<th scope="row">${c}</th>`)).join("")}</tr>`;
  return `<table class="rows" aria-label="${esc(label)}"><thead><tr>${heads.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>
${rows.map(row).join("\n")}
</tbody></table>`;
}

/** A button that opens a dialog, and the dialog, whose button uses the passkey for an action. */
function dialog(o: { id: string; opens: string; label: string; title: string; html: string; action: object; does: string; danger?: boolean }): string {
  return `<button type="button" class="quiet" data-opens="${o.id}" aria-label="${esc(o.label)}">${esc(o.opens)}</button><dialog id="${o.id}" aria-labelledby="${o.id}-title"><h2 id="${o.id}-title">${o.title}</h2>
${o.html}
<p class="says" role="status"></p>
<div class="acts"><button type="button"${o.danger ? ' class="danger"' : ""} data-act="${act(o.action)}">${esc(o.does)}</button><button type="button" class="quiet" data-closes>Cancel</button></div></dialog>`;
}

const INVITE = `<p class="acts"><button type="button" data-opens="invite">Invite someone</button></p>
<dialog id="invite" aria-labelledby="invite-title"><form><h2 id="invite-title">Invite someone</h2>
<p>They sign in to GitHub and make a passkey on their own device. It can do nothing until you approve it here. An invitation gives no access to a repository: do that on GitHub.</p>
<label for="invite-github">GitHub user name</label><input id="invite-github" name="github" required maxlength="100" autocomplete="off" autocapitalize="off" spellcheck="false">
<label for="invite-name">Name of the passkey</label><input id="invite-name" name="name" maxlength="64" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="invite-hint">
<p class="small" id="invite-hint">For example bob-laptop. Without one, it gets the GitHub user name.</p>
<p class="says" role="status"></p>
<div class="acts"><button type="submit">Invite with your passkey</button><button type="button" class="quiet" data-closes>Cancel</button></div></form></dialog>`;

function listHtml(v: AccessView, tenant: string, github: string): string {
  const { admin } = v.opened;
  const people = v.people.map((p) => [
    p.account ? beside(`${github}/${encodeURIComponent(p.account.login)}`, `@${esc(p.account.login)}`) : "No account",
    p.passkeys.length ? `<ul>${p.passkeys.map((k) => `<li>${passkeyHtml(k, p, v, tenant)}</li>`).join("")}</ul>` : "None",
    reposHtml(p, v, github),
    `<ul>${can(p, v).map((c) => `<li>${set(c)}</li>`).join("")}</ul>`,
  ]);
  const invitations = v.invitations.map((i) => [
    `@${esc(i.github)}`,
    named(i.name),
    `${i.used ? "Waits for an approval" : "Not used yet"}${small(`until ${when(Date.parse(i.expires_at))}`)}${admin ? invitationActs(i, tenant) : ""}`,
    `${named(i.created_by)}${small(day(Date.parse(i.created_at)))}`,
  ]);
  const keys = v.keys.map((k) => [named(k.name), `${esc(k.role)}${small(ROLES[k.role])}`, reaches(k), `${day(Date.parse(k.created_at))}${small(`by ${named(k.created_by)}`)}`]);
  return `<p class="small">Opened with passkey ${named(v.opened.passkey)}${v.opened.github === null ? "" : ` of @${esc(v.opened.github)}`} on ${when(v.opened.at)}.</p>
${settingsHtml(v)}
${noticesHtml(v, tenant)}
<h2>People</h2>
${people.length ? table("People", ["GitHub account", "Passkeys", "Can write to", "Can"], people) : ""}
<p class="small">Every passkey can also approve the changes to passkeys and settings that someone with an admin key asks for.${v.long.length ? ` ${esc(v.long.join(", "))} ${v.long.length === 1 ? "has" : "have"} more collaborators than are read, so people without a passkey may be missing.` : ""}</p>
${admin ? INVITE : `<p class="small">Inviting and removing people here takes an administrator's passkey. The root key makes a passkey one, with <code>tofugraph passkeys admin</code>.</p>`}
<h2>Invitations</h2>
${invitations.length ? table("Invitations", ["For", "Passkey", "Status", "Invited by"], invitations) : "<p>No invitation is open.</p>"}
<h2>API keys</h2>
${keys.length ? table("API keys", ["Key", "Role", "Reaches", "Created"], keys) : "<p>The tenant has no API keys.</p>"}
<p class="small">The root key${v.server_keys ? ` and ${v.server_keys} admin ${v.server_keys === 1 ? "key" : "keys"} for the whole server` : ""} also ${v.server_keys ? "reach" : "reaches"} this tenant. API keys are managed with <code>tofugraph keys</code>.</p>`;
}

/** What the settings ask of an apply. */
function settingsHtml(v: AccessView): string {
  const s = v.settings;
  if (!s) return `<p class="notice">The tenant's settings cannot be read, so nothing applies. An admin can set them again with <code>tofugraph config set</code>.</p>`;
  const rules = s.rules.length ? `\n<p>Rules say who must confirm the plans of these states:</p>\n<ul>${s.rules.map((r) => `<li>${ruleHtml(r)}</li>`).join("")}</ul>` : "";
  return `<p>${s.confirmed ? "An apply needs a passkey confirmation." : "This tenant asks for no passkey confirmation, but a repository's own configuration can."} Whoever can write to a repository${s.teams.length ? ` and is in ${set(either(s.teams))}` : ""} can apply its pull requests, once they meet what else is asked of them.</p>${rules}`;
}

function ruleHtml(r: ConfirmationRule): string {
  const from = r.from.length ? ` from ${set(either(r.from.map((f) => (f.includes("/") ? f : `@${f}`))))}` : "";
  return `${r.states.map((g) => `<code>${set(g)}</code>`).join(", ")}: ${r.people} ${r.people === 1 ? "person" : "people"}${from}${r.author ? "" : ", without whoever opened the pull request or pushed to its branch"}`;
}

function noticesHtml(v: AccessView, tenant: string): string {
  const out: string[] = [];
  if (v.failed !== null) out.push(`Who can write to the repositories is not known: ${esc(v.failed)}.`);
  else if (v.unread.length) out.push(`Not read, or not all of it, so people may be missing or have more access than is shown: ${esc(v.unread.join(", "))}.`);
  if (v.unreached) out.push(`No repository with the GitHub App may reach the states of ${esc(tenant)}, so no GitHub account gives access here. The settings <code>repos</code> and <code>repo_states</code> say which may.`);
  for (const p of v.people) {
    const names = p.passkeys.map((k) => named(k.name)).join(", ");
    if (!p.account) out.push(`Passkey ${names} belongs to no GitHub account, so whether its owner still has access is never checked. To tie it to its owner's account, run <code>tofugraph passkeys link ${esc(p.passkeys[0]!.id)}</code>.`);
    else if (p.passkeys.length && !p.repos.length && known(v) && !v.unreached) {
      out.push(`@${esc(p.account.login)} can write to no repository of ${esc(tenant)}, but still has ${p.passkeys.length === 1 ? "passkey" : "passkeys"} ${names}. If they left, remove ${p.passkeys.length === 1 ? "it" : "them"}.`);
    }
  }
  if (!out.length) return "";
  return `<div class="notice"><strong>${out.length === 1 ? "One thing" : `${out.length} things`} to look at</strong><ul>${out.map((x) => `<li>${x}</li>`).join("")}</ul></div>`;
}

/** Whether GitHub was read whole, so that an account that is in no list has no access. */
const known = (v: AccessView) => v.failed === null && !v.unread.length;

function passkeyHtml(k: AccessPasskey, p: AccessPerson, v: AccessView, tenant: string): string {
  const facts = [k.last_used_at === null ? "never used" : `last used ${day(k.last_used_at)}`, k.host === null ? "" : `works on ${esc(k.host)}`].filter(Boolean).join(", ");
  const text = `${named(k.name)}${k.admin ? ` <span class="badge">administrator</span>` : ""}${small(facts)}`;
  if (!v.opened.admin) return text;
  const warnings = [
    k.mine ? "This is the passkey you are using. Without it, you cannot open this page again unless you have another one." : "",
    k.only_admin ? "This is the only administrator's passkey. Without it, making another one an administrator's needs the root key." : "",
    k.last === null ? "" : `This is the last passkey for ${esc(k.last)}. Without it nothing can be confirmed there, and registering another one needs the root key.`,
    k.short === null ? "" : `A rule asks for confirmations by ${k.short} ${k.short === 1 ? "person" : "people"}. Without this passkey, fewer have one, so what that rule covers cannot be applied until someone else joins.`,
  ].filter(Boolean);
  const html = `${warnings.map((w) => `<p class="notice">${w}</p>\n`).join("")}<p>It can then confirm and approve nothing. Plans that only this passkey confirmed must be confirmed again.</p>
${p.repos.length ? `<p>@${esc(p.account!.login)} can still write to the repositories, and apply what others confirm. If they left, remove them on GitHub too.</p>` : ""}`;
  return `${text}<div class="acts">${dialog({
    id: `remove-${k.id}`,
    opens: "Remove",
    label: `Remove passkey ${plain(k.name)}`,
    title: `Remove passkey ${named(k.name)}${p.account ? ` of @${esc(p.account.login)}` : ""} from ${esc(tenant)}?`,
    html,
    action: { type: "remove", id: k.id },
    does: "Remove it with your passkey",
    danger: true,
  })}</div>`;
}

function invitationActs(i: AccessView["invitations"][number], tenant: string): string {
  const { made } = i;
  const approve =
    made &&
    dialog({
      id: `approve-${i.id}`,
      opens: "Approve",
      label: `Approve the passkey of @${made.login}`,
      title: `Approve passkey ${named(i.name)} of @${esc(made.login)}?`,
      html: `<p>It was made on ${when(made.at)}. Ask @${esc(made.login)} for the code that their page showed, in a call or in person. Approve only if it is this one:</p>
<p class="code">${esc(made.code)}</p>
<p>Once approved, this passkey can confirm applies for the pull requests of ${esc(tenant)}, and allow changes to its passkeys and settings.</p>
<p class="small">If the code differs, someone else made this passkey: withdraw the invitation.</p>`,
      action: { type: "approve", id: i.id },
      does: "Approve it with your passkey",
    });
  const withdraw = dialog({
    id: `withdraw-${i.id}`,
    opens: "Withdraw",
    label: `Withdraw the invitation of @${i.github}`,
    title: `Withdraw the invitation of @${esc(i.github)}?`,
    html: `<p>${i.used ? "The passkey that was made with it is dropped." : "Its link does nothing any more."} You can invite them again.</p>`,
    action: { type: "withdraw", id: i.id },
    does: "Withdraw it with your passkey",
    danger: true,
  });
  return `<div class="acts">${approve ?? ""}${withdraw}</div>`;
}

/** Repositories shown before the rest is folded. */
const MAX_REPOS = 5;

function reposHtml(p: AccessPerson, v: AccessView, github: string): string {
  if (!p.account) return "Not known";
  if (!p.repos.length) return known(v) ? "Nothing" : "Not known";
  // Where a repository's administrators change who has access to it.
  const item = (r: string) => `<li>${beside(`${github}/${r}/settings/access`, esc(r))}</li>`;
  const rest = p.repos.slice(MAX_REPOS);
  return `<ul>${p.repos.slice(0, MAX_REPOS).map(item).join("")}</ul>${rest.length ? `<details><summary>${rest.length} more</summary><ul>${rest.map(item).join("")}</ul></details>` : ""}`;
}

/** What someone can do with the pull requests, and on this page. */
export function can(p: AccessPerson, v: AccessView): string[] {
  const s = v.settings;
  const out: string[] = [];
  const passkey = p.passkeys.length > 0;
  if (s && !p.account) out.push(s.rules.length ? "Confirm plans that no rule covers" : s.confirmed ? "Confirm any plan" : "Confirm any plan, where a repository asks for it");
  else if (s && p.repos.length) {
    if (passkey) out.push(s.rules.length ? "Confirm plans, where the rules count them" : s.confirmed ? "Confirm plans" : "Confirm plans, where a repository asks for it");
    out.push(`${passkey || !s.confirmed ? "Apply" : "Apply what others confirm"}${s.teams.length ? `, if in ${either(s.teams)}` : ""}`);
  }
  if (p.passkeys.some((k) => k.admin)) out.push(known(v) && p.account && !p.repos.length ? "Invite and remove people here, once they can write to a repository" : "Invite and remove people here");
  return out.length ? out : [s && (p.repos.length || known(v)) ? "Only approve changes" : "Not known"];
}

const ROLES: Record<KeyInfo["role"], string> = {
  querier: "searches, without secrets",
  viewer: "reads states",
  planner: "locks states and plans",
  applier: "writes states, without a pull request",
  admin: "manages keys and settings",
  agent: "runs plans and applies",
};

function reaches(k: KeyInfo): string {
  const globs = k.role === "agent" ? (k.repos ?? ["*"]) : (k.states ?? ["*"]);
  if (globs.includes("*")) return k.role === "agent" ? "Every repository" : "Every state";
  return `${k.role === "agent" ? "Repositories" : "States"} ${globs.map((g) => `<code>${set(g)}</code>`).join(", ")}`;
}
