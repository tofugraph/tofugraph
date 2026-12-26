// The Worker's pages for passkeys: confirming a pull request's plans, and the links that register, link or remove a
// passkey, invite someone to make one, or change the settings that require one. A page needs no API key: its link is unguessable, and what it does is
// allowed by the passkey that signs, which the tenant's object checks.

import type { Env } from "./env";
import type { ConfirmedState, ConfirmPage } from "./do/orchestrator";
import type { LinkAction, LinkView, SignIn } from "./do/passkeys";
import { randomSecret } from "./lib/crypto";
import { githubUrls } from "./lib/github";
import { cookie, drainRefused, HttpError, json } from "./lib/http";
import { validTenant } from "./lib/names";
import { cutBy, MAX_OVER_SHOWN, mayUndo, overName, safeLink, unknownOver, type PlanSummary } from "./lib/orch/render";
import { planLines } from "./lib/orch/plan-text";

/** The page of a passkey link's ticket. */
export const passkeyLink = (origin: string, tenant: string, ticket: string) => `${origin}/ui/passkeys/${encodeURIComponent(tenant)}?ticket=${encodeURIComponent(ticket)}`;

/** Where the page of a passkey link sends the person to sign in to GitHub. */
export const signInLink = (origin: string, tenant: string, ticket: string) => `${origin}/github/passkey?tenant=${encodeURIComponent(tenant)}&ticket=${encodeURIComponent(ticket)}`;

/**
 * The cookie that proves a sign-in to GitHub for one passkey link, sent only to the pages of its tenant's passkeys. It
 * is a cookie, and not part of the address, so that nobody can hand someone else a link that is signed in already.
 */
export const SIGNED_COOKIE = "tg_signed";

