// The Worker's GitHub endpoints: creating the GitHub App from a manifest,
// linking installations to tenants, and receiving webhooks.

import type { Env } from "./env";
import { randomSecret, sha256Hex } from "./lib/crypto";
import { appJwt, GitHub, GitHubError, githubUrls, importPrivateKey, verifyWebhook, type GitHubUrls } from "./lib/github";
import { cookie, error, json, setCookie } from "./lib/http";
import { validTenant } from "./lib/names";
import { slimPayload } from "./lib/orch/events";
import type { GitHubApp, TicketKind } from "./do/root";
import { linkGone, page as passkeyPage, passkeyLink, SIGNED_COOKIE, signInLink } from "./ui";

const EVENTS = ["pull_request", "issue_comment", "workflow_run"];
const PERMISSIONS = {
  actions: "write",
  contents: "read",
  issues: "write",
  members: "read",
  metadata: "read",
  pull_requests: "write",
  statuses: "write",
  checks: "read",
};

const appCache = { app: null as GitHubApp | null, exp: 0, read: 0 };

/**
 * The GitHub App, kept for a minute. Another isolate may have replaced it since: fresh reads it from the root
 * object, for the steps that must check a link against the App as it is now.
 */
async function gitHubApp(env: Env, fresh = false): Promise<GitHubApp | null> {
  if (!fresh && appCache.exp > Date.now()) return appCache.app;
  appCache.app = await env.ROOT.getByName("root").gitHubApp();
  appCache.read = Date.now();
  appCache.exp = appCache.read + 60_000;
  return appCache.app;
}

type Ticket = Record<string, string | number | boolean | null>;

async function ticketData(env: Env, secret: string, kind: TicketKind, consume: boolean): Promise<Ticket | null> {
  if (!secret) return null;
  const t = await env.ROOT.getByName("root").takeTicket(secret, kind, consume);
  return t ? (JSON.parse(t) as Ticket) : null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The cookie that ties linking an installation to the browser that
 * started it: the sign-in and the confirmation must come back to the same
 * browser, so a link opened by someone else cannot finish in theirs.
 */
const LINK_COOKIE = "tg_link";

const linkCookie = (publicUrl: string, value: string, maxAge: number) => setCookie(publicUrl, LINK_COOKIE, value, "/github", maxAge);

/**
 * The cookie that ties a sign-in for a passkey to the browser that started it: the ticket of the passkey's link and a
 * random value, of which the server keeps only the SHA-256.
 */
const PASSKEY_COOKIE = "tg_passkey";

/** The SHA-256 of a PKCE code verifier, as a code challenge (RFC 7636). */
async function codeChallenge(verifier: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What anyone who has not shown that they administer an installation's account sees when linking fails. */
const NOT_LINKED = () =>
  page(
    "Not linked",
    "<p>GitHub did not confirm that you administer the account of this installation, so it was not linked. Open the link from <code>tofugraph github install</code> again, in the browser you install the App with.</p>",
    403,
  );

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem}code{background:#f2f2f2;padding:.1rem .3rem}</style>
</head><body><h1>${esc(title)}</h1>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store" } },
  );
}

/** The App manifest. See https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest */
export function manifest(publicUrl: string, name: string, isPublic: boolean) {
  return {
    name,
    url: publicUrl,
    hook_attributes: { url: `${publicUrl}/github/webhook`, active: true },
    redirect_url: `${publicUrl}/github/created`,
    setup_url: `${publicUrl}/github/installed`,
    setup_on_update: false,
    // The person who links an installation to a tenant signs in with the App, to show that they administer the installation's account.
    callback_urls: [`${publicUrl}/github/authorized`],
    request_oauth_on_install: false,
    public: isPublic,
    default_permissions: PERMISSIONS,
    default_events: EVENTS,
  };
}

