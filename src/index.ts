// The Worker: authenticates requests and routes them to Durable Objects.

import type { Env } from "./env";
import { sha256Hex, timingSafeEqual } from "./lib/crypto";
import { error, HttpError, intParam, json } from "./lib/http";
import { DEFAULT_WORKSPACE, globMatch, validRef, validTenant, type StateRef } from "./lib/names";
import { globError } from "./lib/glob";
import { allows, type Permission, type Principal } from "./lib/roles";
import { backendPermission, pathSegment, pathSegments, stateRoute, validTxId, type BackendOp } from "./lib/access";
import { MASKED, type SearchItem } from "./lib/search";
import { handleMcp, MCP_PATH } from "./mcp";
import { handleGitHub } from "./github";
import { handleUi, passkeyLink } from "./ui";
import { githubUrls, TokenError, verifyActionsToken } from "./lib/github";
import { workflowFile } from "./lib/orch/workflow";
import type { AgentInfo } from "./do/orchestrator";
import { addSummary, type InstanceSummary, type KeyInfo } from "./do/tenant";

export { StateDO } from "./do/state";
export { TenantDO } from "./do/tenant";
export { RootDO } from "./do/root";

declare const __VERSION__: string;
const VERSION = __VERSION__;
/** The runner bundle that pull request jobs download (dist/runner.js), and its SHA-256, set by the build. */
declare const __RUNNER_JS__: string;
declare const __RUNNER_SHA256__: string;

// ---- authentication --------------------------------------------------------

interface Credentials {
  secret: string;
  txId: string | null;
}

/**
 * Reads the API key from the basic-auth password (what the HTTP backend
 * sends) or an "Authorization: Bearer" header. A secret of the form
 * KEY#TXID also names a transaction: reads and writes then go to that
 * transaction instead of the live state. A '#' followed by anything but a
 * transaction id, an empty one included, is refused rather than ignored.
 */
function credentials(req: Request): Credentials | null {
  const h = req.headers.get("authorization") ?? "";
  let secret = "";
  if (h.startsWith("Basic ")) {
    try {
      const dec = atob(h.slice(6).trim());
      secret = dec.slice(dec.indexOf(":") + 1);
    } catch {
      return null;
    }
  } else if (h.startsWith("Bearer ")) {
    secret = h.slice(7).trim();
  }
  if (!secret) return null;
  const i = secret.indexOf("#");
  if (i < 0) return { secret, txId: null };
  const txId = secret.slice(i + 1);
  if (!validTxId(txId)) throw new HttpError(400, "the transaction id after '#' in the password must be 1 to 64 letters, digits, '-' and '_'");
  return { secret: secret.slice(0, i), txId };
}

/** The tenant named in a tgk_ or tgr_ secret, which is <prefix>_<tenant>_<43 characters>. */
function keyTenant(secret: string): string | null {
  if (secret.length < 4 + 1 + 1 + 43 || secret[secret.length - 44] !== "_") return null;
  const tenant = secret.slice(4, -44);
  return validTenant(tenant) ? tenant : null;
}

/** Resolves the agent key of a self-hosted agent, sent as a bearer token. */
async function authenticateAgent(env: Env, req: Request): Promise<{ tenant: string; agent: AgentInfo } | null> {
  const h = req.headers.get("authorization") ?? "";
  const secret = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const tenant = secret.startsWith("tgk_") ? keyTenant(secret) : null;
  if (!tenant) return null;
  const agent = await env.TENANT.getByName(tenant).authenticateAgent(await sha256Hex(secret));
  return agent && { tenant, agent };
}

const cache = new Map<string, { p: Principal | null; exp: number }>();
const CACHE_MS = 60_000;

async function authenticate(env: Env, secret: string): Promise<Principal | null> {
  const hash = await sha256Hex(secret);
  const hit = cache.get(hash);
  if (hit && hit.exp > Date.now()) return hit.p;
  let p: Principal | null = null;
  if (secret.startsWith("tga_")) {
    if (env.TOFUGRAPH_ROOT_KEY_SHA256 && timingSafeEqual(hash, env.TOFUGRAPH_ROOT_KEY_SHA256.trim().toLowerCase())) {
      p = { id: "root", name: "root", tenant: "*", role: "admin" };
    } else {
      p = await env.ROOT.getByName("root").authenticate(hash);
    }
  } else if (secret.startsWith("tgk_") || secret.startsWith("tgr_")) {
    // tgk_ are API keys; tgr_ are the short-lived tokens of pull request runs.
    const tenant = keyTenant(secret);
    if (tenant) {
      const t = env.TENANT.getByName(tenant);
      p = secret.startsWith("tgk_") ? await t.authenticate(hash) : await t.authenticateRunner(hash);
    }
  }
  // Run tokens end with their run, so they are never cached.
  if (secret.startsWith("tgr_")) return p;
  if (cache.size > 10_000) cache.clear();
  cache.set(hash, { p, exp: Date.now() + CACHE_MS });
  return p;
}