/** The largest request a page sends: a browser's answer is a few kilobytes. */
const MAX_BODY = 64 * 1024;

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
:root{color-scheme:light dark;--paper:#fff;--ink:#17241a;--soft:#4c5a4e;--link:#2d5f1c;--on-link:#fff;--link-over:#23490f;--red:#b8311a;--focus:#2450cf;--rule:#d5decb;--wash:#f3f7ea;--warn:#fff4d6;--warn-rule:#d9a520;--add:#1d6b2c;--change:#875000}
@media (prefers-color-scheme:dark){:root{--paper:#101a13;--ink:#e9f1df;--soft:#aebcab;--link:#b5dc72;--on-link:#101a13;--link-over:#cbec92;--red:#ff8f78;--focus:#8cabff;--rule:#2c3b2f;--wash:#16241a;--warn:#33290c;--warn-rule:#8d6d1a;--add:#7ed68c;--change:#f0b95c}}
body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:0 auto;padding:1.25rem 1rem 4rem;background:var(--paper);color:var(--ink)}
header{color:var(--soft);font-size:.9rem;margin-bottom:2rem}
h1{font-size:1.6rem;line-height:1.25;margin:0 0 1rem}h1:focus{outline:none}h2{font-size:1.15rem;margin:2.25rem 0 .25rem}
p{max-width:70ch}a{color:var(--link)}
code,pre{font-family:ui-monospace,monospace}
pre{padding:.75rem;border:1px solid var(--rule);border-radius:.4rem;background:var(--wash);white-space:pre-wrap;overflow-wrap:anywhere;font-size:.85rem;line-height:1.4}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{color:var(--soft)}dd{margin:0;overflow-wrap:anywhere}
summary{cursor:pointer}details code{overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{text-align:left;vertical-align:top;padding:.5rem .75rem .5rem 0;border-bottom:1px solid var(--rule);overflow-wrap:anywhere}th{font-weight:600}td code,th code{font-size:.9rem}main details{margin:.75rem 0}dd details{margin:0}
button,.button{display:inline-block;text-decoration:none;font:inherit;font-weight:600;padding:.7rem 1.3rem;border:0;border-radius:.4rem;background:var(--link);color:var(--on-link);cursor:pointer}
:is(button,.button):hover{background:var(--link-over)}button[aria-disabled=true]{opacity:.6;cursor:progress}
:is(a,button,summary):focus-visible{outline:3px solid var(--focus);outline-offset:3px;border-radius:.2rem}
.destroys,pre .destroy{color:var(--red)}pre .add{color:var(--add)}pre .change{color:var(--change)}.total{font-size:1.1rem;margin-top:2.25rem}
.notice{border:1px solid var(--warn-rule);border-radius:.4rem;background:var(--warn);padding:.6rem .8rem}
.code{font:600 2rem/1.2 ui-monospace,monospace;letter-spacing:.08em}
.small{color:var(--soft);font-size:.9rem}
#says:empty,#step:empty{display:none}#says[data-state]{font-weight:600}#says[data-state=waiting]{color:var(--soft)}#says[data-state=failed]{color:var(--red)}`;

/**
 * What the scripts of all pages with a button share: sending a request to the server, which throws when it is
 * refused, and asking the browser's passkey what the server wants asked. signal gives that up.
 */
export const SCRIPT_BASE = `
const at = document.body.dataset, $ = (q) => document.querySelector(q);
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const sentence = (s) => s[0].toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? "" : ".");
async function send(path, body) {
  let res;
  try {
    res = await fetch(at.post + "/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("The server could not be reached. Try again.");
  }
  const r = await res.json().catch(() => ({ error: "the server's answer could not be read" }));
  if (res.status === 409 && at.reload) location.replace(at.post + "?changed");
  if (!res.ok) throw new Error(sentence(r.error || "the server refused this") + " " + at.recover);
  return r;
}
async function ask({ kind, options: o }, signal) {
  if (!window.PublicKeyCredential) throw new Error("This browser cannot use passkeys here. Open this page in another browser.");
  const publicKey = { ...o, challenge: bytes(o.challenge) };
  if (kind === "create") {
    publicKey.user = { ...o.user, id: bytes(o.user.id) };
    publicKey.excludeCredentials = o.excludeCredentials.map((c) => ({ ...c, id: bytes(c.id) }));
  }
  const c = await navigator.credentials[kind]({ publicKey, signal });
  const response = { clientDataJSON: text(c.response.clientDataJSON) };
  for (const k of ["attestationObject", "authenticatorData", "signature"]) if (c.response[k]) response[k] = text(c.response[k]);
  return { id: c.id, rawId: text(c.rawId), type: c.type, response };
}`;

/**
 * Asks the server what to ask the browser, asks the browser's passkey, and sends its answer back. When the server
 * then wants a new passkey made, that waits for another press: browsers ask for a passkey only on one. The button is
 * never disabled, which would take the keyboard's focus from it, but a press while another one is handled does nothing.
 */
const SCRIPT = `
const button = $("button"), says = $("#says"), step = $("#step");
const body = JSON.parse(at.body);
let next = null, busy = false;
const say = (state, s) => { says.dataset.state = state; says.textContent = s; };
function hold(on) {
  busy = on;
  button.setAttribute("aria-disabled", on);
}
function settle(title, s, code) {
  $("h1").textContent = title;
  document.title = title + " · Tofugraph";
  $("#ask").hidden = true;
  button.remove();
  step?.remove();
  say("done", s);
  if (code) says.after(Object.assign(document.createElement("p"), { className: "code", textContent: code }));
  $("h1").focus();
}
button.addEventListener("click", async () => {
  if (busy) return;
  hold(true);
  say("waiting", "Waiting for the passkey…");
  let made = null, asked = null;
  try {
    asked = next ?? (await send("options", body));
    const answer = await ask(asked);
    next = null;
    if (asked.kind === "create") made = { rpId: asked.options.rp.id, credentialId: answer.id };
    const r = await send("answer", { ...body, answer });
    if (r.next) {
      next = { kind: "create", options: r.next };
      step.textContent = "Step 2 of 2: create the new passkey on this device. Keep this page open: its link cannot be opened again.";
      button.textContent = "Create the new passkey";
      say("", "");
      hold(false);
    } else if (at.reload && !r.title) location.replace(at.post + "?confirmed");
    else settle(r.title, r.done, r.code);
  } catch (e) {
    // The browser is told to forget a passkey that it made and the server refused.
    if (made && PublicKeyCredential.signalUnknownCredential) PublicKeyCredential.signalUnknownCredential(made).catch(() => {});
    const creating = asked?.kind === "create";
    if (creating && e.name === "InvalidStateError") return settle("Already registered", "This device is already registered. Nothing more to do here.");
    say("failed", e.name !== "NotAllowedError" ? e.message : creating ? "The passkey was not made. Try again." : "No passkey was used. Try again, or open this page on a device that has one.");
    hold(false);
  }
});`;

/** For a page that opened itself again: its address says why only once, and the keyboard starts at the heading. */
const CAME_BACK = `history.replaceState(null, "", location.pathname); document.querySelector("h1").focus();`;

/** What the page's button does. */
interface Act {
  label: string;
  /** What is said before the button, and hidden once it is done. */
  ask: string;
  /** What each request sends to post. */
  post: string;
  body: Record<string, string>;
  /** What to do when the server refuses, after the reason. */
  recover: string;
  /** Opens the page again when what it shows changed, and when it is done, unless the server's answer has a title to show. */
  reload?: boolean;
}

/** A page's own script, which uses SCRIPT_BASE, and its style. post is where its requests go, and recover is said after a refusal. */
export interface Own {
  post: string;
  recover: string;
  script: string;
  style: string;
}

export function page(title: string, body: string, o: { act?: Act; own?: Own; status?: number; cameBack?: boolean } = {}): Response {
  const nonce = randomSecret();
  const { act, own } = o;
  const data = act ? ` data-post="${esc(act.post)}" data-body="${esc(JSON.stringify(act.body))}" data-recover="${esc(act.recover)}"${act.reload ? ' data-reload="1"' : ""}` : own ? ` data-post="${esc(own.post)}" data-recover="${esc(own.recover)}"` : "";
  const script = [o.cameBack ? CAME_BACK : "", act || own ? SCRIPT_BASE : "", act ? SCRIPT : "", own?.script ?? ""].filter(Boolean).join("\n");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)} · Tofugraph</title>
<style nonce="${nonce}">${STYLE}${own?.style ?? ""}</style></head><body${data}><header>Tofugraph</header><main><h1 tabindex="-1">${esc(title)}</h1>
${body}${act ? `\n<div id="ask">${act.ask}</div>\n<p><button type="button">${esc(act.label)}</button></p>\n<p id="says" role="status"></p>` : ""}
</main>${script ? `\n<script nonce="${nonce}">${script}</script>` : ""}
</body></html>`;
  return new Response(html, {
    status: o.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

const notFound = () => page("Page not found", "<p>Open the link in the pull request's Tofugraph comment again.</p>", { status: 404 });

/** Reads what a page sent. Only the page itself may send it: another site's page cannot make the browser say this origin. */
export async function pageBody(req: Request, url: URL): Promise<Record<string, unknown>> {
  if (req.headers.get("origin") !== url.origin) throw new HttpError(403, "this request did not come from Tofugraph's page");
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new HttpError(415, "expected application/json");
  const reader = req.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const r = await reader?.read();
    if (!r || r.done) break;
    size += r.value.length;
    if (size > MAX_BODY) {
      await drainRefused(reader, MAX_BODY, null);
      throw new HttpError(413, "the request is too large");
    }
    chunks.push(r.value);
  }
  let v: unknown;
  try {
    v = JSON.parse(await new Blob(chunks).text());
  } catch {
    v = null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "expected a JSON object");
  return v as Record<string, unknown>;
}

export async function handleUi(req: Request, url: URL, env: Env): Promise<Response> {
  const m = /^\/ui\/(?:confirm\/([A-Za-z0-9._-]+)\/([A-Za-z0-9_-]{43})|passkeys\/([A-Za-z0-9._-]+))(?:\/(options|answer))?$/.exec(url.pathname);
  const tenant = m?.[1] ?? m?.[3];
  const step = m?.[4];
  if (!m || !tenant || !validTenant(tenant) || req.method !== (step ? "POST" : "GET")) return notFound();
  const t = env.TENANT.getByName(tenant);
  const id = m[2];
  if (step) {
    const body = await pageBody(req, url);
    const ticket = String(body.ticket ?? "");
    const signed = cookie(req, SIGNED_COOKIE);
    const r =
      step === "options"
        ? await (id ? t.confirmOptions(id, body.set, url.origin) : t.passkeyOptions(ticket, url.origin, signed))
        : await (id ? t.confirmAnswer(id, body.answer, url.origin) : t.passkeyAnswer(ticket, body.answer, url.origin, signed));
    if ("error" in r) throw new HttpError(r.status, r.error);
    return json(id && step === "options" ? { kind: "get", ...r } : r, 200, { "cache-control": "no-store" });
  }
  if (!id) return passkeyPage(req, tenant, url.searchParams.get("ticket") ?? "", url, env);
  const p = (await t.confirmPage(id, url.origin)) as ConfirmPage | null | { status: number; error: string };
  if (!p) return notFound();
  if ("error" in p) return page("Not available", `<p>${esc(sentence(p.error))} Reload the page to try again.</p>`, { status: p.status });
  return confirmPage(tenant, p, url, githubUrls(env).web);
}

// ---- confirming plans -----------------------------------------------------------

/**
 * Says when a plan's output is not shown whole, and where to read it. The runner may have cut the output before the
 * server did, so the number of characters is the least that is missing.
 */
function missingOutput(output: string | null, log: string | null): string {
  const cut = output === null ? 0 : cutBy(output);
  if (output !== null && !cut) return "";
  const what = output === null ? "This plan's output is not shown here." : `Only the end of this plan's output is shown: at least ${cut} characters before it were cut.`;
  const where = log
    ? `Read the whole plan in its ${beside(log, "log")} before you confirm it.`
    : "The server knows no log to read the rest in, so do not confirm this plan unless you have read the rest elsewhere.";
  return `<p class="notice">${what} ${where}</p>\n`;
}

/** A plan's output, unchanged, with the lines that add, change or destroy something in color. */
export const outputHtml = (output: string) =>
  planLines(output, cutBy(output) > 0)
    .map(({ text, mark }) => (mark ? `<span class="${mark}">${esc(text)}</span>` : esc(text)))
    .join("\n");

/** A link that opens beside the page, which stays as it is. */
export const beside = (url: string, html: string) => `<a href="${esc(url)}" target="_blank" rel="noopener">${html}</a>`;

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? "" : ".");

