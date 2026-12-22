// The Worker's pages for passkeys: confirming a pull request's plans, and the links that register or remove a passkey
// or change the settings that require one. A page needs no API key: its link is unguessable, and what it does is
// allowed by the passkey that signs, which the tenant's object checks.

import type { Env } from "./env";
import type { ConfirmPage } from "./do/orchestrator";
import { randomSecret } from "./lib/crypto";
import { githubUrls } from "./lib/github";
import { drainRefused, HttpError, json } from "./lib/http";
import { validTenant } from "./lib/names";
import { cutBy, safeLink } from "./lib/orch/render";

/** The page of a passkey link's ticket. */
export const passkeyLink = (origin: string, tenant: string, ticket: string) => `${origin}/ui/passkeys/${encodeURIComponent(tenant)}?ticket=${encodeURIComponent(ticket)}`;

/** The largest request a page sends: a browser's answer is a few kilobytes. */
const MAX_BODY = 64 * 1024;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:3rem auto;padding:0 1rem}
h1{font-size:1.6rem}h2{font-size:1.15rem;margin:2rem 0 .25rem}
pre{padding:.75rem;border:1px solid #8886;border-radius:.4rem;overflow:auto;max-height:32rem;font-size:.85rem;line-height:1.4}
code,pre{font-family:ui-monospace,monospace}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{opacity:.7}dd{margin:0;overflow-wrap:anywhere}
button{font:inherit;font-weight:600;padding:.6rem 1.2rem;cursor:pointer}
.notice{border-left:.3rem solid #c80;padding:.25rem .75rem}
.small{opacity:.75;font-size:.9rem}`;

/**
 * Asks the server what to ask the browser, asks the browser's passkey, and sends its answer back. When the server
 * then wants a new passkey made, that waits for another press: browsers ask for a passkey only on one.
 */
const SCRIPT = `
const at = document.body.dataset, button = document.querySelector("button"), says = document.querySelector("#says");
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const body = JSON.parse(at.body);
let next = null;
async function send(step, more) {
  const res = await fetch(at.post + "/" + step, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, ...more }) });
  const r = await res.json().catch(() => ({ error: "The server's answer could not be read." }));
  if (res.status === 409 && at.reload) location.replace(at.post + "?changed");
  if (!res.ok) throw new Error(r.error);
  return r;
}
async function ask({ kind, options: o }) {
  const publicKey = { ...o, challenge: bytes(o.challenge) };
  if (kind === "create") {
    publicKey.user = { ...o.user, id: bytes(o.user.id) };
    publicKey.excludeCredentials = o.excludeCredentials.map((c) => ({ ...c, id: bytes(c.id) }));
  }
  const c = await navigator.credentials[kind]({ publicKey });
  const response = { clientDataJSON: text(c.response.clientDataJSON) };
  for (const k of ["attestationObject", "authenticatorData", "signature"]) if (c.response[k]) response[k] = text(c.response[k]);
  return { id: c.id, rawId: text(c.rawId), type: c.type, response };
}
button.addEventListener("click", async () => {
  button.disabled = true;
  says.textContent = "Waiting for the passkey…";
  let made = null;
  try {
    if (!window.PublicKeyCredential) throw new Error("This browser cannot use passkeys here.");
    const asked = next ?? (await send("options", {}));
    const answer = await ask(asked);
    next = null;
    if (asked.kind === "create") made = { rpId: asked.options.rp.id, credentialId: answer.id };
    const r = await send("answer", { answer });
    if (r.next) {
      next = { kind: "create", options: r.next };
      says.textContent = "Now create the new passkey.";
      button.textContent = "Create the new passkey";
      button.disabled = false;
      return;
    }
    says.textContent = r.done;
    button.remove();
  } catch (e) {
    // The browser is told to forget a passkey that it made and the server refused.
    if (made && PublicKeyCredential.signalUnknownCredential) PublicKeyCredential.signalUnknownCredential(made).catch(() => {});
    says.textContent = e.name === "NotAllowedError" ? "The passkey was not used. Try again." : e.name === "InvalidStateError" ? "This device already has a registered passkey." : e.message;
    button.disabled = false;
  }
});`;

/** What the page's button sends: body with each request, to post; reload opens the page again when what it shows changed. */
interface Act {
  label: string;
  post: string;
  body: Record<string, string>;
  reload?: boolean;
}

function page(title: string, body: string, act: Act | null = null, status = 200): Response {
  const nonce = randomSecret();
  const data = act ? ` data-post="${esc(act.post)}" data-body="${esc(JSON.stringify(act.body))}"${act.reload ? ' data-reload="1"' : ""}` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)} · Tofugraph</title>
<style nonce="${nonce}">${STYLE}</style></head><body${data}><h1>${esc(title)}</h1>
${body}${act ? `\n<p><button type="button">${esc(act.label)}</button></p>\n<p id="says" role="status"></p>\n<script nonce="${nonce}">${SCRIPT}</script>` : ""}
</body></html>`;
  return new Response(html, {
    status,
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

const notFound = () => page("Page not found", "<p>Open the link in the pull request's Tofugraph comment again.</p>", null, 404);

/** Reads what a page sent. Only the page itself may send it: another site's page cannot make the browser say this origin. */
async function pageBody(req: Request, url: URL): Promise<Record<string, unknown>> {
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
    const r =
      step === "options"
        ? await (id ? t.confirmOptions(id, body.set, url.origin) : t.passkeyOptions(ticket, url.origin))
        : await (id ? t.confirmAnswer(id, body.answer, url.origin) : t.passkeyAnswer(ticket, body.answer, url.origin));
    if ("error" in r) throw new HttpError(r.status, r.error);
    return json(id && step === "options" ? { kind: "get", ...r } : r, 200, { "cache-control": "no-store" });
  }
  if (!id) return passkeyPage(tenant, url.searchParams.get("ticket") ?? "", url, env);
  const p = (await t.confirmPage(id, url.origin)) as ConfirmPage | null | { status: number; error: string };
  if (!p) return notFound();
  if ("error" in p) return page("Not available", `<p>${esc(p.error)}</p>`, null, p.status);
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
    ? `Read the whole plan in its <a href="${esc(log)}" target="_blank" rel="noopener">log</a> before you confirm it.`
    : "The server knows no log to read the rest in, so do not confirm this plan unless you have read the rest elsewhere.";
  return `<p class="notice">${what} ${where}</p>\n`;
}

function confirmPage(tenant: string, p: ConfirmPage, url: URL, github: string): Response {
  const pull = `${github}/${p.repo}/pull/${p.number}`;
  const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
  const parts: string[] = [];
  if (url.searchParams.has("changed") && p.set) parts.push(`<p class="notice">The plans changed since you opened this page. Review them again.</p>`);
  parts.push(`<dl><dt>Pull request</dt><dd><a href="${esc(pull)}">${esc(p.repo)} #${p.number}</a></dd>
<dt>Commit</dt><dd><code>${esc(p.sha)}</code></dd><dt>Tenant</dt><dd>${esc(tenant)}</dd>
<dt>Changes</dt><dd><a href="${esc(`${pull}/files`)}" target="_blank" rel="noopener">Review the diff on GitHub</a></dd></dl>`);
  for (const x of p.projects) {
    const s = x.summary;
    const counts = [`+${s.add} ~${s.change} -${s.destroy}`, s.import ? `${s.import} to import` : "", s.outputs ? `${s.outputs} ${s.outputs === 1 ? "output" : "outputs"} changed` : ""].filter(Boolean).join(", ");
    const log = safeLink(x.log_url);
    parts.push(`<h2>${esc(x.name)}</h2>
<p>${esc(`${x.state}/${x.workspace}`)}, from <code>${esc(x.dir || ".")}</code>: <strong>${esc(counts)}</strong>${log ? ` (<a href="${esc(log)}" target="_blank" rel="noopener">log</a>)` : ""}</p>
${x.closed ? `<p class="notice">This plan is no longer open. Comment <code>tofugraph plan</code> on the pull request.</p>` : ""}
${missingOutput(x.output, log)}${x.output === null ? "" : `<pre tabindex="0">${esc(x.output)}</pre>`}`);
  }
  for (const c of p.confirmed) parts.push(`<p>${esc(c.project)} was confirmed with passkey ${esc(c.by)} on ${esc(new Date(c.at).toISOString().slice(0, 16).replace("T", " "))} UTC.</p>`);
  const rest = p.others.filter((n) => !p.confirmed.some((c) => c.project === n));
  if (rest.length) parts.push(`<p class="small">Not part of this confirmation, because they have no plan that waits for one: ${esc(rest.join(", "))}.</p>`);
  if (!p.set) {
    parts.push(`<p>${p.open ? (p.projects.length ? "These plans cannot be confirmed as they are." : "No plan waits for a confirmation.") : "This pull request is closed."}</p>`);
    return page("Confirm plans", parts.join("\n"));
  }
  if (!p.passkeys) {
    parts.push(`<p class="notice">No passkey is registered for ${esc(url.hostname)}. Someone with the root key registers one with <code>tofugraph passkeys add</code>.</p>`);
    return page("Confirm plans", parts.join("\n"));
  }
  parts.push(`<p>Your passkey confirms exactly these plans of this commit: ${esc(names(p.projects))}. A new commit or a new plan needs a new confirmation. Confirming applies nothing yet.</p>
<p class="small">The plan's output was printed by a job that runs the pull request's code, so review the diff too.</p>`);
  return page("Confirm plans", parts.join("\n"), { label: "Confirm with a passkey", post: url.pathname, body: { set: p.set }, reload: true });
}

// ---- managing passkeys ----------------------------------------------------------

async function passkeyPage(tenant: string, ticket: string, url: URL, env: Env): Promise<Response> {
  const l = ticket ? await env.TENANT.getByName(tenant).passkeyPage(ticket, url.origin) : null;
  if (!l) return page("Link expired", "<p>This link expired or was already used. Run the command that printed it again.</p>", null, 410);
  const a = l.action;
  const parts = [`<dl><dt>Tenant</dt><dd>${esc(tenant)}</dd><dt>Asked by</dt><dd>${esc(l.actor)}</dd>${l.name === null ? "" : `<dt>Passkey</dt><dd>${esc(l.name)}</dd>`}</dl>`];
  let title: string;
  let label = "Continue with a passkey";
  if (a.type === "add") {
    title = "Register a passkey";
    parts.push(`<p>This passkey will be able to confirm the applies of ${esc(tenant)}'s pull requests, and changes to its passkeys.</p>`);
    if (l.root) label = "Create the passkey";
    else parts.push("<p>First use a passkey that is already registered. Then create the new one.</p>");
  } else if (a.type === "remove") {
    title = "Remove a passkey";
    parts.push("<p>Plans that only this passkey confirmed must be confirmed again. Use a registered passkey to go on.</p>");
    label = "Remove it with a passkey";
  } else {
    title = "Stop requiring confirmations";
    const pretty = (s: string | null) => {
      try {
        return JSON.stringify(JSON.parse(s ?? "{}"), null, 2);
      } catch {
        return s ?? "";
      }
    };
    parts.push(`<p>With these settings, pull requests of ${esc(tenant)} apply without a passkey confirmation, unless their repository asks for one.</p>
<h2>New settings</h2><pre tabindex="0">${esc(JSON.stringify(a.config, null, 2))}</pre><h2>Settings now</h2><pre tabindex="0">${esc(pretty(a.replaces))}</pre>`);
    label = "Change the settings with a passkey";
  }
  if (!l.passkeys && !(l.root && a.type === "add")) {
    parts.push(`<p class="notice">No passkey is registered for ${esc(url.hostname)}, so this needs the root key.</p>`);
    return page(title, parts.join("\n"));
  }
  return page(title, parts.join("\n"), { label, post: url.pathname, body: { ticket } });
}