function canReach(p: Principal, tenant: string, state?: string, workspace?: string): boolean {
  if (p.tenant !== "*" && p.tenant !== tenant) return false;
  if (state !== undefined && p.states && !p.states.some((g) => globMatch(g, state))) return false;
  if (workspace !== undefined && p.workspace !== undefined && p.workspace !== workspace) return false;
  return true;
}

function need(p: Principal, perm: Permission, tenant: string, state?: string, workspace?: string): void {
  if (!canReach(p, tenant, state, workspace)) {
    throw new HttpError(403, `this API key cannot access ${state ? `state ${tenant}/${state}${workspace ? "/" + workspace : ""}` : `tenant ${tenant}`}`);
  }
  if (!allows(p.role, perm)) throw new HttpError(403, `this API key's role (${p.role}) does not allow this`);
}

/**
 * A pull request run's token is bound to its run, its state and workspace,
 * and its transaction. It may report on its run and use its transaction,
 * and nothing else.
 */
function needOwnRun(p: Principal, parts: readonly string[]): void {
  const [a, t, b, c, d, e] = parts;
  if (p.reportOnly) {
    if (a === "tenants" && t === p.tenant && b === "runs" && `run:${c}` === p.id && d === "report" && parts.length === 5) return;
    throw new HttpError(403, "this run has reported; its token can only repeat that report");
  }
  if (p.tx === undefined) return;
  if (a === "tenants" && t === p.tenant && b === "runs" && `run:${c}` === p.id && (d === "heartbeat" || d === "report") && parts.length === 5) return;
  if (a === "states" && t === p.tenant && d === "transactions" && e === p.tx) return;
  throw new HttpError(403, "a run token can only report on its own run and use its own transaction");
}

/** Creating tenants and admin keys, and setting up the GitHub App, need the root key. */
function needRoot(p: Principal): void {
  if (p.id !== "root") throw new HttpError(403, "this endpoint needs the root key");
}

/** Tenant-wide settings reach every state, so a key limited to some states cannot use them. */
function needAllStates(p: Principal, what: string): void {
  if (p.states) throw new HttpError(403, `this API key is limited to some states, so it cannot ${what}`);
}

/**
 * Whether a key with these states stays within a scope of state globs: each
 * of its globs is one of the scope's, or a plain state name that one of the
 * scope's globs matches.
 */
function withinStates(scope: readonly string[], states: readonly string[] | null): boolean {
  if (states === null || states.length === 0) return false;
  return states.every((g) => scope.includes(g) || (!/[*?]/.test(g) && scope.some((s) => globMatch(s, g))));
}

/** A run as the key may see it: what a tool printed can hold any secret, so a key that may only query is not shown it. */
function runFor<R extends { output: string | null; error: string | null }>(p: Principal, r: R): R {
  if (allows(p.role, "read")) return r;
  return { ...r, output: r.output === null ? null : MASKED, error: r.error === null ? null : MASKED };
}

async function tenantExists(env: Env, p: Principal, tenant: string): Promise<void> {
  // Tenant keys prove the tenant exists; admin keys can name any tenant.
  if (p.tenant === "*" && !(await env.TENANT.getByName(tenant).exists())) throw new HttpError(404, `no such tenant ${tenant}`);
}

/** The origin of the links that ask for a sign-in to GitHub: the GitHub App's, where GitHub sends people back to. */
async function signInOrigin(env: Env): Promise<string> {
  const app = await env.ROOT.getByName("root").gitHubApp();
  if (!app) throw new HttpError(409, "people sign in to GitHub with the server's GitHub App, and none is set up; run tofugraph github setup with the root key");
  if (!app.client_id || !app.client_secret) throw new HttpError(409, `the GitHub App ${app.slug} was created without a sign-in; replace it with tofugraph github setup --replace, using the root key`);
  return new URL(app.public_url).origin;
}

function actorOf(p: Principal): string {
  return p.id === "root" ? "root" : `${p.name} (${p.id})`;
}