/** Characters that hide, or reorder what is around them. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Text that anyone may have written, without such characters. */
export const plain = (s: string) => s.replace(UNSEEN, "");

/** A count that a plan's job reported: anything but a whole number above zero counts as none. */
const count = (n: unknown) => (Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : 0);

/** What plans change together, in words, with what they destroy first. */
export function countsText(plans: PlanSummary[]): string[] {
  const sum = (of: (s: PlanSummary) => number | undefined) => plans.reduce((n, s) => n + count(of(s)), 0);
  const outputs = sum((s) => s.outputs);
  const counts: [string, number, string][] = [
    ["destroys", sum((s) => s.destroy), ""],
    ["creates", sum((s) => s.add), ""],
    ["changes", sum((s) => s.change), ""],
    ["imports", sum((s) => s.import), ""],
    ["changes", outputs, outputs === 1 ? " output" : " outputs"],
  ];
  const said = counts.filter(([, n]) => n > 0).map(([verb, n, what]) => `${verb} ${n}${what}`);
  const [first = "changes no resources", ...rest] = said;
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest];
}

function countsHtml(plans: PlanSummary[]): string {
  const [first = "", ...rest] = countsText(plans).map(esc);
  const destroys = plans.some((s) => count(s.destroy));
  return [destroys ? `<strong class="destroys">${first}</strong>` : first, ...rest].join(" · ");
}