export async function handleGitHub(req: Request, url: URL, env: Env): Promise<Response> {
  const urls = githubUrls(env);
  const root = env.ROOT.getByName("root");
  const path = url.pathname;

  if (path === "/github/webhook" && req.method === "POST") {
    let app = await gitHubApp(env);
    const body = new Uint8Array(await req.arrayBuffer());
    const signature = req.headers.get("x-hub-signature-256");
    // A delivery signed with another secret may come from an App that replaced the one kept here. It is read again
    // at most every few seconds, so that bad signatures do not each reach the root object.
    if ((!app || !(await verifyWebhook(app.webhook_secret, body, signature))) && Date.now() - appCache.read > 5_000) app = await gitHubApp(env, true);
    if (!app) return error(404, "no GitHub App is set up");
    if (!(await verifyWebhook(app.webhook_secret, body, signature))) return error(401, "bad signature");
    const name = req.headers.get("x-github-event") ?? "";
    const delivery = req.headers.get("x-github-delivery") ?? "";
    const payload = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
    const installation = (payload.installation as { id?: number } | undefined)?.id;
    if (name === "ping" || !installation) return json({ ok: true });
    if (name === "installation" && payload.action === "deleted") {
      await root.removeInstallation(installation);
      return json({ ok: true });
    }
    const tenant = await root.installationTenant(installation);
    if (!tenant) return json({ ok: true, ignored: "this installation is not linked to a tenant" }, 202);
    // Only the fields that are read go on, however large GitHub's payload was.
    await env.TENANT.getByName(tenant).githubEvent(delivery, { name, payload: slimPayload(payload) });
    return json({ ok: true }, 202);
  }

  if (path === "/github/setup" && req.method === "GET") {
    const ticket = url.searchParams.get("ticket") ?? "";
    const t = await ticketData(env, ticket, "setup", false);
    if (!t) return page("Link expired", "<p>Run <code>tofugraph github setup</code> again.</p>", 400);
    const m = manifest(String(t.public_url), String(t.name), !!t.public);
    const target = t.org ? `${urls.web}/organizations/${encodeURIComponent(String(t.org))}/settings/apps/new` : `${urls.web}/settings/apps/new`;
    return page(
      "Create the Tofugraph GitHub App",
      `<p>GitHub will ask you to confirm the new App <code>${esc(String(t.name))}</code>${t.org ? ` for <code>${esc(String(t.org))}</code>` : ""}.</p>
<form id="f" method="post" action="${esc(target)}?state=${encodeURIComponent(ticket)}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(m))}"><button type="submit">Continue to GitHub</button></form>
<script>document.getElementById("f").submit()</script>`,
    );
  }

  if (path === "/github/created" && req.method === "GET") {
    const ticket = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const t = await ticketData(env, ticket, "setup", true);
    if (!t || !code) return page("Link expired", "<p>Run <code>tofugraph github setup</code> again.</p>", 400);
    const res = await fetch(`${urls.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "tofugraph" },
    });
    if (!res.ok) return page("GitHub refused the App", `<p>${esc(await res.text())}</p>`, 502);
    const a = (await res.json()) as {
      id: number;
      slug: string;
      owner: { login: string };
      html_url: string;
      pem: string;
      webhook_secret: string;
      client_id: string;
      client_secret: string;
    };
    const saved = await root.saveGitHubApp(
      {
        app_id: a.id,
        slug: a.slug,
        owner: a.owner.login,
        html_url: a.html_url,
        public_url: String(t.public_url),
        private_key: a.pem,
        webhook_secret: a.webhook_secret,
        client_id: a.client_id ?? null,
        client_secret: a.client_secret ?? null,
      },
      String(t.actor),
      typeof t.replace === "number" ? t.replace : null,
    );
    appCache.exp = 0;
    if ("error" in saved) return page("App not saved", `<p>${esc(saved.error)}, so the new App was not saved. Delete it on GitHub, and run <code>tofugraph github setup</code> again.</p>`, 409);
    return page(
      "GitHub App created",
      `<p>The App <a href="${esc(a.html_url)}">${esc(a.slug)}</a> is ready. Install it for a tenant with:</p><p><code>tofugraph github install --tenant NAME --account ACCOUNT</code></p>`,
    );
  }

  // After installing, GitHub sends the person here with the installation's id. Anyone can make up that id, so
  // before linking it they sign in with the App, and /github/authorized checks that they administer its account.
  if (path === "/github/installed" && req.method === "GET") {
    const ticket = url.searchParams.get("state") ?? "";
    const id = Number(url.searchParams.get("installation_id"));
    const t = await ticketData(env, ticket, "install", false);
    if (!t) return page("Almost done", "<p>To use this installation, link it to a tenant with <code>tofugraph github install --tenant NAME --account ACCOUNT</code> and open the link it prints.</p>", 400);
    if (!Number.isInteger(id) || id <= 0) return page("Missing installation", "<p>GitHub did not say which installation this is.</p>", 400);
    const app = await gitHubApp(env, true);
    if (!app) return page("No GitHub App", "<p>Run <code>tofugraph github setup</code> first.</p>", 400);
    if (t.app_id !== app.app_id) return page("Link expired", "<p>The GitHub App was replaced since this link was made. Open the link from <code>tofugraph github install</code> again.</p>", 400);
    if (!app.client_id || !app.client_secret) {
      return page("GitHub App too old", "<p>This GitHub App was created without the sign-in that confirms who links an installation. Replace it with <code>tofugraph github setup --replace</code>.</p>", 409);
    }
    const bind = randomSecret();
    const verifier = randomSecret() + randomSecret();
    const auth = await root.createTicket("authorize", {
      install: await sha256Hex(ticket),
      installation_id: id,
      bind: await sha256Hex(bind),
      verifier,
      app_id: app.app_id,
    });
    const to = await authorizeUrl(urls, app, auth, verifier);
    return new Response(null, {
      status: 302,
      headers: { location: to.toString(), "cache-control": "no-store", "set-cookie": linkCookie(app.public_url, bind, 600) },
    });
  }

  if (path === "/github/passkey" && req.method === "GET") return startPasskeySignIn(url, env, urls);

  // GitHub sends the person back here after they signed in. Until they are shown to administer the installation's
  // account, every failure looks the same and says nothing about the installation.
  if (path === "/github/authorized" && req.method === "GET") {
    const state = url.searchParams.get("state") ?? "";
    const auth = await ticketData(env, state, "authorize", true);
    const passkey = auth ? null : await ticketData(env, state, "passkey", true);
    if (passkey) return finishPasskeySignIn(req, url, env, urls, passkey);
    if (!auth) return page("Sign-in expired", "<p>This sign-in to GitHub took too long or was already used. Open the link that brought you to it again.</p>", 400);
    const bind = cookie(req, LINK_COOKIE);
    if (!bind || (await sha256Hex(bind)) !== auth.bind) return NOT_LINKED();
    const id = Number(auth.installation_id);
    const code = url.searchParams.get("code") ?? "";
    const app = await gitHubApp(env, true);
    if (!code || !app?.client_id || !app.client_secret || app.app_id !== auth.app_id) return NOT_LINKED();
    let user: string;
    let account: string;
    try {
      const token = await userToken(urls, app, code, String(auth.verifier));
      const asUser = new GitHub(urls.api, `Bearer ${token}`);
      user = (await asUser.json<{ login: string }>("GET", "/user")).login;
      const jwt = await appJwt(app.app_id, await importPrivateKey(app.private_key));
      const inst = await new GitHub(urls.api, `Bearer ${jwt}`).json<{ account: { login: string; type: string } }>("GET", `/app/installations/${id}`);
      account = inst.account.login;
      if (!(await administers(asUser, user, inst.account))) return NOT_LINKED();
    } catch (e) {
      console.error("confirming who links installation", id, e);
      return NOT_LINKED();
    }
    // They administer the account, so the names can be shown from here on.
    const install = await root.ticketByHash(String(auth.install), "install");
    if (!install) return page("Link expired", "<p>Open the link from <code>tofugraph github install</code> again.</p>", 400);
    const t = JSON.parse(install) as { tenant: string; account: string };
    // The link was made for one account; an installation elsewhere does not belong to this tenant.
    if (account.toLowerCase() !== t.account.toLowerCase()) {
      return page("Wrong account", `<p>This link installs the App on <code>${esc(t.account)}</code>, but the installation is on <code>${esc(account)}</code>.</p>`, 403);
    }
    const confirm = await root.createTicket("confirm", { install: auth.install, installation_id: id, account, user, bind: auth.bind, app_id: app.app_id });
    return page(
      "Link this installation?",
      `<p>You are signed in on GitHub as <code>@${esc(user)}</code>.</p>
<p>Linking gives tenant <code>${esc(t.tenant)}</code> of this Tofugraph server the pull requests of <code>${esc(account)}</code> in the repositories the App was installed on: their plans and applies run with that tenant's states.</p>
<p>Link only if you asked for this. If someone else sent you this link, close this page.</p>
<form method="post" action="${esc(app.public_url)}/github/link"><input type="hidden" name="confirm" value="${esc(confirm)}"><button type="submit">Link ${esc(account)} to ${esc(t.tenant)}</button></form>`,
    );
  }

  if (path === "/github/link" && req.method === "POST") {
    const form = await req.formData().catch(() => null);
    const confirm = form?.get("confirm");
    const bind = cookie(req, LINK_COOKIE);
    if (typeof confirm !== "string" || !confirm || !bind) return NOT_LINKED();
    const r = await root.completeLink(confirm, await sha256Hex(bind));
    if ("error" in r) return page("Not linked", `<p>The installation was not linked: ${esc(r.error)}. Open the link from <code>tofugraph github install</code> again.</p>`, r.status);
    // The link is in the tenant's audit log before the page says it is done, unless the tenant cannot be reached; then
    // the root object's alarm sends it later.
    await root.sendAudit();
    const res = page(
      "Installed",
      `<p>Pull requests in <code>${esc(r.account)}</code> now run for tenant <code>${esc(r.tenant)}</code>. Add the workflow to each repository with <code>tofugraph github workflow</code>, and describe its projects in <code>.tofugraph.yml</code>.</p>`,
    );
    const app = await gitHubApp(env);
    if (app) res.headers.set("set-cookie", linkCookie(app.public_url, "", 0));
    return res;
  }

  return error(404, "not found");
}

/**
 * Sends the person who opened a passkey's link to sign in to GitHub, for the account the passkey will belong to. The
 * sign-in only shows who they are: its token reads their login and id, and is not kept.
 */
async function startPasskeySignIn(url: URL, env: Env, urls: GitHubUrls): Promise<Response> {
  const tenant = url.searchParams.get("tenant") ?? "";
  const ticket = url.searchParams.get("ticket") ?? "";
  const wanted = ticket && validTenant(tenant) ? await env.TENANT.getByName(tenant).passkeySignIn(ticket) : null;
  if (!wanted) return linkGone();
  const app = await gitHubApp(env, true);
  if (!app?.client_id || !app.client_secret) return passkeyPage("Sign-in not available", "<p>This server has no GitHub App that people can sign in with. Someone with the root key creates one with <code>tofugraph github setup</code>.</p>", { status: 409 });
  // GitHub sends the browser back to the App's address, where the cookie must be.
  if (url.origin !== new URL(app.public_url).origin) return redirect(signInLink(app.public_url, tenant, ticket));
  const value = `${ticket}.${randomSecret()}`;
  const verifier = randomSecret() + randomSecret();
  const state = await env.ROOT.getByName("root").createTicket("passkey", { tenant, bind: await sha256Hex(value), verifier, app_id: app.app_id });
  const to = await authorizeUrl(urls, app, state, verifier);
  if (wanted.wants === null) to.searchParams.set("prompt", "select_account");
  else to.searchParams.set("login", wanted.wants);
  return redirect(to.toString(), setCookie(app.public_url, PASSKEY_COOKIE, value, "/github", 600));
}

/** Takes the person back to the passkey's link once GitHub said who they are. t is the ticket startPasskeySignIn made. */
async function finishPasskeySignIn(req: Request, url: URL, env: Env, urls: GitHubUrls, t: Ticket): Promise<Response> {
  const value = cookie(req, PASSKEY_COOKIE);
  if (!value || (await sha256Hex(value)) !== t.bind) {
    return passkeyPage("Not signed in", "<p>This sign-in was started in another browser. Open the passkey's link again, in the browser that will use the passkey.</p>", { status: 403 });
  }
  const ticket = value.slice(0, value.indexOf("."));
  const tenant = String(t.tenant);
  const app = await gitHubApp(env, true);
  const code = url.searchParams.get("code") ?? "";
  const again = (origin: string) => `<p><a class="button" href="${esc(signInLink(origin, tenant, ticket))}">Try again</a></p>`;
  const failed = () => passkeyPage("Not signed in", `<p>GitHub did not confirm who you are.</p>\n${again(url.origin)}`, { status: 403 });
  if (!code || !app?.client_id || !app.client_secret || app.app_id !== t.app_id) return failed();
  let user: { id: number; login: string };
  try {
    const { id, login } = await new GitHub(urls.api, `Bearer ${await userToken(urls, app, code, String(t.verifier))}`).json<{ id: number; login: string }>("GET", "/user");
    if (!Number.isSafeInteger(id) || !login) throw new Error("GitHub did not say who signed in");
    user = { id, login };
  } catch (e) {
    console.error("signing in for a passkey", e);
    return failed();
  }
  const r = await env.TENANT.getByName(tenant).passkeySignedIn(ticket, user);
  if (!r) return linkGone();
  if ("wants" in r) {
    return passkeyPage(
      "Another GitHub account",
      `<p>This link is for <strong>@${esc(r.wants)}</strong>, and you are signed in to GitHub as <strong>@${esc(user.login)}</strong>. Switch to @${esc(r.wants)} on GitHub, then try again.</p>\n${again(url.origin)}`,
      { status: 403 },
    );
  }
  return redirect(
    passkeyLink(url.origin, tenant, ticket),
    setCookie(app.public_url, SIGNED_COOKIE, r.signed, `/ui/passkeys/${encodeURIComponent(tenant)}`, 600),
    setCookie(app.public_url, PASSKEY_COOKIE, "", "/github", 0),
  );
}

function redirect(to: string, ...cookies: string[]): Response {
  const res = new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  for (const c of cookies) res.headers.append("set-cookie", c);
  return res;
}

/** Where a person signs in to GitHub with the App. state is the ticket that /github/authorized takes. */
async function authorizeUrl(urls: GitHubUrls, app: GitHubApp, state: string, verifier: string): Promise<URL> {
  const to = new URL(`${urls.web}/login/oauth/authorize`);
  to.searchParams.set("client_id", app.client_id!);
  to.searchParams.set("redirect_uri", `${app.public_url}/github/authorized`);
  to.searchParams.set("state", state);
  to.searchParams.set("allow_signup", "false");
  to.searchParams.set("code_challenge", await codeChallenge(verifier));
  to.searchParams.set("code_challenge_method", "S256");
  return to;
}

/** Exchanges the code GitHub sent back after sign-in for a user access token. */
async function userToken(urls: GitHubUrls, app: GitHubApp, code: string, verifier: string): Promise<string> {
  const res = await fetch(`${urls.web}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "tofugraph" },
    body: JSON.stringify({ client_id: app.client_id, client_secret: app.client_secret, code, redirect_uri: `${app.public_url}/github/authorized`, code_verifier: verifier }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) throw new Error(`GitHub did not confirm the sign-in: ${body.error_description ?? body.error ?? res.status}`);
  return body.access_token;
}

/** Whether a user administers a GitHub account: it is theirs, or they are an owner of the organization. */
async function administers(asUser: GitHub, user: string, account: { login: string; type: string }): Promise<boolean> {
  if (account.type !== "Organization") return account.login.toLowerCase() === user.toLowerCase();
  try {
    const m = await asUser.json<{ state: string; role: string }>("GET", `/user/memberships/orgs/${encodeURIComponent(account.login)}`);
    return m.state === "active" && m.role === "admin";
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) return false;
    throw e;
  }
}
