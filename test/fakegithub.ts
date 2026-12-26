// A small fake of the GitHub API, enough for the pull request tests: the
// App manifest flow, installation tokens, pull requests, comments,
// statuses, workflow dispatches, tarballs and GitHub Actions OIDC tokens.

import { spawnSync } from "node:child_process";
import { createHash, createHmac, createVerify, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export interface FakePull {
  number: number;
  sha: string;
  ref: string;
  files: string[];
  mergeable: boolean | null;
  title?: string;
  /** Who opened it; alice unless set. */
  /** alice without one; null when GitHub does not say. */
  author?: string | null;
  /** commit defaults to the pull request's head, association to COLLABORATOR. */
  reviews: { user: string; state: string; commit?: string; association?: string }[];
  fork?: boolean;
  state?: "open" | "closed";
  merged?: boolean;
  /** Who merged it, when merged. */
  mergedBy?: string;
  /** The base branch; main unless set. */
  base?: string;
  /** The repository (owner/name); the installation's first one unless set. */
  repo?: string;
  /** The commit a merge made. */
  mergedAt?: string;
  mergeCommit?: string;
}

export interface FakeRepo {
  full_name: string;
  id: number;
  default_branch: string;
}

export interface Dispatch {
  repo: string;
  workflow: string;
  ref: string;
  inputs: Record<string, string>;
  /** The id of the workflow run the dispatch started. */
  run_id: string;
}

/** A workflow run, as GitHub's API shows it. */
export interface FakeWorkflowRun {
  id: number;
  display_title: string;
  event: string;
  head_branch: string;
  head_repository: { full_name: string };
  path: string;
  html_url: string;
}

export class FakeGitHub {
  server!: Server;
  url = "";
  readonly appKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly oidcKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly webhookSecret = randomBytes(16).toString("hex");
  readonly repo: FakeRepo = { full_name: "acme/infra", id: 100, default_branch: "main" };
  /** The installation's repositories, by full name. .tofugraph.yml on another repository's default branch is configs["<owner/name>:main"]. */
  repos = new Map<string, FakeRepo>([[this.repo.full_name, this.repo]]);
  /** The installation that webhooks come from. */
  installation = 7;
  /** The account of each installation of the App. */
  installations = new Map<number, { login: string; type: "User" | "Organization" }>([[7, { login: "acme", type: "Organization" }]]);
  readonly clientId = "Iv1.fake";
  readonly clientSecret = randomBytes(16).toString("hex");
  /** Sign-in codes and the user each signs in. */
  oauthCodes = new Map<string, string>();
  /** The PKCE code challenge each sign-in code was given for. */
  oauthChallenges = new Map<string, string>();
  /** Whether the App that the manifest flow creates has no OAuth client, as Apps made before Tofugraph kept one. */
  appWithoutClient = false;
  /** The id of the next App the manifest flow creates. */
  nextApp = 42;
  /** The slug of the App the manifest flow creates, and of the App whose bot user sets the statuses the server sets. */
  appSlug = "tofugraph-test";
  /** Organization roles by "org/login": "admin" or "member". */
  orgRoles = new Map<string, string>([["acme/acme-owner", "admin"]]);
  /** .tofugraph.yml by commit or branch; without a ref, the default branch's. */
  configs = new Map<string, string>();
  /** The checkout of each commit, served as its tarball. */
  trees = new Map<string, string>();
  /** The bodies of installation token requests. */
  tokenRequests: Record<string, unknown>[] = [];
  pulls = new Map<number, FakePull>();
  /** The commits that hold another one, as "<other>...<commit>"; for any other two, GitHub says they diverged. */
  contained = new Set<string>();
  permissions = new Map<string, string>();
  /** Who can do what in one repository, by full name, where that is not what permissions says. */
  repoPermissions = new Map<string, Map<string, string>>();
  /** The id of each user, given to a login when it is first seen. */
  readonly ids = new Map<string, number>();
  /** How many more collaborators, who can only read, the list starts with. */
  readers = 0;
  /** Who is signed in to GitHub in the browser that opens the sign-in page; null refuses the sign-in. */
  browserUser: string | null = null;
  /** What changed each branch, the oldest first, by name; without an entry, the author of its pull request made it at its head. */
  activity = new Map<string, { type: string; before?: string; after: string; actor: string | null }[]>();
  /** How many changes of a branch a page of the list has. */
  activityPage = 100;
  /** Members of each team, by "org/slug". */
  teams = new Map<string, Set<string>>();
  /** Commit statuses, oldest first; creator is who set each, the App's bot user for those the App set. */
  statuses: { sha: string; context: string; state: string; description: string; creator?: string }[] = [];
  /** Check runs by commit. */
  checkRuns = new Map<string, { name: string; status: string; conclusion: string | null }[]>();
  comments = new Map<number, { id: number; issue: number; body: string }>();
  dispatches: Dispatch[] = [];
  /** Workflow runs by id: those the dispatches started, and any a test adds. */
  workflowRuns = new Map<string, FakeWorkflowRun>();
  onDispatch: (d: Dispatch) => void = () => undefined;
  /** Runs before each request is answered, so that a test can change things while the server waits for GitHub. */
  onRequest: (method: string, path: string) => Promise<void> | void = () => undefined;
  private nextComment = 1000;
  private nextRun = 5000;
  requests: string[] = [];
  /** While set, every API request gets 503, as during a GitHub outage. */
  outage = false;
  /** How many of the next workflow dispatches get 503. */
  failDispatches = 0;
  /** Dispatches that start their workflow but answer as if they failed, as a request whose answer was lost. */
  loseDispatches = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c));
      req.on("end", () => {
        void Promise.resolve()
          .then(() => this.onRequest(req.method ?? "GET", new URL(req.url ?? "/", this.url).pathname))
          .then(() => this.handle(req, res, body))
          .catch((e) => res.writeHead(500).end(String(e)));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const a = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${a.port}`;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  private send(res: ServerResponse, status: number, v?: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(v === undefined ? "" : JSON.stringify(v));
  }

  /** Checks an App JWT, signed with the App's key. */
  private appAuth(req: IncomingMessage): boolean {
    const t = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const [h, p, s] = t.split(".");
    if (!h || !p || !s) return false;
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    return v.verify(this.appKey.publicKey, Buffer.from(s, "base64url"));
  }

  private tokenAuth(req: IncomingMessage, readOnly = false): boolean {
    return req.headers.authorization === "token ghs_fake" || (readOnly && req.headers.authorization === "token ghs_read");
  }

  private repoOf(p: FakePull): FakeRepo {
    return this.repos.get(p.repo ?? this.repo.full_name)!;
  }

  private pullJson(p: FakePull) {
    const repo = this.repoOf(p);
    return {
      number: p.number,
      title: p.title ?? `Change ${p.number}`,
      user: p.author === null ? null : { id: this.idOf(p.author ?? "alice"), login: p.author ?? "alice" },
      state: p.state ?? "open",
      merged: !!p.merged,
      merged_by: p.merged && p.mergedBy ? { login: p.mergedBy } : null,
      merge_commit_sha: p.merged ? (p.mergeCommit ?? null) : null,
      merged_at: p.merged ? (p.mergedAt ?? "2026-01-01T00:00:00Z") : null,
      mergeable: p.mergeable,
      head: { sha: p.sha, ref: p.ref, repo: { full_name: p.fork ? "mallory/infra" : repo.full_name } },
      base: { ref: p.base ?? "main", repo },
    };
  }

  private handle(req: IncomingMessage, res: ServerResponse, body: string) {
    const u = new URL(req.url ?? "/", this.url);
    const path = u.pathname;
    const m = req.method ?? "GET";
    this.requests.push(`${m} ${path}`);
    if (this.outage) return this.send(res, 503, { message: "Service Unavailable" });
    if (path === "/.well-known/jwks") {
      const jwk = this.oidcKey.publicKey.export({ format: "jwk" });
      return this.send(res, 200, { keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
    }
    if (path === "/oidc-token") {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: this.url,
        aud: u.searchParams.get("audience"),
        exp: now + 300,
        nbf: now - 5,
        iat: now,
        repository: u.searchParams.get("repo") ?? this.repo.full_name,
        repository_id: u.searchParams.get("repo_id") ?? String(this.repo.id),
        repository_owner: "acme",
        // The job's own workflow run: named by run_id, or the latest that a dispatch started for run (TENANT/ID).
        run_id: u.searchParams.get("run_id") ?? (u.searchParams.get("run") ? this.latestRunFor(u.searchParams.get("run")!) : undefined) ?? String(this.nextRun++),
        workflow_ref: u.searchParams.get("workflow_ref") ?? `${this.repo.full_name}/.github/workflows/${u.searchParams.get("workflow") ?? "tofugraph.yml"}@refs/heads/${u.searchParams.get("ref") ?? "main"}`,
        event_name: "workflow_dispatch",
      };
      return this.send(res, 200, { value: this.jwt(claims) });
    }
    let r: RegExpExecArray | null;
    if ((r = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path)) && m === "POST") {
      return this.send(res, 201, {
        id: this.nextApp++,
        slug: this.appSlug,
        owner: { login: "acme" },
        html_url: `${this.url}/apps/${this.appSlug}`,
        pem: this.appKey.privateKey.export({ type: "pkcs1", format: "pem" }),
        webhook_secret: this.webhookSecret,
        client_id: this.appWithoutClient ? undefined : this.clientId,
        client_secret: this.appWithoutClient ? undefined : this.clientSecret,
      });
    }
    if (path === "/login/oauth/access_token" && m === "POST") {
      const b = JSON.parse(body || "{}") as { client_id?: string; client_secret?: string; code?: string; code_verifier?: string };
      // GitHub answers a bad code with 200 and an error.
      if (b.client_id !== this.clientId || b.client_secret !== this.clientSecret) return this.send(res, 200, { error: "incorrect_client_credentials" });
      const user = this.oauthCodes.get(b.code ?? "");
      if (!user) return this.send(res, 200, { error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
      const challenge = this.oauthChallenges.get(b.code!);
      if (challenge !== undefined && createHash("sha256").update(b.code_verifier ?? "").digest("base64url") !== challenge) {
        return this.send(res, 200, { error: "bad_verification_code", error_description: "The code_verifier does not match the code_challenge." });
      }
      this.oauthCodes.delete(b.code!);
      return this.send(res, 200, { access_token: `ghu_${user}`, token_type: "bearer", scope: "" });
    }
    // The sign-in page, for a browser: it asks nothing, and sends the browser back.
    if (path === "/login/oauth/authorize" && m === "GET") {
      const to = new URL(u.searchParams.get("redirect_uri")!);
      to.searchParams.set("state", u.searchParams.get("state")!);
      if (this.browserUser === null) to.searchParams.set("error", "access_denied");
      else to.searchParams.set("code", this.signInCode(this.browserUser, u.searchParams.get("code_challenge")!));
      res.writeHead(302, { location: to.toString() });
      return res.end();
    }
    const asUser = /^Bearer ghu_(.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (path === "/user" && asUser) return this.send(res, 200, { id: this.idOf(asUser), login: asUser });
    if ((r = /^\/user\/(\d+)$/.exec(path))) {
      if (!this.tokenAuth(req)) return this.send(res, 401, { message: "Bad credentials" });
      const login = [...this.ids].find(([, id]) => id === Number(r![1]))?.[0];
      return login ? this.send(res, 200, { id: Number(r[1]), login }) : this.send(res, 404, { message: "Not Found" });
    }
    if ((r = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(path)) && asUser) {
      const role = this.orgRoles.get(`${r[1]}/${asUser}`);
      return role ? this.send(res, 200, { state: "active", role }) : this.send(res, 404, { message: "Not Found" });
    }
    if ((r = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path))) {
      if (!this.appAuth(req)) return this.send(res, 401, { message: "bad app jwt" });
      const account = this.installations.get(Number(r[1]));
      if (!account) return this.send(res, 404, { message: "Not Found" });
      if (r[2]) {
        const req = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        this.tokenRequests.push(req);
        // A token narrowed to reading contents can only download.
        const token = (req.permissions as Record<string, string> | undefined)?.contents === "read" ? "ghs_read" : "ghs_fake";
        return this.send(res, 201, { token, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      return this.send(res, 200, { id: Number(r[1]), account });
    }
    if ((r = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(path))) {
      if (!this.tokenAuth(req)) return this.send(res, 401, { message: "Bad credentials" });
      const member = this.teams.get(`${r[1]}/${r[2]}`)?.has(decodeURIComponent(r[3]!));
      return member ? this.send(res, 200, { state: "active", role: "member" }) : this.send(res, 404, { message: "Not Found" });
    }
    if (path === "/installation/repositories") {
      if (!this.tokenAuth(req)) return this.send(res, 401, { message: "Bad credentials" });
      const all = [...this.repos.values()].map((x) => ({ archived: false, ...x }));
      return this.send(res, 200, { total_count: all.length, repositories: this.page(all, Number(u.searchParams.get("page") ?? "1")) });
    }
    const named = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const repo = named ? this.repos.get(named[1]!) : undefined;
    if (!repo) return this.send(res, 404, { message: "Not Found" });
    const rest = named![2] ?? "";
    if ((r = /^\/tarball\/([^/]+)$/.exec(rest))) {
      if (!this.tokenAuth(req, true)) return this.send(res, 401, { message: "Bad credentials" });
      const dir = this.trees.get(r[1]!);
      if (!dir) return this.send(res, 404, { message: "Not Found" });
      const tar = spawnSync("tar", ["-czf", "-", "-C", dir, "--transform", `s,^\\.,acme-infra-${r[1]},`, "."]);
      res.writeHead(200, { "content-type": "application/x-gzip" });
      return res.end(tar.stdout);
    }
    if (!this.tokenAuth(req)) return this.send(res, 401, { message: "Bad credentials" });
    const page = Number(u.searchParams.get("page") ?? "1");
    if (rest === "" && m === "GET") return this.send(res, 200, repo);
    if (rest === "/contents/.tofugraph.yml") {
      const ref = u.searchParams.get("ref");
      // Another repository's branches are keyed "<owner/name>:<branch>"; commits by their SHA alone.
      const at = ref ?? repo.default_branch;
      const text = repo === this.repo ? this.configs.get(at) : (this.configs.get(`${repo.full_name}:${at}`) ?? (ref ? this.configs.get(ref) : undefined));
      if (text === undefined) return this.send(res, 404, { message: "Not Found" });
      res.writeHead(200, { "content-type": "application/vnd.github.raw" });
      return res.end(text);
    }
    if ((r = /^\/pulls\/(\d+)(\/files|\/reviews)?$/.exec(rest))) {
      const p = this.pulls.get(Number(r[1]));
      if (!p || this.repoOf(p) !== repo) return this.send(res, 404, { message: "Not Found" });
      if (r[2] === "/files") return this.send(res, 200, page > 1 ? [] : p.files.map((f) => ({ filename: f })));
      if (r[2] === "/reviews") return this.send(res, 200, this.page(p.reviews.map((x) => ({ user: { login: x.user }, state: x.state, commit_id: x.commit ?? p.sha, author_association: x.association ?? "COLLABORATOR" })), page));
      return this.send(res, 200, this.pullJson(p));
    }
    if (rest === "/activity") {
      const ref = u.searchParams.get("ref")!.replace("refs/heads/", "");
      const p = [...this.pulls.values()].find((x) => x.ref === ref);
      const all = this.activity.get(ref) ?? (p ? [{ type: "branch_creation", after: p.sha, actor: p.author ?? "alice" }] : []);
      const from = Number(u.searchParams.get("after") ?? "0");
      const to = from + this.activityPage;
      u.searchParams.set("after", String(to));
      if (to < all.length) res.setHeader("link", `<${u}>; rel="next"`);
      const zero = "0".repeat(40);
      return this.send(res, 200, [...all].reverse().slice(from, to).map((a) => ({ activity_type: a.type, before: a.before ?? zero, after: a.after, ref: `refs/heads/${ref}`, actor: a.actor === null ? null : { id: this.idOf(a.actor), login: a.actor } })));
    }
    if ((r = /^\/compare\/([^/]+\.\.\.[^/]+)$/.exec(rest))) return this.send(res, 200, { status: this.contained.has(r[1]!) ? "ahead" : "diverged" });
    const permissions = this.repoPermissions.get(repo.full_name) ?? this.permissions;
    if (rest === "/collaborators") {
      const perm = (p: string) => ({ admin: p === "admin", maintain: p === "maintain", push: ["admin", "maintain", "write"].includes(p), pull: true });
      const readers = Array.from({ length: this.readers }, (_, i) => ({ id: 900_000 + i, login: `reader-${i}`, permissions: perm("read") }));
      return this.send(res, 200, this.page([...readers, ...[...permissions].map(([login, p]) => ({ id: this.idOf(login), login, permissions: perm(p) }))], page));
    }
    if ((r = /^\/collaborators\/([^/]+)\/permission$/.exec(rest))) return this.send(res, 200, { permission: permissions.get(r[1]!) ?? "read" });
    if ((r = /^\/commits\/([^/]+)\/status$/.exec(rest))) return this.send(res, 200, { statuses: this.latestStatuses(r[1]!) });
    if ((r = /^\/commits\/([^/]+)\/statuses$/.exec(rest))) {
      const all = this.statuses.filter((x) => x.sha === r![1]).reverse();
      return this.send(res, 200, this.page(all.map((x) => ({ context: x.context, state: x.state, description: x.description, creator: { login: x.creator ?? "someone" } })), page));
    }
    if ((r = /^\/commits\/([^/]+)\/check-runs$/.exec(rest))) return this.send(res, 200, { check_runs: this.page(this.checkRuns.get(r[1]!) ?? [], page) });
    if ((r = /^\/statuses\/([^/]+)$/.exec(rest)) && m === "POST") {
      const b = JSON.parse(body) as { state: string; context: string; description: string };
      this.statuses.push({ sha: r[1]!, ...b, creator: `${this.appSlug}[bot]` });
      return this.send(res, 201, {});
    }
    if ((r = /^\/issues\/(\d+)\/comments$/.exec(rest)) && m === "POST") {
      const id = this.nextComment++;
      this.comments.set(id, { id, issue: Number(r[1]), body: (JSON.parse(body) as { body: string }).body });
      return this.send(res, 201, { id });
    }
    if ((r = /^\/issues\/comments\/(\d+)$/.exec(rest)) && m === "PATCH") {
      const c = this.comments.get(Number(r[1]));
      if (!c) return this.send(res, 404, { message: "Not Found" });
      c.body = (JSON.parse(body) as { body: string }).body;
      return this.send(res, 200, { id: c.id });
    }
    if ((r = /^\/actions\/workflows\/([^/]+)\/dispatches$/.exec(rest)) && m === "POST") {
      if (this.failDispatches > 0) {
        this.failDispatches--;
        return this.send(res, 503, { message: "Service Unavailable" });
      }
      const b = JSON.parse(body) as { ref: string; inputs: Record<string, string> };
      const id = this.nextRun++;
      this.workflowRuns.set(String(id), {
        id,
        display_title: `tofugraph ${b.inputs.run}`,
        event: "workflow_dispatch",
        head_branch: b.ref,
        head_repository: { full_name: repo.full_name },
        path: `.github/workflows/${r[1]!}`,
        html_url: `https://github.example/${repo.full_name}/actions/runs/${id}`,
      });
      const d = { repo: repo.full_name, workflow: r[1]!, ref: b.ref, inputs: b.inputs, run_id: String(id) };
      this.dispatches.push(d);
      setImmediate(() => this.onDispatch(d));
      if (this.loseDispatches > 0) {
        this.loseDispatches--;
        return this.send(res, 502, { message: "Bad Gateway" });
      }
      return this.send(res, 204);
    }
    if ((r = /^\/actions\/runs\/(\d+)$/.exec(rest)) && m === "GET") {
      const w = this.workflowRuns.get(r[1]!);
      return w && w.head_repository.full_name === repo.full_name ? this.send(res, 200, w) : this.send(res, 404, { message: "Not Found" });
    }
    return this.send(res, 404, { message: `Not Found: ${m} ${path}` });
  }

  /** The id of the latest workflow run that a dispatch started for run, as TENANT/ID. */
  latestRunFor(run: string): string | undefined {
    return this.dispatches.findLast((d) => d.inputs.run === run)?.run_id;
  }

  /** One page of 100 of a list. */
  private page<T>(all: T[], page: number): T[] {
    return all.slice((page - 1) * 100, page * 100);
  }

  latestStatuses(sha: string) {
    const out = new Map<string, { context: string; state: string; description: string }>();
    for (const s of this.statuses) if (s.sha === sha) out.set(s.context, { context: s.context, state: s.state, description: s.description });
    return [...out.values()];
  }

  /** The sticky comment of a pull request. */
  comment(issue: number): string {
    return [...this.comments.values()].filter((c) => c.issue === issue).map((c) => c.body).join("\n----\n");
  }

  jwt(claims: Record<string, unknown>, key: KeyObject = this.oidcKey.privateKey): string {
    const h = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
    const p = b64url(JSON.stringify(claims));
    return `${h}.${p}.${b64url(sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key))}`;
  }

  /** Sends a webhook to the server, signed like GitHub does: by default for the repository of the payload's pull request. */
  async webhook(serverUrl: string, event: string, payload: Record<string, unknown>, repository?: FakeRepo, delivery = randomBytes(8).toString("hex")): Promise<Response> {
    repository ??= (payload.pull_request as { base?: { repo?: FakeRepo } } | undefined)?.base?.repo ?? this.repo;
    const body = JSON.stringify({ ...payload, repository, installation: { id: this.installation } });
    const sig = "sha256=" + createHmac("sha256", this.webhookSecret).update(body).digest("hex");
    return fetch(`${serverUrl}/github/webhook`, {
      method: "POST",
      headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sig, "content-type": "application/json" },
      body,
    });
  }

  pullEvent(action: string, n: number) {
    return { action, number: n, pull_request: this.pullJson(this.pulls.get(n)!) };
  }

  /** A user's id. */
  idOf(login: string): number {
    if (!this.ids.has(login)) this.ids.set(login, 5000 + this.ids.size);
    return this.ids.get(login)!;
  }

  /** Gives a user another login; what they may do stays. */
  rename(from: string, to: string): void {
    const id = this.idOf(from);
    this.ids.delete(from);
    this.ids.set(to, id);
    const p = this.permissions.get(from);
    this.permissions.delete(from);
    if (p !== undefined) this.permissions.set(to, p);
  }

  /** The code of a sign-in as a user, for the PKCE code challenge it was asked with. */
  signInCode(user: string, challenge: string): string {
    const code = `code-${randomBytes(8).toString("hex")}`;
    this.oauthCodes.set(code, user);
    this.oauthChallenges.set(code, challenge);
    return code;
  }

  commentEvent(n: number, user: string, text: string) {
    return { action: "created", issue: { number: n, pull_request: {} }, comment: { body: text, user: { login: user, type: "User" } } };
  }
}
