// Pull request orchestration, run inside the TenantDO. It reacts to GitHub
// events and comments, keeps the runs of each pull request, hands them to
// GitHub Actions or to self-hosted agents, and keeps the pull request's comment and commit
// statuses up to date. Each run is a transaction on its project's state,
// so pull requests that change different resources run in parallel.

import type { Env } from "../env";
import { randomId, randomSecret, sha256Hex } from "../lib/crypto";
import { appJwt, GitHub, GitHubError, githubUrls, importPrivateKey, type ActionsClaims } from "../lib/github";
import { HttpError } from "../lib/http";
import { globMatch, type StateRef } from "../lib/names";
import type { Principal } from "../lib/roles";
import { HELP, parseCommand, type Command } from "../lib/orch/commands";
import {
  CONFIG_FILE,
  ConfigError,
  parseCentral,
  parseRepoConfig,
  projectMatches,
  repoAllowed,
  stateAllowed,
  type CentralConfig,
  type Project,
  type RepoConfig,
  type RunnerKind,
} from "../lib/orch/config";
import { renderComment, statuses, tail, type CommentInput, type HeldTx, type PlanSummary, type ProjectView, type RunStatus, type RunView } from "../lib/orch/render";
import { heartbeatEvery, MIN_RUNNER_PROTOCOL } from "../lib/orch/protocol";
import type { GitHubApp } from "./root";