// ---- entry point -------------------------------------------------------------

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/healthz") return json({ status: "ok", version: VERSION });
      // The runner holds no secrets; jobs fetch it before they can prove who they are.
      if (url.pathname === "/api/v1/runner.js" && (req.method === "GET" || req.method === "HEAD")) {
        return new Response(req.method === "HEAD" ? null : __RUNNER_JS__, {
          headers: { "content-type": "text/javascript; charset=utf-8", "x-tofugraph-version": VERSION, "x-tofugraph-sha256": __RUNNER_SHA256__, "cache-control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/github/")) return await handleGitHub(req, url, env);
      if (url.pathname.startsWith("/ui/")) return await handleUi(req, url, env);
      const claim = /^\/api\/v1\/tenants\/([^/]+)\/runs\/([^/]+)\/claim$/.exec(url.pathname);
      if (claim && req.method === "POST") return await claimRun(req, env, url, pathSegment(claim[1]!), pathSegment(claim[2]!));
      if (url.pathname.startsWith("/api/v1/agent/")) return await agentApi(req, env, url);
      const creds = credentials(req);
      if (!creds) return unauthorized("an API key is required");
      const p = await authenticate(env, creds.secret);
      if (!p) return unauthorized("invalid API key");
      if (url.pathname === MCP_PATH) return await handleMcp(req, url, p, VERSION, (u, q) => api(new Request(u), u, env, q));
      if (url.pathname.startsWith("/api/v1/")) return await api(req, url, env, p);
      return await backend(req, url, env, p, creds.txId);
    } catch (e) {
      if (e instanceof HttpError) return error(e.status, e.message, e.extra);
      console.error(e);
      return error(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;

function unauthorized(msg: string): Response {
  return error(401, msg, {});
}

// ---- HTTP backend ------------------------------------------------------------

/** Parses /{tenant}/{state}[/{workspace}][/lock]. */
function parseBackendPath(path: string): { ref: StateRef; lock: boolean } | null {
  const segs = path.replace(/^\/+|\/+$/g, "").split("/");
  let lock = false;
  if (segs.length > 2 && segs[segs.length - 1] === "lock") {
    lock = true;
    segs.pop();
  }
  if (segs.length < 2 || segs.length > 3) return null;
  const ref = { tenant: segs[0]!, state: segs[1]!, workspace: segs[2] ?? DEFAULT_WORKSPACE };
  return validRef(ref) ? { ref, lock } : null;
}

async function backend(req: Request, url: URL, env: Env, p: Principal, txId: string | null): Promise<Response> {
  const parsed = parseBackendPath(url.pathname);
  if (!parsed) return error(404, "expected /{tenant}/{state}[/{workspace}][/lock] with names of letters, digits, '.', '-' and '_'");
  const { ref, lock } = parsed;
  const m = req.method;
  let op: BackendOp;
  if (lock) {
    if (m === "LOCK" || m === "POST" || m === "PUT") op = "lock";
    else if (m === "UNLOCK" || m === "DELETE") op = "unlock";
    else if (m === "GET") op = "getlock";
    else return error(405, "method not allowed", {});
  } else {
    if (m === "GET" || m === "HEAD") op = "get";
    else if (m === "POST" || m === "PUT") op = "put";
    else if (m === "DELETE") op = "delete";
    else return error(405, "method not allowed", {});
  }
  const perm = backendPermission(op, !!txId);
  if (!perm) return error(405, "method not allowed", {});
  if (p.reportOnly) throw new HttpError(403, "this run has reported; its token can only repeat that report");
  need(p, perm, ref.tenant, ref.state, ref.workspace);
  if (p.tx !== undefined && txId !== p.tx) throw new HttpError(403, "a run token can only use its own transaction");
  if (perm !== "read") await tenantExists(env, p, ref.tenant);
  const target = new URL(`https://state/backend/${op}`);
  target.search = url.search;
  // Only the headers the state object reads are passed on, so a client cannot set the internal x-tg-* headers.
  const headers = internalHeaders(ref, p);
  for (const h of ["content-length", "content-md5", "content-type"]) {
    const v = req.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  if (txId) headers.set("x-tg-tx", txId);
  const read = op === "get" || op === "getlock";
  const res = await stateStub(env, ref).fetch(new Request(target, { method: m === "HEAD" ? "HEAD" : read ? "GET" : "POST", headers, body: read ? null : req.body }));
  return res;
}

function stateStub(env: Env, ref: StateRef) {
  return env.STATE.getByName(`${ref.tenant}/${ref.state}/${ref.workspace}`);
}

/**
 * Headers that tell a state object which state it is and who is calling:
 * the caller's name for logs, its key id, its role, and for a run token
 * the one transaction it may use.
 */
function internalHeaders(ref: StateRef, p: Principal): Headers {
  const h = new Headers({ "x-tg-ref": JSON.stringify(ref), "x-tg-actor": actorOf(p), "x-tg-principal": p.id, "x-tg-role": p.role });
  if (p.tx !== undefined) h.set("x-tg-bound-tx", p.tx);
  if (p.recoveryOnly) h.set("x-tg-recovery-only", "1");
  if (p.legacyRun) h.set("x-tg-legacy-run", "1");
  // A key limited to some states may not read the tenant's settings, its retention policy among them.
  if (p.states) h.set("x-tg-scoped", "1");
  return h;
}

/**
 * Calls a state object's REST API. Each path segment is encoded on its own
 * and the query is passed on unchanged, so the state object sees the same
 * route and parameters the Worker checked.
 */
async function stateApi(env: Env, ref: StateRef, p: Principal, method: string, path: readonly string[], query: URLSearchParams, body?: { json: unknown } | { raw: ReadableStream | null }): Promise<Response> {
  const target = new URL(`https://state/api/${path.map(encodeURIComponent).join("/")}`);
  target.search = query.toString();
  const headers = internalHeaders(ref, p);
  let b: BodyInit | null = null;
  if (body && "json" in body) {
    headers.set("content-type", "application/json");
    b = JSON.stringify(body.json);
  } else if (body) {
    b = body.raw;
  }
  return stateStub(env, ref).fetch(new Request(target, { method, headers, body: b }));
}

// ---- REST API ---------------------------------------------------------------

async function readJson<T>(req: Request): Promise<T> {
  let v: unknown;
  try {
    v = await req.json();
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
  return finiteJson(v) as T;
}

/** A JSON body, where an empty body counts as {}. */
async function readJsonOrEmpty(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
  return finiteJson(v);
}

/**
 * Refuses a number too large for a double, such as 1e400, which JSON.parse reads as Infinity: written out again to
 * pass it on, it would become null and mean something else.
 */
function finiteJson(v: unknown): unknown {
  const walk = (x: unknown): void => {
    if (typeof x === "number" && !Number.isFinite(x)) throw new HttpError(400, "invalid JSON body: a number is out of range");
    if (x && typeof x === "object") for (const y of Object.values(x)) walk(y);
  };
  walk(v);
  return v;
}

async function api(req: Request, url: URL, env: Env, p: Principal): Promise<Response> {
  const parts = pathSegments(url.pathname.slice("/api/v1/".length));
  const m = req.method;
  const q = url.searchParams;
  const root = env.ROOT.getByName("root");
  const actor = actorOf(p);
  needOwnRun(p, parts);

  if (parts[0] === "whoami" && parts.length === 1 && m === "GET") return json({ id: p.id, name: p.name, tenant: p.tenant, role: p.role, states: p.states ?? null });

  // Tenants and admin keys.
  if (parts[0] === "tenants" && parts.length === 1) {
    if (m === "GET") {
      if (p.tenant !== "*") return json({ tenants: [{ name: p.tenant }] });
      return json({ tenants: await root.listTenants() });
    }
    if (m === "POST") {
      needRoot(p);
      const body = await readJson<{ name?: string }>(req);
      const r = await root.createTenant(String(body.name ?? ""), actor);
      return "error" in r ? error(r.status, r.error) : json(r, 201);
    }
  }
  if (parts[0] === "github" && parts.length === 1 && m === "GET") {
    needRoot(p);
    const app = await root.gitHubApp();
    return json({ app: app && { app_id: app.app_id, slug: app.slug, owner: app.owner, html_url: app.html_url, public_url: app.public_url }, installations: await root.listInstallations() });
  }
  if (parts[0] === "github" && parts[1] === "setup" && parts.length === 2 && m === "POST") {
    needRoot(p);
    const body = await readJson<{ org?: string; name?: string; public?: boolean; replace?: boolean }>(req);
    const name = String(body.name ?? "");
    const cur = await root.gitHubApp();
    // A new App does not have the installations of the old one, so replacing it unlinks them all.
    if (cur && body.replace !== true) {
      return error(409, `the GitHub App ${cur.slug} is already set up; replacing it unlinks every installation, which must then be installed and linked again: pass replace (tofugraph github setup --replace)`);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,33}$/.test(name)) return error(400, "name must be 1 to 34 letters, digits, spaces, '.', '-' and '_'");
    if (body.org !== undefined && (typeof body.org !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(body.org))) return error(400, "org is not a GitHub organization name");
    const ticket = await root.createTicket("setup", { public_url: url.origin, name, org: body.org ?? null, public: !!body.public, actor, replace: cur ? cur.app_id : null });
    return json({ url: `${url.origin}/github/setup?ticket=${encodeURIComponent(ticket)}` }, 201);
  }
  if (parts[0] === "admin-keys") {
    needRoot(p);
    if (parts.length === 1 && m === "GET") return json({ keys: await root.listAdminKeys() });
    if (parts.length === 1 && m === "POST") {
      const body = await readJson<{ name?: string }>(req);
      const r = await root.createAdminKey(String(body.name ?? ""), actor);
      return "error" in r ? error(400, r.error) : json(r, 201);
    }
    if (parts.length === 2 && m === "DELETE") {
      cache.clear();
      return (await root.deleteAdminKey(parts[1]!)) ? new Response(null, { status: 204 }) : error(404, "no such key");
    }
  }

  // Per-tenant endpoints.
  if (parts[0] === "tenants" && parts.length >= 3) {
    const tenant = parts[1]!;
    if (!validTenant(tenant)) return error(404, "no such tenant");
    const t = env.TENANT.getByName(tenant);
    const what = parts[2];
    if (what === "keys") {
      need(p, "admin", tenant);
      await tenantExists(env, p, tenant);
      // A key limited to some states sees and manages only keys limited to states within its own.
      const scope = p.states;
      const manages = (k: KeyInfo) => !scope || (k.role !== "agent" && withinStates(scope, k.states));
      if (parts.length === 3 && m === "GET") return json({ keys: (await t.listKeys()).filter(manages) });
      if (parts.length === 3 && m === "POST") {
        const body = await readJson<{ name?: string; role?: string; states?: string[] | null; repos?: string[] | null }>(req);
        if (scope && (body.role === "agent" || !Array.isArray(body.states) || !withinStates(scope, body.states))) {
          return error(403, `this API key is limited to states ${scope.join(", ")}, so it can only create keys limited to those states (the same globs, or state names they match), and no agent keys`);
        }
        const r = await t.createKey(String(body.name ?? ""), String(body.role ?? ""), body.states ?? null, actor, body.repos ?? null, p.id === "root");
        return "error" in r ? error(r.status ?? 400, r.error) : json(r, 201);
      }
      if (parts.length === 4 && m === "DELETE") {
        const id = parts[3]!;
        if (scope) {
          const k = (await t.listKeys()).find((k) => k.id === id);
          if (!k) return error(404, "no such key");
          if (!manages(k)) return error(403, "this API key is limited to some states, so it can only delete keys limited to states within its own");
        }
        cache.clear();
        return (await t.deleteKey(id, actor)) ? new Response(null, { status: 204 }) : error(404, "no such key");
      }
    }
    if (what === "agents" && parts.length === 3 && m === "GET") {
      need(p, "read", tenant);
      needAllStates(p, "list the tenant's agents");
      return json({ agents: await t.listAgents() });
    }
    if (what === "orchestration" && parts.length === 3) {
      if (m === "GET") {
        need(p, "read", tenant);
        // The settings name the states each repository may use, which a key limited to some states does not see.
        needAllStates(p, "read the tenant's pull request settings");
        const r = await t.orchestrationConfig();
        return "error" in r ? json(r, 409) : json(r);
      }
      if (m === "PUT") {
        need(p, "admin", tenant);
        needAllStates(p, "change the tenant's pull request settings");
        await tenantExists(env, p, tenant);
        const r = await t.setOrchestrationConfig(await readJson(req), actor, p.id === "root");
        if ("error" in r) return error(r.status, r.error);
        if (!("ticket" in r)) return json(r);
        const link = passkeyLink(url.origin, tenant, r.ticket);
        return error(403, `these settings ${r.drops ? "no longer require passkey confirmations" : "change who must confirm plans"}, so a registered passkey must confirm the change; open this link within 10 minutes: ${link}`, { confirm_url: link });
      }
    }
    if (what === "passkeys") {
      need(p, "admin", tenant);
      needAllStates(p, "manage the tenant's passkeys");
      await tenantExists(env, p, tenant);
      const byRoot = p.id === "root";
      if (parts.length === 3 && m === "GET") return json({ passkeys: await t.listPasskeys() });
      if (parts.length === 3 && m === "POST") {
        const body = await readJson<{ name?: unknown; github?: unknown } | null>(req);
        const origin = body?.github === undefined ? url.origin : await signInOrigin(env);
        const r = await t.addPasskey(body?.name, body?.github, actor, byRoot);
        return "error" in r ? error(r.status, r.error) : json({ url: passkeyLink(origin, tenant, r.ticket) }, 201);
      }
      if (parts.length === 5 && parts[4] === "link" && m === "POST") {
        const origin = await signInOrigin(env);
        const r = await t.linkPasskey(parts[3]!, actor);
        return "error" in r ? error(r.status, r.error) : json({ url: passkeyLink(origin, tenant, r.ticket) }, 201);
      }
      if (parts.length === 4 && parts[3] === "invitations" && m === "GET") return json({ invitations: await t.listInvitations() });
      if (parts.length === 4 && parts[3] === "invitations" && m === "POST") {
        const body = await readJson<{ name?: unknown; github?: unknown } | null>(req);
        const origin = await signInOrigin(env);
        const r = await t.invitePasskey(body?.name, body?.github, actor, origin);
        if ("error" in r) return error(r.status, r.error);
        return json({ id: r.id, url: passkeyLink(origin, tenant, r.ticket), approve_url: passkeyLink(origin, tenant, r.approve), expires_at: r.expires_at }, 201);
      }
      if (parts.length === 4 && m === "DELETE") {
        const r = await t.removePasskey(parts[3]!, actor, byRoot);
        if ("error" in r) return error(r.status, r.error);
        return "ticket" in r ? json({ url: passkeyLink(url.origin, tenant, r.ticket) }, 202) : new Response(null, { status: 204 });
      }
    }
    if (what === "github") {
      need(p, "admin", tenant);
      await tenantExists(env, p, tenant);
      const app = await root.gitHubApp();
      if (parts.length === 3 && m === "GET") {
        // The installations cover the tenant's repositories, whatever states they use.
        needAllStates(p, "read the tenant's GitHub installations");
        return json({ app: app && { slug: app.slug, owner: app.owner, html_url: app.html_url }, installations: await root.listInstallations(tenant) });
      }
      if (parts[3] === "install" && parts.length === 4 && m === "POST") {
        needAllStates(p, "install the GitHub App for the tenant");
        if (!app) return error(409, "no GitHub App is set up; run tofugraph github setup with the root key");
        if (!app.client_id || !app.client_secret) {
          return error(409, `the GitHub App ${app.slug} was created without the sign-in that confirms who links an installation; replace it with tofugraph github setup --replace, using the root key`);
        }
        const body = await readJson<{ account?: string }>(req);
        if (typeof body.account !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(body.account)) return error(400, "account must be the GitHub user or organization to install the App on");
        // The link is for this App: one that replaces it does not take it.
        const ticket = await root.createTicket("install", { tenant, actor, account: body.account, app_id: app.app_id });
        return json({ url: `${githubUrls(env).web}/apps/${encodeURIComponent(app.slug)}/installations/new?state=${encodeURIComponent(ticket)}` }, 201);
      }
      if (parts[3] === "workflow" && parts.length === 4 && m === "GET") {
        needAllStates(p, "read the tenant's workflow file");
        if (!app) return error(409, "no GitHub App is set up; run tofugraph github setup with the root key");
        const cfg = await t.orchestrationConfig();
        if ("error" in cfg) return error(409, cfg.error);
        return json({ path: `.github/workflows/${cfg.config.workflow}`, content: workflowFile(app.public_url, VERSION, __RUNNER_SHA256__) });
      }
    }
    if (what === "runs") {
      const id = parts[3];
      if (!id && m === "GET") {
        need(p, "query", tenant);
        const pr = q.get("pr");
        const limit = Math.min(intParam(q.get("limit"), "limit", 50)!, 500);
        const runs = await t.listRuns({ repo: q.get("repo"), number: pr ? intParam(pr, "pr") : undefined, limit, states: p.states ?? null });
        return json({ runs: runs.map((r) => runFor(p, r)) });
      }
      if (id && parts.length === 4 && m === "GET") {
        need(p, "query", tenant);
        const r = await t.getRun(id);
        // A key limited to some states sees only the runs of those states.
        return r && canReach(p, tenant, r.state) ? json(runFor(p, r)) : error(404, "no such run");
      }
      if (id && parts.length === 5 && m === "POST" && (parts[4] === "heartbeat" || parts[4] === "report")) {
        if (p.id !== `run:${id}` || p.tenant !== tenant) throw new HttpError(403, "only the run's own token can do this");
        const r = parts[4] === "heartbeat" ? await t.runHeartbeat(id) : await t.runReport(id, await readJson(req));
        return "error" in r ? error(r.status as number, r.error) : json(r);
      }
    }
    if (what === "retention" && parts.length === 3) {
      if (m === "GET") {
        need(p, "read", tenant);
        needAllStates(p, "read the tenant's retention policy");
        return json({ policy: await t.retention() });
      }
      if (m === "PUT") {
        need(p, "admin", tenant);
        needAllStates(p, "change the tenant's retention policy");
        await tenantExists(env, p, tenant);
        const r = await t.setRetention(await readJson(req), actor);
        return "error" in r ? error(400, r.error) : json(r);
      }
    }
    if (what === "states" && parts.length === 3 && m === "GET") {
      need(p, "query", tenant);
      const states = (await t.listStates(q.get("deleted") === "true")).filter((s) => canReach(p, tenant, s.state));
      return json({ states });
    }
    if (what === "audit" && parts.length === 3 && m === "GET") {
      need(p, "admin", tenant);
      needAllStates(p, "read the tenant's audit log");
      return json(await t.listAudit(Math.min(intParam(q.get("limit"), "limit", 100)!, 1000), intParam(q.get("before"), "before")));
    }
    if (what === "resources" && parts.length === 3 && m === "GET") {
      need(p, "query", tenant);
      if (q.get("show_sensitive") === "true") need(p, "apply", tenant);
      return json(await tenantSearch(env, p, tenant, q));
    }
    if (what === "resources" && parts[3] === "summary" && parts.length === 4 && m === "GET") {
      need(p, "query", tenant);
      return json(await tenantSummary(env, p, tenant, q));
    }
  }

  // Per-state endpoints: /api/v1/states/{tenant}/{state}/{workspace}/...
  if (parts[0] === "states" && parts.length >= 4) {
    const ref = { tenant: parts[1]!, state: parts[2]!, workspace: parts[3]! };
    if (!validRef(ref)) return error(404, "no such state");
    const rest = parts.length > 4 ? parts.slice(4) : ["meta"];
    const route = stateRoute(m, rest, q);
    if (!route) return error(404, "not found");
    need(p, route.perm, ref.tenant, ref.state, ref.workspace);
    if (route.perm !== "query" && route.perm !== "read") await tenantExists(env, p, ref.tenant);
    if (m === "GET") return stateApi(env, ref, p, m, rest, q);
    // Plan files and unsaved states are raw bytes; every other body is JSON.
    if (route.op === "tx.plan.put" || route.op === "tx.unsaved.put") return stateApi(env, ref, p, m, rest, q, { raw: req.body });
    // Setting a retention override needs a body: null removes it, so an empty one must not stand for {}.
    return stateApi(env, ref, p, m, rest, q, { json: route.op === "retention.set" ? await readJson(req) : await readJsonOrEmpty(req) });
  }

  return error(404, "not found");
}

// ---- tenant-wide search ------------------------------------------------------

const FANOUT = 6;
const MAX_STATES_PER_PAGE = 40;

/** The state glob of a query, if it is within the limits. */
function stateGlobParam(q: URLSearchParams): string | null {
  const g = q.get("state");
  const msg = g === null ? null : globError(g);
  if (msg) throw new HttpError(400, `state: ${msg}`);
  return g;
}

/**
 * Searches every state of a tenant the key can reach. The cursor is
 * "state/workspace" plus, when a state was cut short, a newline and the
 * last instance key returned from it.
 */
async function tenantSearch(env: Env, p: Principal, tenant: string, q: URLSearchParams) {
  const limit = Math.max(1, Math.min(intParam(q.get("limit"), "limit", 100)!, 1000));
  const stateGlob = stateGlobParam(q);
  const ws = q.get("workspace");
  let states = (await env.TENANT.getByName(tenant).listStates()).filter(
    (s) => canReach(p, tenant, s.state) && (!stateGlob || globMatch(stateGlob, s.state)) && (!ws || s.workspace === ws),
  );
  const cursor = q.get("cursor");
  let resumeKey: string | null = null;
  if (cursor) {
    const [sw, key] = cursor.split("\n");
    const i = states.findIndex((s) => `${s.state}/${s.workspace}` === sw);
    if (i < 0) throw new HttpError(400, "invalid cursor");
    states = states.slice(i);
    resumeKey = key ?? null;
  }
  const candidates = states;
  states = states.slice(0, MAX_STATES_PER_PAGE);
  const out: SearchItem[] = [];
  const name = (s: { state: string; workspace: string }) => `${s.state}/${s.workspace}`;
  let next: string | undefined;
  // states[0..read) were read to their end.
  let read = 0;
  pages: for (let i = 0; i < states.length && out.length < limit; i += FANOUT) {
    const batch = states.slice(i, i + FANOUT);
    const results = await Promise.all(
      batch.map(async (s, j) => {
        const sq = new URLSearchParams(q);
        sq.delete("cursor");
        sq.delete("state");
        sq.delete("workspace");
        sq.set("limit", String(limit));
        if (i + j === 0 && resumeKey) sq.set("after", resumeKey);
        const r = await stateApi(env, { tenant, state: s.state, workspace: s.workspace }, p, "GET", ["resources"], sq);
        if (!r.ok) throw new HttpError(r.status, ((await r.json()) as { error: string }).error);
        return (await r.json()) as { resources: SearchItem[]; next?: string };
      }),
    );
    for (let j = 0; j < results.length; j++) {
      const s = batch[j]!;
      const r = results[j]!;
      const room = limit - out.length;
      if (room <= 0) break pages;
      if (r.resources.length > room) {
        out.push(...r.resources.slice(0, room));
        next = `${name(s)}\n${r.resources[room - 1]!.key}`;
        break pages;
      }
      out.push(...r.resources);
      if (r.next) {
        // The state has more than it returned: continue inside it.
        next = `${name(s)}\n${r.next}`;
        break pages;
      }
      read = i + j + 1;
    }
  }
  // Stopped with states left, whether the page is full or covered as many states as it may: continue with the next one.
  if (!next && read < candidates.length) next = name(candidates[read]!);
  return next ? { resources: out, next } : { resources: out };
}

/** States whose summary the tenant's catalog does not hold yet are asked directly, at most this many per request. */
const MAX_SUMMARY_CALLS = 30;

/** At most this many states that could not be counted are named in one answer; the others are only counted. */
const MAX_INCOMPLETE = 100;

/**
 * Adds up the instances of every state the key can reach. The tenant's
 * catalog holds each state's summary as of its last write. States written
 * before the catalog held summaries are asked directly, which also stores
 * their summary in the catalog; states that could not be counted are listed
 * under incomplete.
 */
async function tenantSummary(env: Env, p: Principal, tenant: string, q: URLSearchParams) {
  const stateGlob = stateGlobParam(q);
  // The tenant object filters and adds up the summaries, so the answer stays small however many states there are.
  const after = q.get("after");
  if (after !== null && !/^[^/]+\/[^/]+$/.test(after)) throw new HttpError(400, "after must be STATE/WORKSPACE, as next gave it");
  const { missing, uncounted, uncounted_more, next, ...total } = await env.TENANT.getByName(tenant).summarize(p.states ?? null, stateGlob ?? null, MAX_SUMMARY_CALLS, after);
  const incomplete: { state: string; workspace: string; error: string }[] = uncounted.slice(0, MAX_INCOMPLETE).map((s) => ({ ...s, error: "not counted yet; ask again" }));
  let incompleteMore = uncounted_more + Math.max(0, uncounted.length - MAX_INCOMPLETE);
  for (let i = 0; i < missing.length; i += FANOUT) {
    const batch = missing.slice(i, i + FANOUT);
    const rs = await Promise.all(
      batch.map(async (s) => {
        try {
          const r = await stateApi(env, { tenant, state: s.state, workspace: s.workspace }, p, "GET", ["summary"], new URLSearchParams());
          const body = (await r.json()) as InstanceSummary & { error?: string };
          return r.ok ? { s, sum: body } : { s, error: body.error ?? `status ${r.status}` };
        } catch (e) {
          return { s, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
    for (const r of rs) {
      if (r.sum) addSummary(total, r.s, r.sum);
      else if (incomplete.length < MAX_INCOMPLETE) incomplete.push({ state: r.s.state, workspace: r.s.workspace, error: r.error ?? "unknown error" });
      else incompleteMore++;
    }
  }
  const page = next ? { next } : {};
  if (!incomplete.length && !incompleteMore) return { ...total, ...page };
  return { ...total, incomplete, ...(incompleteMore ? { incomplete_more: incompleteMore } : {}), ...page };
}


// ---- pull request runs -------------------------------------------------------

/**
 * Claims a run. A GitHub Actions job sends the job's OIDC token, whose
 * audience is this server's URL; a self-hosted agent sends its agent key.
 */
async function claimRun(req: Request, env: Env, url: URL, tenant: string, id: string): Promise<Response> {
  if (!validTenant(tenant)) return error(404, "no such tenant");
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Bearer ")) return unauthorized("send the job's GitHub OIDC token or an agent key as a bearer token");
  if (h.slice(7).trim().startsWith("tgk_")) {
    const a = await authenticateAgent(env, req);
    if (!a || a.tenant !== tenant) return unauthorized("invalid agent key");
    const r = await env.TENANT.getByName(tenant).claimRunForAgent(id, a.agent, await runnerProtocol(req));
    if ("error" in r) return error(r.status, r.error);
    return json(r, 201);
  }
  const app = await env.ROOT.getByName("root").gitHubApp();
  if (!app) return error(409, "no GitHub App is set up");
  let claims;
  try {
    claims = await verifyActionsToken(h.slice(7).trim(), githubUrls(env).oidc, app.public_url);
  } catch (e) {
    if (e instanceof TokenError) return unauthorized(`invalid OIDC token: ${e.message}`);
    throw e;
  }
  // The runner also sends its log's address, which the server takes from GitHub instead.
  const body = ((await req.json().catch(() => ({}))) ?? {}) as { protocol?: unknown };
  const r = await env.TENANT.getByName(tenant).claimRun(id, claims, typeof body.protocol === "number" ? body.protocol : null);
  if ("error" in r) return error(r.status, r.error);
  return json(r, 201);
}

/** The runner protocol a claim says its runner speaks; null when it does not say. */
async function runnerProtocol(req: Request): Promise<number | null> {
  const body = (await req.json().catch(() => null)) as { protocol?: unknown } | null;
  return typeof body?.protocol === "number" ? body.protocol : null;
}

// ---- self-hosted agents -------------------------------------------------------

const MAX_AGENT_CONCURRENCY = 256;

/** GET /api/v1/agent/connect opens the agent's WebSocket; GET /api/v1/agent/runs lists the runs waiting for it. */
async function agentApi(req: Request, env: Env, url: URL): Promise<Response> {
  // The same path rule as every other API path, before the key is looked at.
  pathSegments(url.pathname.slice("/api/v1/".length));
  const a = await authenticateAgent(env, req);
  if (!a) return unauthorized("an agent key is required");
  const t = env.TENANT.getByName(a.tenant);
  // How many runs the agent takes at once, so the server can tell a busy agent from one that is not taking runs.
  const n = Number(url.searchParams.get("concurrency") ?? "1");
  a.agent.concurrency = Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_AGENT_CONCURRENCY) : 1;
  if (url.pathname === "/api/v1/agent/connect" && req.method === "GET") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return error(426, "this endpoint takes a WebSocket");
    const headers = new Headers(req.headers);
    for (const k of [...headers.keys()]) if (k.startsWith("x-tg-")) headers.delete(k);
    headers.set("x-tg-agent", JSON.stringify(a.agent));
    return t.fetch(new Request(req.url, { headers }));
  }
  if (url.pathname === "/api/v1/agent/runs" && req.method === "GET") return json({ tenant: a.tenant, agent: a.agent.name, runs: await t.queuedForAgent(a.agent) });
  return error(404, "not found");
}
