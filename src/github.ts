// The Worker's GitHub endpoints: creating the GitHub App from a manifest,
// linking installations to tenants, and receiving webhooks.

import type { Env } from "./env";
import { appJwt, GitHub, githubUrls, importPrivateKey, verifyWebhook } from "./lib/github";
import { error, json } from "./lib/http";
import type { GitHubApp } from "./do/root";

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

const appCache = { app: null as GitHubApp | null, exp: 0 };

async function gitHubApp(env: Env): Promise<GitHubApp | null> {
  if (appCache.exp > Date.now()) return appCache.app;
  appCache.app = await env.ROOT.getByName("root").gitHubApp();
  appCache.exp = Date.now() + 60_000;
  return appCache.app;
}

type Ticket = Record<string, string | boolean | null>;

async function ticketData(env: Env, secret: string, kind: "setup" | "install", consume: boolean): Promise<Ticket | null> {
  if (!secret) return null;
  const t = await env.ROOT.getByName("root").takeTicket(secret, kind, consume);
  return t ? (JSON.parse(t) as Ticket) : null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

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
    const app = await gitHubApp(env);
    if (!app) return error(404, "no GitHub App is set up");
    const body = new Uint8Array(await req.arrayBuffer());
    if (!(await verifyWebhook(app.webhook_secret, body, req.headers.get("x-hub-signature-256")))) return error(401, "bad signature");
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
    await env.TENANT.getByName(tenant).githubEvent(delivery, { name, payload });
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
    const a = (await res.json()) as { id: number; slug: string; owner: { login: string }; html_url: string; pem: string; webhook_secret: string };
    await root.saveGitHubApp(
      { app_id: a.id, slug: a.slug, owner: a.owner.login, html_url: a.html_url, public_url: String(t.public_url), private_key: a.pem, webhook_secret: a.webhook_secret },
      String(t.actor),
    );
    appCache.exp = 0;
    return page(
      "GitHub App created",
      `<p>The App <a href="${esc(a.html_url)}">${esc(a.slug)}</a> is ready. Install it for a tenant with:</p><p><code>tofugraph github install --tenant NAME --account ACCOUNT</code></p>`,
    );
  }

  if (path === "/github/installed" && req.method === "GET") {
    const ticket = url.searchParams.get("state") ?? "";
    const id = Number(url.searchParams.get("installation_id"));
    const t = await ticketData(env, ticket, "install", false);
    if (!t) return page("Almost done", "<p>To use this installation, link it to a tenant with <code>tofugraph github install --tenant NAME --account ACCOUNT</code> and open the link it prints.</p>", 400);
    if (!Number.isInteger(id) || id <= 0) return page("Missing installation", "<p>GitHub did not say which installation this is.</p>", 400);
    const app = await gitHubApp(env);
    if (!app) return page("No GitHub App", "<p>Run <code>tofugraph github setup</code> first.</p>", 400);
    let account: string;
    try {
      const jwt = await appJwt(app.app_id, await importPrivateKey(app.private_key));
      const inst = await new GitHub(urls.api, `Bearer ${jwt}`).json<{ account: { login: string } }>("GET", `/app/installations/${id}`);
      account = inst.account.login;
    } catch (e) {
      return page("Unknown installation", `<p>${esc((e as Error).message)}</p>`, 400);
    }
    // The link was made for one account; an installation elsewhere does not belong to this tenant.
    if (account.toLowerCase() !== String(t.account).toLowerCase()) {
      return page("Wrong account", `<p>This link installs the App on <code>${esc(String(t.account))}</code>, but the installation is on <code>${esc(account)}</code>.</p>`, 403);
    }
    const tenant = String(t.tenant);
    const r = await root.linkInstallation(id, tenant, account);
    if ("error" in r) return page("Already linked", `<p>${esc(r.error)}.</p>`, 409);
    await root.takeTicket(ticket, "install", true);
    await env.TENANT.getByName(tenant).recordAudit(String(t.actor), "github.install", String(id), account);
    return page(
      "Installed",
      `<p>Pull requests in <code>${esc(account)}</code> now run for tenant <code>${esc(tenant)}</code>. Add the workflow to each repository with <code>tofugraph github workflow</code>, and describe its projects in <code>.tofugraph.yml</code>.</p>`,
    );
  }

  return error(404, "not found");
}