export const ORCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS orch_config (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pulls (repo TEXT NOT NULL, number INTEGER NOT NULL, repo_id INTEGER NOT NULL, installation_id INTEGER NOT NULL,
  head_sha TEXT NOT NULL, base_ref TEXT NOT NULL, fork INTEGER NOT NULL, state TEXT NOT NULL, config TEXT, config_error TEXT,
  projects TEXT NOT NULL DEFAULT '[]', note TEXT, comment_id INTEGER, comment_hash TEXT, statuses TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL, PRIMARY KEY (repo, number));
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, project TEXT NOT NULL,
  project_json TEXT NOT NULL, command TEXT NOT NULL, executor TEXT NOT NULL, status TEXT NOT NULL, sha TEXT NOT NULL, tx_id TEXT,
  token_hash TEXT, deadline INTEGER, gh_run_id TEXT, log_url TEXT, summary TEXT, output TEXT, error TEXT, actor TEXT NOT NULL,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
CREATE INDEX IF NOT EXISTS runs_by_pull ON runs (repo, number, created_at);
CREATE INDEX IF NOT EXISTS runs_by_token ON runs (token_hash);
CREATE INDEX IF NOT EXISTS runs_by_deadline ON runs (deadline);
CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status, executor);
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, repos TEXT NOT NULL, last_seen INTEGER NOT NULL);
`;

/** Columns added after the tables were first created. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["runs", "agent", "TEXT"],
  ["agents", "concurrency", "INTEGER"],
  ["pulls", "default_branch", "TEXT"],
  ["runs", "idle_at", "INTEGER"],
  ["runs", "plan_sha256", "TEXT"],
  ["pulls", "held", "TEXT NOT NULL DEFAULT '[]'"],
  ["pulls", "publish_at", "INTEGER"],
  ["pulls", "publish_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "protocol", "INTEGER"],
];

/** Adds the columns that are missing. Returns them, as "table.column". */
export function migrateOrchestration(sql: SqlStorage): Set<string> {
  const added = new Set<string>();
  for (const [table, column, type] of ADDED_COLUMNS) {
    const has = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
    if (!has) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      added.add(`${table}.${column}`);
    }
  }
  return added;
}

/** A self-hosted agent, as its agent key describes it. */
export interface AgentInfo {
  id: string;
  name: string;
  repos: string[];
  /** How many runs the agent takes at once, as it says when it connects or polls. */
  concurrency?: number;
  /** When its WebSocket was opened, for a socket's attachment. */
  connected_at?: number;
}

/** Whether an agent key covers a repository. GitHub names are case-insensitive, and so is this. */
export const agentServes = (a: Pick<AgentInfo, "repos">, repo: string) => a.repos.some((g) => globMatch(g.toLowerCase(), repo.toLowerCase()));
const LAST_SEEN_EVERY = 5 * 60_000;
/** An agent that polled this recently counts as available. */
const AGENT_ALIVE = 2 * LAST_SEEN_EVERY;
/** Pages of a repository's collaborators read to find who can write; beyond that, users are looked up one by one. */
const COLLABORATOR_PAGES = 5;
/** A WebSocket counts as an agent's only while it pings; agents ping every 30 seconds. */
const SOCKET_ALIVE = 90_000;
/** How soon a run whose agent looked free is checked again, before it fails. */
const IDLE_RECHECK = 30_000;

const MIN = 60_000;
export const CLAIM_TIMEOUT = 15 * MIN;
/** The longest a run waits for an agent with a free slot, while one is available. */
export const MAX_QUEUED = 6 * 60 * MIN;
export const HEARTBEAT_TIMEOUT = 10 * MIN;
export const MAX_RUN = 6 * 60 * MIN;
/** How long the token of an apply that timed out keeps working for its own transaction, in case the job is still running. */
const LATE_APPLY = 24 * 60 * MIN;
/** The entry of a pull request's statuses that says statuses were sent for it, whether GitHub confirmed them or not. */
const POSTED = "posted";

/** How many times publishing a pull request's comment and statuses is tried again after a failure. */
const PUBLISH_TRIES = 10;
const OUTPUT_MAX = 64 * 1024;
const MAX_CHANGED_FILES_PAGES = 30;
const ACTIVE: RunStatus[] = ["waiting", "dispatched", "running"];

/** What the state object says about a transaction. */
interface TxStatus {
  status: string;
  /** What an apply may have left in it, while it is open. */
  applied: string | null;
  revision: number | null;
  intent: string[] | null;
}

/** Whether a runner that speaks runner protocol p may claim runs. */
const compatible = (p: unknown) => typeof p === "number" && Number.isInteger(p) && p >= MIN_RUNNER_PROTOCOL;

interface PullRow {
  repo: string;
  number: number;
  repo_id: number;
  installation_id: number;
  head_sha: string;
  base_ref: string;
  /** The repository's default branch, which workflows run from; null until known. */
  default_branch: string | null;
  fork: number;
  state: string;
  config: string | null;
  config_error: string | null;
  projects: string;
  note: string | null;
  comment_id: number | null;
  comment_hash: string | null;
  statuses: string;
  /** JSON list of HeldTx: transactions an apply may have changed that no one has committed or discarded yet. */
  held: string;
  updated_at: number;
  [k: string]: SqlStorageValue;
}

export interface RunRow {
  id: string;
  repo: string;
  number: number;
  project: string;
  project_json: string;
  command: "plan" | "apply";
  executor: string;
  status: RunStatus;
  sha: string;
  tx_id: string | null;
  token_hash: string | null;
  deadline: number | null;
  gh_run_id: string | null;
  agent: string | null;
  /** When an agent that could take this queued run was first seen with a free slot; null otherwise. */
  idle_at: number | null;
  log_url: string | null;
  summary: string | null;
  output: string | null;
  error: string | null;
  actor: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** For a plan run, the SHA-256 of the plan file it saved, recorded when its plan was frozen. */
  plan_sha256: string | null;
  /** The runner protocol of the runner that claimed the run; null for runs claimed before it was recorded. */
  protocol: number | null;
  [k: string]: SqlStorageValue;
}

/** What a runner receives when it claims a run. Agents also get a read-only token to download the commit. */
export interface ClaimedRun {
  token: string;
  checkout?: { tarball_url: string; token: string };
  run: {
    id: string;
    tenant: string;
    command: "plan" | "apply";
    repo: string;
    number: number;
    sha: string;
    tx_id: string;
    state: StateRef;
    project: Project;
    /** For an apply, the SHA-256 of the plan file to apply; the runner checks the file it downloads against it. */
    plan_sha256?: string | null;
  };
  /** How often the runner must send a heartbeat, in seconds. */
  heartbeat_seconds: number;
}

export interface RunReport {
  ok: boolean;
  summary?: PlanSummary | null;
  /** For a plan with changes, the SHA-256 of the plan file the run saved. */
  plan_sha256?: string | null;
  /** For a plan with changes, the SHA-256 of the transaction's intent as the server returned it. */
  intent_sha256?: string | null;
  output?: string | null;
  error?: string | null;
  log_url?: string | null;
}

/** The parts of GitHub webhook payloads that Tofugraph reads. */
interface PullPayload {
  number: number;
  state: string;
  merged?: boolean;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string; id: number } };
}

interface Repo {
  full_name: string;
  id: number;
  default_branch?: string;
}

interface WorkflowRun {
  id: number;
  event?: string;
  head_branch?: string | null;
  head_repository?: { full_name: string } | null;
  path?: string;
  display_title?: string;
  conclusion: string;
  html_url: string;
}

export interface Event {
  name: string;
  payload: Record<string, unknown>;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function runView(r: RunRow): RunView & Record<string, unknown> {
  return {
    id: r.id,
    repo: r.repo,
    number: r.number,
    project: r.project,
    command: r.command,
    executor: r.executor,
    agent: r.agent,
    status: r.status,
    sha: r.sha,
    tx_id: r.tx_id,
    summary: r.summary ? (JSON.parse(r.summary) as PlanSummary) : null,
    output: r.output,
    error: r.error,
    log_url: r.log_url,
    actor: r.actor,
    created_at: iso(r.created_at),
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
  };
}

export class Orchestrator {
  private queue: Promise<unknown> = Promise.resolve();
  private app: { app: GitHubApp; key: CryptoKey; exp: number } | null = null;
  /** When the alarm this object last set goes off; null when unknown. */
  private armed: number | null = null;
  private tokens = new Map<number, { token: string; exp: number }>();

  constructor(
    private readonly sql: SqlStorage,
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly tenant: () => string,
    private readonly audit: (actor: string, action: string, target: string, detail: string) => void,
  ) {}

  /** Runs one piece of work at a time, so GitHub calls cannot interleave with other changes. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- central config ------------------------------------------------------

  central(): CentralConfig {
    const r = this.sql.exec<{ data: string }>("SELECT data FROM orch_config WHERE id = 1").toArray()[0];
    return parseCentral(r ? JSON.parse(r.data) : null);
  }

  setCentral(v: unknown, actor: string): CentralConfig {
    let c: CentralConfig;
    try {
      c = parseCentral(v);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    this.sql.exec("INSERT INTO orch_config (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data", JSON.stringify(c));
    this.audit(actor, "orchestration.config", "", JSON.stringify(c));
    return c;
  }

  // ---- GitHub access ---------------------------------------------------------

  private async gitHubApp(): Promise<{ app: GitHubApp; key: CryptoKey }> {
    if (this.app && this.app.exp > Date.now()) return this.app;
    const app = await this.env.ROOT.getByName("root").gitHubApp();
    if (!app) throw new Error("no GitHub App is set up; run tofugraph github setup");
    this.app = { app, key: await importPrivateKey(app.private_key), exp: Date.now() + MIN };
    return this.app;
  }

  /** A client authenticated as the App's installation. */
  private async gh(installation: number): Promise<GitHub> {
    const urls = githubUrls(this.env);
    const hit = this.tokens.get(installation);
    if (hit && hit.exp > Date.now() + 5 * MIN) return new GitHub(urls.api, `token ${hit.token}`);
    const { app, key } = await this.gitHubApp();
    const jwt = await appJwt(app.app_id, key);
    const r = await new GitHub(urls.api, `Bearer ${jwt}`).json<{ token: string; expires_at: string }>("POST", `/app/installations/${installation}/access_tokens`);
    this.tokens.set(installation, { token: r.token, exp: Date.parse(r.expires_at) });
    return new GitHub(urls.api, `token ${r.token}`);
  }

  // ---- events ----------------------------------------------------------------

  /** Accepts a webhook delivery. The work continues after this returns, one delivery at a time. */
  async event(delivery: string, e: Event): Promise<void> {
    const now = Date.now();
    if (delivery) {
      if (this.sql.exec("SELECT 1 FROM deliveries WHERE id = ?", delivery).toArray().length) return;
      this.sql.exec("INSERT INTO deliveries (id, at) VALUES (?, ?)", delivery, now);
      this.sql.exec("DELETE FROM deliveries WHERE at < ?", now - 24 * 60 * MIN);
    }
    const work = this.serialize(() => this.handle(e)).catch((err) => console.error("github event", e.name, err));
    this.ctx.waitUntil(work);
  }

  private async handle(e: Event): Promise<void> {
    const p = e.payload;
    const installation = (p.installation as { id?: number } | undefined)?.id;
    const repo = p.repository as Repo | undefined;
    if (!installation || !repo) return;
    // A job that ended cannot report any more, whatever the settings now say about its repository or workflow file:
    // its runs, which were started while the repository was allowed, end with it.
    if (e.name === "workflow_run" && p.action === "completed") {
      this.jobEnded(repo, (p.workflow_run as WorkflowRun).id);
      await this.workflowRunCompleted(repo, p.workflow_run as WorkflowRun);
      return;
    }
    if (!repoAllowed(this.central(), repo.full_name)) return;
    if (e.name === "pull_request") {
      const pr = p.pull_request as PullPayload;
      const action = p.action as string;
      if (["opened", "reopened", "synchronize"].includes(action)) await this.refresh(installation, repo, pr, "autoplan", action === "reopened");
      else if (action === "closed") await this.closed(installation, repo, pr);
    } else if (e.name === "issue_comment" && p.action === "created") {
      const issue = p.issue as { number: number; pull_request?: unknown };
      const comment = p.comment as { body: string; user: { login: string; type: string } };
      if (!issue.pull_request || comment.user.type === "Bot") return;
      const parsed = parseCommand(comment.body);
      if (!parsed) return;
      await this.comment(installation, repo, issue.number, comment.user.login, parsed);
    }
  }

  private pull(repo: string, number: number): PullRow | null {
    return this.sql.exec<PullRow>("SELECT * FROM pulls WHERE repo = ? AND number = ?", repo, number).toArray()[0] ?? null;
  }

  private savePull(p: PullRow): void {
    p.updated_at = Date.now();
    this.sql.exec(
      `INSERT INTO pulls (repo, number, repo_id, installation_id, head_sha, base_ref, default_branch, fork, state, config, config_error, projects, note, comment_id, comment_hash, statuses, held, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, number) DO UPDATE SET repo_id = excluded.repo_id, installation_id = excluded.installation_id, head_sha = excluded.head_sha,
         base_ref = excluded.base_ref, default_branch = excluded.default_branch, fork = excluded.fork, state = excluded.state, config = excluded.config, config_error = excluded.config_error,
         projects = excluded.projects, note = excluded.note, comment_id = excluded.comment_id, comment_hash = excluded.comment_hash,
         statuses = excluded.statuses, held = excluded.held, updated_at = excluded.updated_at`,
      p.repo, p.number, p.repo_id, p.installation_id, p.head_sha, p.base_ref, p.default_branch, p.fork, p.state, p.config, p.config_error, p.projects, p.note,
      p.comment_id, p.comment_hash, p.statuses, p.held, p.updated_at,
    );
  }

  /** Records a pull request's current head and returns its row. */
  private upsertPull(installation: number, repo: Repo, pr: PullPayload): { pull: PullRow; moved: boolean } {
    const cur = this.pull(repo.full_name, pr.number);
    const fork = pr.head.repo?.full_name !== repo.full_name ? 1 : 0;
    const state = pr.merged ? "merged" : pr.state;
    if (cur) {
      const moved = cur.head_sha !== pr.head.sha;
      Object.assign(cur, { repo_id: repo.id, installation_id: installation, head_sha: pr.head.sha, base_ref: pr.base.ref, default_branch: repo.default_branch ?? cur.default_branch, fork, state });
      return { pull: cur, moved };
    }
    const pull: PullRow = {
      repo: repo.full_name,
      number: pr.number,
      repo_id: repo.id,
      installation_id: installation,
      head_sha: pr.head.sha,
      base_ref: pr.base.ref,
      default_branch: repo.default_branch ?? null,
      fork,
      state,
      config: null,
      config_error: null,
      projects: "[]",
      note: null,
      comment_id: null,
      comment_hash: null,
      statuses: "{}",
      held: "[]",
      updated_at: 0,
    };
    return { pull, moved: true };
  }

  /**
   * The runner of a repository, from .tofugraph.yml on its default branch.
   * A pull request's author chooses its head and its base, so neither may
   * move its runs to another executor. Without a valid file there, the
   * tenant's default.
   */
  private async defaultBranchRunner(gh: GitHub, pull: PullRow): Promise<RunnerKind> {
    const central = this.central();
    try {
      // Without a ref, GitHub reads the repository's default branch.
      const res = await gh.request("GET", `/repos/${pull.repo}/contents/${CONFIG_FILE}`, undefined, "application/vnd.github.raw+json");
      return parseRepoConfig(await res.text(), central).runner;
    } catch (e) {
      if ((e instanceof GitHubError && e.status === 404) || e instanceof ConfigError) return central.runner;
      throw e;
    }
  }

  /** The repository's default branch: from the webhook that recorded the pull request, else from GitHub. */
  private async defaultBranch(pull: PullRow): Promise<string> {
    if (!pull.default_branch) {
      const gh = await this.gh(pull.installation_id);
      pull.default_branch = (await gh.json<{ default_branch: string }>("GET", `/repos/${pull.repo}`)).default_branch;
      this.savePull(pull);
    }
    return pull.default_branch;
  }

  /** Reads .tofugraph.yml at the head commit. Returns null when the repository has none. */
  private async loadConfig(gh: GitHub, pull: PullRow): Promise<RepoConfig | null> {
    let text: string;
    try {
      const res = await gh.request("GET", `/repos/${pull.repo}/contents/${CONFIG_FILE}?ref=${pull.head_sha}`, undefined, "application/vnd.github.raw+json");
      text = await res.text();
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) {
        pull.config = null;
        pull.config_error = null;
        return null;
      }
      throw e;
    }
    try {
      const cfg = parseRepoConfig(text, this.central());
      const central = this.central();
      for (const p of cfg.projects) if (!stateAllowed(central, p.state)) throw new ConfigError(`project ${p.name}: state ${p.state} is not allowed in this tenant`);
      cfg.runner = await this.defaultBranchRunner(gh, pull);
      pull.config = JSON.stringify(cfg);
      pull.config_error = null;
      return cfg;
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      pull.config = null;
      pull.config_error = e.message;
      return null;
    }
  }

  private config(pull: PullRow): RepoConfig | null {
    return pull.config ? (JSON.parse(pull.config) as RepoConfig) : null;
  }

  private async changedFiles(gh: GitHub, pull: PullRow): Promise<string[]> {
    const files = await gh.list<{ filename: string; previous_filename?: string }>(`/repos/${pull.repo}/pulls/${pull.number}/files`, MAX_CHANGED_FILES_PAGES);
    return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  }

  /** Handles a new or updated pull request: discards plans for older commits and plans the changed projects. */
  private async refresh(installation: number, repo: Repo, pr: PullPayload, actor: string, again = false): Promise<void> {
    const up = this.upsertPull(installation, repo, pr);
    const pull = up.pull;
    const moved = up.moved || again;
    if (pull.fork) {
      pull.note = "Pull requests from forks are not planned.";
      this.savePull(pull);
      await this.publish(pull);
      return;
    }
    if (moved) {
      pull.note = null;
      await this.discardPlans(pull, null, "a newer commit was pushed");
    }
    const gh = await this.gh(installation);
    const cfg = await this.loadConfig(gh, pull);
    if (!cfg) {
      pull.projects = "[]";
      this.savePull(pull);
      // One that had statuses keeps getting them, so that a required status does not wait forever on a head without
      // the file.
      if (pull.config_error || this.heldOf(pull).length || pull.statuses !== "{}") await this.publish(pull);
      return;
    }
    const files = await this.changedFiles(gh, pull);
    const changed = cfg.projects.filter((p) => projectMatches(p, files));
    pull.projects = JSON.stringify(changed.map((p) => p.name));
    this.savePull(pull);
    if (moved) await this.startPlans(pull, changed.filter((p) => p.autoplan), actor);
    await this.publish(pull);
  }

  private async closed(installation: number, repo: Repo, pr: PullPayload): Promise<void> {
    const cur = this.pull(repo.full_name, pr.number);
    if (!cur) return;
    const { pull } = this.upsertPull(installation, repo, pr);
    const cfg = this.config(pull);
    if (pr.merged && cfg?.apply === "on_merge") {
      const planned = this.views(pull).filter((v) => v.plan?.status === "succeeded" && v.plan.summary?.instances && !v.apply);
      const ready = planned.filter((v) => this.frozenPlan(pull, v.plan!.tx_id));
      const legacy = planned.filter((v) => !this.frozenPlan(pull, v.plan!.tx_id)).map((v) => v.name);
      if (ready.length) {
        // Plans that are not applied, such as ones from before plans were frozen for their apply, or an older plan of
        // a project applied now whose own apply failed before it started, release what they reserved now: nothing
        // else would before they expire.
        await this.discardPlans(pull, null, "the pull request was merged", new Set(ready.map((v) => v.plan!.tx_id!)));
      }
      if (legacy.length) pull.note = `These projects were not applied on merge, because they were planned before plans were frozen for their apply: ${legacy.join(", ")}. Apply them from a new pull request.`;
      this.savePull(pull);
      if (ready.length) {
        await this.startApplies(pull, ready.map((v) => v.name), "merge");
        await this.publish(pull);
        return;
      }
    }
    await this.discardPlans(pull, null, pr.merged ? "the pull request was merged" : "the pull request was closed");
    this.savePull(pull);
    await this.publish(pull);
  }

  // ---- comments ----------------------------------------------------------------

  private async comment(installation: number, repo: Repo, number: number, user: string, parsed: NonNullable<ReturnType<typeof parseCommand>>): Promise<void> {
    const gh = await this.gh(installation);
    const pr = await gh.json<PullPayload & { mergeable: boolean | null }>("GET", `/repos/${repo.full_name}/pulls/${number}`);
    if (pr.state !== "open") return;
    const known = this.pull(repo.full_name, number);
    if (!known || known.head_sha !== pr.head.sha) await this.refresh(installation, repo, pr, "autoplan");
    const pull = this.pull(repo.full_name, number);
    if (!pull) return;
    if ("error" in parsed) {
      pull.note = `@${user}: ${parsed.error}.\n\n${HELP}`;
      this.savePull(pull);
      await this.publish(pull);
      return;
    }
    const cmd = parsed.command;
    if (cmd.name === "help") {
      pull.note = HELP;
      this.savePull(pull);
      await this.publish(pull);
      return;
    }
    if (pull.fork) return;
    const refuse = async (why: string) => {
      pull.note = `@${user}: \`tofugraph ${cmd.name}\` refused: ${why}`;
      this.savePull(pull);
      await this.publish(pull);
    };
    const perm = await this.permission(gh, pull.repo, user);
    if (perm !== "admin" && perm !== "write") return refuse("it needs write access to the repository.");
    const cfg = this.config(pull);
    if (!cfg) return refuse(pull.config_error ? "the configuration is invalid." : `the repository has no ${CONFIG_FILE}.`);
    pull.note = null;
    if (cmd.name === "unlock") {
      if (this.activeRuns(pull, "apply").length) return refuse("an apply is running.");
      await this.discardPlans(pull, null, `unlocked by ${user}`);
      this.audit(`github:${user}`, "pull.unlock", `${pull.repo}#${pull.number}`, "");
      pull.note = `@${user} discarded this pull request's plans.`;
      this.savePull(pull);
      await this.publish(pull);
      return;
    }
    const selected = this.select(cfg, pull, cmd);
    if ("error" in selected) return refuse(selected.error);
    if (cmd.name === "plan") {
      if (!selected.projects.length) return refuse("no project changed; name one with -p.");
      // A named project that the diff does not touch is still planned and shown.
      const shown = new Set(JSON.parse(pull.projects) as string[]);
      for (const p of selected.projects) shown.add(p.name);
      pull.projects = JSON.stringify(cfg.projects.filter((p) => shown.has(p.name)).map((p) => p.name));
      this.savePull(pull);
      await this.startPlans(pull, selected.projects, user);
      await this.publish(pull);
      return;
    }
    // apply
    if (cfg.apply === "on_merge") return refuse("this repository applies when the pull request is merged.");
    if (this.activeRuns(pull, "apply").length) return refuse("an apply is already running.");
    const views = this.views(pull).filter((v) => selected.projects.some((p) => p.name === v.name));
    const notPlanned = views.filter((v) => v.plan?.status !== "succeeded").map((v) => v.name);
    if (notPlanned.length) return refuse(`these projects have no successful plan at ${pull.head_sha.slice(0, 7)}: ${notPlanned.join(", ")}.`);
    const todo = views.filter((v) => v.plan!.summary?.instances && v.apply?.status !== "succeeded");
    if (!todo.length) return refuse("there is nothing to apply.");
    const unfrozen = todo.filter((v) => !this.frozenPlan(pull, v.plan!.tx_id)).map((v) => v.name);
    if (unfrozen.length) return refuse(`these projects were planned before plans were frozen for their apply; plan them again: ${unfrozen.join(", ")}.`);
    // An apply runs once per plan: one that may have changed resources must be committed or discarded first.
    const held = new Set((await this.refreshHeld(pull)).held.map((h) => h.tx_id));
    const again = todo.filter((v) => held.has(v.plan!.tx_id!)).map((v) => v.name);
    if (again.length) return refuse(`an apply of these projects already started and is waiting to be committed or discarded: ${again.join(", ")}.`);
    const teams = this.central().apply_teams;
    if (teams.length && !(await this.inTeams(gh, teams, user))) return refuse(`it needs membership of ${teams.join(" or ")}.`);
    const failed = await this.requirements(gh, pull, cfg, pr.mergeable);
    if (failed.length) return refuse(failed.join(" "));
    this.audit(`github:${user}`, "pull.apply", `${pull.repo}#${pull.number}`, todo.map((v) => v.name).join(", "));
    this.savePull(pull);
    await this.startApplies(pull, todo.map((v) => v.name), user);
    await this.publish(pull);
  }

  private select(cfg: RepoConfig, pull: PullRow, cmd: Command): { projects: Project[] } | { error: string } {
    if (cmd.projects.length) {
      const unknown = cmd.projects.filter((n) => !cfg.projects.some((p) => p.name === n));
      if (unknown.length) return { error: `unknown project ${unknown.join(", ")}.` };
      return { projects: cfg.projects.filter((p) => cmd.projects.includes(p.name)) };
    }
    const names = new Set(JSON.parse(pull.projects) as string[]);
    return { projects: cfg.projects.filter((p) => names.has(p.name)) };
  }

  /**
   * Which of the users can write to the repository. The collaborators list
   * covers outside collaborators and organization members with access, and
   * costs one request per 100 of them however many reviews there are.
   */
  private async writers(gh: GitHub, repo: string, users: string[]): Promise<Set<string>> {
    const collaborators = await gh.list<{ login: string; permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } }>(
      `/repos/${repo}/collaborators`,
      COLLABORATOR_PAGES,
    );
    const canWrite = new Map(collaborators.map((c) => [c.login.toLowerCase(), !!(c.permissions?.admin || c.permissions?.maintain || c.permissions?.push)]));
    const complete = collaborators.length < COLLABORATOR_PAGES * 100;
    const out = new Set<string>();
    for (const user of users) {
      const known = canWrite.get(user.toLowerCase());
      if (known ?? (!complete && ["admin", "write"].includes(await this.permission(gh, repo, user)))) out.add(user);
    }
    return out;
  }

  private async permission(gh: GitHub, repo: string, user: string): Promise<string> {
    try {
      const r = await gh.json<{ permission: string }>("GET", `/repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`);
      return r.permission;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return "none";
      throw e;
    }
  }

  private async inTeams(gh: GitHub, teams: string[], user: string): Promise<boolean> {
    for (const t of teams) {
      const [org, slug] = t.split("/");
      if (!org || !slug) continue;
      try {
        const m = await gh.json<{ state: string }>("GET", `/orgs/${org}/teams/${slug}/memberships/${encodeURIComponent(user)}`);
        if (m.state === "active") return true;
      } catch (e) {
        if (!(e instanceof GitHubError && e.status === 404)) throw e;
      }
    }
    return false;
  }

  /** Returns why the apply requirements are not met, or an empty list. */
  private async requirements(gh: GitHub, pull: PullRow, cfg: RepoConfig, mergeable: boolean | null): Promise<string[]> {
    const out: string[] = [];
    if (cfg.require.includes("approved")) {
      const reviews = await gh.list<{ user: { login: string } | null; state: string; commit_id?: string }>(
        `/repos/${pull.repo}/pulls/${pull.number}/reviews`,
      );
      const latest = new Map<string, (typeof reviews)[number]>();
      for (const r of reviews) if (r.user && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) latest.set(r.user.login, r);
      // An approval counts only for the commit it was given on: what is applied is the head.
      const counted = [...latest].filter(([, r]) => r.state === "CHANGES_REQUESTED" || (r.state === "APPROVED" && r.commit_id === pull.head_sha));
      // Only reviewers who can write to the repository count: GitHub accepts reviews from readers, and on a
      // public repository from anyone.
      const writers = counted.length ? await this.writers(gh, pull.repo, counted.map(([user]) => user)) : new Set<string>();
      const states = counted.filter(([user]) => writers.has(user)).map(([, r]) => r.state);
      if (states.includes("CHANGES_REQUESTED")) out.push("A reviewer requested changes.");
      else if (!states.includes("APPROVED")) out.push("The pull request is not approved by anyone with write access.");
    }
    if (cfg.require.includes("mergeable")) {
      if (mergeable === null) out.push("GitHub is still checking whether the pull request can be merged; try again in a moment.");
      else if (!mergeable) out.push("The pull request has merge conflicts.");
    }
    if (cfg.require.includes("checks")) {
      const sha = pull.head_sha;
      const combined = await gh.json<{ statuses: { context: string; state: string }[] }>("GET", `/repos/${pull.repo}/commits/${sha}/status`);
      const bad = combined.statuses.filter((s) => !s.context.startsWith("tofugraph/") && s.state !== "success").map((s) => s.context);
      const runs = await gh.list<{ name: string; status: string; conclusion: string | null }>(`/repos/${pull.repo}/commits/${sha}/check-runs`, 5, "check_runs");
      for (const r of runs) {
        if (r.name.startsWith("tofugraph")) continue;
        if (r.status !== "completed" || !["success", "neutral", "skipped"].includes(r.conclusion ?? "")) bad.push(r.name);
      }
      if (bad.length) out.push(`These checks have not passed: ${[...new Set(bad)].join(", ")}.`);
    }
    return out;
  }

  // ---- runs --------------------------------------------------------------------

  private runs(pull: PullRow): RunRow[] {
    return this.sql.exec<RunRow>("SELECT * FROM runs WHERE repo = ? AND number = ? ORDER BY created_at, id", pull.repo, pull.number).toArray();
  }

  private activeRuns(pull: PullRow, command?: "plan" | "apply"): RunRow[] {
    return this.runs(pull).filter((r) => ACTIVE.includes(r.status) && (!command || r.command === command));
  }

  getRun(id: string): RunRow | null {
    return this.sql.exec<RunRow>("SELECT * FROM runs WHERE id = ?", id).toArray()[0] ?? null;
  }

  private putRun(r: RunRow): void {
    this.sql.exec(
      `INSERT INTO runs (id, repo, number, project, project_json, command, executor, status, sha, tx_id, token_hash, deadline, gh_run_id, agent, idle_at, log_url,
         summary, output, error, actor, created_at, started_at, finished_at, plan_sha256, protocol)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, tx_id = excluded.tx_id, token_hash = excluded.token_hash, deadline = excluded.deadline,
         gh_run_id = excluded.gh_run_id, agent = excluded.agent, idle_at = excluded.idle_at, log_url = excluded.log_url, summary = excluded.summary, output = excluded.output, error = excluded.error,
         started_at = excluded.started_at, finished_at = excluded.finished_at, plan_sha256 = excluded.plan_sha256, protocol = excluded.protocol`,
      r.id, r.repo, r.number, r.project, r.project_json, r.command, r.executor, r.status, r.sha, r.tx_id, r.token_hash, r.deadline, r.gh_run_id,
      r.agent, r.idle_at ?? null, r.log_url, r.summary, r.output, r.error, r.actor, r.created_at, r.started_at, r.finished_at, r.plan_sha256 ?? null, r.protocol ?? null,
    );
  }

  /** The latest plan and apply run of each shown project at the head commit. */
  private views(pull: PullRow): ProjectView[] {
    const cfg = this.config(pull);
    if (!cfg) return [];
    const names = new Set(JSON.parse(pull.projects) as string[]);
    const runs = this.runs(pull).filter((r) => r.sha === pull.head_sha);
    return cfg.projects
      .filter((p) => names.has(p.name))
      .map((p) => {
        const mine = runs.filter((r) => r.project === p.name);
        const plan = mine.filter((r) => r.command === "plan").pop() ?? null;
        // An apply belongs to the plan it applies, so a newer plan hides it.
        const apply = mine.filter((r) => r.command === "apply" && plan && r.tx_id === plan.tx_id).pop() ?? null;
        return { name: p.name, dir: p.dir, state: p.state, workspace: p.workspace, plan: plan && runView(plan), apply: apply && runView(apply) };
      });
  }

  private stateRef(p: Project): StateRef {
    return { tenant: this.tenant(), state: p.state, workspace: p.workspace };
  }

  private newRun(pull: PullRow, p: Project, command: "plan" | "apply", actor: string, txId: string | null): RunRow {
    return {
      id: randomId(9),
      repo: pull.repo,
      number: pull.number,
      project: p.name,
      project_json: JSON.stringify(p),
      command,
      executor: this.config(pull)?.runner ?? "actions",
      status: "waiting",
      sha: pull.head_sha,
      tx_id: txId,
      token_hash: null,
      deadline: null,
      gh_run_id: null,
      agent: null,
      idle_at: null,
      log_url: null,
      summary: null,
      output: null,
      error: null,
      actor,
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
      plan_sha256: null,
      protocol: null,
    };
  }

  /** Queues plan runs. Earlier plans of the same projects are discarded first. */
  private async startPlans(pull: PullRow, projects: Project[], actor: string): Promise<void> {
    if (!projects.length) return;
    await this.discardPlans(pull, new Set(projects.map((p) => p.name)), "planned again");
    const applying = this.activeRuns(pull, "apply").length > 0;
    for (const p of projects) {
      const r = this.newRun(pull, p, "plan", actor, null);
      this.putRun(r);
      if (!applying) await this.dispatch(pull, r);
    }
    this.armAlarm();
  }

  private async startApplies(pull: PullRow, names: string[], actor: string): Promise<void> {
    const cfg = this.config(pull)!;
    for (const v of this.views(pull).filter((x) => names.includes(x.name))) {
      const p = cfg.projects.find((x) => x.name === v.name)!;
      const r = this.newRun(pull, p, "apply", actor, v.plan!.tx_id!);
      this.putRun(r);
      await this.dispatch(pull, r);
    }
    this.armAlarm();
  }

  /** Hands a run to its executor: starts the workflow, or offers the run to the connected agents. */
  private async dispatch(pull: PullRow, r: RunRow): Promise<void> {
    const central = this.central();
    const workflow = central.workflow;
    if (!central.runners.includes(r.executor as RunnerKind)) {
      Object.assign(r, { status: "failed", finished_at: Date.now(), error: `runner ${r.executor} is not allowed in this tenant; allowed: ${central.runners.join(", ")}` });
      this.putRun(r);
      return;
    }
    r.status = "dispatched";
    r.deadline = Date.now() + this.claimTimeout();
    if (r.executor === "agent") {
      this.putRun(r);
      this.offer([r]);
      return;
    }
    let branch = pull.default_branch ?? "the default branch";
    try {
      const gh = await this.gh(pull.installation_id);
      // The workflow is taken from the default branch, never from the pull request's head or the base it chose.
      branch = await this.defaultBranch(pull);
      await gh.request("POST", `/repos/${pull.repo}/actions/workflows/${workflow}/dispatches`, {
        ref: branch,
        inputs: { run: `${this.tenant()}/${r.id}`, sha: r.sha },
      });
    } catch (e) {
      r.status = "failed";
      r.deadline = null;
      r.finished_at = Date.now();
      r.error =
        e instanceof GitHubError && e.status === 404
          ? `could not start .github/workflows/${workflow} on ${branch}; add it with: tofugraph github workflow`
          : (e as Error).message;
    }
    this.putRun(r);
  }

  /**
   * Discards plans: cancels plan runs that have not finished and aborts the
   * transactions of finished plans that were not applied. A transaction
   * that is being applied is never touched, and the state object refuses to
   * abort one that an apply may have changed: that one is kept and shown on
   * the pull request until someone commits or discards it. With names, only
   * those projects; the transactions in keep are left alone.
   */
  private async discardPlans(pull: PullRow, names: Set<string> | null, why: string, keep: Set<string> | null = null): Promise<void> {
    // Holds that are settled by now are dropped first, so their plans are discarded below.
    await this.refreshHeld(pull);
    const runs = this.runs(pull);
    const applying = new Set(runs.filter((r) => r.command === "apply" && ACTIVE.includes(r.status)).map((r) => r.tx_id));
    const applied = new Set(runs.filter((r) => r.command === "apply" && r.status === "succeeded").map((r) => r.tx_id));
    // A held transaction may hold changed resources, for example of an apply from before the server was upgraded,
    // which the state object may not know was applied: it is not aborted here. Its plan is discarded once the hold
    // is dropped with nothing applied.
    const held = this.heldOf(pull);
    const marks = new Set<string>();
    for (const r of runs) {
      if (r.command !== "plan" || (names && !names.has(r.project))) continue;
      if (r.tx_id && (applying.has(r.tx_id) || applied.has(r.tx_id) || keep?.has(r.tx_id))) continue;
      const h = r.tx_id ? held.find((x) => x.tx_id === r.tx_id) : undefined;
      if (h) {
        if (!h.discard) marks.add(h.tx_id);
        continue;
      }
      // Only unfinished plans and plans with changes can hold an open transaction.
      const holds = ACTIVE.includes(r.status) || (r.status === "succeeded" && !!r.summary && (JSON.parse(r.summary) as PlanSummary).instances > 0);
      if (!holds) continue;
      r.status = "cancelled";
      r.error = why;
      r.finished_at = Date.now();
      r.token_hash = null;
      r.deadline = null;
      this.putRun(r);
      if (r.tx_id) await this.abortTx(pull, r, r.tx_id, why);
    }
    if (marks.size) {
      // Marked on the list as it is now: aborting the plans above may have added transactions to it.
      const latest = this.heldOf(pull);
      for (const h of latest) if (marks.has(h.tx_id) && !h.discard) h.discard = why;
      pull.held = JSON.stringify(latest);
      this.savePull(pull);
    }
    for (const r of runs) {
      // Applies that wait for a plan run that is now gone are cancelled too.
      if (r.command === "apply" && r.status === "waiting" && (!names || names.has(r.project))) {
        r.status = "cancelled";
        r.error = why;
        r.finished_at = Date.now();
        this.putRun(r);
      }
    }
  }

  private async stateCall(ref: StateRef, method: string, path: string, body?: unknown): Promise<Response> {
    return this.env.STATE.getByName(`${ref.tenant}/${ref.state}/${ref.workspace}`).fetch(
      new Request(`https://state/api/${path}`, {
        method,
        // Admin, because the orchestrator names the run that owns each
        // transaction it opens and freezes a plan once it is reported; both
        // need admin. Its other calls (read, abort) need no more than a planner.
        headers: { "x-tg-ref": JSON.stringify(ref), "x-tg-actor": "tofugraph", "x-tg-principal": "tofugraph", "x-tg-role": "admin", "content-type": "application/json" },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );
  }

  /**
   * Aborts the transaction of run r. The state object refuses when an apply
   * may have changed it; the transaction is then kept and listed on the
   * pull request instead.
   */
  private async abortTx(pull: PullRow, r: RunRow, txId: string, why: string): Promise<void> {
    const p = JSON.parse(r.project_json) as Project;
    let failed: string;
    try {
      const res = await this.stateCall(this.stateRef(p), "POST", `transactions/${encodeURIComponent(txId)}/abort`, { reason: why });
      if (res.ok || res.status === 404) return;
      const body = (await res.json().catch(() => ({}))) as { error?: string; applied?: string };
      if (res.status === 409 && body.applied) return this.hold(pull, r, txId, `it was not aborted when ${why}: ${body.error ?? ""}`);
      // Committed or aborted already.
      if (res.status === 409) return;
      failed = `${res.status} ${body.error ?? ""}`;
    } catch (e) {
      failed = (e as Error).message;
    }
    // Its plan is gone, but the transaction still reserves what it planned: it is aborted when the pull request is
    // next published, and until then kept on the list, out of sight.
    console.error("aborting transaction", txId, failed);
    this.hold(pull, r, txId, `it could not be aborted yet when ${why}`, why);
  }

  /**
   * Lists a transaction that an apply may have changed on its pull request, until someone commits or discards it.
   * With aborting, the transaction is only waiting to be aborted, for that reason: it is not shown, and is aborted
   * once the state object says nothing was applied in it.
   */
  private hold(pull: PullRow, r: RunRow, txId: string, why: string, aborting?: string): void {
    const p = JSON.parse(r.project_json) as Project;
    const held = JSON.parse(pull.held) as HeldTx[];
    const entry: HeldTx = { tx_id: txId, project: p.name, tenant: this.tenant(), state: p.state, workspace: p.workspace, why };
    if (aborting) Object.assign(entry, { discard: aborting, aborting: true });
    const i = held.findIndex((h) => h.tx_id === txId && h.state === p.state && h.workspace === p.workspace);
    const old = held[i];
    // A transaction shown on the pull request stays shown, with why.
    if (old && aborting && !old.aborting) held[i] = { ...old, discard: old.discard ?? aborting };
    else if (old) held[i] = old.discard ? { ...entry, discard: old.discard } : entry;
    else held.push(entry);
    pull.held = JSON.stringify(held);
    this.savePull(pull);
  }

  private heldOf(pull: PullRow): HeldTx[] {
    return JSON.parse(pull.held ?? "[]") as HeldTx[];
  }

  /** Whether the plan run of transaction txId had its plan frozen for an apply. */
  private frozenPlan(pull: PullRow, txId: string | null): boolean {
    return !!txId && this.runs(pull).some((x) => x.command === "plan" && x.tx_id === txId && x.status === "succeeded" && !!x.plan_sha256);
  }

  /**
   * What the state object says about a transaction: whether it is open and
   * whether an apply may have changed it. null when it cannot say.
   */
  private async txStatus(ref: StateRef, txId: string): Promise<TxStatus | "gone" | null> {
    try {
      const res = await this.stateCall(ref, "GET", `transactions/${encodeURIComponent(txId)}`);
      if (res.status === 404) return "gone";
      if (!res.ok) return null;
      const t = (await res.json()) as { status: string; applied?: string | null; revision?: number | null; intent?: string[] | null };
      return { status: t.status, applied: t.applied ?? null, revision: t.revision ?? null, intent: t.intent ?? null };
    } catch (e) {
      console.error("reading transaction", txId, e);
      return null;
    }
  }

  /**
   * Keeps held transactions that are open with what an apply left in them,
   * those an apply run that stopped reporting may still start to apply, and
   * those the state object cannot tell about; drops the others. unknown is
   * set when something could not be found out, so it is asked again later.
   */
  private async refreshHeld(pull: PullRow): Promise<{ held: HeldTx[]; unknown: boolean }> {
    const held = this.heldOf(pull);
    if (!held.length) return { held, unknown: false };
    const keep: HeldTx[] = [];
    let unknown = false;
    let changed = false;
    for (const h of held) {
      const t = await this.txStatus({ tenant: this.tenant(), state: h.state, workspace: h.workspace }, h.tx_id);
      if (t === null) {
        unknown = true;
        keep.push(h);
        continue;
      }
      if (t === "gone" || t.status !== "open") continue;
      if (t.applied !== null) {
        if (h.aborting) {
          delete h.aborting;
          h.why = `it was not aborted when ${h.discard}: an apply may have changed it`;
          changed = true;
        }
        keep.push(h);
        continue;
      }
      // No apply started yet. A run that stopped reporting may still start one until it is fenced off.
      let settled = true;
      for (const r of this.lateRuns(h.tx_id)) {
        const f = await this.fenceRun(r);
        if (f === null) unknown = true;
        if (f !== "fenced") settled = false;
      }
      if (!settled) keep.push(h);
      // Nothing was applied: a plan that was discarded while it was held is dropped now, which frees what it reserved.
      else if (h.discard && !(await this.abortHeld(pull, h))) {
        unknown = true;
        keep.push(h);
      }
    }
    if (changed || keep.length !== held.length) {
      pull.held = JSON.stringify(keep);
      this.savePull(pull);
    }
    return { held: keep, unknown };
  }

  /**
   * Apply runs of transaction txId that may still start its apply, or
   * whose start the state object must still record: those that stopped
   * reporting recently with a token that still works, and every one from
   * before runners asked first, whatever became of it or its token, until
   * the state object records it as applying.
   */
  private lateRuns(txId: string): RunRow[] {
    const rows = this.sql
      .exec<RunRow>(
        `SELECT * FROM runs WHERE tx_id = ? AND command = 'apply' AND started_at IS NOT NULL
           AND (protocol IS NULL OR (token_hash IS NOT NULL AND status = 'failed' AND finished_at > ?))
         ORDER BY started_at, created_at, id`,
        txId, Date.now() - LATE_APPLY,
      )
      .toArray();
    // Of the attempts from before the upgrade, only the last one may be applying: an earlier one was given up for it.
    const legacy = rows.filter((r) => r.protocol === null);
    const superseded = new Set(legacy.slice(0, -1).map((r) => r.id));
    this.revokeSuperseded(legacy);
    return rows.filter((r) => !superseded.has(r.id));
  }

  /** Revokes the tokens of all but the last of these apply attempts from before the upgrade. */
  private revokeSuperseded(legacy: RunRow[]): void {
    for (const r of legacy.slice(0, -1)) {
      if (r.token_hash === null) continue;
      this.sql.exec("UPDATE runs SET token_hash = NULL WHERE id = ?", r.id);
      r.token_hash = null;
    }
  }

  /**
   * Settles whether apply run r, which no longer reports, started its
   * apply. If it did not, the state object no longer lets it start one,
   * and its token is revoked. A run from before runners asked first is
   * recorded as having started, since it may be applying. Returns
   * "started" when the run started the apply, so its token keeps working
   * for a while; "fenced" when no apply started; "other" when someone else
   * started one, so the transaction may still hold changed resources;
   * null when the state object cannot say.
   */
  private async fenceRun(r: RunRow): Promise<"started" | "fenced" | "other" | null> {
    if (!r.tx_id) return "started";
    const p = JSON.parse(r.project_json) as Project;
    let other = false;
    try {
      const res = await this.stateCall(this.stateRef(p), "POST", `transactions/${encodeURIComponent(r.tx_id)}/fence`, { principal: `run:${r.id}`, legacy: r.protocol === null });
      if (res.status !== 404) {
        if (!res.ok) return null;
        const f = (await res.json()) as { started_by_run: boolean; applied: "state" | "apply" | null };
        if (f.started_by_run) return "started";
        other = f.applied !== null;
      }
    } catch (e) {
      console.error("fencing run", r.id, e);
      return null;
    }
    this.sql.exec("UPDATE runs SET token_hash = NULL WHERE id = ?", r.id);
    r.token_hash = null;
    return other ? "other" : "fenced";
  }

  /**
   * Aborts held transaction h, whose plan was discarded while it was held
   * and which holds nothing applied, and cancels its plan run. Returns
   * whether the transaction is no longer open; if not, it is tried again.
   */
  private async abortHeld(pull: PullRow, h: HeldTx): Promise<boolean> {
    try {
      const res = await this.stateCall({ tenant: this.tenant(), state: h.state, workspace: h.workspace }, "POST", `transactions/${encodeURIComponent(h.tx_id)}/abort`, { reason: h.discard });
      if (!res.ok && res.status !== 404) {
        console.error("aborting transaction", h.tx_id, res.status, await res.text().catch(() => ""));
        return false;
      }
    } catch (e) {
      console.error("aborting transaction", h.tx_id, e);
      return false;
    }
    for (const r of this.runs(pull)) {
      if (r.command !== "plan" || r.tx_id !== h.tx_id || r.status !== "succeeded") continue;
      r.status = "cancelled";
      r.error = h.discard ?? null;
      r.finished_at = Date.now();
      r.token_hash = null;
      this.putRun(r);
    }
    return true;
  }

  /** Takes a transaction off the pull request's list of held transactions. */
  private unhold(pull: PullRow, txId: string, state: string, workspace: string): void {
    const held = this.heldOf(pull);
    const rest = held.filter((h) => !(h.tx_id === txId && h.state === state && h.workspace === workspace));
    if (rest.length === held.length) return;
    pull.held = JSON.stringify(rest);
    this.savePull(pull);
  }

  /**
   * Marks the pull request's comment and statuses as out of date, with the
   * change that made them so: if the object stops before they are
   * published, the alarm publishes them.
   */
  private due(pull: PullRow): void {
    const now = Date.now();
    this.sql.exec("UPDATE pulls SET publish_at = MIN(COALESCE(publish_at, ?), ?) WHERE repo = ? AND number = ?", now, now, pull.repo, pull.number);
    this.armAlarm();
  }

  /**
   * Lists the applies that were running when the server started fencing
   * applies. Their runners apply without asking the server first and are
   * never fenced, so their transactions stay listed until the state object
   * says how they ended.
   */
  adoptLegacyRuns(): void {
    // A run that failed may still have changed resources, however long ago, and its transaction may still be open: the
    // state object says which when the hold is settled, and a transaction that ended since is dropped then.
    const rows = this.sql
      .exec<RunRow>(
        `SELECT * FROM runs WHERE command = 'apply' AND tx_id IS NOT NULL AND started_at IS NOT NULL AND status IN ('running', 'failed', 'cancelled')
         ORDER BY started_at, created_at, id`,
      )
      .toArray();
    const byTx = new Map<string, RunRow[]>();
    for (const r of rows) byTx.set(r.tx_id!, [...(byTx.get(r.tx_id!) ?? []), r]);
    for (const attempts of byTx.values()) {
      this.revokeSuperseded(attempts);
      const r = attempts.at(-1)!;
      const pull = this.pull(r.repo, r.number);
      if (!pull) continue;
      this.hold(pull, r, r.tx_id!, `apply run ${r.id} was ${r.status === "running" ? "running" : "failing"} when the server was upgraded; check that it finished`);
      this.due(pull);
    }
  }

  /**
   * The apply run from before runners asked first that may be applying transaction txId of state/workspace, as run:ID:
   * the last one that started and did not succeed. Its pull request lists the transaction until someone commits or
   * discards it. The state object asks before it ends such a transaction, which nothing else tells it about.
   *
   * The answer is read at once, outside the queue: the state object asks while a commit, abort or apply waits for it,
   * and that abort may be one this object sent from inside the queue, which would then wait for itself. Listing the
   * transaction on its pull request changes the pull request, so it waits its turn in the queue.
   */
  async legacyApplyRun(state: string, workspace: string, txId: string): Promise<string | null> {
    const r = this.legacyAttempts(state, workspace, txId).at(-1);
    if (!r) return null;
    this.ctx.waitUntil(
      this.serialize(async () => {
        const attempts = this.legacyAttempts(state, workspace, txId);
        this.revokeSuperseded(attempts);
        const last = attempts.at(-1);
        const pull = last ? this.pull(last.repo, last.number) : null;
        if (!last || !pull) return;
        this.hold(pull, last, txId, `apply run ${last.id}, from before the server was upgraded, may have changed resources; check that it finished`);
        this.due(pull);
      }).catch((e) => console.error("listing transaction", txId, "on its pull request", e)),
    );
    return `run:${r.id}`;
  }

  /** The apply attempts from before runners asked first that started on transaction txId of state/workspace and did not succeed, oldest first. */
  private legacyAttempts(state: string, workspace: string, txId: string): RunRow[] {
    return this.sql
      .exec<RunRow>(
        `SELECT * FROM runs WHERE tx_id = ? AND command = 'apply' AND started_at IS NOT NULL AND protocol IS NULL AND status IN ('running', 'failed', 'cancelled')
         ORDER BY started_at, created_at, id`,
        txId,
      )
      .toArray()
      .filter((r) => {
        const p = JSON.parse(r.project_json) as Project;
        return p.state === state && p.workspace === workspace;
      });
  }

  /** Takes a transaction that someone committed or discarded off the pull requests that list it, and updates them. */
  async txResolved(state: string, workspace: string, txId: string): Promise<void> {
    await this.serialize(async () => {
      const pulls = this.sql.exec<PullRow>("SELECT * FROM pulls WHERE held != '[]'").toArray();
      for (const pull of pulls) {
        const before = pull.held;
        this.unhold(pull, txId, state, workspace);
        if (pull.held === before) continue;
        this.due(pull);
        await this.publish(pull);
      }
    });
  }

  // ---- runner API ---------------------------------------------------------------

  /**
   * Claims a dispatched run for a GitHub Actions job, after its OIDC token
   * was verified. protocol is the version of the runner protocol the job's
   * runner speaks; an older runner fails the run, since the workflow file
   * must be brought up to date first.
   */
  async claim(id: string, claims: ActionsClaims, logUrl: string | null, protocol: unknown): Promise<ClaimedRun> {
    return this.serialize(async () => {
      const r = this.claimable(id, "actions");
      const pull = this.pull(r.repo, r.number)!;
      if (String(claims.repository_id) !== String(pull.repo_id)) throw new HttpError(403, `this run belongs to ${r.repo}, not ${claims.repository}`);
      const workflow = this.central().workflow;
      // Only the tenant's workflow, as it is on the default branch, may claim: not a copy started on another branch.
      const branch = await this.defaultBranch(pull);
      const ref = claims.workflow_ref ?? "";
      const at = `/.github/workflows/${workflow}@refs/heads/${branch}`;
      if (ref.slice(0, -at.length).toLowerCase() !== pull.repo.toLowerCase() || !ref.endsWith(at)) {
        throw new HttpError(403, `runs must be claimed from .github/workflows/${workflow} on ${branch}`);
      }
      if (!compatible(protocol)) {
        const why = `the workflow runs a tofugraph runner older than this server; update .github/workflows/${workflow} with tofugraph github workflow, then run the command again`;
        await this.fail(r, why);
        throw new HttpError(426, why);
      }
      return this.start(r, pull, { gh_run_id: String(claims.run_id), log_url: logUrl, protocol: Number(protocol) });
    });
  }

  /**
   * Claims a dispatched run for a self-hosted agent whose key covers the
   * run's repository. An agent older than the server is refused; the run
   * stays queued for another agent.
   */
  async claimForAgent(id: string, agent: AgentInfo, protocol: unknown): Promise<ClaimedRun> {
    return this.serialize(async () => {
      const r = this.claimable(id, "agent");
      if (!agentServes(agent, r.repo)) throw new HttpError(403, `agent key ${agent.name} does not cover ${r.repo}`);
      if (!this.central().runners.includes("agent")) {
        await this.fail(r, "agents are not allowed in this tenant");
        throw new HttpError(403, "agents are not allowed in this tenant");
      }
      if (!compatible(protocol)) throw new HttpError(426, "this tofugraph agent is older than the server; upgrade it");
      const pull = this.pull(r.repo, r.number)!;
      // A token that can only read this one repository, for downloading the run's commit.
      const { app, key } = await this.gitHubApp();
      const urls = githubUrls(this.env);
      const t = await new GitHub(urls.api, `Bearer ${await appJwt(app.app_id, key)}`).json<{ token: string }>(
        "POST",
        `/app/installations/${pull.installation_id}/access_tokens`,
        { repository_ids: [pull.repo_id], permissions: { contents: "read" } },
      );
      this.seen(agent, true);
      const claimed = await this.start(r, pull, { agent: agent.id, protocol: Number(protocol) });
      claimed.checkout = { tarball_url: `${urls.api}/repos/${r.repo}/tarball/${r.sha}`, token: t.token };
      return claimed;
    });
  }

  private heartbeatTimeout(): number {
    const s = Number(this.env.TOFUGRAPH_HEARTBEAT_TIMEOUT_SECONDS);
    return Number.isFinite(s) && s > 0 ? s * 1000 : HEARTBEAT_TIMEOUT;
  }

  private claimTimeout(): number {
    const s = Number(this.env.TOFUGRAPH_CLAIM_TIMEOUT_SECONDS);
    return Number.isFinite(s) && s > 0 ? s * 1000 : CLAIM_TIMEOUT;
  }

  private claimable(id: string, executor: string): RunRow {
    const r = this.getRun(id);
    if (!r) throw new HttpError(404, "no such run");
    if (r.executor !== executor) throw new HttpError(409, `run ${id} is for ${r.executor === "agent" ? "a self-hosted agent" : "GitHub Actions"}`);
    if (r.status !== "dispatched") throw new HttpError(409, `run ${id} is ${r.status}`);
    return r;
  }

  /**
   * Starts a claimed run. A plan gets a new transaction that only its run
   * token can use. An apply is told the SHA-256 of the plan it must apply.
   */
  private async start(r: RunRow, pull: PullRow, by: Partial<Pick<RunRow, "gh_run_id" | "log_url" | "agent" | "protocol">>): Promise<ClaimedRun> {
    const p = JSON.parse(r.project_json) as Project;
    let planSha: string | null = null;
    if (r.command === "plan") {
      const res = await this.stateCall(this.stateRef(p), "POST", "transactions", { label: `${r.repo}#${r.number} (${p.name})`, owner: `run:${r.id}` });
      if (!res.ok) throw new HttpError(502, `opening a transaction on ${p.state}/${p.workspace}: ${((await res.json()) as { error: string }).error}`);
      r.tx_id = ((await res.json()) as { id: string }).id;
    } else {
      planSha = this.runs(pull).find((x) => x.command === "plan" && x.tx_id === r.tx_id)?.plan_sha256 ?? null;
      if (!planSha) {
        await this.fail(r, "its plan was made before plans were frozen for their apply, so it must be planned again");
        throw new HttpError(409, `run ${r.id} has no frozen plan; plan again`);
      }
    }
    const token = `tgr_${this.tenant()}_${randomSecret()}`;
    const now = Date.now();
    Object.assign(r, {
      status: "running",
      token_hash: await sha256Hex(token),
      deadline: now + this.heartbeatTimeout(),
      started_at: now,
      ...by,
    });
    this.putRun(r);
    this.armAlarm();
    await this.publish(pull);
    return {
      token,
      run: {
        id: r.id,
        tenant: this.tenant(),
        command: r.command,
        repo: r.repo,
        number: r.number,
        sha: r.sha,
        tx_id: r.tx_id!,
        state: this.stateRef(p),
        project: p,
        ...(r.command === "apply" ? { plan_sha256: planSha } : {}),
      },
      heartbeat_seconds: heartbeatEvery(this.heartbeatTimeout()) / 1000,
    };
  }

  // ---- agents -------------------------------------------------------------------

  /** Runs waiting for an agent, as they are offered to agents. */
  private offerOf(r: RunRow) {
    return { run: `${this.tenant()}/${r.id}`, repo: r.repo, number: r.number, project: r.project, command: r.command };
  }

  /** The runs an agent may claim now. Agents poll this in case a WebSocket message was lost. */
  queuedFor(agent: AgentInfo) {
    this.seen(agent, false);
    return this.sql
      .exec<RunRow>("SELECT * FROM runs WHERE status = 'dispatched' AND executor = 'agent' ORDER BY created_at, id")
      .toArray()
      .filter((r) => agentServes(agent, r.repo))
      .map((r) => this.offerOf(r));
  }

  /** Sends new runs to the connected agents whose keys cover them. */
  private offer(runs: RunRow[]): void {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as AgentInfo | null;
      if (!a) continue;
      const mine = runs.filter((r) => agentServes(a, r.repo));
      if (!mine.length) continue;
      try {
        ws.send(JSON.stringify({ type: "runs", runs: mine.map((r) => this.offerOf(r)) }));
      } catch {
        // A closed socket; the agent's poll picks the run up.
      }
    }
  }

  /** Records when an agent was last seen, at most every few minutes unless forced. */
  seen(agent: AgentInfo, force: boolean): void {
    const row = this.sql.exec<{ last_seen: number; concurrency: number | null }>("SELECT last_seen, concurrency FROM agents WHERE id = ?", agent.id).toArray()[0];
    const now = Date.now();
    const changed = agent.concurrency !== undefined && agent.concurrency !== row?.concurrency;
    if (row && !force && !changed && now - row.last_seen < LAST_SEEN_EVERY) return;
    this.sql.exec(
      `INSERT INTO agents (id, name, repos, last_seen, concurrency) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, repos = excluded.repos, last_seen = excluded.last_seen,
         concurrency = COALESCE(excluded.concurrency, agents.concurrency)`,
      agent.id, agent.name, JSON.stringify(agent.repos), now, agent.concurrency ?? null,
    );
  }

  /**
   * What the agents that cover a repository are doing: "busy" when one of
   * them has every slot taken by a run in progress, so a waiting run will
   * get a slot; "idle" when one is around with a free slot but has not
   * claimed the run, so it cannot run it; otherwise "none".
   */
  private agentsFor(repo: string): "busy" | "idle" | "none" {
    // Slots per agent key: what its open connections said, or else what it said when it last polled.
    const slots = new Map<string, number>();
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as AgentInfo | null;
      if (!a || !agentServes(a, repo)) continue;
      // A connection left over from before a reconnect stops pinging; its slots are not counted.
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? a.connected_at ?? 0;
      if (pinged < now - SOCKET_ALIVE) continue;
      slots.set(a.id, (slots.get(a.id) ?? 0) + (a.concurrency ?? 1));
    }
    let idle = slots.size > 0;
    const rows = this.sql.exec<{ id: string; repos: string; last_seen: number; concurrency: number | null }>("SELECT id, repos, last_seen, concurrency FROM agents").toArray();
    for (const a of rows) {
      if (!agentServes({ repos: JSON.parse(a.repos) as string[] }, repo)) continue;
      const running = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE status = 'running' AND agent = ?", a.id).one().n;
      if (running >= (slots.get(a.id) ?? a.concurrency ?? 1)) return "busy";
      if (a.last_seen > now - AGENT_ALIVE) idle = true;
    }
    return idle ? "idle" : "none";
  }

  listAgents() {
    const connected = new Map<string, number>();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as AgentInfo | null;
      if (a) connected.set(a.id, (connected.get(a.id) ?? 0) + 1);
    }
    return this.sql
      .exec<{ id: string; name: string; last_seen: number }>("SELECT id, name, last_seen FROM agents ORDER BY name, id")
      .toArray()
      .map((a) => ({
        id: a.id,
        name: a.name,
        last_seen: iso(a.last_seen),
        connections: connected.get(a.id) ?? 0,
        running: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE status = 'running' AND agent = ?", a.id).one().n,
      }));
  }

  /**
   * Resolves a runner token to the principal its state requests run as. The
   * token is bound to its run's state, workspace and transaction. An apply
   * that timed out may still be running, so its token keeps working for a
   * while: it can still write to and commit its own transaction.
   */
  authenticateRunner(hash: string): Principal | null {
    const r = this.sql
      .exec<RunRow>(
        `SELECT * FROM runs WHERE token_hash = ? AND (status = 'running' OR (command = 'apply' AND status = 'failed' AND started_at IS NOT NULL AND finished_at > ?))`,
        hash, Date.now() - LATE_APPLY,
      )
      .toArray()[0];
    if (!r || !r.tx_id) return null;
    const p = JSON.parse(r.project_json) as Project;
    return {
      id: `run:${r.id}`,
      name: `run ${r.id} (${r.repo}#${r.number} ${r.project})`,
      tenant: this.tenant(),
      role: r.command === "apply" ? "applier" : "planner",
      states: [p.state],
      workspace: p.workspace,
      tx: r.tx_id,
      // A run that stopped reporting may only finish an apply it started; the state object checks which. An apply run
      // from before runners asked first never says whether it started, so the state object takes it as applying its own
      // transaction once it uses it, also while it still reports.
      ...(r.status === "failed" ? { recoveryOnly: true } : {}),
      ...(r.protocol === null && r.command === "apply" ? { legacyRun: true } : {}),
    };
  }

  async heartbeat(id: string): Promise<{ status: string }> {
    const r = this.getRun(id);
    if (!r) throw new HttpError(404, "no such run");
    if (r.status === "running") {
      r.deadline = Math.min(Date.now() + this.heartbeatTimeout(), (r.started_at ?? Date.now()) + MAX_RUN);
      this.putRun(r);
    }
    return { status: r.status };
  }

  async report(id: string, rep: RunReport): Promise<{ status: string }> {
    return this.serialize(async () => {
      const r = this.getRun(id);
      if (!r) throw new HttpError(404, "no such run");
      const pull = this.pull(r.repo, r.number)!;
      // An apply that timed out but kept running reports late; what it says still counts.
      const late = r.command === "apply" && r.status === "failed" && r.started_at !== null && r.token_hash !== null;
      if (r.status !== "running" && !late) {
        // The run was cancelled while it ran; make sure its plan holds nothing. A run that already reported keeps its plan.
        if (r.command === "plan" && r.status === "cancelled" && r.tx_id) await this.abortTx(pull, r, r.tx_id, "the run was cancelled");
        return { status: r.status };
      }
      const ref = this.stateRef(JSON.parse(r.project_json) as Project);
      if (r.command === "plan" && rep.ok && !rep.summary?.instances && r.tx_id) {
        // A plan with no changes leaves nothing to apply: its transaction must reserve nothing, and it is closed.
        const why = await this.closeEmptyPlan(ref, r.tx_id);
        if (why) rep = { ...rep, ok: false, error: `the run reported a plan with no changes, but ${why}` };
      }
      if (r.command === "plan" && rep.ok && rep.summary?.instances && r.tx_id) {
        // Freeze the plan the run saved and the changes it reserved, so that what is approved is what is applied.
        const res = await this.stateCall(ref, "POST", `transactions/${encodeURIComponent(r.tx_id)}/freeze`, {
          plan_sha256: typeof rep.plan_sha256 === "string" ? rep.plan_sha256 : null,
          intent_sha256: typeof rep.intent_sha256 === "string" ? rep.intent_sha256 : null,
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string; plan_sha256?: string };
        if (res.ok && body.plan_sha256) r.plan_sha256 = body.plan_sha256;
        else rep = { ...rep, ok: false, error: `the saved plan could not be frozen for its apply: ${body.error ?? `status ${res.status}`}` };
      }
      // An apply that may have changed resources is listed on the pull request before anything can fail below;
      // publish drops it again once the state object says it was committed, discarded or never applied.
      if (r.command === "apply" && r.tx_id) {
        const why = rep.ok ? `apply run ${r.id} reported success, but its commit could not be confirmed` : `apply run ${r.id} failed: ${String(rep.error ?? "").slice(0, 300)}`;
        this.hold(pull, r, r.tx_id, why);
        this.due(pull);
        if (rep.ok) {
          // Success needs the state object to say so: the transaction was committed as a new revision.
          const t = await this.txStatus(ref, r.tx_id);
          if (t !== null && t !== "gone" && t.status === "committed" && t.revision !== null) this.unhold(pull, r.tx_id, ref.state, ref.workspace);
          else {
            const what =
              t === null
                ? `whether transaction ${r.tx_id} was committed could not be checked`
                : t === "gone"
                  ? `transaction ${r.tx_id} does not exist`
                  : t.status === "open"
                    ? `transaction ${r.tx_id} is still open`
                    : t.status === "aborted"
                      ? `transaction ${r.tx_id} was discarded`
                      : `transaction ${r.tx_id} was committed without state`;
            rep = { ...rep, ok: false, error: `the run reported success, but ${what}` };
            this.hold(pull, r, r.tx_id, `apply run ${r.id} reported success, but ${what}`);
          }
        }
      }
      r.status = rep.ok ? "succeeded" : "failed";
      r.summary = rep.summary ? JSON.stringify(rep.summary) : null;
      r.output = rep.output ? tail(String(rep.output), OUTPUT_MAX) : null;
      r.error = rep.error ? String(rep.error).slice(0, 4000) : null;
      if (rep.log_url) r.log_url = String(rep.log_url);
      r.finished_at = Date.now();
      r.token_hash = null;
      r.deadline = null;
      this.putRun(r);
      if (r.command === "plan" && !rep.ok && r.tx_id) await this.abortTx(pull, r, r.tx_id, "the plan failed");
      if (r.command === "apply" && !this.activeRuns(pull, "apply").length) await this.pump(pull);
      await this.publish(pull);
      return { status: r.status };
    });
  }

  /**
   * Closes the transaction of a plan that reported no changes. Returns why
   * it cannot: the transaction reserves changes, or the state object
   * cannot say. null when it was closed or was already.
   */
  private async closeEmptyPlan(ref: StateRef, txId: string): Promise<string | null> {
    const t = await this.txStatus(ref, txId);
    if (t === null) return `its transaction ${txId} could not be checked`;
    if (t === "gone" || t.status === "aborted") return null;
    if (t.intent?.length) return `its transaction ${txId} reserves ${t.intent.length} changes`;
    if (t.status !== "open") return `its transaction ${txId} is ${t.status}`;
    try {
      const res = await this.stateCall(ref, "POST", `transactions/${encodeURIComponent(txId)}/abort`, { reason: "the plan has no changes" });
      if (res.ok || res.status === 404) return null;
      return `its transaction ${txId} could not be closed: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? `status ${res.status}`}`;
    } catch (e) {
      return `its transaction ${txId} could not be closed: ${(e as Error).message}`;
    }
  }

  /** Starts plan runs that waited for an apply to finish. */
  private async pump(pull: PullRow): Promise<void> {
    for (const r of this.runs(pull)) if (r.command === "plan" && r.status === "waiting") await this.dispatch(pull, r);
    this.armAlarm();
  }

  /**
   * Fails the Actions runs of a workflow run that ended without success. A
   * run is matched by its title, which anyone who can run workflows can
   * set, so only an Actions run of the same repository and workflow file
   * is taken.
   */
  /**
   * Revokes the tokens of the runs claimed by workflow run id of repo, which
   * ended. An apply that timed out keeps its token in case its job still
   * runs; once the job ended, it cannot report any more.
   */
  private jobEnded(repo: Repo, id: number): void {
    if (typeof id !== "number") return;
    this.sql.exec("UPDATE runs SET token_hash = NULL WHERE gh_run_id = ? AND repo = ? AND executor = 'actions' AND status = 'failed'", String(id), repo.full_name);
  }

  private async workflowRunCompleted(repo: Repo, w: WorkflowRun): Promise<void> {
    // A job that ended, even successfully, without its run reporting will not report: its run fails now. A claimed
    // run is matched by its workflow run id, whatever the workflow file is called now; an unclaimed one by its title,
    // and only in the configured workflow file.
    const workflow = `.github/workflows/${this.central().workflow}`;
    const configured = w.path === workflow || !!w.path?.startsWith(workflow + "@");
    const title = w.display_title ?? "";
    const m = /^tofugraph ([^/\s]+)\/([A-Za-z0-9_-]+)$/.exec(title);
    const byTitle = configured && m && m[1] === this.tenant() ? this.getRun(m[2]!) : null;
    const byId = this.sql.exec<RunRow>("SELECT * FROM runs WHERE gh_run_id = ? AND status = 'running'", String(w.id)).toArray();
    for (const r of [...(byTitle ? [byTitle] : []), ...byId]) {
      if (r.executor !== "actions" || r.repo !== repo.full_name) continue;
      if (r.status !== "dispatched" && r.status !== "running") continue;
      // A claimed run is ended only by its own workflow run. Before the claim, only a workflow
      // run dispatched on this repository's default branch can be the one started for it: a copy
      // on another branch, or in a fork whose branch has the same name, could carry the same title.
      if (r.gh_run_id !== null) {
        if (r.gh_run_id !== String(w.id)) continue;
      } else {
        const branch = this.pull(r.repo, r.number)?.default_branch ?? repo.default_branch;
        if (w.event !== "workflow_dispatch" || w.head_repository?.full_name !== repo.full_name || w.head_branch !== branch) continue;
      }
      await this.fail(r, `the workflow run ended (${w.conclusion ?? "unknown"}) before the run reported back`, w.html_url, true);
    }
  }

  /**
   * Fails a run that will not report. A plan's transaction is aborted. A
   * claimed apply's is kept, since it may have changed resources, and the
   * apply's token keeps working for its transaction for a while, since its
   * job may still be running.
   */
  private async fail(r: RunRow, why: string, logUrl?: string, ended = false): Promise<void> {
    const applying = r.command === "apply" && r.started_at !== null && r.status === "running";
    r.status = "failed";
    r.error = why;
    r.finished_at = Date.now();
    // A job that is known to have ended cannot report late.
    if (!applying || ended) r.token_hash = null;
    r.deadline = null;
    if (logUrl) r.log_url ??= logUrl;
    const p = JSON.parse(r.project_json) as Project;
    if (r.command === "apply" && r.tx_id && r.started_at === null) r.error += this.neverStarted(r, p);
    else if (r.command === "apply" && r.tx_id) {
      r.error += `. The apply may have changed resources, so transaction ${r.tx_id} on ${p.state}/${p.workspace} is kept open: check the job, then run tofugraph tx commit ${r.tx_id} or tofugraph tx abort ${r.tx_id} with --state ${this.tenant()}/${p.state}/${p.workspace}`;
    }
    const pull = this.pull(r.repo, r.number)!;
    // Held first, with the change, so that it is listed whatever happens below.
    if (applying && r.tx_id) this.hold(pull, r, r.tx_id, `apply run ${r.id} stopped reporting: ${why}`);
    this.putRun(r);
    this.due(pull);
    // A run that never started its apply is fenced off; if someone else started one, the transaction stays held.
    if (applying && r.tx_id && !ended && (await this.fenceRun(r)) === "fenced") {
      // The run never started its apply, and now it cannot: nothing changed, and the plan can be applied again.
      r.error = why + this.neverStarted(r, p);
      this.putRun(r);
      this.unhold(pull, r.tx_id, p.state, p.workspace);
    }
    if (r.command === "plan" && r.tx_id) await this.abortTx(pull, r, r.tx_id, why);
    if (r.command === "apply" && !this.activeRuns(pull, "apply").length) await this.pump(pull);
    await this.publish(pull);
  }

  /** What happens to the plan of an apply run that failed before its apply started. */
  private neverStarted(r: RunRow, p: Project): string {
    const abort = `tofugraph tx abort ${r.tx_id} --state ${this.tenant()}/${p.state}/${p.workspace}`;
    const open = this.pull(r.repo, r.number);
    return open && !this.frozenPlan(open, r.tx_id)
      ? `. The apply never started; the plan in transaction ${r.tx_id} cannot be applied, so drop it with ${abort}`
      : open?.state === "open"
        ? `. The apply never started, so the plan in transaction ${r.tx_id} is kept: comment tofugraph apply to try again, or drop it with ${abort}`
        : `. The apply never started, so the plan in transaction ${r.tx_id} is still open: drop it with ${abort}`;
  }

  // ---- timeouts -----------------------------------------------------------------

  /**
   * Sets the alarm for the earliest deadline. Everything the alarm handles
   * has its time in a table, so the alarm can always be set to the earliest
   * of them. It is set right away, not after an await, so that it is
   * stored together with the change that made it due.
   */
  private armAlarm(): void {
    const next = this.sql.exec<{ t: number | null }>(
      "SELECT MIN(t) AS t FROM (SELECT MIN(deadline) AS t FROM runs WHERE deadline IS NOT NULL UNION ALL SELECT MIN(publish_at) AS t FROM pulls WHERE publish_at IS NOT NULL)",
    ).one().t;
    if (next === null) return;
    const now = Date.now();
    const at = Math.max(next, now + 1000);
    // An earlier alarm that this object set is still to come; it sets the next one when it runs.
    if (this.armed !== null && this.armed > now && this.armed <= at) return;
    this.armed = at;
    this.ctx.storage.setAlarm(at).catch((e: unknown) => console.error("setting the alarm", e));
  }

  async alarm(): Promise<void> {
    this.armed = null;
    await this.serialize(async () => {
      const now = Date.now();
      const due = this.sql.exec<RunRow>("SELECT * FROM runs WHERE deadline IS NOT NULL AND deadline <= ?", now).toArray();
      for (const r of due) {
        // A run waits for a free slot while the agents that can take it are busy with other runs.
        const agents = r.status === "dispatched" && r.executor === "agent" ? this.agentsFor(r.repo) : "none";
        if (agents === "busy" && r.created_at + MAX_QUEUED > now) {
          r.idle_at = null;
          r.deadline = Math.min(now + this.claimTimeout(), r.created_at + MAX_QUEUED);
          this.putRun(r);
          continue;
        }
        // An agent between two runs looks free for a moment: it must look free at two checks in a row.
        // The first sighting is kept on the run, since the object's memory does not outlive hibernation.
        if (agents === "idle" && r.created_at + MAX_QUEUED > now && r.idle_at === null) {
          r.idle_at = now;
          r.deadline = now + Math.min(2 * this.claimTimeout(), IDLE_RECHECK);
          this.putRun(r);
          continue;
        }
        const t = this.claimTimeout();
        const wait = t >= MIN ? `${Math.round(t / MIN)} minutes` : `${Math.round(t / 1000)} seconds`;
        const why =
          r.status === "dispatched"
            ? r.executor === "agent"
              ? r.created_at + MAX_QUEUED <= now
                ? "no agent had a free slot for the run within 6 hours"
                : agents === "idle"
                  ? `an agent that covers ${r.repo} had a free slot but did not claim the run within ${wait}; check the agent's log`
                  : `no agent claimed the run within ${wait}; start tofugraph agent with an agent key that covers ${r.repo}`
              : `the workflow did not start within ${wait}; check the repository's Actions tab`
            : (r.started_at ?? 0) + MAX_RUN <= Date.now()
              ? "the run took longer than 6 hours"
              : "the runner stopped sending heartbeats";
        try {
          await this.fail(r, why);
        } catch (e) {
          console.error("failing run", r.id, e);
        }
      }
      for (const pull of this.sql.exec<PullRow>("SELECT * FROM pulls WHERE publish_at IS NOT NULL AND publish_at <= ?", now).toArray()) {
        await this.publish(pull);
      }
    });
    this.armAlarm();
  }

  // ---- comment and statuses -------------------------------------------------------

  /**
   * Brings the pull request's comment and commit statuses up to date. A
   * failure is logged and tried again later from the alarm: after 1, 2, 4
   * and up to 30 minutes, 10 times in all.
   */
  private async publish(pull: PullRow): Promise<void> {
    try {
      if (await this.publishNow(pull)) {
        // What a held transaction holds could not be found out: look again later, as long as it takes.
        const tries = Math.min(6, this.sql.exec<{ n: number }>("SELECT publish_tries AS n FROM pulls WHERE repo = ? AND number = ?", pull.repo, pull.number).one().n + 1);
        this.sql.exec("UPDATE pulls SET publish_at = ?, publish_tries = ? WHERE repo = ? AND number = ?", Date.now() + MIN * 2 ** (tries - 1), tries, pull.repo, pull.number);
        this.armAlarm();
        return;
      }
      this.sql.exec("UPDATE pulls SET publish_at = NULL, publish_tries = 0 WHERE repo = ? AND number = ?", pull.repo, pull.number);
    } catch (e) {
      console.error("updating pull request", pull.repo, pull.number, e);
      this.savePull(pull);
      const tries = this.sql.exec<{ n: number }>("SELECT publish_tries AS n FROM pulls WHERE repo = ? AND number = ?", pull.repo, pull.number).one().n + 1;
      const at = tries > PUBLISH_TRIES ? null : Date.now() + Math.min(30 * MIN, MIN * 2 ** (tries - 1));
      this.sql.exec("UPDATE pulls SET publish_at = ?, publish_tries = ? WHERE repo = ? AND number = ?", at, at === null ? 0 : tries, pull.repo, pull.number);
      this.armAlarm();
    }
  }

  /**
   * Publishes the comment, then the statuses, which are published even when
   * the comment cannot be. Returns whether what a held transaction holds
   * could not be found out.
   */
  private async publishNow(pull: PullRow): Promise<boolean> {
    const cfg = this.config(pull);
    const { held: kept, unknown } = await this.refreshHeld(pull);
    // Transactions that are only waiting to be aborted are not shown.
    const held = kept.filter((h) => !h.aborting);
    const sent = JSON.parse(pull.statuses) as Record<string, string>;
    // A comment or statuses already posted are kept up to date, for example once the last held transaction is resolved,
    // also on a newer head: a required status is not left waiting on a head that removed the configuration file.
    const posted = Object.keys(sent).length > 0;
    const comment = !!(cfg || pull.config_error || pull.note || held.length || pull.comment_id);
    const withStatuses = !!(cfg || pull.config_error || held.length || posted);
    if (!comment && !withStatuses) return unknown;
    const input: CommentInput = { sha: pull.head_sha, apply: cfg?.apply ?? "before_merge", projects: this.views(pull), note: pull.note, configError: pull.config_error, held };
    const gh = await this.gh(pull.installation_id);
    let failed: unknown = null;
    if (comment) {
      try {
        await this.postComment(gh, pull, renderComment(input));
      } catch (e) {
        failed = e;
      }
    }
    if (withStatuses) {
      // Recorded before the first status is sent, apart from the statuses GitHub confirmed: one GitHub took without
      // the answer arriving still counts, so that statuses keep coming, also on a head without the file.
      if (!sent[POSTED]) {
        sent[POSTED] = "1";
        this.saveStatuses(pull, sent);
      }
      for (const [context, st] of Object.entries(statuses(input))) {
        const key = `${pull.head_sha}:${context}`;
        const val = `${st.state}:${st.description}`;
        if (sent[key] === val) continue;
        // Forgotten before it is sent and recorded once GitHub confirms it, each on its own: a status GitHub took
        // without the answer arriving is then sent again, never taken for the one sent before.
        delete sent[key];
        this.saveStatuses(pull, sent);
        await gh.request("POST", `/repos/${pull.repo}/statuses/${pull.head_sha}`, { state: st.state, context, description: st.description.slice(0, 140) });
        sent[key] = val;
        this.saveStatuses(pull, sent);
      }
      // Keep only the head commit's entries.
      for (const k of Object.keys(sent)) if (k !== POSTED && !k.startsWith(pull.head_sha + ":")) delete sent[k];
      this.saveStatuses(pull, sent);
    }
    this.savePull(pull);
    if (failed) throw failed;
    return unknown;
  }

  /** Records the statuses GitHub confirmed for the pull request. */
  private saveStatuses(pull: PullRow, sent: Record<string, string>): void {
    pull.statuses = JSON.stringify(sent);
    this.sql.exec("UPDATE pulls SET statuses = ? WHERE repo = ? AND number = ?", pull.statuses, pull.repo, pull.number);
  }

  /** Creates or updates the pull request's comment. */
  private async postComment(gh: GitHub, pull: PullRow, body: string): Promise<void> {
    const hash = await sha256Hex(body);
    if (hash === pull.comment_hash) return;
    if (pull.comment_id) {
      try {
        await gh.request("PATCH", `/repos/${pull.repo}/issues/comments/${pull.comment_id}`, { body });
      } catch (e) {
        if (!(e instanceof GitHubError && e.status === 404)) throw e;
        pull.comment_id = null;
      }
    }
    if (!pull.comment_id) {
      const c = await gh.json<{ id: number }>("POST", `/repos/${pull.repo}/issues/${pull.number}/comments`, { body });
      pull.comment_id = c.id;
    }
    pull.comment_hash = hash;
  }

  // ---- listing ----------------------------------------------------------------------

  listRuns(q: { repo?: string | null; number?: number; limit: number }): RunRow[] {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (q.repo) {
      where.push("repo = ?");
      args.push(q.repo);
    }
    if (q.number !== undefined) {
      where.push("number = ?");
      args.push(q.number);
    }
    return this.sql.exec<RunRow>(`SELECT * FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`, ...args, q.limit).toArray();
  }
}