export const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What is left to do for plans that are confirmed: one line for each, then the next step. */
function confirmedPlans(p: ConfirmPage): string[] {
  const states: Record<ConfirmedState, string> = {
    waiting: "",
    applying: "It is being applied.",
    applied: "It was applied.",
    failed: "Its apply failed; the pull request's Tofugraph comment says why.",
    outdated: "It can no longer be applied. Comment <code>tofugraph plan</code> on the pull request.",
  };
  const who = (c: ConfirmPage["confirmed"][number]) =>
    c.by.map((x) => `${x.github === null ? "" : `by @${esc(x.github)} `}with passkey ${esc(x.passkey)} on ${when(x.at)}`).join(", and ");
  const parts = p.confirmed.map((c) => `<p><strong>${esc(c.project)}</strong> was confirmed ${who(c)}. ${p.open || c.state !== "outdated" ? states[c.state] : ""}</p>`);
  const waiting = p.confirmed.filter((c) => c.state === "waiting").length;
  if (p.open && waiting && !p.projects.length) {
    const all = waiting === p.confirmed.length;
    parts.push(`<p>${all ? "Nothing is applied yet. " : ""}${p.on_merge ? "Merge the pull request" : "Comment <code>tofugraph apply</code> on the pull request"} to apply${all ? "" : " what waits"}.</p>
<p class="small">A new commit, a new plan, changed settings or removing the passkey ends the confirmation.</p>`);
  }
  return parts;
}

/** The heading of a page with nothing left to confirm. */
function settledTitle(p: ConfirmPage): string {
  if (p.projects.length || !p.confirmed.length) return "Confirm plans";
  if (p.confirmed.every((c) => c.state === "applied")) return "Plans applied";
  return p.confirmed.every((c) => c.state === "outdated") ? "Plans out of date" : "Plans confirmed";
}

/** The other pull requests whose applied changes a plan may undo. The addresses are in the plan's output. */
export function overNotices(x: Pick<ConfirmPage["projects"][number], "over">, repo: string, github: string): string {
  const missing = x.over.filter((o) => !o.unknown);
  const changes = (count: number) => `This plan changes ${count} ${count > 1 ? "resources" : "resource"} that`;
  const notes = missing.slice(0, MAX_OVER_SHOWN).map((o) => {
    const by = esc(overName(o, repo));
    return `${changes(o.count)} ${beside(`${github}/${o.repo}/pull/${o.number}`, by)} applied. This branch does not have the commits of ${by}, so ${mayUndo(o.count)}`;
  });
  const more = missing.length - MAX_OVER_SHOWN;
  if (more > 0) notes.push(`It also changes what ${more} more pull ${more === 1 ? "request" : "requests"} applied, whose commits this branch does not have.`);
  const u = unknownOver(x.over, repo);
  if (u) notes.push(`${changes(u.count)} ${esc(u.by)} applied. Whether this branch has those commits could not be checked: if not, ${mayUndo(u.count)}`);
  return notes.map((n) => `<p class="notice">${n}</p>\n`).join("");
}

function confirmPage(tenant: string, p: ConfirmPage, url: URL, github: string): Response {
  const pull = `${github}/${p.repo}/pull/${p.number}`;
  const cameBack = url.searchParams.has("changed") || url.searchParams.has("confirmed");
  const parts: string[] = [];
  if (url.searchParams.has("changed") && p.set) parts.push(`<p class="notice">The plans changed since you opened this page. Review them again.</p>`);
  const short = esc(p.sha.slice(0, 7));
  // The title has a row of its own: whoever wrote it could otherwise make it read as the page's words beside it.
  parts.push(`<dl><dt>Pull request</dt><dd>${beside(pull, `${esc(p.repo)} #${p.number}`)}</dd>
${p.author === null ? "" : `<dt>Opened by</dt><dd>${esc(plain(p.author))}</dd>\n`}${p.title === null ? "" : `<dt>Title</dt><dd><bdi>${esc(plain(p.title))}</bdi></dd>\n`}<dt>Commit</dt><dd>${p.sha.length > 7 ? `<details><summary><code>${short}</code></summary><code>${esc(p.sha)}</code></details>` : `<code>${short}</code>`}</dd><dt>Tenant</dt><dd>${esc(tenant)}</dd>
<dt>Changes</dt><dd>${beside(`${pull}/files`, "Review the diff on GitHub")}</dd></dl>`);
  for (const x of p.projects) {
    const log = safeLink(x.log_url);
    parts.push(`<h2>${esc(x.name)}</h2>
<p>${countsHtml([x.summary])}${log ? ` (${beside(log, "log")})` : ""}</p>
<p class="small">State ${esc(`${x.state}/${x.workspace}`)} · folder <code>${esc(x.dir || ".")}</code></p>
${x.needs.map((n) => `<p>${esc(n)}</p>\n`).join("")}${x.closed ? `<p class="notice">This plan is no longer open. Comment <code>tofugraph plan</code> on the pull request.</p>` : ""}
${overNotices(x, p.repo, github)}${missingOutput(x.output, log)}${x.output === null ? "" : `<pre>${outputHtml(x.output)}</pre>`}`);
  }
  parts.push(...confirmedPlans(p));
  const rest = p.others.filter((n) => !p.confirmed.some((c) => c.project === n));
  if (rest.length) parts.push(`<p class="small">Not part of this confirmation, because they have no plan that waits for one: ${esc(rest.join(", "))}.</p>`);
  if (!p.set) {
    if (!p.open) parts.push("<p>This pull request is closed.</p>");
    else if (p.projects.length) parts.push("<p>These plans cannot be confirmed as they are.</p>");
    else if (!p.confirmed.length) parts.push("<p>No plan waits for a confirmation.</p>");
    parts.push(`<p><a href="${esc(pull)}">Back to the pull request</a></p>`);
    return page(settledTitle(p), parts.join("\n"), { cameBack });
  }
  if (!p.passkeys) {
    parts.push(`<p class="notice">No passkey is registered for ${esc(url.hostname)}. Someone with the root key registers one with <code>tofugraph passkeys add</code>.</p>`);
    return page("Confirm plans", parts.join("\n"), { cameBack });
  }
  const names = p.projects.map((x) => x.name);
  const [only] = names;
  const act: Act = {
    label: names.length === 1 ? `Confirm ${only} with a passkey` : `Confirm ${names.length} plans with a passkey`,
    ask: `<p class="total">${countsHtml(p.projects.map((x) => x.summary))}${names.length > 1 ? `, in ${names.length} plans` : ""}</p>
<p>The output and the counts come from a job that runs the pull request's code, so ${beside(`${pull}/files`, "review the diff on GitHub")} too.</p>
<p>Your passkey confirms exactly these plans of this commit: ${esc(names.join(", "))}. Confirming applies nothing yet. A new commit, a new plan, changed settings or removing the passkey ends the confirmation.</p>`,
    post: url.pathname,
    body: { set: p.set },
    recover: "Try again, or reload the page.",
    reload: true,
  };
  return page("Confirm plans", parts.join("\n"), { act, cameBack });
}

// ---- managing passkeys ----------------------------------------------------------

/** JSON on one line, with spaces to break it at and unseen characters as codes, the same whatever the order of the keys. */
const ordered = (v: unknown): string =>
  JSON.stringify(v, (_, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x), 1)
    .replace(/\n */g, " ")
    .replace(UNSEEN, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));

/** The settings that differ, as JSON, or null when the stored ones cannot be read. A setting that is not there is null. */
export function settingChanges(stored: string | null, next: object): { name: string; now: string | null; next: string | null }[] | null {
  let now: unknown;
  try {
    now = JSON.parse(stored ?? "{}");
  } catch {
    return null;
  }
  if (!now || typeof now !== "object" || Array.isArray(now)) return null;
  const a = new Map(Object.entries(now));
  const b = new Map(Object.entries(next));
  const text = (m: Map<string, unknown>, k: string) => (m.get(k) === undefined ? null : ordered(m.get(k)));
  return [...new Set([...a.keys(), ...b.keys()])].map((name) => ({ name, now: text(a, name), next: text(b, name) })).filter((c) => c.now !== c.next);
}

/** What a change of the settings changes, with the whole settings to unfold. */
function settingsHtml(stored: string | null, next: object): string {
  const changes = settingChanges(stored, next);
  const cell = (v: string | null) => `<td>${v === null ? "not set" : `<code>${esc(v)}</code>`}</td>`;
  const what = !changes
    ? `<p class="notice">The settings now cannot be read, so what changes is not known. Compare them below.</p>`
    : `<h2>${changes.length} ${changes.length === 1 ? "setting changes" : "settings change"}</h2>
<table><thead><tr><th scope="col">Setting</th><th scope="col">Now</th><th scope="col">New</th></tr></thead><tbody>
${changes.map((c) => `<tr><th scope="row"><code>${esc(c.name)}</code></th>${cell(c.now)}${cell(c.next)}</tr>`).join("\n")}
</tbody></table>`;
  const whole = changes ? JSON.stringify(JSON.parse(stored ?? "{}"), null, 2) : (stored ?? "");
  return `${what}
<details><summary>All settings, now and new</summary><h2>Now</h2><pre>${esc(whole)}</pre><h2>New</h2><pre>${esc(JSON.stringify(next, null, 2))}</pre></details>`;
}

/** The page of a passkey link that is not good any more. */
export const linkGone = () =>
  page("Link used or expired", "<p>This link was already used, or it expired. If you just finished, you are done. Otherwise run the command that printed it again.</p>", { status: 410 });

/** What a page of passkeys says first. */
const facts = (rows: [name: string, value: string | null][]) => `<dl>${rows.map(([name, value]) => (value === null ? "" : `<dt>${name}</dt><dd>${esc(value)}</dd>`)).join("")}</dl>`;

/** Asks for a sign-in to GitHub, which the page needs before its button can do anything. */
function signInPage(title: string, before: string, tenant: string, ticket: string, s: SignIn, url: URL): Response {
  const who = s.wants === null ? "with the account the passkey belongs to" : `as <strong>@${esc(s.wants)}</strong>`;
  return page(
    title,
    `${before}
<p>First sign in to GitHub ${who}. This only shows who you are: Tofugraph reads your user name, and does not keep the access that GitHub gives it.</p>
<p><a class="button" href="${esc(signInLink(url.origin, tenant, ticket))}">Sign in to GitHub</a></p>
<p class="small">If GitHub says that the page was not found, the GitHub App of this server is private and your account may not use it. Tell the person who sent you this link.</p>`,
  );
}

const RECOVER = "Try again, or run the command again for a new link.";

async function passkeyPage(req: Request, tenant: string, ticket: string, url: URL, env: Env): Promise<Response> {
  const l = ticket ? ((await env.TENANT.getByName(tenant).passkeyPage(ticket, url.origin, cookie(req, SIGNED_COOKIE))) as LinkView | null) : null;
  if (!l) return linkGone();
  if (l.type === "invite") return invitePage(l, tenant, ticket, url);
  if (l.type === "approve") return approvePage(l, tenant, ticket, url);
  const { title, label, ask } = linkText(l, tenant);
  const first = facts([["Tenant", tenant], ["Asked by", l.actor], ["Passkey", l.name], ["Signed in as", l.signIn?.as ? `@${l.signIn.as}` : null]]);
  if (!l.passkeys && !(l.root && l.action.type === "add")) {
    return page(title, `${first}\n${ask}\n<p class="notice">No passkey is registered for ${esc(url.hostname)}, so this needs the root key.</p>`);
  }
  if (l.signIn && l.signIn.as === null) return signInPage(title, first, tenant, ticket, l.signIn, url);
  return page(title, first, { act: { label, ask, post: url.pathname, body: { ticket }, recover: RECOVER } });
}

/** What the page of a link says of its action. */
function linkText(l: Extract<LinkView, { type: "link" }>, tenant: string): { title: string; label: string; ask: string } {
  const a: LinkAction = l.action;
  const name = `<strong>@${esc(l.signIn?.as ?? "")}</strong>`;
  if (a.type === "add") {
    return {
      title: "Register a passkey",
      label: l.root ? "Create the passkey" : "Continue with a passkey",
      ask: `<p>Once it is registered, this passkey will confirm applies for the pull requests of ${esc(tenant)}, and allow changes to its passkeys and settings.</p>${
        l.signIn?.as ? `\n<p>It will belong to ${name}, and confirm plans only in repositories that ${name} can write to.</p>` : ""
      }${l.root ? "" : `\n<p id="step" role="status">Step 1 of 2: use a passkey that is already registered.</p>`}`,
    };
  }
  if (a.type === "link") {
    return {
      title: "Link a passkey to GitHub",
      label: `Link it to @${l.signIn?.as ?? ""}`,
      ask: `<p>Passkey ${esc(l.name ?? "")} will belong to ${name}: confirmations will show that name, and it will confirm plans only in repositories that ${name} can write to. Use that passkey to go on.</p>`,
    };
  }
  if (a.type === "remove") {
    return {
      title: "Remove a passkey",
      label: "Remove it with a passkey",
      ask: `${l.last === null ? "" : `<p class="notice">This is the last passkey for ${esc(l.last)}. Without it nothing can be confirmed there, and registering another one needs the root key.</p>\n`}${l.short === null ? "" : `<p class="notice">A rule of ${esc(tenant)} asks for confirmations by ${l.short} ${l.short === 1 ? "person" : "people"}. Without this passkey, fewer have one, so what that rule covers cannot be applied until someone else joins.</p>\n`}<p>Plans that only this passkey confirmed must be confirmed again. Use a registered passkey to go on.</p>`,
    };
  }
  if (a.config.require.includes("confirmed")) {
    return {
      title: "Change who must confirm",
      label: "Change it with a passkey",
      ask: `<p class="notice">These settings change who must confirm the plans of ${esc(tenant)} before they apply. Plans that are open now must be made and confirmed again.</p>
${settingsHtml(a.replaces, a.config)}`,
    };
  }
  return {
    title: "Stop requiring confirmations",
    label: "Stop requiring confirmations",
    ask: `<p class="notice">With these settings, pull requests of ${esc(tenant)} apply without a passkey confirmation, unless their repository asks for one.</p>
${settingsHtml(a.replaces, a.config)}`,
  };
}

/** The page of an invitation, for the person who is invited. */
function invitePage(i: Extract<LinkView, { type: "invite" }>, tenant: string, ticket: string, url: URL): Response {
  // The code is not shown again: someone else may have used the invitation first, and the person it was for must not
  // read out the code of that passkey.
  if (!i.signIn) {
    return page(
      "Invitation used",
      `<p>A passkey was made with this invitation, and it waits for an approval. Its code was shown only once.</p>
<p>If you made it and did not note the code, ask the person who invited you for a new invitation. <strong>If you did not make it, tell them now, so that they do not approve it.</strong></p>`,
      { status: 410 },
    );
  }
  const title = "Create your passkey";
  const first = facts([["Tenant", tenant], ["Invited by", i.actor], ["Passkey", i.name], ["Signed in as", i.signIn.as ? `@${i.signIn.as}` : null]]);
  if (i.signIn.as === null) return signInPage(title, first, tenant, ticket, i.signIn, url);
  return page(title, first, {
    act: {
      label: "Create the passkey",
      ask: `<p>With this passkey you will confirm applies for the pull requests of ${esc(tenant)}, once the person who invited you approved it. You then see a code to tell them.</p>`,
      post: url.pathname,
      body: { ticket },
      recover: "Try again, or open your invitation again.",
    },
  });
}

/** The page that approves the passkey made with an invitation. */
function approvePage(a: Extract<LinkView, { type: "approve" }>, tenant: string, ticket: string, url: URL): Response {
  const title = "Approve a passkey";
  const cancel = `<code>tofugraph passkeys remove ${esc(a.id)}</code>`;
  const first = facts([["Tenant", tenant], ["Invited by", a.actor], ["Passkey", a.name], ["GitHub account", `@${a.made?.login ?? a.github}`], ["Created", a.made && when(a.made.at)]]);
  if (!a.made) {
    return page(title, `${first}\n<p>@${esc(a.github)} has not used the invitation yet. Open this page again once they tell you their code.</p>\n<p class="small">To withdraw the invitation, run ${cancel}.</p>`);
  }
  if (!a.passkeys) return page(title, `${first}\n<p class="notice">No passkey is registered for ${esc(url.hostname)}, so nobody can approve this one.</p>`);
  return page(title, first, {
    act: {
      label: "Approve with your passkey",
      ask: `<p>Ask @${esc(a.made.login)} for the code that their page showed, in a call or in person. Approve only if it is this one:</p>
<p class="code">${esc(a.made.code)}</p>
<p>Once approved, this passkey can confirm applies for the pull requests of ${esc(tenant)}, and allow changes to its passkeys and settings.</p>
<p class="small">If the code differs, someone else made this passkey: do not approve it, and run ${cancel}.</p>`,
      post: url.pathname,
      body: { ticket },
      recover: "Try again, or invite them again.",
    },
  });
}
