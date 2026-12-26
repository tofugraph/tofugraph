// Pull request orchestration, run inside the TenantDO. It reacts to GitHub
// events and comments, keeps the runs of each pull request, hands them to
// GitHub Actions or to self-hosted agents, and keeps the pull request's comment and commit
// statuses up to date. Each run is a transaction on its project's state,
// so pull requests that change different resources run in parallel.

import type { Env } from "../env";
import { base64, fromBase64, randomId, randomSecret, Sealer, sha256Hex } from "../lib/crypto";
import { appJwt, GitHub, GitHubError, githubUrls, importPrivateKey, type ActionsClaims } from "../lib/github";
import { HttpError } from "../lib/http";
import { globMatch, txCommand, type StateRef } from "../lib/names";
import { pathGlob } from "../lib/glob";
import type { Principal } from "../lib/roles";
import { HELP, parseCommand, type Command } from "../lib/orch/commands";
import {
  CONFIG_FILE,
  ConfigError,
  parseCentral,
  parseRepoConfig,
  onlyRepo,
  projectMatches,
  repoAllowed,
  repoReachesStates,
  repoStateGlobs,
  stateAllowed,
  type ApplyMode,
  type CentralConfig,
  type Project,
  type RepoConfig,
  type RunnerKind,
} from "../lib/orch/config";
import { checksProblem, MAX_CHECKS, type CheckRun, type CommitStatus } from "../lib/orch/checks";
import { planHasChanges, renderComment, safeLink, statuses, tail, type CommentInput, type Confirmations, type HeldTx, type Overwrite, type PlanSummary, type PlanWait, type ProjectView, type RunStatus, type RunView } from "../lib/orch/render";
import { isConfirmed, needText, refusal, rulesFor, unmet, type Person } from "../lib/orch/rules";
import { slimPayload } from "../lib/orch/events";
import { heartbeatEvery, MIN_RUNNER_PROTOCOL } from "../lib/orch/protocol";
import { PasskeyError, requestOptions } from "../lib/webauthn";
import { passkeyActor, type Account, type ConfirmedPlan, type Confirmer, type Passkeys } from "./passkeys";
import type { GitHubApp } from "./root";
import type { Blocker, LastChange } from "./state";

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
CREATE TABLE IF NOT EXISTS events (delivery TEXT PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, payload TEXT NOT NULL,
  attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, received_at INTEGER NOT NULL, error TEXT);
CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status, executor);
CREATE INDEX IF NOT EXISTS events_by_key ON events (key, received_at);
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, repos TEXT NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS comment_heads (delivery TEXT PRIMARY KEY, head TEXT NOT NULL, at INTEGER NOT NULL);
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
  ["runs", "state", "TEXT"],
  ["runs", "dispatch_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "reported_token", "TEXT"],
  ["runs", "output_format", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "protocol", "INTEGER"],
  ["runs", "policy", "TEXT"],
  ["runs", "gate_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "installation", "TEXT"],
  ["runs", "delivery", "TEXT"],
  ["events", "moved", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "claim_by", "INTEGER"],
  ["pulls", "close_handled", "TEXT"],
  // The unguessable id of the page that confirms the pull request's plans, once it needed one.
  ["pulls", "confirm_id", "TEXT"],
  // As they were when the pull request was last read; null for one stored before.
  ["pulls", "title", "TEXT"],
  ["pulls", "author", "TEXT"],
  // The commit that its merge made on base_ref, and when; null until it is merged, and for one merged before these
  // were recorded.
  ["pulls", "merged_sha", "TEXT"],
  ["pulls", "merged_at", "TEXT"],
  // For a plan that failed since others had reserved what it changes: the JSON list of PlanWait it waits for before it
  // is made again. An empty list is one that is made again now; null, one that waits for nothing.
  ["runs", "waits", "TEXT"],
  // When what the plan waits for is looked at again, and how often in a row that could not be done.
  ["runs", "check_at", "INTEGER"],
  ["runs", "check_tries", "INTEGER NOT NULL DEFAULT 0"],
  // How many plans in a row, with this one, the server started by itself after such a wait.
  ["runs", "again", "INTEGER NOT NULL DEFAULT 0"],
  // The JSON list of Overwrite: what the plan changes that other pull requests applied and its commit does not have.
  ["runs", "over", "TEXT"],
];

/**
 * Adds the columns that are missing, and repairs what builds before this one left. Returns the columns added, as
 * "table.column", and "runs.due" when a repair made runs due: the alarm is to be set for them. claimMs is how long a
 * workflow has to claim its run.
 */
export function migrateOrchestration(sql: SqlStorage, claimMs = CLAIM_TIMEOUT): Set<string> {
  const added = new Set<string>();
  for (const [table, column, type] of ADDED_COLUMNS) {
    const has = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
    if (!has) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      added.add(`${table}.${column}`);
    }
  }
  const columns = (table: string) => sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name);
  const now = Date.now();
  // A repair of what builds before this one left is made once, the first time this build or one after it starts:
  // what this build records after that is right as it is.
  sql.exec("CREATE TABLE IF NOT EXISTS repairs (name TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  const once = (name: string, repair: () => void) => {
    if (sql.exec("SELECT 1 FROM repairs WHERE name = ?", name).toArray().length) return;
    repair();
    sql.exec("INSERT INTO repairs (name, at) VALUES (?, ?)", name, now);
  };
  // A delivery tried before the server recorded whether an attempt moved the pull request may have moved it: it plans
  // afresh when it is tried again, as it did before.
  if (added.has("events.moved")) sql.exec("UPDATE events SET moved = 1 WHERE attempts > 0");
  // A pull request recorded as merged or closed had its close handled, as the server before this one took it,
  // unless that close is still to be tried again: see below.
  if (added.has("pulls.close_handled")) sql.exec("UPDATE pulls SET close_handled = state WHERE state IN ('merged', 'closed')");
  // Whether a close still to be tried again was handled is read from what handling it recorded, and not from a mark
  // that a build before this one may have set before it was done. A merge whose applies were recorded was handled:
  // this build records them in the same step as the mark (see closed), and handling it again would discard the
  // plans of those applies that failed before they started. The applies a merge records are those of its merger,
  // recorded after the merge's entry in the audit log. Any other close is handled when it is tried again.
  once("pending-closes", () => {
    const audited = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit'").toArray().length > 0;
    const merged = audited
      ? `EXISTS (SELECT 1 FROM audit a JOIN runs r ON r.repo = pulls.repo AND r.number = pulls.number AND r.command = 'apply'
           AND r.actor = substr(a.actor, 8) AND r.created_at >= a.time
           WHERE a.target = pulls.repo || '#' || pulls.number AND a.action = 'pull.apply' AND a.actor LIKE 'github:%' AND a.detail LIKE 'on merge:%')`
      : "0";
    const retried = columns("pulls").includes("close_at") ? "close_at IS NOT NULL OR " : "";
    sql.exec(
      `UPDATE pulls SET close_handled = CASE WHEN state = 'merged' AND ${merged} THEN 'merged' ELSE NULL END
         WHERE state IN ('merged', 'closed') AND (${retried}EXISTS (SELECT 1 FROM events e WHERE e.key = pulls.repo || '#' || pulls.number
           AND e.name = 'pull_request' AND json_extract(e.payload, '$.action') = 'closed'))`,
    );
  });
  // How long a workflow may claim its run was told by deadline alone. A run whose workflow was confirmed, or whose last
  // attempt was sent, keeps that time. One that waits to be tried again, or for its pull request's applies, may have
  // started a workflow at any of its attempts: that workflow has a whole claim time from now.
  if (added.has("runs.claim_by")) {
    sql.exec(
      `UPDATE runs SET claim_by = CASE WHEN status = 'dispatched' OR dispatch_tries >= ? THEN COALESCE(deadline, ?) ELSE ? END
         WHERE executor = 'actions' AND status IN ('waiting', 'dispatched')`,
      DISPATCH_TRIES, now + claimMs, now + claimMs,
    );
  }
  // A run that waits, bound to its App and installation, by a server from before attempts were counted, may have
  // started its workflow: it was bound before the request was sent. That counts as an attempt, so its workflow may
  // claim it, until the deadline that server gave it if that is later than the time it has. This build counts the
  // attempt in the same step that binds the run.
  once("bound-runs", () =>
    sql.exec(
      `UPDATE runs SET dispatch_tries = 1, claim_by = MAX(COALESCE(claim_by, 0), COALESCE(deadline, 0))
         WHERE executor = 'actions' AND status = 'waiting' AND installation IS NOT NULL AND dispatch_tries = 0`,
    ),
  );
  // A run that waits with no time to be handed over again was left by a server from before every waiting run had one,
  // whose handing it over was cut short: nothing would take it up. It is due now, and the alarm hands it over, or ends
  // it if it may no longer run. A plan that waits for its pull request's applies to end keeps waiting for them.
  once("orphaned-runs", () => {
    // A plan that waits on a pull request that was merged or closed is not run: handling the close discards its plans,
    // and one started after that would reserve what nothing discards. It has no transaction yet: one is opened when
    // the plan is claimed.
    sql.exec(
      `UPDATE runs SET status = 'cancelled', error = CASE WHEN (SELECT p.state FROM pulls p WHERE p.repo = runs.repo AND p.number = runs.number) = 'merged'
           THEN 'the pull request was merged' ELSE 'the pull request was closed' END, finished_at = ?, deadline = NULL, token_hash = NULL
         WHERE command = 'plan' AND status = 'waiting'
           AND EXISTS (SELECT 1 FROM pulls p WHERE p.repo = runs.repo AND p.number = runs.number AND p.state IN ('merged', 'closed'))`,
      now,
    );
    // That server may have started the workflow of a run it left waiting before its handing over was cut short,
    // without recording it, also of a plan that now waits for an apply started after it: that counts as an attempt,
    // so that the workflow may still claim the run, and its end alone does not end the run once it is handed over
    // again (see workflowRunCompleted). Only a plan queued after an apply that has not ended was never handed over:
    // that server hands a plan over only once its pull request's applies end. Runs are recorded when they are made,
    // so the table's order is the order they were made in.
    sql.exec(
      `UPDATE runs SET dispatch_tries = 1, claim_by = MAX(COALESCE(claim_by, 0), ?)
         WHERE executor = 'actions' AND status = 'waiting' AND deadline IS NULL AND dispatch_tries = 0
           AND NOT (command = 'plan' AND EXISTS (SELECT 1 FROM runs a WHERE a.repo = runs.repo AND a.number = runs.number AND a.command = 'apply'
             AND a.status IN ('waiting', 'dispatched', 'running') AND a.rowid < runs.rowid))`,
      now + claimMs,
    );
    // A plan keeps waiting while its pull request has an apply that has not ended, which hands it over when it ends.
    const orphaned = `status = 'waiting' AND deadline IS NULL AND NOT (command = 'plan' AND EXISTS (SELECT 1 FROM runs a
      WHERE a.repo = runs.repo AND a.number = runs.number AND a.command = 'apply' AND a.status IN ('waiting', 'dispatched', 'running')))`;
    if (!sql.exec(`SELECT 1 FROM runs WHERE ${orphaned}`).toArray().length) return;
    sql.exec(`UPDATE runs SET deadline = ? WHERE ${orphaned}`, now);
    added.add("runs.due");
  });
  if (columns("events").includes("head")) {
    // A build kept the head an apply comment was first read at on its delivery's queued event, and a build after it
    // kept heads apart and did not read it: an attempt that build made after a push recorded the head of that
    // attempt, which no one approved, and a build after that, carrying heads over, kept that one and dropped the
    // first. A head recorded by an attempt, for a delivery whose event no longer says its first head, may be such a
    // one: that comment applies nothing, and is asked for again (see comment). A head carried over from the event
    // was recorded as the delivery's own time, and is its first.
    once("comment-heads", () =>
      sql.exec(
        `UPDATE comment_heads SET head = '' WHERE EXISTS (SELECT 1 FROM events e WHERE e.delivery = comment_heads.delivery
           AND e.head IS NULL AND comment_heads.at > e.received_at)`,
      ),
    );
    // The heads that queued deliveries still keep on their events are kept as every head is now, so that an attempt
    // after the upgrade applies no other. That head is the first one the comment was read at: a build after it that
    // kept heads apart, and did not read it, recorded the head of a later attempt, which no one approved.
    sql.exec(
      `INSERT INTO comment_heads (delivery, head, at) SELECT delivery, head, received_at FROM events WHERE head IS NOT NULL
         ON CONFLICT (delivery) DO UPDATE SET head = excluded.head`,
    );
    sql.exec("UPDATE events SET head = NULL WHERE head IS NOT NULL");
  }
  // A close queued by a build that adopted the closes its predecessor was trying again, before such closes were marked:
  // it is taken only as GitHub says the pull request is now, as closes adopted since are (see closed).
  sql.exec(
    `UPDATE events SET payload = json_set(payload, '$.pull_request.adopted', json('true'))
       WHERE delivery LIKE 'close-%' AND name = 'pull_request' AND json_extract(payload, '$.pull_request.adopted') IS NULL`,
  );
  // The state a run is on, so that runs can be listed by state without reading each run.
  sql.exec("UPDATE runs SET state = json_extract(project_json, '$.state') WHERE state IS NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS runs_by_state ON runs (state, created_at)");
  sql.exec("CREATE INDEX IF NOT EXISTS runs_by_reported_token ON runs (reported_token)");
  // Output stored as text, which is sealed once the deployment has an encryption key; empty when there is none.
  sql.exec(`CREATE INDEX IF NOT EXISTS runs_with_text_output ON runs (id) WHERE output_format = ${OUTPUT_TEXT} AND output IS NOT NULL`);
  sql.exec("CREATE INDEX IF NOT EXISTS runs_by_delivery ON runs (delivery)");
  sql.exec("CREATE INDEX IF NOT EXISTS runs_by_tx ON runs (tx_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS runs_that_wait ON runs (state) WHERE waits IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS runs_by_check ON runs (check_at) WHERE check_at IS NOT NULL");
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS pulls_by_confirm_id ON pulls (confirm_id)");
  // The states that have runs, so that a list of runs limited to some states does not read every run to find them.
  const listed = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_states'").toArray().length > 0;
  sql.exec("CREATE TABLE IF NOT EXISTS run_states (state TEXT PRIMARY KEY)");
  if (!listed) sql.exec("INSERT OR IGNORE INTO run_states (state) SELECT DISTINCT state FROM runs WHERE state IS NOT NULL");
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

/** Who can write to the tenant's repositories, as far as GitHub said. */
export interface Reach {
  repos: { name: string; writers: Account[] }[];
  /** Repositories, or groups of them, that were not read, or not all of it. */
  unread: string[];
  /** Repositories with more collaborators than were read: of the others, only the accounts of passkeys were looked up. */
  long: string[];
}

/** Whether an agent key covers a repository. GitHub names are case-insensitive, and so is this. */
export const agentServes = (a: Pick<AgentInfo, "repos">, repo: string) => a.repos.some((g) => globMatch(g.toLowerCase(), repo.toLowerCase()));
const LAST_SEEN_EVERY = 5 * 60_000;
/** An agent that polled this recently counts as available. */
const AGENT_ALIVE = 2 * LAST_SEEN_EVERY;
/** Pages of a repository's collaborators read to find who can write; beyond that, users are looked up one by one. */
const COLLABORATOR_PAGES = 5;
/** Pages of an installation's repositories read to list who has access. */
const REPOSITORY_PAGES = 3;
/** The most requests to GitHub that listing who has access makes: Workers on the free plan may make 50 in all. */
const REACH_REQUESTS = 40;
/** How many repositories are read at once for it. */
const REACH_AT_ONCE = 4;
/** How many requests a list of this many items took, of at most max pages (see GitHub.list). */
const pagesOf = (items: number, max: number) => Math.min(max, Math.floor(items / 100) + 1);
/** A WebSocket counts as an agent's only while it pings; agents ping every 30 seconds. */
const SOCKET_ALIVE = 90_000;
/** How soon a run whose agent looked free is checked again, before it fails. */
const IDLE_RECHECK = 30_000;

const MIN = 60_000;
export const CLAIM_TIMEOUT = 15 * MIN;
/** How long a workflow has to claim its run, as the deployment sets it. */
export function claimTimeoutOf(env: Pick<Env, "TOFUGRAPH_CLAIM_TIMEOUT_SECONDS">): number {
  const s = Number(env.TOFUGRAPH_CLAIM_TIMEOUT_SECONDS);
  return Number.isFinite(s) && s > 0 ? s * 1000 : CLAIM_TIMEOUT;
}
/** The longest a run waits for an agent with a free slot, while one is available. */
export const MAX_QUEUED = 6 * 60 * MIN;
export const HEARTBEAT_TIMEOUT = 10 * MIN;
export const MAX_RUN = 6 * 60 * MIN;
/** How long the token of an apply that timed out keeps working for its own transaction, in case the job is still running. */
const LATE_APPLY = 24 * 60 * MIN;
/** How long a run's token may repeat the report it sent. */
const REPORT_GRACE = 60 * MIN;
/** The entry of a pull request's statuses that says statuses were sent for it, whether GitHub confirmed them or not. */
const POSTED = "posted";

/** How many times publishing a pull request's comment and statuses is tried again after a failure. */
const PUBLISH_TRIES = 10;
const OUTPUT_MAX = 64 * 1024;

/** At most this many runs, or this much output, is sealed in one go by sealTextOutputs. */
const SEAL_ROWS = 500;
const SEAL_BYTES = 8 * 1024 * 1024;

/**
 * A pull request's comment opens at most this many sealed outputs, and this much output in all: it has room for
 * about 60,000 characters of output, at least 500 for each output it shows.
 */
const COMMENT_OPEN_RUNS = 128;
const COMMENT_OPEN_BYTES = 2 * 1024 * 1024;
/** How run output is stored, in runs.output_format: as text, or sealed with the deployment's encryption key and base64 encoded. */
const OUTPUT_TEXT = 0;
const OUTPUT_SEALED = 1;
/** How often a webhook delivery is tried before it is dropped; GitHub's Redeliver can bring it back. */
const EVENT_ATTEMPTS = 8;
/** How often starting a run's workflow is tried before the run fails. */
const DISPATCH_TRIES = 6;
/** How many times in a row a plan is made again by itself after others had reserved what it changes. */
const MAX_AGAIN = 10;
/** How many waiting plans one alarm looks at. */
const CHECK_BATCH = 50;
/** How often a waiting plan is looked at without being told that anything was released, should that never arrive. */
const RECHECK = 24 * 60 * MIN;
/** How many requests GitHub gets to say what a plan's commit has of what others applied (see hasApplied). */
const MAX_OVER_REQUESTS = 20;
/** The first wait before a failed delivery or workflow dispatch is tried again; it doubles each time, up to RETRY_MAX. */
const RETRY = MIN;
const RETRY_MAX = 30 * MIN;
/** How long a handled delivery id is remembered, so that a redelivery of it is ignored. GitHub redelivers up to 3 days back. */
const DELIVERY_MEMORY = 3 * 24 * 60 * MIN;
/** How many deliveries one pass over the queue handles; the alarm takes up the rest. */
const EVENT_BATCH = 50;
const MAX_CHANGED_FILES_PAGES = 30;
const ACTIVE: RunStatus[] = ["waiting", "dispatched", "running"];
/**
 * Marks a pull request's stored configuration whose runner, apply mode and
 * requirements were read from the default branch. A configuration stored
 * before carries the head's own choices and is never trusted to apply.
 */
const POLICY = 1;

/**
 * A pull request's configuration as stored: the head's projects under the
 * default branch's policy. require holds the requirements of both;
 * base_require those of the default branch alone, so that one it drops
 * changes the policy digest although the head still names it.
 */
/** The settings of a pull request, as read at its head commit sha. */
type StoredConfig = RepoConfig & { policy?: number; base_require?: RepoConfig["require"]; sha?: string };

/** The pull request was closed or merged after the event that is being handled. */
class Stale extends Error {}

/** A project's plan, named by its transaction. */
interface PlanRef {
  project: string;
  tx_id: string;
}

/** Why an apply that needs a passkey confirmation is refused: no passkey is registered, or these plans, named after it, have none. */
const NO_PASSKEY = "Applies need a passkey confirmation, and no passkey is registered for this tenant; someone with the root key registers one with `tofugraph passkeys add`.";
const NOT_CONFIRMED = "These plans are not confirmed with a passkey: ";

/**
 * A pull request's note without what it says of a missing confirmation, once its plans are confirmed. That is the last
 * reason in the note of a refused apply (see requirements); other reasons stay, and without any the note goes.
 */
export function withoutConfirmationRefusal(note: string | null): string | null {
  const refused = note?.match(/^@\S+: `tofugraph apply` refused:/)?.[0];
  if (!note || !refused) return note;
  const at = Math.max(note.lastIndexOf(` ${NO_PASSKEY}`), note.lastIndexOf(` ${NOT_CONFIRMED}`));
  if (at < 0) return note;
  return at <= refused.length ? null : note.slice(0, at);
}

/** A branch's name as code in a note. */
const branchCode = (name: string): string => `\`${name.replace(/`/g, "'")}\``;

/** Why the plans of a merged pull request end. */
const MERGED = "the pull request was merged";

/**
 * What a merged pull request's comment says of the projects with plans that it did not apply. Their changes may be live
 * all the same: applied from a workstation, or by another pull request.
 */
const unappliedNote = (branch: string, names: string[]): string =>
  `This pull request was merged before its plans were applied: ${names.join(", ")}. ${branchCode(branch)} now has their changes, which are not live unless they were applied another way. If they are not, apply them from a new pull request.`;

/** What it says of those whose plan had not finished, or had failed. */
const unplannedNote = (branch: string, names: string[]): string =>
  `This pull request was merged without a finished plan: ${names.join(", ")}. ${branchCode(branch)} may now have changes that are not live. Plan and apply them from a new pull request.`;

/** What it says of both, when there are any. */
const leftNotes = (branch: string, left: { planned: string[]; unplanned: string[] }): string[] => [
  ...(left.planned.length ? [unappliedNote(branch, left.planned)] : []),
  ...(left.unplanned.length ? [unplannedNote(branch, left.unplanned)] : []),
];

const PLANS_CHANGED = "the pull request's plans changed since this page showed them; review them again";
/** The most pages of 100 changes of a branch that are read to know who pushed to it. */
const ACTIVITY_PAGES = 10;
/** The most plan output one confirmation page holds. */
const CONFIRM_PAGE_BYTES = 8 * 1024 * 1024;

/**
 * Where a confirmed plan stands: waiting for its apply, applying, applied, failed when its apply ended otherwise, or
 * outdated when it can no longer be applied and must be planned again.
 */
export type ConfirmedState = "waiting" | "applying" | "applied" | "failed" | "outdated";

/** What the page that confirms a pull request's plans shows. */
export interface ConfirmPage {
  repo: string;
  number: number;
  /** The pull request's title and who opened it, when known. */
  title: string | null;
  author: string | null;
  sha: string;
  open: boolean;
  /** The plans that wait for a confirmation. */
  projects: {
    /** What the tenant's rules still ask for, in words; empty without rules. */
    needs: string[];
    name: string;
    dir: string;
    state: string;
    workspace: string;
    summary: PlanSummary;
    /** null when the page has no room for it. */
    output: string | null;
    log_url: string | null;
    /** Whether the plan's transaction is no longer open, so that it must be planned again. */
    closed: boolean;
    /** What it changes that other pull requests applied and its commit does not have. */
    over: Overwrite[];
  }[];
  confirmed: (Confirmations["confirmed"][number] & { state: ConfirmedState })[];
  /** Whether merging the pull request applies its plans, rather than a comment. */
  on_merge: boolean;
  /** The pull request's other projects: without changes, applied, or without a plan that applies now. */
  others: string[];
  /** Names exactly the plans shown; null when there is nothing to confirm. */
  set: string | null;
  /** Whether a passkey is registered for this address. */
  passkeys: boolean;
}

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
  title: string | null;
  author: string | null;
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
  /** See ADDED_COLUMNS. */
  merged_sha: string | null;
  merged_at: string | null;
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
  /** OUTPUT_TEXT or OUTPUT_SEALED; the column is added by migration, so a row read before it may lack it. */
  output_format: number;
  error: string | null;
  actor: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** For a plan run, the SHA-256 of the plan file it saved, recorded when its plan was frozen. */
  plan_sha256: string | null;
  /** The state the run's project is on. */
  state: string;
  /**
   * How often the run's workflow was asked to start: once one was, a workflow may have started even if the request
   * failed. While the run is waiting, deadline is when it is tried again.
   */
  dispatch_tries: number;
  /** The token of a run that reported, which may only repeat its report for REPORT_GRACE, in case the answer was lost. */
  reported_token: string | null;
  /**
   * For a run handed to GitHub Actions, until when a workflow that an attempt started may claim it: the claim time
   * after the latest attempt was sent. Unlike deadline, it does not change while the run waits to be tried again or
   * for the pull request's applies, and it holds without the alarm.
   */
  claim_by: number | null;
  /** How often checking again whether an apply may still start could not ask GitHub. */
  gate_tries: number;
  /** The webhook delivery whose handling queued the run; null for runs queued otherwise, or before it was recorded. */
  delivery: string | null;
  /** The runner protocol of the runner that claimed the run; null for runs claimed before it was recorded. */
  protocol: number | null;
  /**
   * The digest of the settings that decide how the pull request applies, as
   * they were when the run was queued (see policyDigest); null for runs
   * queued before it was recorded, or under settings the head chose.
   */
  policy: string | null;
  /**
   * The GitHub App and installation the run was dispatched under, as
   * "APP_ID/INSTALLATION_ID"; null before dispatch, and for runs dispatched
   * before it was recorded. A run is claimed only while they are still the
   * tenant's.
   */
  installation: string | null;
  /** See ADDED_COLUMNS. All but again are written on their own and not by putRun, whose copy of the run may be older. */
  waits: string | null;
  check_at: number | null;
  check_tries: number;
  again: number;
  over: string | null;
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
}

/** The parts of GitHub webhook payloads that Tofugraph reads. */
interface PullPayload {
  number: number;
  title?: string;
  user?: { id?: number; login?: string } | null;
  state: string;
  merged?: boolean;
  merged_by?: { login: string } | null;
  /** For a merged pull request, the commit the merge made on the base branch. */
  merge_commit_sha?: string | null;
  merged_at?: string | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string; id: number } };
  /**
   * Set on a close that the server before the queue of deliveries was trying again (see adoptPendingCloses): its head
   * is the one recorded when it was queued, which says nothing about the head that was closed.
   */
  adopted?: boolean;
}

/** A change of a branch, as GitHub's repository activity lists it. */
interface Activity {
  activity_type: string;
  before: string;
  after: string;
  actor: { id: number } | null;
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

type EventRow = {
  delivery: string;
  key: string;
  name: string;
  payload: string;
  attempts: number;
  next_at: number;
  received_at: number;
  error: string | null;
  /** Whether an attempt moved the pull request to a new head, or took it as reopened, and had not planned it yet. */
  moved: number;
};

/**
 * What a delivery is about, so that deliveries about one pull request are handled in order; null for the ones
 * that are ignored, which are not stored.
 */
export function eventKey(e: Event): string | null {
  const p = e.payload;
  const repo = (p.repository as { full_name?: string } | undefined)?.full_name;
  if (!(p.installation as { id?: number } | undefined)?.id || !repo) return null;
  if (e.name === "pull_request" && ["opened", "reopened", "synchronize", "closed"].includes(p.action as string)) {
    return `${repo}#${(p.pull_request as { number: number }).number}`;
  }
  if (e.name === "issue_comment" && p.action === "created") {
    const issue = p.issue as { number: number; pull_request?: unknown };
    const comment = p.comment as { body: string; user: { type: string } };
    if (!issue.pull_request || comment.user.type === "Bot" || !parseCommand(comment.body)) return null;
    return `${repo}#${issue.number}`;
  }
  if (e.name === "workflow_run" && p.action === "completed") return `${repo} run ${(p.workflow_run as { id: number }).id}`;
  return null;
}

/** A failure that a retry cannot fix: GitHub refused the request itself. */
function permanentFailure(err: unknown): boolean {
  return err instanceof GitHubError && [400, 404, 410, 422].includes(err.status);
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** What a plan run waits for, or null when it waits for nothing. */
const waitsOf = (r: RunRow | null) => (r?.waits ? (JSON.parse(r.waits) as PlanWait[]) : null);
/** What a plan run changes that other pull requests applied and its commit does not have. */
const overOf = (r: RunRow | null) => (r?.over ? (JSON.parse(r.over) as Overwrite[]) : []);

/** A run as the API shows it. Sealed output is left out unless it is given, opened, as output. */
export function runView(r: RunRow, output: string | null = r.output_format === OUTPUT_SEALED ? null : r.output) {
  const p = JSON.parse(r.project_json) as Project;
  return {
    id: r.id,
    repo: r.repo,
    number: r.number,
    project: r.project,
    state: p.state,
    workspace: p.workspace,
    command: r.command,
    executor: r.executor,
    agent: r.agent,
    status: r.status,
    sha: r.sha,
    tx_id: r.tx_id,
    summary: r.summary ? (JSON.parse(r.summary) as PlanSummary) : null,
    output,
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
  /** Whether sealing stored text output stopped for time with output left; the alarm goes on with it. */
  private sealPending = false;
  /** The columns of runs that lists read: all but the output. */
  private listColumns: string | null = null;
  private tokens = new Map<number, { token: string; exp: number }>();

  constructor(
    private readonly sql: SqlStorage,
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly tenant: () => string,
    private readonly audit: (actor: string, action: string, target: string, detail: string) => void,
    private readonly passkeys: Passkeys,
  ) {
    this.sealer = new Sealer(env.TOFUGRAPH_ENCRYPTION_KEY);
  }

  private readonly sealer: Sealer;

  private async sealOutput(text: string): Promise<{ output: string; format: number }> {
    return this.sealer.enabled ? { output: base64(await this.sealer.sealText(text)), format: OUTPUT_SEALED } : { output: text, format: OUTPUT_TEXT };
  }

  /** A run's output, opened if it is sealed. */
  private async openOutput(r: RunRow): Promise<string | null> {
    if (r.output === null || r.output_format !== OUTPUT_SEALED) return r.output;
    try {
      return await this.sealer.openText(fromBase64(r.output));
    } catch (e) {
      console.error("opening run output", r.id, e);
      return "(the output could not be decrypted)";
    }
  }

  /** A run's view with its output readable. */
  async openRunView(r: RunRow): Promise<ReturnType<typeof runView>> {
    return runView(r, await this.openOutput(r));
  }

  /**
   * Seals output stored as text before the deployment had an encryption key, a batch at a time, for at most
   * budget milliseconds and at most SEAL_ROWS runs or SEAL_BYTES of output, since a Worker's clock does not move
   * while it only computes; an alarm soon after goes on with the rest.
   */
  async sealTextOutputs(budget = 5_000): Promise<void> {
    if (!this.sealer.enabled) return;
    const end = Date.now() + budget;
    let rowsDone = 0;
    let bytesDone = 0;
    for (;;) {
      const rows = this.sql
        .exec<{ id: string; output: string }>(`SELECT id, output FROM runs WHERE output_format = ${OUTPUT_TEXT} AND output IS NOT NULL LIMIT 50`)
        .toArray();
      if (!rows.length) {
        this.sealPending = false;
        return;
      }
      for (const row of rows) {
        const o = await this.sealOutput(row.output);
        // Unless a report replaced the output meanwhile.
        this.sql.exec(`UPDATE runs SET output = ?, output_format = ? WHERE id = ? AND output_format = ${OUTPUT_TEXT} AND output = ?`, o.output, o.format, row.id, row.output);
        rowsDone++;
        bytesDone += row.output.length;
      }
      if (Date.now() > end || rowsDone >= SEAL_ROWS || bytesDone >= SEAL_BYTES) {
        // The alarm goes on with the rest.
        this.sealPending = true;
        this.armAlarm();
        return;
      }
    }
  }

  /** Runs one piece of work at a time, so GitHub calls cannot interleave with other changes. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- central config ------------------------------------------------------

  /**
   * The tenant's settings. Settings that no longer parse stop pull request runs until an admin sets them again;
   * they never fall back to the defaults, which may allow more.
   */
  central(): CentralConfig {
    const r = this.storedCentral();
    if ("error" in r) throw new HttpError(409, r.error);
    return r.config;
  }

  /** The tenant's settings, or why the stored ones cannot be read, with what is stored so an admin can fix it. */
  storedCentral(): { config: CentralConfig } | { error: string; stored: string } {
    const stored = this.storedSettings();
    if (stored === null) return { config: parseCentral(null) };
    try {
      return { config: parseCentral(JSON.parse(stored), true) };
    } catch (e) {
      return { error: `the tenant's pull request settings cannot be read (${(e as Error).message}); an admin can set them again with tofugraph config set`, stored };
    }
  }

  /**
   * Counts changes to the tenant's settings while this object runs. A check
   * that awaits GitHub compares it before and after, so a setting changed
   * and changed back meanwhile is not taken for one that held throughout.
   */
  private settingsGeneration = 0;

  /** The webhook delivery being handled, which the runs it queues record. */
  private delivery: string | null = null;
  /**
   * Set when the delivery being handled left its pull request's head to plan, because the settings could not be read
   * there: the delivery is not remembered as handled, so that GitHub sending it again plans the head (see drainEvents).
   */
  private headLeft = false;
  /**
   * Set while a comment brings a pull request to its new head: the plans that head gets are not what the comment
   * asked for, so they are not recorded as the delivery's (see handle).
   */
  private commentRefresh = false;

  /** The settings as they are stored, or null when the tenant has the defaults. */
  storedSettings(): string | null {
    return this.sql.exec<{ data: string }>("SELECT data FROM orch_config WHERE id = 1").toArray()[0]?.data ?? null;
  }

  /** Whether the stored settings require passkey confirmations. Ones that cannot be read do if they name them at all. */
  requiresConfirmation(): boolean {
    const r = this.storedCentral();
    return "error" in r ? r.stored.includes('"confirmed"') : r.config.require.includes("confirmed");
  }

  /** Whether settings change who must confirm plans. For stored ones that cannot be read, they do if those name any rules. */
  changesRules(next: CentralConfig): boolean {
    const r = this.storedCentral();
    const text = (c: CentralConfig) => JSON.stringify(c.confirmations ?? []);
    return "error" in r ? r.stored.includes('"confirmations"') || !!next.confirmations : text(r.config) !== text(next);
  }

  peopleNeeded(): number {
    const r = this.storedCentral();
    return "error" in r ? 0 : Math.max(0, ...(r.config.confirmations ?? []).map((x) => x.people));
  }

  /** New settings, checked and with the defaults filled in. */
  checkCentral(v: unknown): CentralConfig {
    let c: CentralConfig;
    try {
      c = parseCentral(v);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const needed = Math.max(0, ...(c.confirmations ?? []).map((r) => r.people));
    const have = this.passkeys.people();
    if (needed > have) {
      const has = have === 1 ? "1 GitHub account has" : `${have || "no"} GitHub accounts have`;
      throw new HttpError(400, `confirmations asks for ${needed} ${needed === 1 ? "person" : "people"}, and ${has} a passkey; link one with tofugraph passkeys link, or invite someone with tofugraph passkeys invite`);
    }
    return c;
  }

  setCentral(v: unknown, actor: string): CentralConfig {
    const c = this.checkCentral(v);
    this.sql.exec("INSERT INTO orch_config (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data", JSON.stringify(c));
    this.settingsGeneration++;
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

  /**
   * The App as the root object holds it now. The copy kept here, and the
   * tokens it minted, are dropped when the App was replaced or its key
   * changed.
   */
  private async currentApp(): Promise<GitHubApp> {
    const app = await this.env.ROOT.getByName("root").gitHubApp();
    if (!app) throw new Error("no GitHub App is set up; run tofugraph github setup");
    if (this.app && (this.app.app.app_id !== app.app_id || this.app.app.private_key !== app.private_key)) {
      this.app = null;
      this.tokens.clear();
    }
    return app;
  }

  /**
   * Mints a token for an installation of the App. The App kept here for a
   * minute may have been replaced, and an old App cannot mint tokens for
   * the installations of the new one: when GitHub refuses, the App is read
   * again from the root object and the token asked for once more.
   */
  private async installationToken(installation: number, body?: unknown): Promise<{ token: string; expires_at: string }> {
    const mint = async () => {
      const { app, key } = await this.gitHubApp();
      const jwt = await appJwt(app.app_id, key);
      return new GitHub(githubUrls(this.env).api, `Bearer ${jwt}`).json<{ token: string; expires_at: string }>("POST", `/app/installations/${installation}/access_tokens`, body);
    };
    const cached = !!this.app && this.app.exp > Date.now();
    try {
      return await mint();
    } catch (e) {
      if (!cached || !(e instanceof GitHubError) || ![401, 403, 404].includes(e.status)) throw e;
      await this.currentApp();
      this.app = null;
      return mint();
    }
  }

  /** A client authenticated as the App's installation. */
  private async gh(installation: number): Promise<GitHub> {
    const urls = githubUrls(this.env);
    const hit = this.tokens.get(installation);
    if (hit && hit.exp > Date.now() + 5 * MIN) return new GitHub(urls.api, `token ${hit.token}`);
    const r = await this.installationToken(installation);
    this.tokens.set(installation, { token: r.token, exp: Date.parse(r.expires_at) });
    return new GitHub(urls.api, `token ${r.token}`);
  }

  // ---- events ----------------------------------------------------------------

  /**
   * Accepts a webhook delivery. It is stored before this returns and handled afterwards, one at a time; a delivery
   * that fails is tried again from the alarm, and only a handled one counts as delivered.
   */
  async event(delivery: string, e: Event): Promise<void> {
    const key = eventKey(e);
    if (key === null) return;
    const now = Date.now();
    const id = delivery || `local-${randomId(9)}`;
    if (this.sql.exec("SELECT 1 FROM deliveries WHERE id = ? UNION ALL SELECT 1 FROM events WHERE delivery = ?", id, id).toArray().length) return;
    // Only the fields that are read are kept, so that every delivery fits in storage and can be tried again.
    const payload = JSON.stringify(slimPayload(e.payload));
    this.sql.exec(
      "INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, ?, ?, ?, 0, ?, ?, NULL)",
      id, key, e.name, payload, now, now,
    );
    // The alarm picks the delivery up if this object is evicted before it is handled; the delivery is not
    // acknowledged before that alarm is stored.
    await this.armAlarm();
    this.ctx.waitUntil(this.serialize(() => this.drainEvents()).catch((err) => console.error("github events", err)));
  }

  /**
   * Handles a batch of the stored deliveries that are due, oldest first; the alarm goes on with the rest. A
   * delivery waits while an earlier one about the same pull request waits for a retry, so that a pull request's
   * events are handled in the order GitHub sent them. Call only from inside serialize.
   */
  private async drainEvents(): Promise<void> {
    {
      // The first delivery of each pull request (or workflow run), when it is due: a later one waits for it.
      const due = this.sql
        .exec<EventRow>(
          `SELECT * FROM events e WHERE next_at <= ? AND NOT EXISTS (SELECT 1 FROM events o WHERE o.key = e.key
             AND (o.received_at < e.received_at OR (o.received_at = e.received_at AND o.rowid < e.rowid)))
           ORDER BY received_at, rowid LIMIT ?`,
          Date.now(), EVENT_BATCH,
        )
        .toArray();
      for (const ev of due) {
        const attempts = ev.attempts + 1;
        if (attempts > EVENT_ATTEMPTS) {
          // Its last attempt was cut short. One that queued the runs the delivery asked for handled it: it counts as
          // delivered, so that GitHub delivering it again queues nothing.
          const queued = this.queuedBy(ev.delivery);
          this.sql.exec("DELETE FROM events WHERE delivery = ?", ev.delivery);
          if (!queued.length) {
            console.error("github event", ev.name, ev.delivery, `dropped after ${ev.attempts} attempts`);
            continue;
          }
          this.sql.exec("INSERT INTO deliveries (id, at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at", ev.delivery, Date.now());
          for (const pull of queued) {
            try {
              await this.publish(pull);
            } catch (e) {
              console.error("publishing", pull.repo, pull.number, e);
            }
          }
          continue;
        }
        // The attempt counts before it starts: one cut short, for example by an eviction, is tried again later as a
        // retry, which plans the pull request afresh instead of trusting what the cut-short attempt left.
        this.sql.exec("UPDATE events SET attempts = ?, next_at = ? WHERE delivery = ?", attempts, Date.now() + this.retryDelay(attempts), ev.delivery);
        try {
          this.delivery = ev.delivery;
          this.headLeft = false;
          try {
            await this.handle({ name: ev.name, payload: JSON.parse(ev.payload) as Record<string, unknown> }, ev.attempts > 0, attempts >= EVENT_ATTEMPTS);
          } finally {
            this.delivery = null;
          }
          this.sql.exec("DELETE FROM events WHERE delivery = ?", ev.delivery);
          if (!this.headLeft) {
            this.sql.exec("INSERT INTO deliveries (id, at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at", ev.delivery, Date.now());
          }
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
          if (attempts >= EVENT_ATTEMPTS || permanentFailure(err)) {
            console.error("github event", ev.name, ev.delivery, `dropped after ${attempts} attempts:`, msg);
            this.sql.exec("DELETE FROM events WHERE delivery = ?", ev.delivery);
            continue;
          }
          console.error("github event", ev.name, ev.delivery, `attempt ${attempts} failed, will retry:`, msg);
          this.sql.exec("UPDATE events SET error = ? WHERE delivery = ?", msg, ev.delivery);
        }
      }
    }
    this.sql.exec("DELETE FROM deliveries WHERE at < ?", Date.now() - DELIVERY_MEMORY);
    // The head an apply comment was first read at is kept while its delivery waits to be tried again, however long ago
    // that was: a delivery GitHub sent again just before it is forgotten still applies only that head.
    this.sql.exec("DELETE FROM comment_heads WHERE at < ? AND delivery NOT IN (SELECT delivery FROM events)", Date.now() - DELIVERY_MEMORY);
    this.armAlarm();
  }

  /** How long to wait before trying GitHub again after the attempts-th failure. */
  private retryDelay(attempts: number): number {
    const s = Number(this.env.TOFUGRAPH_EVENT_RETRY_SECONDS);
    const first = Number.isFinite(s) && s > 0 ? s * 1000 : RETRY;
    return Math.min(first * 2 ** (attempts - 1), Math.max(RETRY_MAX, first));
  }

  /**
   * Handles a delivery. retry says an earlier attempt failed or was cut short, so a pull request's plans are made
   * afresh; last, that it is not tried again if it fails now.
   */
  private async handle(e: Event, retry: boolean, last: boolean): Promise<void> {
    const p = e.payload;
    const installation = (p.installation as { id?: number } | undefined)?.id;
    const repo = p.repository as Repo | undefined;
    if (!installation || !repo) return;
    // An attempt that queued runs did what the delivery asked, since runs are queued all at once: a later attempt,
    // or the same delivery sent again once it is no longer remembered, only shows them, and the alarm dispatches those
    // that wait. It does not queue others, which no one asked for.
    if (this.delivery) {
      const queued = this.queuedBy(this.delivery);
      if (queued.length) {
        for (const pull of queued) await this.publish(pull);
        this.armAlarm();
        return;
      }
    }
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
      if (["opened", "reopened", "synchronize"].includes(action)) {
        // Deliveries can arrive late and out of order: the pull request is read as it is now, so an old event
        // cannot move it back to an older commit and discard the plans of a newer one.
        const live = await (await this.gh(installation)).json<PullPayload>("GET", `/repos/${repo.full_name}/pulls/${pr.number}`);
        // Closed or merged since: its "closed" event decides what happens.
        if (live.state !== "open" || live.merged) return;
        // Open now, but recorded as closed: it was reopened, whichever event says so first, and is planned again. A
        // late reopen, after the pull request was recorded as open again, must not discard plans made since.
        const known = this.pull(repo.full_name, live.number);
        // An earlier attempt that moved the pull request to this head may have been cut short before it planned it,
        // so it is planned afresh; a late event for the head as it is changes nothing that was started for it.
        await this.refresh(installation, repo, live, "autoplan", (!!known && known.state !== "open") || this.deliveryMoved());
        // Settings that could not be read leave the head to plan once they can be: the next event or command for it
        // plans it, and so does this delivery sent again, as when the push or reopen is the head's last event.
        const after = this.pull(repo.full_name, live.number);
        this.headLeft = !!after?.config_error && this.config(after)?.sha !== after.head_sha;
      } else if (action === "closed") await this.closed(installation, repo, pr, retry, last);
    } else if (e.name === "issue_comment" && p.action === "created") {
      const issue = p.issue as { number: number; pull_request?: unknown };
      const comment = p.comment as { body: string; user: { login: string; type: string } };
      if (!issue.pull_request || comment.user.type === "Bot") return;
      const parsed = parseCommand(comment.body);
      if (!parsed) return;
      await this.comment(installation, repo, issue.number, comment.user.login, parsed);
    }
  }

  /** The pull requests of the runs a delivery queued. */
  private queuedBy(delivery: string): PullRow[] {
    return this.sql
      .exec<{ repo: string; number: number }>("SELECT DISTINCT repo, number FROM runs WHERE delivery = ?", delivery)
      .toArray()
      .map((q) => this.pull(q.repo, q.number))
      .filter((p): p is PullRow => p !== null);
  }

  /** Whether an earlier attempt of the delivery being handled moved its pull request and did not plan it yet. */
  private deliveryMoved(): boolean {
    if (!this.delivery) return false;
    return this.sql.exec<{ moved: number }>("SELECT moved FROM events WHERE delivery = ?", this.delivery).toArray()[0]?.moved === 1;
  }

  /** Records whether the delivery being handled moved its pull request and has yet to plan it (see deliveryMoved). */
  private markMoved(moved: boolean): void {
    if (this.delivery) this.sql.exec("UPDATE events SET moved = ? WHERE delivery = ?", moved ? 1 : 0, this.delivery);
  }

  private pull(repo: string, number: number): PullRow | null {
    return this.sql.exec<PullRow>("SELECT * FROM pulls WHERE repo = ? AND number = ?", repo, number).toArray()[0] ?? null;
  }

  private savePull(p: PullRow): void {
    p.updated_at = Date.now();
    this.sql.exec(
      `INSERT INTO pulls (repo, number, title, author, repo_id, installation_id, head_sha, base_ref, default_branch, fork, state, config, config_error, projects, note, comment_id, comment_hash, statuses, held, updated_at, merged_sha, merged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, number) DO UPDATE SET title = excluded.title, author = excluded.author, repo_id = excluded.repo_id, installation_id = excluded.installation_id, head_sha = excluded.head_sha,
         base_ref = excluded.base_ref, default_branch = excluded.default_branch, fork = excluded.fork, state = excluded.state, config = excluded.config, config_error = excluded.config_error,
         projects = excluded.projects, note = excluded.note, comment_id = excluded.comment_id, comment_hash = excluded.comment_hash,
         statuses = excluded.statuses, held = excluded.held, updated_at = excluded.updated_at,
         merged_sha = COALESCE(excluded.merged_sha, pulls.merged_sha), merged_at = COALESCE(excluded.merged_at, pulls.merged_at),
         close_handled = CASE WHEN excluded.state = 'open' THEN NULL ELSE pulls.close_handled END`,
      p.repo, p.number, p.title, p.author, p.repo_id, p.installation_id, p.head_sha, p.base_ref, p.default_branch, p.fork, p.state, p.config, p.config_error, p.projects, p.note,
      p.comment_id, p.comment_hash, p.statuses, p.held, p.updated_at, p.merged_sha, p.merged_at,
    );
  }

  /** Records a pull request's current head and returns its row. */
  private upsertPull(installation: number, repo: Repo, pr: PullPayload): { pull: PullRow; moved: boolean } {
    const cur = this.pull(repo.full_name, pr.number);
    const fork = pr.head.repo?.full_name !== repo.full_name ? 1 : 0;
    const state = pr.merged ? "merged" : pr.state;
    // Before a merge, GitHub names the commit it made to try one.
    const merge = { merged_sha: (pr.merged && pr.merge_commit_sha) || null, merged_at: (pr.merged && pr.merged_at) || null };
    if (cur) {
      const moved = cur.head_sha !== pr.head.sha;
      // The default branch is kept as it was last read from GitHub: the event's may be older.
      Object.assign(cur, { title: pr.title ?? cur.title, author: pr.user?.login ?? cur.author, repo_id: repo.id, installation_id: installation, head_sha: pr.head.sha, base_ref: pr.base.ref, default_branch: cur.default_branch ?? repo.default_branch ?? null, fork, state });
      if (merge.merged_sha) Object.assign(cur, merge);
      return { pull: cur, moved };
    }
    const pull: PullRow = {
      repo: repo.full_name,
      number: pr.number,
      title: pr.title ?? null,
      author: pr.user?.login ?? null,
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
      ...merge,
    };
    return { pull, moved: true };
  }

  /**
   * How a repository's pull requests run and apply: the runner, the apply
   * mode and the requirements, from .tofugraph.yml on its default branch. A
   * pull request's author chooses its head and its base, so neither may
   * change how its own runs execute or when and under what conditions they
   * apply. Without a file there, the tenant's defaults. An invalid file
   * there is an error: nothing runs until the default branch is fixed, so
   * that a broken file cannot drop the repository's requirements. branch,
   * when given, is the default branch as it was read; the caller checks
   * that it still is once this returns.
   */
  private async defaultBranchPolicy(gh: GitHub, pull: PullRow, branch: string | null = null): Promise<{ runner: RunnerKind; apply: ApplyMode; require: RepoConfig["require"] }> {
    const central = this.central();
    try {
      // Without a ref, GitHub reads the repository's default branch.
      const ref = branch === null ? "" : `?ref=${encodeURIComponent(branch)}`;
      const res = await gh.request("GET", `/repos/${pull.repo}/contents/${CONFIG_FILE}${ref}`, undefined, "application/vnd.github.raw+json");
      const text = await res.text();
      let c: RepoConfig;
      try {
        c = parseRepoConfig(text, central);
      } catch (e) {
        if (e instanceof ConfigError) throw new ConfigError(`the default branch's ${CONFIG_FILE} is invalid, so nothing runs until it is fixed: ${e.message}`);
        throw e;
      }
      return { runner: c.runner, apply: c.apply, require: c.require };
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return { runner: central.runner, apply: central.apply, require: central.require };
      throw e;
    }
  }

  /**
   * What applying on merge must also meet: the settings at the commit the
   * merge made, and those of the default branch as it is now, which is the
   * branch the pull request was merged into. The settings read while the
   * pull request was open are the default branch's as they were then; a
   * change to the default branch since, and the pull request's own changes
   * to the file once merged into it, are in these. This only adds to what
   * was read before: the merge applies only if each says to apply on merge
   * with the runner the plans ran on, and must meet the requirements of all.
   */
  private async mergedPolicy(
    gh: GitHub,
    pull: PullRow,
    pr: PullPayload,
    cfg: StoredConfig,
  ): Promise<{ require: RepoConfig["require"]; live: { runner: RunnerKind; apply: ApplyMode; require: RepoConfig["require"] } } | { error: string }> {
    if (!pr.merge_commit_sha) return { error: "GitHub did not say which commit the merge made." };
    const central = this.central();
    const require = new Set<string>();
    let live: { runner: RunnerKind; apply: ApplyMode; require: RepoConfig["require"] } | null = null;
    for (const [ref, where] of [
      [pr.merge_commit_sha, `after the merge, ${CONFIG_FILE} at the commit the merge made`],
      [null, `the default branch's ${CONFIG_FILE}`],
    ] as const) {
      let c: { runner: RunnerKind; apply: ApplyMode; require: RepoConfig["require"] };
      try {
        // Without a ref, GitHub reads the repository's default branch.
        const res = await gh.request("GET", `/repos/${pull.repo}/contents/${CONFIG_FILE}${ref ? `?ref=${ref}` : ""}`, undefined, "application/vnd.github.raw+json");
        c = parseRepoConfig(await res.text(), central);
      } catch (e) {
        if (e instanceof GitHubError && e.status === 404) c = { runner: central.runner, apply: central.apply, require: central.require };
        else if (e instanceof ConfigError) return { error: `${where} is invalid: ${e.message}` };
        else throw e;
      }
      if (c.apply !== "on_merge") return { error: `${where} does not apply on merge.` };
      if (c.runner !== cfg.runner) return { error: `${where} runs on ${c.runner}, and the plans ran on ${cfg.runner}.` };
      for (const x of c.require) require.add(x);
      if (!ref) live = { runner: c.runner, apply: c.apply, require: c.require };
    }
    return { require: [...require] as RepoConfig["require"], live: live! };
  }

  /**
   * Refuses projects on states the repository may not name. With repo_states
   * entries that match the repository, its projects must be on states they
   * allow. Once the tenant has any repo_states entry, a repository that no
   * entry matches may name none. Without entries, a repository may use any
   * state the tenant allows only when the tenant's repos setting names that
   * one repository, without wildcards: the installation may cover other
   * repositories, and write access to one of them must not be access to the
   * states of all.
   */
  private checkStates(central: CentralConfig, repo: string, projects: Project[]): void {
    const allowed = repoStateGlobs(central, repo);
    const listed = Object.keys(central.repo_states).length > 0;
    const only = onlyRepo(central, repo);
    for (const p of projects) {
      if (!stateAllowed(central, p.state)) throw new ConfigError(`project ${p.name}: state ${p.state} is not allowed in this tenant`);
      if (allowed === null && listed) throw new ConfigError(`project ${p.name}: the tenant's repo_states setting names no states for ${repo}`);
      if (allowed === null && !only) {
        throw new ConfigError(`project ${p.name}: the tenant's repo_states setting must name the states ${repo} may use, or its repos setting must name ${repo} alone`);
      }
      if (allowed && !allowed.some((g) => pathGlob(g).test(p.state))) {
        throw new ConfigError(`project ${p.name}: state ${p.state} is not one of the states the tenant's repo_states setting allows for ${repo}`);
      }
    }
  }

  /**
   * Why the tenant's settings, as they are now, refuse running these
   * projects of a repository, or null. The settings can change after a pull
   * request's configuration was read, so each run is checked again when it
   * is dispatched and when it is claimed.
   */
  private runRefusal(repo: string, projects: Project[]): string | null {
    const central = this.central();
    if (!repoAllowed(central, repo)) return `${repo} is not one of the tenant's repositories.`;
    try {
      this.checkStates(central, repo, projects);
    } catch (e) {
      if (e instanceof ConfigError) return `${e.message}.`;
      throw e;
    }
    return null;
  }

  /**
   * Why these projects of a pull request may not be applied under its
   * stored configuration and the tenant's settings as they are now, or
   * null. The requirements are checked separately, with the tenant's
   * current ones added (see requirements).
   */
  private applyRefusal(pull: PullRow, cfg: StoredConfig, projects: Project[]): string | null {
    if (cfg.policy !== POLICY) return `this pull request's settings were read before the default branch decided how it applies; push a commit or comment \`tofugraph plan\` to read them again.`;
    const central = this.central();
    if (!central.apply_modes.includes(cfg.apply)) return `the tenant no longer allows the apply mode ${cfg.apply}; allowed: ${central.apply_modes.join(", ")}.`;
    return this.runRefusal(pull.repo, projects);
  }

  /**
   * The digest of everything that decides whether and how a pull request's
   * plans apply: the runner, apply mode and requirements of its stored
   * configuration, the default branch's own requirements among them, and
   * the tenant's requirements, apply teams, apply modes
   * and runners. A plan applies only while the digest is the one it was
   * planned under, and an apply run starts only while it is the one the
   * apply was approved under, so a change to any of them needs a new plan
   * or a new approval. null for a configuration whose policy the head chose.
   */
  private async policyDigest(cfg: StoredConfig): Promise<string | null> {
    if (cfg.policy !== POLICY) return null;
    const c = this.central();
    const sorted = (xs: readonly string[]) => [...new Set(xs)].sort();
    return sha256Hex(
      JSON.stringify({
        policy: POLICY,
        runner: cfg.runner,
        apply: cfg.apply,
        require: sorted([...cfg.require, ...c.require]),
        base_require: sorted(cfg.base_require ?? []),
        apply_teams: sorted(c.apply_teams),
        apply_modes: sorted(c.apply_modes),
        runners: sorted(c.runners),
        // Only when there are any, so that plans from before these rules keep their digest.
        ...(c.confirmations ? { confirmations: c.confirmations } : {}),
      }),
    );
  }

  /**
   * The repository's default branch, read from GitHub. A webhook says what
   * it was when the webhook was sent, and one handled late would name a
   * branch that is no longer the default: workflows are started on, and
   * claimed from, the branch GitHub names now. The branch is kept with the
   * pull request, so that the end of a workflow run started on it is known.
   */
  private async defaultBranch(pull: PullRow): Promise<string> {
    const gh = await this.gh(pull.installation_id);
    const branch = (await gh.json<{ default_branch: string }>("GET", `/repos/${pull.repo}`)).default_branch;
    if (pull.default_branch !== branch) {
      pull.default_branch = branch;
      this.sql.exec("UPDATE pulls SET default_branch = ? WHERE repo = ? AND number = ?", branch, pull.repo, pull.number);
    }
    return branch;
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
      const central = this.central();
      const cfg: StoredConfig = parseRepoConfig(text, central);
      this.checkStates(central, pull.repo, cfg.projects);
      // The head may add requirements, but the runner, the apply mode and the rest of the requirements come from the default branch.
      const policy = await this.defaultBranchPolicy(gh, pull);
      await this.stillOpen(gh, pull);
      cfg.runner = policy.runner;
      cfg.apply = policy.apply;
      cfg.require = [...new Set([...policy.require, ...cfg.require])];
      cfg.base_require = policy.require;
      cfg.policy = POLICY;
      cfg.sha = pull.head_sha;
      pull.config = JSON.stringify(cfg);
      pull.config_error = null;
      return cfg;
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      // The settings last read at this head are kept while the error lasts, for example while the default branch's
      // file is being fixed: nothing runs under them, but a merge is still checked against them, and their plans
      // stay listed, instead of being discarded as if the pull request had none.
      if (this.config(pull)?.sha !== pull.head_sha) pull.config = null;
      pull.config_error = e.message;
      return null;
    }
  }

  /**
   * Throws Stale when the pull request is no longer open, or its head moved.
   * The default branch is read as it is when an event is handled, and once
   * the pull request is merged it holds the pull request's own settings; an
   * event handled late must not take those for the default branch's. Asked
   * after the default branch was read: if the pull request is open now, it
   * was not merged when the default branch was read. A head that moved is
   * read by the event of the push. The pull request's recorded state is left
   * to its "closed" event, which handles each close once.
   */
  private async stillOpen(gh: GitHub, pull: PullRow): Promise<void> {
    const live = await gh.json<PullPayload>("GET", `/repos/${pull.repo}/pulls/${pull.number}`);
    if (live.state === "open" && !live.merged && live.head.sha === pull.head_sha) return;
    throw new Stale();
  }

  private config(pull: PullRow): StoredConfig | null {
    return pull.config ? (JSON.parse(pull.config) as StoredConfig) : null;
  }

  private async changedFiles(gh: GitHub, pull: PullRow): Promise<string[]> {
    const files = await gh.list<{ filename: string; previous_filename?: string }>(`/repos/${pull.repo}/pulls/${pull.number}/files`, MAX_CHANGED_FILES_PAGES);
    return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  }

  /**
   * Handles a new or updated pull request: discards plans for older commits
   * and plans the changed projects. Returns false when the pull request was
   * closed, or its head moved, while its settings were read: nothing more
   * is done for this event, and the event of that change decides what
   * happens.
   */
  private async refresh(installation: number, repo: Repo, pr: PullPayload, actor: string, again = false): Promise<boolean> {
    const up = this.upsertPull(installation, repo, pr);
    const pull = up.pull;
    // Settings not read at this head, as when handling its push was cut short after the head was recorded, leave
    // this head's plans, projects and autoplan to do: the head is handled as a new one.
    const moved = up.moved || again || this.config(pull)?.sha !== pull.head_sha;
    // A head handled anew while its settings are recorded as read at it, as when the pull request is reopened at the
    // same commit, counts as not read at it until its plans are recorded again, in the step that records it as open:
    // should reading them fail, or this object stop first, the next event or command for the head handles it as a new
    // one, instead of finding it handled without its plans.
    const stored = moved ? this.config(pull) : null;
    if (stored?.sha === pull.head_sha) {
      delete stored.sha;
      pull.config = JSON.stringify(stored);
    }
    if (pull.fork) {
      pull.note = "Pull requests from forks are not planned.";
      this.savePull(pull);
      await this.publish(pull);
      return true;
    }
    if (moved) {
      // Recorded with the new head, before anything is discarded: should this attempt be cut short, the delivery plans
      // the pull request afresh when it is tried again (see deliveryMoved).
      this.markMoved(true);
      pull.note = null;
      await this.discardPlans(pull, null, "a newer commit was pushed");
    }
    const gh = await this.gh(installation);
    let cfg: RepoConfig | null;
    try {
      cfg = await this.loadConfig(gh, pull);
    } catch (e) {
      if (!(e instanceof Stale)) throw e;
      // The settings recorded were read at the commit recorded before: they are not this head's, and nothing
      // may run under them. The next event reads them at the head it brings.
      if (moved) Object.assign(pull, { config: null, config_error: null, projects: "[]" });
      this.savePull(pull);
      return false;
    }
    if (!cfg) {
      // On the same head, the projects planned by name stay recorded, though none is shown while the settings
      // cannot be read: once they can again, those projects can still be applied, and are applied on merge.
      if (moved) pull.projects = "[]";
      this.ctx.storage.transactionSync(() => {
        this.savePull(pull);
        this.markMoved(false);
      });
      // One that had statuses keeps getting them, so that a required status does not wait forever on a head without
      // the file.
      if (pull.config_error || this.heldOf(pull).length || pull.statuses !== "{}") await this.publish(pull);
      return true;
    }
    const files = await this.changedFiles(gh, pull);
    // On the same head, projects planned by name stay listed with those the diff touches, so that they can
    // still be applied, and are applied on merge.
    const shown = new Set<string>(moved ? [] : (JSON.parse(pull.projects) as string[]));
    for (const p of cfg.projects) if (projectMatches(p, files)) shown.add(p.name);
    pull.projects = JSON.stringify(cfg.projects.filter((p) => shown.has(p.name)).map((p) => p.name));
    const autoplan = moved ? cfg.projects.filter((p) => p.autoplan && projectMatches(p, files)) : [];
    // The settings count as read at this head only once the plans they start are recorded with them: should this
    // object stop before, the next event for this head handles it as a new one again (see moved), instead of
    // finding it handled without its plans.
    const read = pull.config;
    if (autoplan.length && read) {
      const pending = JSON.parse(read) as StoredConfig;
      delete pending.sha;
      pull.config = JSON.stringify(pending);
    }
    // The delivery counts as having planned the head together with what it records for it: should this object stop
    // after, while the plans are handed over, an attempt after this one finds the head handled and keeps its plans.
    if (autoplan.length) {
      this.savePull(pull);
      await this.startPlans(pull, autoplan, actor, () => {
        pull.config = read;
        this.sql.exec("UPDATE pulls SET config = ? WHERE repo = ? AND number = ?", read, pull.repo, pull.number);
        this.markMoved(false);
      });
    } else {
      this.ctx.storage.transactionSync(() => {
        this.savePull(pull);
        this.markMoved(false);
      });
    }
    await this.publish(pull);
    return true;
  }

  private async closed(installation: number, repo: Repo, event: PullPayload, retry: boolean, last: boolean): Promise<void> {
    const cur = this.pull(repo.full_name, event.number);
    if (!cur) return;
    // As for a comment, a merge applies only if the tenant's settings did not change at all while it was checked.
    const generation = this.settingsGeneration;
    // Deliveries can arrive late and out of order. The pull request is taken as it is now: a late delivery of the
    // event that closed a pull request that was reopened since changes nothing, and one that closed it before it
    // was reopened and merged is taken for the merge. When GitHub cannot say, on the last try or because it does
    // not know the pull request, the event is taken as it is, so the plans are not left open; but only if it is
    // about the head that was recorded, so that a late close of an older head cannot move the pull request back
    // to it and discard what was started since.
    let pr = event;
    try {
      pr = await (await this.gh(installation)).json<PullPayload>("GET", `/repos/${repo.full_name}/pulls/${event.number}`);
    } catch (e) {
      if (!last && !permanentFailure(e)) throw e;
      // An adopted close is taken only as GitHub says the pull request is now: the pull request may have been
      // reopened since it was closed, at the same head or with another pushed.
      if (event.adopted || event.head?.sha !== cur.head_sha) return;
    }
    if (pr.state === "open" && !pr.merged) return;
    // A merged pull request stays merged: a close that says otherwise is older than the merge.
    if (cur.state === "merged" && !pr.merged) return;
    // Each close is handled once: a second delivery for a merge already handled must not apply or discard again, nor
    // may an attempt tried again, of this delivery or of another. It is recorded as handled once handling it is done,
    // with the applies it starts or after the plans it discards, so an attempt that stopped before then goes on.
    // Whether it was handled is recorded apart from the state seen: a late close that saw the merge and never finished
    // handling it does not make the merge's own delivery skip it.
    if (cur.close_handled === (pr.merged ? "merged" : "closed")) return;
    const { pull } = this.upsertPull(installation, repo, pr);
    const cfg = this.config(pull);
    const planned = pr.merged && cfg?.apply === "on_merge" ? this.views(pull).filter((v) => v.plan?.status === "succeeded" && planHasChanges(v.plan.summary) && !v.apply) : [];
    // An attempt that stopped after it discarded the last of the plans had said why nothing was applied, which was saved
    // with the first of them (see pendAbort): that stays, since the plans it was about are gone.
    const told = !planned.length && this.runs(pull).some((r) => r.command === "plan" && r.status === "cancelled" && r.error === MERGED && !!r.summary);
    if (pr.merged && cfg?.apply === "on_merge" && !told) {
      const left = await this.unapplied(pull, new Set(planned.map((v) => v.name)));
      // A merge into another branch than the default one applies nothing, whatever was planned: it says only that. Its
      // changes are applied when that branch is merged into the default one.
      let elsewhere = !!pull.default_branch && pr.base.ref !== pull.default_branch;
      const notes: string[] = [];
      const noteWith = (...more: string[]): string | null => [...(elsewhere ? [] : leftNotes(pr.base.ref, left)), ...notes, ...more].join("\n\n") || null;
      const policy = await this.policyDigest(cfg);
      let ready = planned;
      if (planned.length && !policy) {
        ready = [];
        notes.push(`Nothing was applied on merge, because this pull request's settings were read before the default branch decided how it applies. Apply ${planned.map((v) => v.name).join(", ")} from a new pull request.`);
      }
      const legacy = ready.filter((v) => !this.frozenPlan(pull, v.plan!.tx_id)).map((v) => v.name);
      ready = ready.filter((v) => this.frozenPlan(pull, v.plan!.tx_id));
      if (legacy.length) notes.push(`These projects were not applied on merge, because they were planned before plans were frozen for their apply: ${legacy.join(", ")}. Apply them from a new pull request.`);
      const stale = ready.filter((v) => this.planPolicy(pull, v.plan!.tx_id) !== policy).map((v) => v.name);
      ready = ready.filter((v) => this.planPolicy(pull, v.plan!.tx_id) === policy);
      if (stale.length) {
        notes.push(`These projects were not applied on merge, because how this pull request applies changed after they were planned: ${stale.join(", ")}. Apply them from a new pull request.`);
      }
      pull.note = noteWith();
      this.savePull(pull);
      if (ready.length) {
        // A merge applies only what a comment could have: the person who merged must be allowed to apply, and the requirements met.
        const merger = pr.merged_by?.login ?? null;
        let why: string[];
        let effective: string | null = null;
        try {
          const refusal = this.applyRefusal(pull, cfg, this.projectsOf(cfg, ready.map((v) => v.name)));
          const teams = this.central().apply_teams;
          const gh = await this.gh(installation);
          const outsider = !refusal && !!merger && teams.length > 0 && !(await this.inTeams(gh, teams, merger));
          // Only a merge into the default branch applies: the rules that protect that branch, such as required
          // reviews and statuses, need not hold for another branch, where anyone who may push could merge. That is
          // said before any other reason, which would not matter there.
          const base = await this.defaultBranch(pull);
          elsewhere = pr.base.ref !== base;
          if (elsewhere) why = [`it was merged into ${branchCode(pr.base.ref)}, and only a merge into the default branch, ${branchCode(base)}, applies.`];
          else if (refusal) why = [refusal];
          else if (!merger) why = ["GitHub did not say who merged it."];
          else if (outsider) why = [`@${merger} merged it and is not a member of ${teams.join(" or ")}.`];
          else {
            const after = await this.mergedPolicy(gh, pull, pr, cfg);
            if ("error" in after) why = [after.error];
            else {
              // The apply runs are claimed under the default branch's settings as they are now, as an apply that a
              // comment approved is (see start): a plan made before the default branch changed how it applies is
              // not applied, and is discarded below, so that its reservations do not stay.
              effective = await this.policyDigest({
                ...cfg,
                runner: after.live.runner,
                apply: after.live.apply,
                require: [...new Set([...after.live.require, ...cfg.require])],
                base_require: after.live.require,
              });
              const changed = ready.filter((v) => this.planPolicy(pull, v.plan!.tx_id) !== effective).map((v) => v.name);
              if (changed.length) {
                notes.push(`These projects were not applied on merge, because the default branch changed how this pull request applies after they were planned: ${changed.join(", ")}. Apply them from a new pull request.`);
                ready = ready.filter((v) => !changed.includes(v.name));
              }
              why = ready.length ? await this.requirements(gh, pull, { ...cfg, require: [...new Set([...cfg.require, ...after.require])] }, true, this.plansOf(ready)) : [];
            }
          }
          // The tenant's settings can change while GitHub is asked, even and back; what was checked must be what applies.
          if (!why.length && ready.length && (this.settingsGeneration !== generation || (await this.policyDigest(cfg)) !== policy)) {
            why = ["the tenant's settings changed while the merge was checked."];
          }
        } catch (e) {
          // The delivery is tried again while it can be; after that, what could not be checked is not applied.
          if (!last && !permanentFailure(e)) throw e;
          why = [`checking whether it may apply failed: ${(e as Error).message}`];
        }
        if (!why.length && ready.length) {
          pull.note = noteWith();
          // The settings were just read again and checked, from the default branch and the tenant: an error left from
          // an earlier read is over, and must not hide what the merge applies.
          pull.config_error = null;
          // Saved before anything is started: a merge tried again after its applies started does not check again.
          this.savePull(pull);
          this.audit(`github:${merger}`, "pull.apply", `${pull.repo}#${pull.number}`, `on merge: ${ready.map((v) => v.name).join(", ")}`);
          // The plans that are not applied end with the pull request, so that their reservations do not block other
          // plans: also an older plan of a project applied now, for example one whose own apply failed before it started.
          // A merge tried again may have started applies before it stopped, also a server before this one that started
          // them one by one: they are kept, with the plans they apply.
          await this.discardPlans(pull, null, MERGED, retry, new Set(ready.map((v) => v.plan!.tx_id!)));
          // The merge is handled once its applies are recorded, in the same step: an attempt tried again after that
          // leaves them to the alarm, which hands over any not handed over yet.
          await this.startApplies(pull, ready.map((v) => v.name), merger!, effective!, () => this.closeHandled(pull));
          await this.publish(pull);
          return;
        }
        const next = elsewhere ? "" : ` Apply ${ready.map((v) => v.name).join(", ")} from a new pull request.`;
        pull.note = why.length ? noteWith(`Nothing was applied on merge: ${why.join(" ")}${next}`) : noteWith();
      }
    }
    // The applies of a repository that applies on merge are the merge's own: one tried again after it started
    // them keeps them. Not one handed over, or left to be handed over, by a server before this one without the
    // settings it was approved under, which cannot be claimed: it is cancelled, and its plan discarded.
    await this.discardPlans(pull, null, pr.merged ? MERGED : "the pull request was closed", !!pr.merged && cfg?.apply === "on_merge");
    if (pr.merged && cfg?.apply === "before_merge") {
      // Told once the applies that no runner had claimed are cancelled: one that runs by now goes on.
      const notes = leftNotes(pr.base.ref, await this.unapplied(pull));
      if (notes.length) pull.note = notes.join("\n\n");
    }
    this.savePull(pull);
    this.closeHandled(pull);
    await this.publish(pull);
  }

  /**
   * The projects of a pull request being merged that have changes nobody applied, and those without a finished plan, so
   * that whether they have changes is not known. It says the same before and after the merge discarded the plans, so
   * that a merge tried again does too. What an apply may have changed is left out, since the held transactions say it,
   * and so is every project while the projects that the head changes are not known. An apply that failed may still have
   * had its transaction committed since, by hand or because its commit could not be confirmed at first: the state object
   * is asked. Projects in except are left out.
   */
  private async unapplied(pull: PullRow, except: Set<string> = new Set()): Promise<{ planned: string[]; unplanned: string[] }> {
    const out = { planned: [] as string[], unplanned: [] as string[] };
    if (this.config(pull)?.sha !== pull.head_sha) return out;
    const held = new Set(this.heldOf(pull).filter((h) => !h.aborting).map((h) => h.tx_id));
    for (const { p, plan, apply } of this.projectRuns(pull)) {
      if (except.has(p.name)) continue;
      if (apply && (ACTIVE.includes(apply.status) || apply.status === "succeeded")) continue;
      if (plan?.tx_id && held.has(plan.tx_id)) continue;
      if (!plan || plan.status === "failed" || !plan.summary) out.unplanned.push(p.name);
      else if (planHasChanges(JSON.parse(plan.summary) as PlanSummary)) {
        const t = plan.tx_id ? await this.txStatus(this.stateRef(p), plan.tx_id) : null;
        if (t === null || t === "gone" || t.status !== "committed" || t.revision === null) out.planned.push(p.name);
      }
    }
    return out;
  }

  /** Records that the pull request's close, or merge, as it is recorded now, was handled. */
  private closeHandled(pull: PullRow): void {
    pull.close_handled = pull.state;
    this.sql.exec("UPDATE pulls SET close_handled = ? WHERE repo = ? AND number = ?", pull.state, pull.repo, pull.number);
  }

  /** The projects of a configuration with these names. */
  private projectsOf(cfg: RepoConfig, names: string[]): Project[] {
    return cfg.projects.filter((p) => names.includes(p.name));
  }

  // ---- comments ----------------------------------------------------------------

  private async comment(installation: number, repo: Repo, number: number, user: string, parsed: NonNullable<ReturnType<typeof parseCommand>>): Promise<void> {
    // The tenant's settings can change, even and back, while anything below is asked: an apply goes ahead only if
    // they did not change at all since the comment was taken up.
    const generation = this.settingsGeneration;
    const gh = await this.gh(installation);
    const pr = await gh.json<PullPayload & { mergeable: boolean | null }>("GET", `/repos/${repo.full_name}/pulls/${number}`);
    if (pr.state !== "open") return;
    // Commands on pull requests from forks are ignored before anything is read or planned for them.
    if (pr.head.repo?.full_name !== repo.full_name) return;
    // An apply comment approves the head it was first read at: an attempt tried again after a push does not apply
    // the new head, which no one approved by this comment. The head is kept apart from the delivery, for as long as
    // deliveries are remembered, so that the same delivery sent again once its attempts ran out does not either.
    if (!("error" in parsed) && parsed.command.name === "apply" && this.delivery) {
      this.sql.exec("INSERT INTO comment_heads (delivery, head, at) VALUES (?, ?, ?) ON CONFLICT (delivery) DO NOTHING", this.delivery, pr.head.sha, Date.now());
    }
    const known = this.pull(repo.full_name, number);
    const fresh = !known || known.head_sha !== pr.head.sha;
    // Open now, but recorded as closed: it was reopened and the reopen was not handled yet. It is handled here,
    // so that the late reopen event does not discard what this comment starts.
    const reopened = !!known && known.state !== "open";
    // Settings not read at the head, as when handling its push stopped before its plans were started, leave the
    // head's discards, projects and autoplan to do: they are done here first, as the push's event would, since
    // this command may read the settings at the head and that event would then find the head handled.
    const unread = !!known && this.config(known)?.sha !== pr.head.sha;
    // The head can move, and the pull request close, while its settings are read: the command is not run then. An
    // earlier attempt that moved the pull request and was cut short before it planned it has it planned afresh. The
    // plans the head gets are not the command's: they are not recorded as the delivery's, so that an attempt after
    // one that failed later still runs the command.
    const headRefresh = async (again: boolean): Promise<boolean> => {
      this.commentRefresh = true;
      try {
        return await this.refresh(installation, repo, pr, "autoplan", again);
      } finally {
        this.commentRefresh = false;
      }
    };
    const afresh = reopened || this.deliveryMoved();
    if ((fresh || afresh || unread) && !(await headRefresh(afresh))) return;
    let pull = this.pull(repo.full_name, number);
    if (!pull || pull.fork) return;
    // The App, its installation or the repository may have changed since the pull request was recorded:
    // what this comment starts goes through the installation that sent it.
    // The default branch is not taken from the event, which may be older than what was recorded: it is read
    // from GitHub when a workflow is started and when it is claimed.
    // Its title may have been edited since too.
    const title = pr.title ?? pull.title;
    if (pull.installation_id !== installation || pull.repo_id !== repo.id || pull.title !== title) {
      Object.assign(pull, { installation_id: installation, repo_id: repo.id, title });
      this.savePull(pull);
    }
    const perm = await this.permission(gh, pull.repo, user);
    const writer = perm === "admin" || perm === "write";
    if ("error" in parsed) {
      // What a comment says is shown back only to people who can write to the repository.
      pull.note = writer ? `@${user}: ${parsed.error}.\n\n${HELP}` : `@${user}: Tofugraph commands need write access to the repository.`;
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
    const refuse = async (why: string) => {
      const to = pull!;
      to.note = `@${user}: \`tofugraph ${cmd.name}\` refused: ${why}`;
      this.savePull(to);
      await this.publish(to);
    };
    if (!writer) return refuse("it needs write access to the repository.");
    if (cmd.name === "plan" || cmd.name === "apply") {
      // The default branch's settings, and through them how this pull request applies, may have changed since
      // they were read, even while the commenter's access was: a plan or apply goes by them as they are now.
      // Reading them also checks that the head is still the one this comment is for.
      // Settings read at an earlier head, as when handling a push was cut short, are not this head's, nor are the
      // projects listed with them.
      const stored = this.config(pull);
      if (stored === null || stored.sha !== pull.head_sha) {
        // Settings not read at this head, as when reading them above failed, are read as the event of its push reads
        // them (see refresh): the plans made under others are discarded, a plan of a project no longer listed would
        // keep its reservations unseen, and the head's projects are listed and its autoplan started in the step that
        // records the settings as read. Applies that run, and their plans, are kept.
        if (!(await headRefresh(false))) return;
        pull = this.pull(repo.full_name, number);
        if (!pull) return;
      } else {
        const had = !pull.config_error;
        let now: RepoConfig | null;
        try {
          now = await this.loadConfig(gh, pull);
        } catch (e) {
          if (!(e instanceof Stale)) throw e;
          this.savePull(pull);
          return;
        }
        if (now && !had) {
          // Settings that were invalid until now listed none of this head's changed projects. Those planned by name
          // at this head stay listed.
          const files = await this.changedFiles(gh, pull);
          const shown = new Set(JSON.parse(pull.projects) as string[]);
          pull.projects = JSON.stringify(now.projects.filter((p) => shown.has(p.name) || projectMatches(p, files)).map((p) => p.name));
        }
        this.savePull(pull);
      }
    }
    // Unlocking needs no settings: it only discards, and must work while they cannot be read.
    if (cmd.name === "unlock") {
      if (this.activeRuns(pull, "apply").length) return refuse("an apply is running.");
      pull.note = null;
      await this.discardPlans(pull, null, `unlocked by ${user}`);
      this.audit(`github:${user}`, "pull.unlock", `${pull.repo}#${pull.number}`, "");
      pull.note = `@${user} discarded this pull request's plans.`;
      this.savePull(pull);
      await this.publish(pull);
      return;
    }
    const cfg = this.config(pull);
    if (!cfg || pull.config_error) return refuse(pull.config_error ? "the configuration is invalid." : `the repository has no ${CONFIG_FILE}.`);
    pull.note = null;
    const selected = this.select(cfg, pull, cmd);
    if ("error" in selected) return refuse(selected.error);
    if (cmd.name === "plan") {
      if (!selected.projects.length) return refuse("no project changed; name one with -p.");
      const refusal = this.runRefusal(pull.repo, selected.projects);
      if (refusal) return refuse(refusal);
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
    const approved = this.delivery ? (this.sql.exec<{ head: string }>("SELECT head FROM comment_heads WHERE delivery = ?", this.delivery).toArray()[0]?.head ?? null) : null;
    // A comment first read by a server before this one, at a head no longer known for sure, applies nothing (see
    // migrateOrchestration).
    if (approved === "") return refuse(`the head this comment was first read at, before the server was upgraded, is not known for sure; comment again to apply ${pull.head_sha.slice(0, 7)}.`);
    if (approved !== null && approved !== pull.head_sha) return refuse(`a commit was pushed after this comment was first read at ${approved.slice(0, 7)}; comment again to apply ${pull.head_sha.slice(0, 7)}.`);
    if (cfg.apply === "on_merge") return refuse("this repository applies when the pull request is merged.");
    const refusal = this.applyRefusal(pull, cfg, selected.projects);
    if (refusal) return refuse(refusal);
    if (this.activeRuns(pull, "apply").length) return refuse("an apply is already running.");
    const views = this.views(pull).filter((v) => selected.projects.some((p) => p.name === v.name));
    const notPlanned = views.filter((v) => v.plan?.status !== "succeeded").map((v) => v.name);
    if (notPlanned.length) return refuse(`these projects have no successful plan at ${pull.head_sha.slice(0, 7)}: ${notPlanned.join(", ")}.`);
    const todo = views.filter((v) => planHasChanges(v.plan!.summary) && v.apply?.status !== "succeeded");
    if (!todo.length) return refuse("there is nothing to apply.");
    const unfrozen = todo.filter((v) => !this.frozenPlan(pull, v.plan!.tx_id)).map((v) => v.name);
    if (unfrozen.length) return refuse(`these projects were planned before plans were frozen for their apply; plan them again: ${unfrozen.join(", ")}.`);
    const policy = await this.policyDigest(cfg);
    if (!policy) return refuse(`this pull request's settings were read before the default branch decided how it applies; comment \`tofugraph plan\` to read them again.`);
    const stale = todo.filter((v) => this.planPolicy(pull, v.plan!.tx_id) !== policy).map((v) => v.name);
    if (stale.length) return refuse(`how this pull request applies changed since these projects were planned, in the default branch's ${CONFIG_FILE} or the tenant's settings; plan them again: ${stale.join(", ")}.`);
    // An apply runs once per plan: one that may have changed resources must be committed or discarded first.
    const held = new Set((await this.refreshHeld(pull)).held.map((h) => h.tx_id));
    const again = todo.filter((v) => held.has(v.plan!.tx_id!)).map((v) => v.name);
    if (again.length) return refuse(`an apply of these projects already started and is waiting to be committed or discarded: ${again.join(", ")}.`);
    const teams = this.central().apply_teams;
    if (teams.length && !(await this.inTeams(gh, teams, user))) return refuse(`it needs membership of ${teams.join(" or ")}.`);
    const failed = await this.requirements(gh, pull, cfg, pr.mergeable, this.plansOf(todo));
    if (failed.length) return refuse(failed.join(" "));
    // The pull request can change while GitHub is asked: what was checked must be its head, and it must still be open.
    const live = await gh.json<PullPayload & { mergeable: boolean | null }>("GET", `/repos/${pull.repo}/pulls/${pull.number}`);
    if (live.state !== "open" || live.merged || live.head.sha !== pull.head_sha) return refuse("the pull request changed while the apply was checked; comment again.");
    // Conflicts GitHub found meanwhile, for example after the base branch moved, refuse it as they would have before,
    // and so does a mergeability GitHub is working out again: it was checked, and must still hold.
    if (new Set([...cfg.require, ...this.central().require]).has("mergeable") && live.mergeable !== true) {
      return refuse(live.mergeable === false ? "The pull request has merge conflicts." : "GitHub is still checking whether the pull request can be merged; try again in a moment.");
    }
    // So can the tenant's settings, even and back: what was checked must be what applies.
    if (this.settingsGeneration !== generation || (await this.policyDigest(cfg)) !== policy) {
      return refuse("the tenant's settings changed while the apply was checked; comment again.");
    }
    this.audit(`github:${user}`, "pull.apply", `${pull.repo}#${pull.number}`, todo.map((v) => v.name).join(", "));
    this.savePull(pull);
    await this.startApplies(pull, todo.map((v) => v.name), user, policy);
    await this.publish(pull);
  }

  private select(cfg: RepoConfig, pull: PullRow, cmd: Command): { projects: Project[] } | { error: string } {
    if (cmd.projects.length) {
      const unknown = cmd.projects.filter((n) => !cfg.projects.some((p) => p.name === n));
      if (unknown.length) return { error: `unknown project ${unknown.map((n) => "`" + n.replace(/`/g, "").slice(0, 100) + "`").join(", ")}.` };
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
    const { list, complete } = await this.collaborators(gh, repo);
    const canWrite = new Map(list.map((c) => [c.login.toLowerCase(), c.writes]));
    const out = new Set<string>();
    for (const user of users) {
      const known = canWrite.get(user.toLowerCase());
      if (known ?? (!complete && ["admin", "write"].includes(await this.permission(gh, repo, user)))) out.add(user);
    }
    return out;
  }

  /** The first collaborators of a repository, with whether each can write to it, and whether these are all of them. */
  private async collaborators(gh: GitHub, repo: string): Promise<{ list: { id: number; login: string; writes: boolean }[]; complete: boolean }> {
    const all = await gh.list<{ id: number; login: string; permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } }>(`/repos/${repo}/collaborators`, COLLABORATOR_PAGES);
    return {
      list: all.map(({ id, login, permissions: p }) => ({ id, login, writes: !!(p?.admin || p?.maintain || p?.push) })),
      complete: all.length < COLLABORATOR_PAGES * 100,
    };
  }

  /**
   * Which GitHub accounts, by id, can write to the repository. A login can change, and someone else can take the old
   * one, so the id decides; a new login is recorded. Throws when GitHub cannot be asked.
   */
  private async writingAccounts(gh: GitHub, repo: string, ids: Set<number>): Promise<Set<number>> {
    const out = new Set<number>();
    if (!ids.size) return out;
    const { list, complete } = await this.collaborators(gh, repo);
    const known = new Map(list.map((c) => [c.id, c]));
    for (const id of ids) {
      const c = known.get(id) ?? (complete ? null : await this.account(gh, repo, id));
      if (!c) continue;
      this.passkeys.renamed(c);
      if (c.writes) out.add(id);
    }
    return out;
  }

  /** A GitHub account as it is named now, with whether it can write to the repository; null when it is gone. */
  private async account(gh: GitHub, repo: string, id: number): Promise<{ id: number; login: string; writes: boolean } | null> {
    try {
      const { login } = await gh.json<{ login: string }>("GET", `/user/${id}`);
      return { id, login, writes: ["admin", "write"].includes(await this.permission(gh, repo, login)) };
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * Who can write to the repositories whose pull requests may reach the tenant's states, the ones with the latest pull
   * requests first, as far as REACH_REQUESTS go. Each account of a passkey is looked up also where the collaborators
   * list is too long to read. What GitHub did not say is named in unread, and never taken for no access.
   */
  async reach(): Promise<Reach> {
    const central = this.central();
    const out: Reach = { repos: [], unread: [], long: [] };
    let left = REACH_REQUESTS;
    const queue: { name: string; gh: GitHub }[] = [];
    for (const i of await this.env.ROOT.getByName("root").listInstallations(this.tenant())) {
      try {
        // One more for the installation's token.
        if (left < REPOSITORY_PAGES + 1) throw new Error("no requests are left for it");
        left -= REPOSITORY_PAGES + 1;
        const gh = await this.gh(i.id);
        const all = await gh.list<{ full_name: string; archived?: boolean }>("/installation/repositories", REPOSITORY_PAGES, "repositories");
        const pages = pagesOf(all.length, REPOSITORY_PAGES);
        left += REPOSITORY_PAGES - pages;
        if (all.length >= REPOSITORY_PAGES * 100) out.unread.push(`the repositories of ${i.account} after the first ${all.length}`);
        for (const r of all) if (!r.archived && repoReachesStates(central, r.full_name)) queue.push({ name: r.full_name, gh });
      } catch (e) {
        console.error(`reading the repositories of installation ${i.id}`, e);
        out.unread.push(`the repositories of ${i.account}`);
      }
    }
    const latest = new Map(this.sql.exec<{ repo: string; at: number }>("SELECT repo, MAX(updated_at) AS at FROM pulls GROUP BY repo").toArray().map((r) => [r.repo.toLowerCase(), r.at]));
    const at = (name: string) => latest.get(name.toLowerCase()) ?? 0;
    queue.sort((a, b) => at(b.name) - at(a.name) || (a.name < b.name ? -1 : 1));
    while (queue.length) {
      const batch = queue.splice(0, Math.min(REACH_AT_ONCE, Math.floor(left / COLLABORATOR_PAGES)));
      if (!batch.length) {
        out.unread.push(...queue.map((r) => r.name));
        break;
      }
      left -= batch.length * COLLABORATOR_PAGES;
      const read = await Promise.all(
        batch.map(async ({ name, gh }) => {
          try {
            const { list, complete } = await this.collaborators(gh, name);
            left += COLLABORATOR_PAGES - pagesOf(list.length, COLLABORATOR_PAGES);
            return { name, gh, list, complete };
          } catch (e) {
            console.error(`reading who can write to ${name}`, e);
            return { name, gh, list: null, complete: false };
          }
        }),
      );
      for (const { name, gh, list, complete } of read) {
        if (!list) {
          out.unread.push(name);
          continue;
        }
        const accounts = this.passkeys.accounts();
        if (!complete) {
          out.long.push(name);
          const listed = new Set(list.map((c) => c.id));
          try {
            for (const id of accounts) {
              if (listed.has(id)) continue;
              if (left < 2) throw new Error("no requests are left for it");
              left -= 2;
              const c = await this.account(gh, name, id);
              if (c) list.push(c);
            }
          } catch (e) {
            console.error(`reading whether the accounts of passkeys can write to ${name}`, e);
            out.unread.push(name);
          }
        }
        for (const c of list) if (accounts.has(c.id)) this.passkeys.renamed(c);
        out.repos.push({ name, writers: list.filter((c) => c.writes).map(({ id, login }) => ({ id, login })) });
      }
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

  /** The plans that applying these projects applies. */
  private plansOf(views: ProjectView[]): PlanRef[] {
    return views.map((v) => ({ project: v.name, tx_id: v.plan!.tx_id! }));
  }

  /** Returns why the requirements for applying these plans are not met, or an empty list. */
  private async requirements(gh: GitHub, pull: PullRow, cfg: RepoConfig, mergeable: boolean | null, plans: PlanRef[]): Promise<string[]> {
    const out: string[] = [];
    // The tenant may have added requirements since the configuration was read.
    const require = new Set([...cfg.require, ...this.central().require]);
    if (require.has("approved")) {
      const reviews = await gh.list<{ user: { login: string } | null; state: string; commit_id?: string }>(
        `/repos/${pull.repo}/pulls/${pull.number}/reviews`,
        MAX_CHECKS / 100,
      );
      // A review that was not read may request changes.
      if (reviews.length >= MAX_CHECKS) return [...out, `The pull request has at least ${MAX_CHECKS} reviews, as many as Tofugraph reads, so one it did not read may change the outcome.`];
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
    if (require.has("mergeable")) {
      if (mergeable === null) out.push("GitHub is still checking whether the pull request can be merged; try again in a moment.");
      else if (!mergeable) out.push("The pull request has merge conflicts.");
    }
    if (require.has("checks")) {
      const sha = pull.head_sha;
      const pages = MAX_CHECKS / 100;
      // Every status with who set it, newest first: the combined status says neither.
      const statuses = await gh.list<CommitStatus>(`/repos/${pull.repo}/commits/${sha}/statuses`, pages);
      const runs = await gh.list<CheckRun>(`/repos/${pull.repo}/commits/${sha}/check-runs`, pages, "check_runs");
      // The App's own statuses, and those that an App it replaced set, are not checks; read from the root object,
      // not the copy of the App kept here for a minute.
      const problem = checksProblem(statuses, runs, await this.env.ROOT.getByName("root").gitHubAppLogins());
      if (problem) out.push(problem);
    }
    if (require.has("confirmed")) out.push(...(await this.confirmationProblems(gh, pull, plans)));
    return out;
  }

  // ---- passkey confirmations -------------------------------------------------------

  /** Whether applying a pull request needs a passkey confirmation, by its settings and the tenant's. */
  private needsConfirmation(cfg: RepoConfig): boolean {
    return cfg.require.includes("confirmed") || this.central().require.includes("confirmed");
  }

  /** What a passkey confirms of a plan run: null unless it is a successful plan, frozen for its apply. */
  private confirmedPlan(r: RunRow | null | undefined): ConfirmedPlan | null {
    if (!r || r.command !== "plan" || r.status !== "succeeded" || !r.tx_id || !r.plan_sha256 || !r.policy) return null;
    return { repo: r.repo, number: r.number, project: r.project, state: (JSON.parse(r.project_json) as Project).state, tx_id: r.tx_id, sha: r.sha, plan_sha256: r.plan_sha256, policy: r.policy };
  }

  /** What a passkey confirms of these plans, as they are recorded now; null for one that is not at the head, or that none can confirm. */
  private recorded(pull: PullRow, plans: PlanRef[]): { p: PlanRef; what: ConfirmedPlan | null }[] {
    const runs = this.runs(pull);
    return plans.map((p) => ({
      p,
      what: this.confirmedPlan(runs.find((r) => r.command === "plan" && r.project === p.project && r.tx_id === p.tx_id && r.sha === pull.head_sha)),
    }));
  }

  /** Whether a plan has every confirmation that it needs. */
  private isConfirmed(what: ConfirmedPlan): boolean {
    return isConfirmed(rulesFor(this.central().confirmations, what.state), this.passkeys.confirmers(what));
  }

  /** What the tenant's rules still ask for before a plan is confirmed, in words; empty without rules. */
  private needs(what: ConfirmedPlan): string[] {
    return unmet(rulesFor(this.central().confirmations, what.state), this.passkeys.confirmers(what)).map(needText);
  }

  /** Why these plans, as they are recorded now, are not confirmed, or null. */
  private unconfirmed(pull: PullRow, plans: PlanRef[]): string | null {
    if (!this.passkeys.count()) return NO_PASSKEY;
    const missing = this.recorded(pull, plans).filter(({ what }) => !what || !this.isConfirmed(what));
    const needs = missing.flatMap(({ p, what }) => (what ? this.needs(what).map((n) => ` ${p.project}: ${n}`) : []));
    // The page confirms only the plans of an open pull request (see confirmable).
    const how = pull.state === "merged" ? "Plans can be confirmed only before the merge." : "Confirm them on the page linked in this comment.";
    return missing.length ? `${NOT_CONFIRMED}${missing.map(({ p }) => p.project).join(", ")}. ${how}${needs.join("")}` : null;
  }

  /** Why these plans may not be applied for lack of a confirmation, or an empty list. Throws when a transaction cannot be read. */
  private async confirmationProblems(gh: GitHub, pull: PullRow, plans: PlanRef[]): Promise<string[]> {
    const lost = await this.dropLost(gh, pull, plans);
    const why = this.unconfirmed(pull, plans);
    // In this order: a confirmation takes what follows the first out of the comment too (see withoutConfirmationRefusal).
    if (why) return [why, ...lost];
    // What was confirmed is the plan in its transaction: one that was discarded or that expired is not there to apply.
    const closed = await this.closedPlans(pull, plans);
    return closed.length ? [`These plans are no longer open; plan again: ${closed.join(", ")}.`] : [];
  }

  /**
   * Ends the confirmations of these plans whose GitHub account can no longer write to the repository, or left the team
   * that made it count, so that someone else can confirm them, and says so for each account.
   */
  private async dropLost(gh: GitHub, pull: PullRow, plans: PlanRef[]): Promise<string[]> {
    const given = () =>
      this.recorded(pull, plans).flatMap(({ what }) => (what ? this.passkeys.confirmers(what).flatMap((by) => (by.account ? [{ what, by, account: by.account }] : [])) : []));
    const writing = await this.writingAccounts(gh, pull.repo, new Set(given().map((x) => x.account.id)));
    const said = new Set<string>();
    const drop = (x: { what: ConfirmedPlan; by: Confirmer; account: Account }, why: string) => {
      this.passkeys.unconfirm(x.what, x.by.passkey, `github:${x.account.login} ${why}`);
      said.add(`\`@${x.account.login}\`, whose passkey confirmed them, ${why}.`);
    };
    // Read again, with the logins that GitHub gave.
    const member = new Map<string, boolean>();
    for (const x of given()) {
      if (!writing.has(x.account.id)) {
        drop(x, "can no longer write to this repository");
        continue;
      }
      for (const f of x.by.from) {
        const key = `${x.account.login} ${f}`;
        if (!member.has(key)) member.set(key, await this.isOrIn(gh, x.account.login, f));
        if (member.get(key)) continue;
        drop(x, f.includes("/") ? `is no longer in ${f}` : `is no longer named ${f}`);
        break;
      }
    }
    return [...said];
  }

  /** Whether an entry of a rule's from list is this account, or a team that it is in. */
  private async isOrIn(gh: GitHub, login: string, entry: string): Promise<boolean> {
    return entry.includes("/") ? this.inTeams(gh, [entry], login) : entry === login.toLowerCase();
  }

  /**
   * Who opened a pull request and who pushed to its branch since it was made, by the ids of their accounts. unsure says
   * why others may have, when GitHub's list of the branch's changes does not go from its head back to where it was made,
   * each change starting where the one before it ended.
   */
  private async authors(gh: GitHub, pull: PullRow): Promise<{ ids: Set<number>; unsure: string | null }> {
    const pr = await gh.json<PullPayload>("GET", `/repos/${pull.repo}/pulls/${pull.number}`);
    const ids = new Set<number>();
    const unsure = { ids, unsure: `GitHub does not say who pushed all of ${pull.head_sha.slice(0, 7)}, and whoever pushed to the branch does not count` };
    if (!pr.user?.id) return unsure;
    ids.add(pr.user.id);
    let path: string | null = `/repos/${pull.repo}/activity?ref=${encodeURIComponent(`refs/heads/${pr.head.ref}`)}&per_page=100`;
    let reached = false;
    // Where the change read last started, and where the branch was made, once that was read.
    let from: string | null = null;
    let made: string | null = null;
    for (let n = 0; path && n < ACTIVITY_PAGES; n++) {
      const page: { items: Activity[]; next: string | null } = await gh.page<Activity>(path);
      // The latest change comes first. Those after the head are not part of what is confirmed.
      for (const a of page.items) {
        reached ||= a.after === pull.head_sha;
        if (!reached) continue;
        const deleted = a.activity_type === "branch_deletion";
        if (made !== null) {
          // Making the branch again where it was deleted only brings it back.
          if (!deleted || a.before !== made) return { ids, unsure: null };
          from = made;
          made = null;
          continue;
        }
        // A change between this one and the one read before it is not listed.
        if (deleted || (from !== null && a.after !== from)) return unsure;
        if (!a.actor) return unsure;
        ids.add(a.actor.id);
        if (a.activity_type === "branch_creation") made = a.after;
        else from = a.before;
      }
      path = page.next;
    }
    return path === null && made !== null ? { ids, unsure: null } : unsure;
  }

  /** The projects among these whose plan's transaction is no longer open. */
  private async closedPlans(pull: PullRow, plans: PlanRef[]): Promise<string[]> {
    const runs = this.runs(pull);
    const open = await Promise.all(
      plans.map(async (p) => {
        const r = runs.find((x) => x.command === "plan" && x.tx_id === p.tx_id);
        const t = r ? await this.txStatus(this.stateRef(JSON.parse(r.project_json) as Project), p.tx_id) : "gone";
        if (t === null) throw new Error(`transaction ${p.tx_id} could not be read`);
        return t !== "gone" && t.status === "open";
      }),
    );
    return plans.filter((_, i) => !open[i]).map((p) => p.project);
  }

  /**
   * The plans of an open pull request that an apply could apply now and that a passkey can confirm: at its head, under
   * its settings and the tenant's as they are now, and not being applied or applied already. policy is their digest,
   * computed by the caller. Nothing is awaited here, so what is returned holds together.
   */
  private confirmable(pull: PullRow, cfg: StoredConfig, policy: string | null): { p: Project; plan: RunRow; what: ConfirmedPlan }[] {
    if (pull.state !== "open" || pull.fork || pull.config_error || !policy || cfg.sha !== pull.head_sha) return [];
    const held = new Set(this.heldOf(pull).map((h) => h.tx_id));
    return this.projectRuns(pull).flatMap(({ p, plan, apply }) => {
      const what = this.confirmedPlan(plan);
      if (!plan || !what || what.policy !== policy || held.has(what.tx_id)) return [];
      if (!planHasChanges(JSON.parse(plan.summary ?? "null") as PlanSummary | null)) return [];
      if (apply && (ACTIVE.includes(apply.status) || apply.status === "succeeded")) return [];
      return [{ p, plan, what }];
    });
  }

  private pullByConfirmId(id: string): PullRow | null {
    return this.sql.exec<PullRow>("SELECT * FROM pulls WHERE confirm_id = ?", id).toArray()[0] ?? null;
  }

  /**
   * The plans of a pull request that wait for a confirmation now, and set, which names exactly them: the tenant, the
   * repository, the pull request, its head, and each plan's transaction, SHA-256 and policy digest.
   */
  private async waitingPlans(id: string): Promise<{ pull: PullRow; plans: { p: Project; plan: RunRow; what: ConfirmedPlan }[]; set: string; policy: string | null } | null> {
    for (;;) {
      const generation = this.settingsGeneration;
      const before = this.pullByConfirmId(id);
      if (!before) return null;
      const cfg = this.config(before);
      const policy = cfg && this.needsConfirmation(cfg) ? await this.policyDigest(cfg) : null;
      const pull = this.pullByConfirmId(id);
      // Read again together, unless the digest was computed for settings that changed meanwhile.
      if (generation !== this.settingsGeneration || !pull || pull.config !== before.config) continue;
      const plans = cfg ? this.confirmable(pull, cfg, policy).filter((x) => !this.isConfirmed(x.what)) : [];
      const set = JSON.stringify({ tenant: this.tenant(), repo: pull.repo, number: pull.number, sha: pull.head_sha, plans: plans.map(({ what: w }) => [w.project, w.tx_id, w.plan_sha256, w.policy]) });
      return { pull, plans, set, policy };
    }
  }

  /** What the confirmation page of a pull request shows, or null when there is no such page. */
  async confirmPage(id: string, rpId: string): Promise<ConfirmPage | null> {
    const w = await this.waitingPlans(id);
    if (!w) return null;
    const { pull, plans, policy } = w;
    const closed = new Set(await this.closedPlans(pull, plans.map((x) => ({ project: x.p.name, tx_id: x.what.tx_id }))));
    let bytes = 0;
    const projects: ConfirmPage["projects"] = [];
    for (const { p, plan, what } of plans) {
      // One answer holds this much; a plan left out says so, and names its log.
      const fits = bytes + (plan.output?.length ?? 0) <= CONFIRM_PAGE_BYTES;
      if (fits) bytes += plan.output?.length ?? 0;
      projects.push({
        needs: this.needs(what),
        name: p.name,
        dir: p.dir,
        state: p.state,
        workspace: p.workspace,
        summary: JSON.parse(plan.summary!) as PlanSummary,
        output: fits ? await this.openOutput(plan) : null,
        log_url: plan.log_url,
        closed: closed.has(p.name),
        over: overOf(plan),
      });
    }
    const waiting = new Set(plans.map((x) => x.p.name));
    const others = this.views(pull).filter((v) => !waiting.has(v.name));
    return {
      repo: pull.repo,
      number: pull.number,
      title: pull.title,
      author: pull.author,
      sha: pull.head_sha,
      open: pull.state === "open",
      projects,
      confirmed: await this.confirmedStates(pull, policy, waiting),
      on_merge: this.config(pull)?.apply === "on_merge",
      others: others.map((v) => v.name),
      set: plans.length && !closed.size ? await sha256Hex(w.set) : null,
      passkeys: this.passkeys.count(rpId) > 0,
    };
  }

  /** The confirmed plans that do not wait for another confirmation, each with where it stands. policy is as in confirmable. */
  private async confirmedStates(pull: PullRow, policy: string | null, waiting: Set<string>): Promise<ConfirmPage["confirmed"]> {
    const runs = new Map(this.projectRuns(pull).map((r) => [r.p.name, r]));
    const all = this.confirmations(pull, waiting)
      .map((c) => {
        const { plan, apply } = runs.get(c.project)!;
        const state: ConfirmedState = !apply
          ? plan!.policy === policy ? "waiting" : "outdated"
          : ACTIVE.includes(apply.status) ? "applying" : apply.status === "succeeded" ? "applied" : "failed";
        return { ...c, state, tx_id: plan!.tx_id! };
      });
    const closed = new Set(await this.closedPlans(pull, all.filter((c) => c.state === "waiting").map(({ project, tx_id }) => ({ project, tx_id }))));
    return all.map(({ tx_id: _, ...c }) => (closed.has(c.project) ? { ...c, state: "outdated" } : c));
  }

  /** What the page asks the browser: a passkey's signature for exactly the plans the page showed. */
  async confirmOptions(id: string, set: unknown, origin: string): Promise<{ options: { challenge: string } }> {
    const w = await this.waitingPlans(id);
    if (!w) throw new HttpError(404, "no such page");
    const rpId = new URL(origin).hostname;
    if (!w.plans.length || set !== (await sha256Hex(w.set))) throw new HttpError(409, PLANS_CHANGED);
    if (!this.passkeys.count(rpId)) throw new PasskeyError(`no passkey is registered for ${rpId}`);
    return { options: requestOptions({ challenge: this.passkeys.challenge("confirm", { set: w.set }), rpId }) };
  }

  /**
   * Records a confirmation, once the browser's answer passed every check and the plans that wait now are still those
   * its challenge was made for.
   */
  async confirm(id: string, answer: unknown, origin: string): Promise<{ done: string; title?: string }> {
    return this.serialize(async () => {
      const t = this.passkeys.take<{ set: string }>(answer, "confirm");
      const k = await this.passkeys.assert(answer, t.challenge, origin);
      const seen = await this.waitingPlans(id);
      if (!seen) throw new HttpError(404, "no such page");
      // What GitHub is asked about the person is for these plans, so they must be those that are confirmed.
      if (seen.set !== t.data.set) throw new HttpError(409, PLANS_CHANGED);
      const person = await this.person(seen.pull, seen.plans.map((x) => x.what), k.github_id);
      if ((await this.closedPlans(seen.pull, seen.plans.map((x) => ({ project: x.p.name, tx_id: x.what.tx_id })))).length) throw new HttpError(409, PLANS_CHANGED);
      // Read last, with nothing awaited between this and the record.
      const w = await this.waitingPlans(id);
      if (!w || !w.plans.length || w.set !== t.data.set) throw new HttpError(409, PLANS_CHANGED);
      const by = this.passkeys.get(k.id);
      // One linked to an account while this went on was not checked for it.
      if (!by || by.github_id !== k.github_id) throw new PasskeyError("this passkey was removed or changed");
      // The rules are those the person was asked about: a change of them changes each plan's policy, and so the set.
      const rules = this.central().confirmations;
      const judged = w.plans.map((x) => {
        const mine = rulesFor(rules, x.what.state);
        return { name: x.p.name, what: x.what, from: person.from.filter((f) => mine.some((r) => r.from.includes(f))), no: refusal(mine, this.passkeys.confirmers(x.what), person, mine.some((r) => !r.author) ? person.unsure : null) };
      });
      const refused = judged.filter((x) => x.no !== null);
      const confirmed = judged.filter((x) => x.no === null);
      const why = [...new Set(refused.map((x) => x.no))].map((no) => `${refused.filter((x) => x.no === no).map((x) => x.name).join(", ")}: ${no}`).join("; ");
      if (!confirmed.length) throw new HttpError(403, `this confirmation does not count for ${why}`);
      for (const x of confirmed) this.passkeys.confirm([x.what], k, { from: x.from, author: person.author });
      this.audit(
        passkeyActor(by),
        "pull.confirm",
        `${w.pull.repo}#${w.pull.number}`,
        `${w.pull.head_sha}: ${confirmed.map(({ what }) => `${what.project} (transaction ${what.tx_id}, plan ${what.plan_sha256})`).join(", ")}`,
      );
      // The comment says by itself what still waits, so it no longer says that an apply was refused for lack of it.
      w.pull.note = withoutConfirmationRefusal(w.pull.note);
      this.savePull(w.pull);
      this.due(w.pull);
      await this.publish(w.pull);
      const needs = confirmed.flatMap(({ name, what }) => this.needs(what).map((n) => `${name}: ${n}`));
      const next = needs.length ? needs.join(" ") : this.config(w.pull)?.apply === "on_merge" ? "Merge the pull request to apply them." : "Comment tofugraph apply on the pull request to apply them.";
      const done = `Confirmed ${confirmed.map((x) => x.name).join(", ")} at ${w.pull.head_sha.slice(0, 7)}.`;
      // With a title, the page says so instead of opening again, which would not say why the others still wait.
      return refused.length ? { title: "Some plans confirmed", done: `${done} Your confirmation does not count for ${why}.` } : { done: `${done} ${next}` };
    });
  }

  /**
   * What the rules for these plans ask about the owner of a passkey, by the id of its GitHub account, or null when it
   * belongs to none. Refuses an account that cannot write to the pull request's repository.
   */
  private async person(pull: PullRow, plans: ConfirmedPlan[], id: number | null): Promise<Person & { unsure: string | null }> {
    const nobody = { account: null, from: [], author: true, unsure: null };
    if (id === null) return nobody;
    const rules = plans.flatMap((p) => rulesFor(this.central().confirmations, p.state));
    let writes: boolean;
    let login = this.passkeys.loginOf(id);
    const from: string[] = [];
    // Until GitHub is asked, it is not known, and whoever may be an author does not count where authors do not.
    let authors: { ids: Set<number>; unsure: string | null } = { ids: new Set(), unsure: "it was not checked who pushed to the branch" };
    try {
      const gh = await this.gh(pull.installation_id);
      writes = (await this.writingAccounts(gh, pull.repo, new Set([id]))).has(id);
      login = this.passkeys.loginOf(id);
      for (const f of new Set(rules.flatMap((r) => r.from))) if (writes && (await this.isOrIn(gh, login, f))) from.push(f);
      if (writes && rules.some((r) => !r.author)) authors = await this.authors(gh, pull);
    } catch (e) {
      console.error("checking the account of a passkey", e);
      throw new HttpError(502, `GitHub did not say whether @${login} may confirm plans of ${pull.repo}`);
    }
    if (!writes) throw new HttpError(403, `this passkey belongs to @${login}, who cannot write to ${pull.repo}, so it cannot confirm these plans`);
    const known = authors.ids.has(id);
    return { account: { id, login }, from, author: known || authors.unsure !== null, unsure: known ? null : authors.unsure };
  }

  /**
   * Who confirmed the plans of the pull request's projects at its head, applied or not, without the projects that wait
   * for someone.
   */
  private confirmations(pull: PullRow, waiting: Set<string>): Confirmations["confirmed"] {
    return this.projectRuns(pull).flatMap(({ p, plan }) => {
      const what = waiting.has(p.name) ? null : this.confirmedPlan(plan);
      const by = what ? this.passkeys.confirmers(what) : [];
      if (!what || !by.length) return [];
      return [{ project: p.name, by: by.map((c) => ({ passkey: c.name, github: c.account?.login ?? null, at: c.at })) }];
    });
  }

  /** What the pull request's comment says about confirmations; null when applying it needs none. */
  private async commentConfirmations(pull: PullRow, cfg: StoredConfig | null): Promise<Confirmations | null> {
    // Settings that cannot be read stop every apply anyway, and must not stop the comment.
    if (!cfg || pull.config_error || "error" in this.storedCentral() || !this.needsConfirmation(cfg)) return null;
    const policy = await this.policyDigest(cfg);
    const waiting = this.confirmable(pull, cfg, policy).filter((x) => !this.isConfirmed(x.what));
    const passkeys = this.passkeys.count() > 0;
    let url: string | null = null;
    if (waiting.length && passkeys) {
      const { app } = await this.gitHubApp();
      this.sql.exec("UPDATE pulls SET confirm_id = COALESCE(confirm_id, ?) WHERE repo = ? AND number = ?", randomSecret(), pull.repo, pull.number);
      const id = this.sql.exec<{ confirm_id: string }>("SELECT confirm_id FROM pulls WHERE repo = ? AND number = ?", pull.repo, pull.number).one().confirm_id;
      url = `${new URL(app.public_url).origin}/ui/confirm/${encodeURIComponent(this.tenant())}/${id}`;
    }
    return {
      url,
      waiting: waiting.map((x) => ({ project: x.p.name, needs: this.needs(x.what) })),
      confirmed: this.confirmations(pull, new Set(waiting.map((x) => x.p.name))),
      passkeys,
    };
  }

  /** Brings an open pull request up to date after a confirmation of its plans stopped counting. */
  confirmationVoided(repo: string, number: number): void {
    const pull = this.pull(repo, number);
    if (pull?.state === "open") this.due(pull);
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
    this.sql.exec("INSERT OR IGNORE INTO run_states (state) VALUES (?)", r.state ?? (JSON.parse(r.project_json) as Project).state);
    this.sql.exec(
      `INSERT INTO runs (id, repo, number, project, project_json, command, executor, status, sha, tx_id, token_hash, deadline, gh_run_id, agent, idle_at, log_url,
         summary, output, error, actor, created_at, started_at, finished_at, plan_sha256, state, dispatch_tries, reported_token, output_format, protocol, policy, gate_tries,
         installation, delivery, claim_by, again)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, tx_id = excluded.tx_id, token_hash = excluded.token_hash, deadline = excluded.deadline,
         gh_run_id = excluded.gh_run_id, agent = excluded.agent, idle_at = excluded.idle_at, log_url = excluded.log_url, summary = excluded.summary, output = excluded.output, error = excluded.error,
         started_at = excluded.started_at, finished_at = excluded.finished_at, plan_sha256 = excluded.plan_sha256, dispatch_tries = excluded.dispatch_tries,
         reported_token = excluded.reported_token, output_format = excluded.output_format, protocol = excluded.protocol, gate_tries = excluded.gate_tries,
         installation = excluded.installation, claim_by = excluded.claim_by`,
      r.id, r.repo, r.number, r.project, r.project_json, r.command, r.executor, r.status, r.sha, r.tx_id, r.token_hash, r.deadline, r.gh_run_id,
      r.agent, r.idle_at ?? null, r.log_url, r.summary, r.output, r.error, r.actor, r.created_at, r.started_at, r.finished_at, r.plan_sha256 ?? null,
      r.state ?? (JSON.parse(r.project_json) as Project).state, r.dispatch_tries ?? 0, r.reported_token ?? null, r.output_format ?? OUTPUT_TEXT, r.protocol ?? null, r.policy ?? null,
      r.gate_tries ?? 0, r.installation ?? null, r.delivery ?? null, r.claim_by ?? null, r.again ?? 0,
    );
    // A plan that waits may be held off by this one (see checkWait).
    if (r.command === "plan" && !ACTIVE.includes(r.status)) {
      const p = JSON.parse(r.project_json) as Project;
      this.checkWaits(p.state, p.workspace, r.id);
    }
    // Plans wait for the pull request's applies without a deadline. Once the last apply ends, however it ends, they
    // are due at once, in the same step: should this object stop before it dispatches them, the alarm does.
    if (r.command === "apply" && !ACTIVE.includes(r.status)) {
      this.sql.exec(
        `UPDATE runs SET deadline = ? WHERE repo = ? AND number = ? AND command = 'plan' AND status = 'waiting' AND deadline IS NULL
           AND NOT EXISTS (SELECT 1 FROM runs a WHERE a.repo = runs.repo AND a.number = runs.number AND a.command = 'apply' AND a.status IN ('waiting', 'dispatched', 'running'))`,
        Date.now(), r.repo, r.number,
      );
    }
  }

  /** The latest plan and apply run of each shown project at the head commit. */
  /** The pull request's projects at its head commit, each with its latest plan run and the apply of that plan. */
  private projectRuns(pull: PullRow): { p: Project; plan: RunRow | null; apply: RunRow | null }[] {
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
        return { p, plan, apply };
      });
  }

  /** The projects' runs, without sealed output. */
  private views(pull: PullRow): ProjectView[] {
    return this.projectRuns(pull).map(({ p, plan, apply }) => ({ name: p.name, dir: p.dir, state: p.state, workspace: p.workspace, plan: plan && runView(plan), apply: apply && runView(apply), waits: waitsOf(plan), over: overOf(plan) }));
  }

  /** The projects' runs, with their output opened. */
  /**
   * The pull request's projects with their runs, outputs opened for the comment. Outputs are opened one at a time,
   * up to COMMENT_OPEN_RUNS and COMMENT_OPEN_BYTES, which is more than the comment can show; leftOut counts the rest.
   */
  private async openViews(pull: PullRow): Promise<{ projects: ProjectView[]; leftOut: number }> {
    let runs = 0;
    let bytes = 0;
    let leftOut = 0;
    const open = async (r: RunRow | null) => {
      if (!r) return r;
      if (r.output === null || !["succeeded", "failed"].includes(r.status)) return runView(r);
      if (runs >= COMMENT_OPEN_RUNS || bytes >= COMMENT_OPEN_BYTES) {
        leftOut++;
        return runView(r, null);
      }
      runs++;
      bytes += r.output.length;
      return this.openRunView(r);
    };
    const projects: ProjectView[] = [];
    for (const { p, plan, apply } of this.projectRuns(pull)) {
      projects.push({ name: p.name, dir: p.dir, state: p.state, workspace: p.workspace, plan: await open(plan), apply: await open(apply), waits: waitsOf(plan), over: overOf(plan) });
    }
    return { projects, leftOut };
  }

  private stateRef(p: Project): StateRef {
    return { tenant: this.tenant(), state: p.state, workspace: p.workspace };
  }

  private newRun(pull: PullRow, p: Project, command: "plan" | "apply", actor: string, txId: string | null, policy: string | null, again = 0): RunRow {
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
      // Dispatched right away; should that be cut short, the alarm dispatches it then.
      deadline: Date.now() + this.retryDelay(1),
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
      state: p.state,
      dispatch_tries: 0,
      reported_token: null,
      output_format: OUTPUT_TEXT,
      gate_tries: 0,
      protocol: null,
      policy,
      installation: null,
      delivery: this.commentRefresh ? null : this.delivery,
      claim_by: null,
      waits: null,
      check_at: null,
      check_tries: 0,
      again,
      over: null,
    };
  }

  /**
   * Queues plan runs. Earlier plans of the same projects are discarded
   * first. Each plan records the settings it was planned under, which must
   * still hold when it is applied. recorded, if given, runs in the same
   * step that records them. again is how many plans in a row, with these,
   * the server started by itself.
   */
  private async startPlans(pull: PullRow, projects: Project[], actor: string, recorded?: () => void, again = 0): Promise<void> {
    if (!projects.length) return;
    await this.discardPlans(pull, new Set(projects.map((p) => p.name)), "planned again");
    const applying = this.activeRuns(pull, "apply").length > 0;
    const cfg = this.config(pull);
    const policy = cfg ? await this.policyDigest(cfg) : null;
    const runs = projects.map((p) => this.newRun(pull, p, "plan", actor, null, policy, again));
    // A plan waits for the apply to finish, which dispatches it.
    if (applying) for (const r of runs) r.deadline = null;
    await this.queueRuns(pull, runs, !applying, () => {
      // An earlier plan that waited is made again by these.
      this.stopWaits(pull, projects.map((p) => p.name));
      recorded?.();
    });
  }

  /**
   * Records runs all at once, then dispatches them one by one when dispatch says to. Should this object stop
   * while it dispatches one, the others are recorded already, and the alarm dispatches them as it would a run
   * whose dispatch failed: what started the runs need not be done again.
   */
  private async queueRuns(pull: PullRow, runs: RunRow[], dispatch: boolean, recorded?: () => void): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      for (const r of runs) this.putRun(r);
      recorded?.();
    });
    this.armAlarm();
    if (!dispatch) return;
    for (const r of runs) {
      const cur = this.getRun(r.id);
      if (cur?.status === "waiting" && cur.dispatch_tries === 0) await this.dispatch(pull, cur);
    }
    this.armAlarm();
  }

  /** Queues apply runs, approved under the settings whose digest is policy. */
  private async startApplies(pull: PullRow, names: string[], actor: string, policy: string, recorded?: () => void): Promise<void> {
    const cfg = this.config(pull)!;
    const runs = this.views(pull)
      .filter((x) => names.includes(x.name))
      .map((v) => this.newRun(pull, cfg.projects.find((x) => x.name === v.name)!, "apply", actor, v.plan!.tx_id!, policy));
    await this.queueRuns(pull, runs, true, recorded);
  }

  /**
   * Hands a run to its executor: starts the workflow, or offers the run to the connected agents. A run that may
   * not run any more fails, as any run that ends without reporting does. Each attempt to start a workflow is
   * counted and kept before the request is sent: should the answer be lost, or this object stop while it waits, the
   * alarm tries again as the same run, and a workflow that a lost request did start can still claim it; the second
   * workflow then finds it claimed.
   */
  private async dispatch(pull: PullRow, r: RunRow): Promise<void> {
    const central = this.central();
    const workflow = central.workflow;
    // The last attempt was sent, and the time a workflow it started had to claim the run has passed: nothing more is
    // sent, even when this object stopped while it waited for GitHub's answer.
    if (this.dispatchExhausted(r)) {
      return this.fail(r, `could not start .github/workflows/${workflow}: GitHub did not confirm any of ${DISPATCH_TRIES} attempts, and no workflow claimed the run`, undefined, false, pull);
    }
    if (!central.runners.includes(r.executor as RunnerKind)) {
      return this.fail(r, `runner ${r.executor} is not allowed in this tenant; allowed: ${central.runners.join(", ")}`, undefined, false, pull);
    }
    const refusal = this.runRefusal(r.repo, [JSON.parse(r.project_json) as Project]);
    if (refusal) return this.fail(r, refusal.replace(/\.$/, ""), undefined, false, pull);
    try {
      // The run is bound to the App and installation it is first dispatched under, as the root object names them: it
      // is claimed only while they are the tenant's. A workflow that an earlier attempt started runs under those, so
      // a run is not dispatched again under others.
      const app = await this.env.ROOT.getByName("root").gitHubAppId();
      if (app === null) throw new Error("no GitHub App is set up; run tofugraph github setup");
      const binding = `${app}/${pull.installation_id}`;
      if (r.installation !== null && r.installation !== binding) {
        return this.fail(r, "the GitHub App or its installation changed after the run was queued; run the command again", undefined, false, pull);
      }
      r.installation = binding;
    } catch (e) {
      return this.fail(r, (e as Error).message, undefined, false, pull);
    }
    if (r.executor === "agent") {
      r.status = "dispatched";
      r.deadline = Date.now() + this.claimTimeout();
      this.putRun(r);
      this.offer([r]);
      return;
    }
    const tries = (r.dispatch_tries ?? 0) + 1;
    r.status = "waiting";
    r.dispatch_tries = tries;
    // A workflow that this attempt starts has the whole claim time; after the last attempt, the run waits for no more.
    r.claim_by = Date.now() + this.claimTimeout();
    r.deadline = tries === DISPATCH_TRIES ? r.claim_by : Date.now() + this.retryDelay(tries);
    this.putRun(r);
    this.armAlarm();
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
      // Without an answer, the workflow may have started: the alarm tries again, or after the last attempt ends the
      // run once a workflow it started had its time to claim it.
      if (!permanentFailure(e)) {
        console.error("starting the workflow of run", r.id, `failed (try ${tries}):`, (e as Error).message);
        return;
      }
      return this.fail(
        r,
        e instanceof GitHubError && e.status === 404
          ? `could not start .github/workflows/${workflow} on ${branch}; add it with: tofugraph github workflow`
          : `could not start .github/workflows/${workflow} on ${branch}: ${(e as Error).message}`,
        undefined,
        false,
        pull,
      );
    }
    r.status = "dispatched";
    r.deadline = Date.now() + this.claimTimeout();
    r.claim_by = r.deadline;
    this.putRun(r);
  }

  /** Whether every attempt to start a run's workflow was sent. */
  private dispatchExhausted(r: RunRow): boolean {
    return r.executor === "actions" && (r.dispatch_tries ?? 0) >= DISPATCH_TRIES;
  }

  /**
   * Dispatches a waiting run whose dispatch failed or was cut short. An apply is checked again first, as a comment
   * or a merge would be now: the tenant's settings, the pull request and its requirements may have changed.
   */
  private async dispatchAgain(r: RunRow): Promise<void> {
    const pull = this.pull(r.repo, r.number);
    if (!pull) return;
    // Once the last attempt was sent and the time a workflow it started had to claim the run is up, the run ends
    // (see dispatch): nothing checked or awaited first can keep it waiting.
    if (this.dispatchExhausted(r)) return this.dispatch(pull, r);
    if (r.command === "plan") {
      if (this.activeRuns(pull, "apply").length) {
        // It waits for the apply to finish, which dispatches it.
        r.deadline = null;
        this.putRun(r);
        return;
      }
      return this.dispatch(pull, r);
    }
    let refusal: string | null;
    try {
      refusal = await this.applyGate(pull, r);
    } catch (e) {
      const tries = (r.gate_tries ?? 0) + 1;
      if (permanentFailure(e) || tries >= DISPATCH_TRIES) {
        refusal = `checking whether it may still apply failed: ${(e as Error).message}`;
      } else {
        console.error("checking apply run", r.id, `failed (try ${tries}), will retry:`, (e as Error).message);
        r.gate_tries = tries;
        r.deadline = Date.now() + this.retryDelay(tries);
        this.putRun(r);
        return;
      }
    }
    if (refusal) {
      await this.fail(r, `the apply was not started: ${refusal.replace(/\.$/, "")}`);
      return;
    }
    await this.dispatch(pull, r);
    await this.publish(pull);
  }

  /**
   * Why an apply run that waits to be dispatched may no longer start, or null: what applyRefusal, the person's
   * write access, the apply teams and the requirements say now, under the settings the apply was approved under.
   * A comment applies an open pull request and a merge a merged one, and the apply mode, pinned with those
   * settings, says which one this was. Throws when GitHub cannot be asked.
   */
  private async applyGate(pull: PullRow, r: RunRow, claiming = false, branch: string | null = null): Promise<string | null> {
    if (pull.state !== "open" && pull.state !== "merged") return "the pull request was closed without being merged.";
    if (pull.head_sha !== r.sha) return "a newer commit was pushed.";
    const cfg = this.config(pull);
    if (!cfg) return "the pull request no longer has a valid configuration.";
    if (pull.state === "open" && cfg.apply === "on_merge") return "this repository applies when the pull request is merged.";
    if (pull.state === "merged" && cfg.apply !== "on_merge") return "the pull request was merged before its apply started; apply from a new pull request.";
    const refusal = this.applyRefusal(pull, cfg, [JSON.parse(r.project_json) as Project]);
    if (refusal) return refusal;
    const changed = "how this pull request applies changed after the apply was approved; comment `tofugraph apply` again.";
    const generation = this.settingsGeneration;
    if (!r.policy || (await this.policyDigest(cfg)) !== r.policy) return changed;
    const gh = await this.gh(pull.installation_id);
    let mergeable: boolean | null = true;
    let require = cfg.require;
    const pr = await gh.json<PullPayload & { mergeable: boolean | null }>("GET", `/repos/${pull.repo}/pulls/${pull.number}`);
    if (pr.head.sha !== r.sha) return "a newer commit was pushed.";
    if (pull.state === "open") {
      if (pr.state !== "open" && !pr.merged) return "the pull request was closed without being merged.";
      if (pr.merged) return "the pull request was merged before its apply started; apply from a new pull request.";
      // GitHub may not have worked out whether it can be merged when a workflow claims the run; the comment checked it.
      mergeable = claiming && pr.mergeable === null ? true : pr.mergeable;
    } else {
      const after = await this.mergedPolicy(gh, pull, pr, cfg);
      if ("error" in after) return after.error;
      require = [...new Set([...cfg.require, ...after.require])];
    }
    const perm = await this.permission(gh, pull.repo, r.actor);
    if (perm !== "admin" && perm !== "write") return `@${r.actor} no longer has write access to the repository.`;
    const teams = this.central().apply_teams;
    if (teams.length && !(await this.inTeams(gh, teams, r.actor))) return `@${r.actor} is not a member of ${teams.join(" or ")}.`;
    const failed = await this.requirements(gh, pull, { ...cfg, require }, mergeable, [{ project: r.project, tx_id: r.tx_id! }]);
    if (failed.length) return failed.join(" ");
    // The pull request can change while GitHub is asked: what was checked must still be its head, and it must still be
    // open, or merged, as it was.
    const live = await gh.json<PullPayload & { mergeable: boolean | null }>("GET", `/repos/${pull.repo}/pulls/${pull.number}`);
    if (live.head.sha !== r.sha) return "a newer commit was pushed.";
    if (pull.state === "open" && live.merged) return "the pull request was merged before its apply started; apply from a new pull request.";
    if (pull.state === "open" && live.state !== "open") return "the pull request was closed without being merged.";
    // A pull request taken as mergeable while GitHub was still working it out is not, once GitHub says it has conflicts.
    // Before a workflow or agent claims the run, GitHub must say it has none: it works them out again when the base
    // changes, and conflicts it would find then must not be applied.
    if (pull.state === "open" && require.includes("mergeable") && (live.mergeable === false || (!claiming && live.mergeable !== true))) {
      return live.mergeable === false ? "The pull request has merge conflicts." : "GitHub is still checking whether the pull request can be merged; try again in a moment.";
    }
    // So can the default branch: the run applies only under its settings as they are now, read last, and a claim
    // only from the workflow of the branch it checked, if that is still the default once they are read.
    let now: StoredConfig;
    try {
      const policy = await this.defaultBranchPolicy(gh, pull, branch);
      if (branch !== null && (await this.defaultBranch(pull)) !== branch) return "the repository's default branch changed while the run was claimed; run the command again.";
      now = { ...cfg, runner: policy.runner, apply: policy.apply, require: [...new Set([...policy.require, ...cfg.require])], base_require: policy.require };
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      return `${e.message}.`;
    }
    // The tenant's settings can change while GitHub is asked, even and back; what was checked must be what applies.
    return this.settingsGeneration !== generation || (await this.policyDigest(now)) !== r.policy ? changed : null;
  }

  /**
   * Discards plans: cancels plan runs that have not finished and aborts the
   * transactions of finished plans that were not applied. A transaction
   * that is being applied is never touched, and the state object refuses to
   * abort one that an apply may have changed: that one is kept and shown on
   * the pull request until someone commits or discards it. With names, only
   * those projects; with keepApplies, applies not claimed yet are kept with
   * their plans, and the transactions in keep are left alone.
   */
  private async discardPlans(pull: PullRow, names: Set<string> | null, why: string, keepApplies = false, keep: Set<string> | null = null): Promise<void> {
    // Applies that have not been claimed yet go first, so that the plans they would apply are aborted with them:
    // those that wait to be dispatched, and those whose workflow or agent has not claimed them yet. An apply of a
    // kept plan is not. With keepApplies they are kept, except one handed over, or left to be handed over, by a
    // server before this one without the settings it was approved under: its claim is refused, so it would only keep
    // its plan's reservations unseen until it fails.
    for (const r of this.runs(pull)) {
      const unclaimed = r.status === "waiting" || r.status === "dispatched";
      const unclaimable = unclaimed && !r.policy;
      if (r.command === "apply" && (keepApplies ? unclaimable : unclaimed) && (!names || names.has(r.project)) && !(r.tx_id && keep?.has(r.tx_id))) {
        r.status = "cancelled";
        r.error = why;
        r.finished_at = Date.now();
        r.deadline = null;
        this.putRun(r);
      }
    }
    // With all plans discarded, none is made again by itself. One planned again now stops waiting once that is recorded.
    if (!names) this.stopWaits(pull, null);
    this.armAlarm();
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
      const holds = ACTIVE.includes(r.status) || (r.status === "succeeded" && !!r.summary && planHasChanges(JSON.parse(r.summary) as PlanSummary));
      if (!holds) continue;
      r.status = "cancelled";
      r.error = why;
      r.finished_at = Date.now();
      r.token_hash = null;
      r.deadline = null;
      if (r.tx_id) this.pendAbort(pull, r, r.tx_id, why);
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
    // Plans that waited for an apply cancelled above are due now (see putRun).
    this.armAlarm();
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
      if (res.ok || res.status === 404) return this.unpend(pull, txId, p);
      const body = (await res.json().catch(() => ({}))) as { error?: string; applied?: string };
      if (res.status === 409 && body.applied) {
        this.unpend(pull, txId, p);
        return this.hold(pull, r, txId, `it was not aborted when ${why}: ${body.error ?? ""}`);
      }
      // Committed or aborted already.
      if (res.status === 409) return this.unpend(pull, txId, p);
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
   * Records, before a run is saved as ended, that its transaction is to be aborted. If the object stops before the
   * abort is done, for example on a restart, the transaction waits on the pull request's list, out of sight, and is
   * aborted when the pull request is next published, which is due now (see refreshHeld).
   */
  private pendAbort(pull: PullRow, r: RunRow, txId: string, why: string): void {
    this.hold(pull, r, txId, `it could not be aborted yet when ${why}`, why);
    this.due(pull);
  }

  /** Takes a transaction that was only waiting to be aborted off the pull request's list, once it was. */
  private unpend(pull: PullRow, txId: string, p: Project): void {
    const held = this.heldOf(pull);
    const rest = held.filter((h) => !(h.aborting && h.tx_id === txId && h.state === p.state && h.workspace === p.workspace));
    if (rest.length === held.length) return;
    pull.held = JSON.stringify(rest);
    this.savePull(pull);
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

  /** The policy digest that the plan run of transaction txId was planned under. */
  private planPolicy(pull: PullRow, txId: string | null): string | null {
    return (txId && this.runs(pull).find((x) => x.command === "plan" && x.tx_id === txId)?.policy) || null;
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
  /**
   * A close or merge that a server from before the queue of deliveries was still trying again, when it was
   * replaced, is queued as a delivery tried again, so that it is not lost: GitHub does not send it again, and it
   * reads the pull request as it is now, as any close does. Call once the tables are migrated.
   */
  adoptPendingCloses(): void {
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(pulls)").toArray().some((c) => c.name === "close_at")) return;
    const pending = this.sql.exec<PullRow & { close_at: number }>("SELECT * FROM pulls WHERE close_at IS NOT NULL").toArray();
    if (!pending.length) return;
    const now = Date.now();
    for (const p of pending) {
      // What the server knew of the close: the pull request's recorded head, and whether it was recorded as merged.
      const payload = {
        action: "closed",
        installation: { id: p.installation_id },
        repository: { full_name: p.repo, id: p.repo_id, default_branch: p.default_branch ?? undefined },
        pull_request: {
          number: p.number,
          state: "closed",
          merged: p.state === "merged",
          merged_by: null,
          merge_commit_sha: null,
          head: { sha: p.head_sha, ref: "", repo: null },
          base: { ref: p.base_ref, repo: { full_name: p.repo, id: p.repo_id } },
          adopted: true,
        },
      };
      this.sql.exec(
        "INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, ?, 'pull_request', ?, 1, ?, ?, NULL) ON CONFLICT (delivery) DO NOTHING",
        `close-${p.repo}#${p.number}-${p.close_at}`, `${p.repo}#${p.number}`, JSON.stringify(payload), now, now,
      );
    }
    this.sql.exec("UPDATE pulls SET close_at = NULL, close_tries = 0 WHERE close_at IS NOT NULL");
    this.armAlarm();
  }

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

  // ---- plans that wait for others ---------------------------------------------------

  /**
   * What plan run r, which failed, waits for: the open transactions that reserve what it would change, which may be
   * none any more. null when it did not fail because of others; undefined when the state object cannot say. The state
   * object calls reservationsReleased when any of them lets go; should that never arrive, they are asked for again
   * after RECHECK.
   */
  private async blockersOf(r: RunRow): Promise<PlanWait[] | null | undefined> {
    if (r.command !== "plan" || !r.tx_id) return null;
    try {
      const res = await this.stateCall(this.stateRef(JSON.parse(r.project_json) as Project), "POST", `transactions/${encodeURIComponent(r.tx_id)}/blockers`, {});
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`status ${res.status}`);
      const { blockers } = (await res.json()) as { blockers: Blocker[] | null };
      return (
        blockers?.map((b) => {
          const by = this.sql
            .exec<{ repo: string; number: number; project: string }>("SELECT repo, number, project FROM runs WHERE tx_id = ? AND state = ? LIMIT 1", b.tx_id, r.state)
            .toArray()[0];
          return { ...b, pull: by ?? null };
        }) ?? null
      );
    } catch (e) {
      console.error("asking what run", r.id, "waits for", e);
      return undefined;
    }
  }

  /** Records what plan run r waits for, as blockersOf said. Call it in the same step that records the run as failed. */
  private setWaits(r: RunRow, waits: PlanWait[] | null | undefined): void {
    if (waits === null) return;
    if (waits === undefined) return this.checkLater(r);
    // With nothing left to wait for, it is made again now.
    this.sql.exec("UPDATE runs SET waits = ?, check_at = ?, check_tries = 0 WHERE id = ?", JSON.stringify(waits), Date.now() + (waits.length ? RECHECK : 0), r.id);
    this.armAlarm();
  }

  /** Looks at a run again after a while, since the state object or GitHub could not be asked: for as long as it takes. */
  private checkLater(r: RunRow): void {
    const tries = (r.check_tries ?? 0) + 1;
    this.sql.exec("UPDATE runs SET check_at = ?, check_tries = ? WHERE id = ?", Date.now() + this.retryDelay(tries), tries, r.id);
    this.armAlarm();
  }

  /** The plans of these projects of a pull request, or of all, wait for nothing any more. */
  private stopWaits(pull: PullRow, projects: string[] | null): void {
    this.sql.exec(
      `UPDATE runs SET waits = NULL, check_at = NULL, check_tries = 0 WHERE repo = ? AND number = ? AND (waits IS NOT NULL OR check_at IS NOT NULL)
         ${projects ? "AND project IN (SELECT value FROM json_each(?))" : ""}`,
      pull.repo, pull.number, ...(projects ? [JSON.stringify(projects)] : []),
    );
  }

  /** Has the alarm look at the plans that wait on state/workspace, but for run except. */
  private checkWaits(state: string, workspace: string, except = ""): void {
    const waiting = this.sql
      .exec(
        "UPDATE runs SET check_at = ? WHERE waits IS NOT NULL AND state = ? AND json_extract(project_json, '$.workspace') = ? AND id != ? RETURNING id",
        Date.now(), state, workspace, except,
      )
      .toArray();
    if (waiting.length) this.armAlarm();
  }

  /** Called by a state object when reservations were released that a plan waits for. */
  async reservationsReleased(state: string, workspace: string): Promise<void> {
    // In turn: what is being handled may be about to record what a plan waits for, from what it asked before.
    await this.serialize(async () => this.checkWaits(state, workspace));
  }

  /**
   * Makes the plan of run id again if what it waited for is free, or records what it waits for now. It is held off
   * while a pull request it waited for plans again on that state, which goes first, and while another plan made again
   * by itself does, so that several that waited are made one after the other: the end of that plan has it looked at
   * again (see putRun).
   */
  private async checkWait(id: string): Promise<void> {
    const r = this.getRun(id);
    if (!r || r.check_at === null) return;
    const pull = this.pull(r.repo, r.number);
    if (!pull) return;
    const stop = (error = r.error) => this.sql.exec("UPDATE runs SET waits = NULL, check_at = NULL, check_tries = 0, error = ? WHERE id = ?", error, id);
    if (pull.state !== "open" || pull.fork || !this.projectRuns(pull).some((x) => x.plan?.id === id)) return void stop();
    try {
      const before = waitsOf(r);
      const now = await this.blockersOf(r);
      if (now === undefined) return this.checkLater(r);
      // It failed for another reason. One that waited, on a transaction that is no longer kept, waits for nothing.
      if (now === null && !before) return void stop();
      const keep = async (waits: PlanWait[]) => {
        this.sql.exec("UPDATE runs SET waits = ?, check_at = ?, check_tries = 0 WHERE id = ?", JSON.stringify(waits), Date.now() + RECHECK, id);
        if (JSON.stringify(waits) !== r.waits) await this.publish(pull);
      };
      if (now?.length) return await keep(now);
      if (this.heldOff(r, before ?? [])) return await keep(before ?? []);
      if (r.again >= MAX_AGAIN) {
        stop(`${r.error ?? ""}\n\nIt was planned again ${MAX_AGAIN} times by itself, and others reserved what it changes first each time. Comment tofugraph plan to plan it again.`);
        return await this.publish(pull);
      }
      const gh = await this.gh(pull.installation_id);
      // The settings may have changed since, as for a plan that a comment asks for. An error in them is published.
      const cfg = await this.loadConfig(gh, pull);
      this.savePull(pull);
      const p = cfg?.projects.find((x) => x.name === r.project);
      if (p) await this.startPlans(pull, [p], r.actor, undefined, r.again + 1);
      else stop();
      await this.publish(pull);
    } catch (e) {
      // Closed, or another commit was pushed: the event of that decides what happens.
      if (e instanceof Stale) return void stop();
      console.error("planning run", id, "again", e);
      if (!permanentFailure(e)) return this.checkLater(r);
      stop();
      await this.publish(pull);
    }
  }

  /** Whether a plan that goes before plan run r, which waited for these, is under way on its state. */
  private heldOff(r: RunRow, waited: PlanWait[]): boolean {
    const { workspace } = JSON.parse(r.project_json) as Project;
    return this.sql
      .exec<{ repo: string; number: number; again: number }>(
        `SELECT repo, number, again FROM runs WHERE status IN ('waiting', 'dispatched', 'running') AND command = 'plan' AND state = ? AND json_extract(project_json, '$.workspace') = ?`,
        r.state, workspace,
      )
      .toArray()
      .some((a) => a.again > 0 || waited.some((w) => w.pull?.repo === a.repo && w.pull.number === a.number));
  }

  // ---- plans that undo others ------------------------------------------------------

  /**
   * Which of the transactions that last changed what a plan of pull changes were applied by other pull requests whose
   * commits its head does not have: applying the plan may undo what they applied. A pull request that was merged
   * counts as had once its merge is. Those that GitHub cannot say it of are told as such, last. Never throws.
   */
  private async overwrites(pull: PullRow, changes: LastChange[]): Promise<Overwrite[]> {
    const by = new Map<string, Overwrite & { sha: string }>();
    // Newest first, so the commit kept for a pull request is the one it applied last.
    for (const c of changes) {
      const a = this.sql
        .exec<{ repo: string; number: number; sha: string }>(
          "SELECT repo, number, sha FROM runs WHERE tx_id = ? AND command = 'apply' AND started_at IS NOT NULL ORDER BY created_at DESC LIMIT 1",
          c.tx_id,
        )
        .toArray()[0];
      if (!a || (a.repo === pull.repo && a.number === pull.number)) continue;
      const known = by.get(`${a.repo}#${a.number}`);
      if (known) known.count += c.count;
      else by.set(`${a.repo}#${a.number}`, { ...a, address: c.address, count: c.count });
    }
    const all = [...by.values()];
    const has = await this.hasApplied(pull, all.filter((o) => o.repo === pull.repo));
    const missing: Overwrite[] = [];
    const unknown: Overwrite[] = [];
    for (const { sha: _, ...o } of all) {
      // No commit of this repository has another one's: it is told only while that pull request is not merged.
      const had = o.repo === pull.repo ? has.get(o.number) : this.pull(o.repo, o.number)?.state === "merged";
      if (had === undefined) unknown.push({ ...o, unknown: true });
      else if (!had) missing.push(o);
    }
    return [...missing, ...unknown];
  }

  /**
   * Whether the head of pull has the commit that each of these pull requests of its repository applied, or that pull
   * request's merge, by number; one that GitHub did not say it of is left out. It makes MAX_OVER_REQUESTS requests at
   * most, first for those that are not merged. Of those merged into one branch, a head that has the merge of one has
   * the merges before it too, so a branch that is up to date takes one request however many there are. That does not
   * hold for one merged by a push, whose merge may be its own head: a branch made from it has that without the others.
   */
  private async hasApplied(pull: PullRow, applied: { number: number; sha: string }[]): Promise<Map<number, boolean>> {
    const out = new Map<number, boolean>();
    if (!applied.length) return out;
    let left = MAX_OVER_REQUESTS;
    /** GitHub's answer, or null when it gives none or was asked enough. */
    const ask = async <T>(path: string): Promise<T | null> => {
      if (left <= 0) return null;
      left--;
      try {
        return await (await this.gh(pull.installation_id)).json<T>("GET", `/repos/${pull.repo}/${path}`);
      } catch (e) {
        console.error("asking what", pull.repo, pull.number, "has:", path, e);
        return null;
      }
    };
    const contains = async (commit: string): Promise<boolean | null> => {
      // The second page leaves out the files changed, which can be large.
      const c = await ask<{ status: string }>(`compare/${encodeURIComponent(commit)}...${encodeURIComponent(pull.head_sha)}?per_page=1&page=2`);
      return c && (c.status === "ahead" || c.status === "identical");
    };

    /** Those that are merged, by the branch they were merged into. */
    const merged = new Map<string, { number: number; sha: string; had?: boolean | null; merge: string; at: string; own: boolean }[]>();
    const isMerged = (a: { number: number; sha: string; had?: boolean | null }, base: string, head: string, merge: string, at: string) =>
      void merged.set(base, [...(merged.get(base) ?? []), { ...a, merge, at, own: merge === head }]);
    const rows = applied.map((a) => ({ a, row: this.pull(pull.repo, a.number) }));
    const open = rows.filter(({ row }) => row?.state !== "merged");
    for (const { a, row } of [...open, ...rows.filter((x) => !open.includes(x))]) {
      if (row?.merged_sha && row.merged_at) {
        isMerged(a, row.base_ref, row.head_sha, row.merged_sha, row.merged_at);
        continue;
      }
      // One recorded as merged is not asked for its own commit first: after a squash, only its merge is in the branch.
      const had = row?.state === "merged" ? undefined : await contains(a.sha);
      if (had) {
        out.set(a.number, true);
        continue;
      }
      const pr = await ask<PullPayload>(`pulls/${a.number}`);
      if (pr?.merged && pr.merge_commit_sha && pr.merged_at) {
        // Kept, so that it is asked once: it was merged before the server recorded this, or its event did not arrive.
        this.sql.exec("UPDATE pulls SET merged_sha = ?, merged_at = ? WHERE repo = ? AND number = ?", pr.merge_commit_sha, pr.merged_at, pull.repo, a.number);
        isMerged({ ...a, had }, pr.base.ref, pr.head.sha, pr.merge_commit_sha, pr.merged_at);
      } else if (pr && !pr.merged && had === false) out.set(a.number, false);
    }

    for (const group of merged.values()) {
      group.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      /** When the newest merge that the head has was made. */
      let since: string | null = null;
      for (const m of group) {
        if (since !== null && m.at < since) {
          out.set(m.number, true);
          continue;
        }
        const merge = await contains(m.merge);
        if (merge && !m.own) since ??= m.at;
        // A branch made from that pull request's branch has its commit without its merge.
        const had = merge || (m.had !== undefined ? m.had : await contains(m.sha));
        if (had) out.set(m.number, true);
        else if (merge === false && had === false) out.set(m.number, false);
      }
    }
    return out;
  }

  // ---- runner API ---------------------------------------------------------------

  /**
   * Claims a dispatched run for a GitHub Actions job, after its OIDC token
   * was verified. protocol is the version of the runner protocol the job's
   * runner speaks; an older runner fails the run, since the workflow file
   * must be brought up to date first.
   */
  async claim(id: string, claims: ActionsClaims, protocol: unknown): Promise<ClaimedRun> {
    return this.serialize(async () => {
      const r = this.claimable(id, "actions");
      const pull = this.pull(r.repo, r.number)!;
      if (String(claims.repository_id) !== String(pull.repo_id)) throw new HttpError(403, `this run belongs to ${r.repo}, not ${claims.repository}`);
      // The workflow is checked under the settings as they are now: a change while GitHub is asked is caught by start.
      const generation = this.settingsGeneration;
      const workflow = this.central().workflow;
      // Only the tenant's workflow, as it is on the default branch, may claim: not a copy started on another branch.
      const branch = await this.defaultBranch(pull);
      const ref = claims.workflow_ref ?? "";
      const at = `/.github/workflows/${workflow}@refs/heads/${branch}`;
      if (ref.slice(0, -at.length).toLowerCase() !== pull.repo.toLowerCase() || !ref.endsWith(at)) {
        throw new HttpError(403, `runs must be claimed from .github/workflows/${workflow} on ${branch}`);
      }
      // Every job of the workflow gets the same kind of token, also one started for another run: the plan of a pull
      // request nobody approved runs the pull request's code, which can ask for a token too. The workflow run the
      // token names must be one the server started for this run, as its title says: only the server, and people
      // who may run workflows in the repository, start them.
      const logUrl = await this.dispatchedWorkflowRun(pull, r, claims.run_id, workflow, branch);
      if (!compatible(protocol)) {
        const why = `the workflow runs a tofugraph runner older than this server; update .github/workflows/${workflow} with tofugraph github workflow, then run the command again`;
        await this.fail(r, why);
        throw new HttpError(426, why);
      }
      return this.start(r, pull, { gh_run_id: String(claims.run_id), log_url: logUrl, protocol: Number(protocol) }, generation, branch);
    });
  }

  /**
   * Checks that GitHub Actions workflow run runId of the pull request's
   * repository was started for run r: started by a dispatch of the tenant's
   * workflow file on the default branch, with the run's name in its title.
   * Returns the workflow run's page, the run's log.
   */
  private async dispatchedWorkflowRun(pull: PullRow, r: RunRow, runId: string, workflow: string, branch: string): Promise<string | null> {
    if (!/^[1-9][0-9]{0,19}$/.test(String(runId))) throw new HttpError(403, "the token names no workflow run");
    const gh = await this.gh(pull.installation_id);
    let w: WorkflowRun;
    try {
      w = await gh.json<WorkflowRun>("GET", `/repos/${pull.repo}/actions/runs/${runId}`);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) throw new HttpError(403, `workflow run ${runId} is not one of ${pull.repo}'s`);
      throw e;
    }
    const file = `.github/workflows/${workflow}`;
    const title = `tofugraph ${this.tenant()}/${r.id}`;
    if (
      w.display_title !== title ||
      w.event !== "workflow_dispatch" ||
      w.head_branch !== branch ||
      w.head_repository?.full_name?.toLowerCase() !== pull.repo.toLowerCase() ||
      (w.path !== file && !w.path?.startsWith(file + "@"))
    ) {
      throw new HttpError(403, `workflow run ${runId} was not started for run ${r.id}: a run is claimed only by the workflow run that Tofugraph started for it`);
    }
    return safeLink(w.html_url);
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
      // Checked under the settings as they are now: a change while GitHub is asked is caught by start.
      const generation = this.settingsGeneration;
      if (!this.central().runners.includes("agent")) {
        await this.fail(r, "agents are not allowed in this tenant");
        throw new HttpError(403, "agents are not allowed in this tenant");
      }
      if (!compatible(protocol)) throw new HttpError(426, "this tofugraph agent is older than the server; upgrade it");
      const pull = this.pull(r.repo, r.number)!;
      // A token that can only read this one repository, for downloading the run's commit.
      const urls = githubUrls(this.env);
      const t = await this.installationToken(pull.installation_id, { repository_ids: [pull.repo_id], permissions: { contents: "read" } });
      this.seen(agent, true);
      const claimed = await this.start(r, pull, { agent: agent.id, protocol: Number(protocol) }, generation, null);
      claimed.checkout = { tarball_url: `${urls.api}/repos/${r.repo}/tarball/${r.sha}`, token: t.token };
      return claimed;
    });
  }

  private heartbeatTimeout(): number {
    const s = Number(this.env.TOFUGRAPH_HEARTBEAT_TIMEOUT_SECONDS);
    return Number.isFinite(s) && s > 0 ? s * 1000 : HEARTBEAT_TIMEOUT;
  }

  private claimTimeout(): number {
    return claimTimeoutOf(this.env);
  }

  /** The claim time, in words. */
  private claimWait(): string {
    const t = this.claimTimeout();
    return t >= MIN ? `${Math.round(t / MIN)} minutes` : `${Math.round(t / 1000)} seconds`;
  }

  private claimable(id: string, executor: string): RunRow {
    const r = this.getRun(id);
    if (!r) throw new HttpError(404, "no such run");
    if (r.executor !== executor) throw new HttpError(409, `run ${id} is for ${r.executor === "agent" ? "a self-hosted agent" : "GitHub Actions"}`);
    // A run that waits to start its workflow again after a failed request, or that waits for the pull request's
    // applies after one, may have started one anyway: that workflow may claim it, and the first claim wins.
    const sent = r.status === "waiting" && executor === "actions" && (r.dispatch_tries ?? 0) > 0;
    if (r.status !== "dispatched" && !sent) throw new HttpError(409, `run ${id} is ${r.status}`);
    // Once the claim time after the latest attempt is up, no workflow claims the run, even before the alarm ends it.
    if (executor === "actions" && r.claim_by !== null && r.claim_by <= Date.now()) {
      throw new HttpError(409, `run ${id} was not claimed in time: a workflow has ${this.claimWait()} to claim its run`);
    }
    return r;
  }

  /**
   * Why the GitHub App or installation a run was dispatched under no longer
   * stands, or null: a run dispatched before the App was replaced, or before
   * its installation was unlinked from the tenant or linked to another one,
   * is not claimed. The App is read from the root object, not the copy kept
   * here for a minute.
   */
  private async bindingRefusal(pull: PullRow, r: RunRow): Promise<string | null> {
    const root = this.env.ROOT.getByName("root");
    const app = await root.gitHubApp();
    if (!app) return "no GitHub App is set up.";
    if ((await root.installationTenant(pull.installation_id)) !== this.tenant()) return `the GitHub App installation of ${pull.repo} is no longer linked to this tenant.`;
    if (r.installation !== null && r.installation !== `${app.app_id}/${pull.installation_id}`) {
      return "the GitHub App or its installation changed after the run was queued; run the command again.";
    }
    return null;
  }

  /**
   * Starts a claimed run. A plan gets a new transaction that only its run
   * token can use. An apply is told the SHA-256 of the plan it must apply.
   * generation is the tenant's settings generation when the claim began
   * checking the run, and branch the default branch an Actions claim
   * checked its workflow on.
   */
  private async start(
    r: RunRow,
    pull: PullRow,
    by: Partial<Pick<RunRow, "gh_run_id" | "log_url" | "agent" | "protocol">>,
    generation: number,
    branch: string | null,
  ): Promise<ClaimedRun> {
    const p = JSON.parse(r.project_json) as Project;
    // The tenant's settings, its GitHub App and the default branch may have changed since the run was dispatched.
    let refusal = await this.bindingRefusal(pull, r);
    const central = this.central();
    if (!refusal && !central.runners.includes(r.executor as RunnerKind)) refusal = `runner ${r.executor} is no longer allowed in this tenant; allowed: ${central.runners.join(", ")}.`;
    const cfg = this.config(pull);
    if (!refusal) {
      refusal = r.command === "plan" ? this.runRefusal(r.repo, [p]) : cfg ? this.applyRefusal(pull, cfg, [p]) : "the pull request no longer has a valid configuration.";
    }
    // A run starts only on the runner the default branch names now: it may have changed since the run was queued,
    // for example while a commenter's access was read. An apply also starts only under the settings it was approved
    // under: requirements or apply teams added since were not checked for it. The default branch's runner, apply
    // mode and requirements are read again, since the pull request's stored configuration holds them as they were
    // when it was last read.
    if (!refusal) {
      let now: StoredConfig | null = null;
      try {
        // An Actions claim reads the settings of the branch its workflow was checked on, which must still be the
        // default once they are read: the workflow and the settings are then the same branch's.
        const live = await this.defaultBranchPolicy(await this.gh(pull.installation_id), pull, branch);
        if (branch !== null && (await this.defaultBranch(pull)) !== branch) refusal = "the repository's default branch changed while the run was claimed; run the command again.";
        else if (live.runner !== r.executor) refusal = `the default branch now runs commands on ${live.runner === "agent" ? "a self-hosted agent" : "GitHub Actions"}; run the command again.`;
        if (r.command === "apply") now = { ...cfg!, runner: live.runner, apply: live.apply, require: [...new Set([...live.require, ...cfg!.require])], base_require: live.require };
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e;
        refusal = `${e.message}.`;
      }
      if (!refusal && r.command === "apply" && (!r.policy || this.settingsGeneration !== generation || (await this.policyDigest(now!)) !== r.policy)) {
        refusal = "how this pull request applies changed after the apply was approved; comment `tofugraph apply` again.";
      }
      // The pull request, the person who approved the apply and the requirements are checked again as they are now,
      // as for an apply whose dispatch is tried again: the workflow that a request whose answer was lost started
      // claims the run later, after any of them may have changed.
      if (!refusal && r.command === "apply") {
        try {
          refusal = await this.applyGate(pull, r, true, branch);
        } catch (e) {
          refusal = `checking whether it may still apply failed: ${(e as Error).message}.`;
        }
      }
    }
    if (refusal) {
      await this.fail(r, refusal.replace(/\.$/, ""));
      throw new HttpError(403, refusal);
    }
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
    const tokenHash = await sha256Hex(token);
    // The App, its installation and the tenant's settings can change while the state object is asked: they are
    // checked again last, and nothing is awaited between that check and the claim. A plan's new transaction is
    // aborted with the run.
    const late = (await this.bindingRefusal(pull, r)) ?? (this.settingsGeneration !== generation ? "the tenant's settings changed while the run was claimed; run the command again." : null) ??
      // So can a passkey that confirmed the plan be removed.
      (r.command === "apply" && cfg && this.needsConfirmation(cfg) ? this.unconfirmed(pull, [{ project: r.project, tx_id: r.tx_id! }]) : null);
    if (late) {
      await this.fail(r, late.replace(/\.$/, ""));
      throw new HttpError(403, late);
    }
    const now = Date.now();
    Object.assign(r, {
      status: "running",
      token_hash: tokenHash,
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
    if (!r || !r.tx_id) {
      // A run that already reported: its token may only send the report again, which answers with what was recorded.
      const done = this.sql
        .exec<RunRow>("SELECT * FROM runs WHERE reported_token = ? AND finished_at > ?", hash, Date.now() - REPORT_GRACE)
        .toArray()[0];
      return done ? { id: `run:${done.id}`, name: `run ${done.id} (reported)`, tenant: this.tenant(), role: "viewer", states: [], reportOnly: true } : null;
    }
    const p = JSON.parse(r.project_json) as Project;
    return {
      id: `run:${r.id}`,
      name: `run ${r.id} (${r.repo}#${r.number} ${r.project})`,
      tenant: this.tenant(),
      role: r.command === "apply" ? "applier" : "planner",
      states: [p.state],
      workspace: p.workspace,
      tx: r.tx_id,
      // A run that stopped reporting may only finish an apply it started; the state object checks which. So may an
      // apply run whose runner is older than the server takes, claimed before the server was upgraded: it does not keep
      // what the server needs of an apply. An apply run from before runners asked first never says whether it started,
      // so the state object takes it as applying its own transaction once it uses it, also while it still reports.
      ...(r.status === "failed" || (r.command === "apply" && r.protocol !== null && !compatible(r.protocol)) ? { recoveryOnly: true } : {}),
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
      if (r.command === "plan" && rep.ok && !planHasChanges(rep.summary) && r.tx_id) {
        // A plan with no changes leaves nothing to apply: its transaction must reserve nothing, and it is closed.
        const why = await this.closeEmptyPlan(ref, r.tx_id);
        if (why) rep = { ...rep, ok: false, error: `the run reported a plan with no changes, but ${why}` };
      }
      if (r.command === "plan" && rep.ok && planHasChanges(rep.summary) && r.tx_id) {
        // Freeze the plan the run saved and the changes it reserved, so that what is approved is what is applied.
        const res = await this.stateCall(ref, "POST", `transactions/${encodeURIComponent(r.tx_id)}/freeze`, {
          plan_sha256: typeof rep.plan_sha256 === "string" ? rep.plan_sha256 : null,
          intent_sha256: typeof rep.intent_sha256 === "string" ? rep.intent_sha256 : null,
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string; plan_sha256?: string; last_changed_by?: LastChange[] };
        if (res.ok && body.plan_sha256) {
          r.plan_sha256 = body.plan_sha256;
          const over = await this.overwrites(pull, body.last_changed_by ?? []);
          this.sql.exec("UPDATE runs SET over = ? WHERE id = ?", over.length ? JSON.stringify(over) : null, r.id);
        } else rep = { ...rep, ok: false, error: `the saved plan could not be frozen for its apply: ${body.error ?? `status ${res.status}`}` };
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
      const waits = rep.ok ? null : await this.blockersOf(r);
      r.status = rep.ok ? "succeeded" : "failed";
      r.summary = rep.summary ? JSON.stringify(rep.summary) : null;
      const output = rep.output ? await this.sealOutput(tail(String(rep.output), OUTPUT_MAX)) : null;
      r.output = output?.output ?? null;
      r.output_format = output?.format ?? OUTPUT_TEXT;
      r.error = rep.error ? String(rep.error).slice(0, 4000) : null;
      // The log is the job's own page, which the server took from GitHub when it was claimed, not one the run names.
      r.finished_at = Date.now();
      // The token stops working, except to repeat this report: a runner whose answer was lost tries again.
      r.reported_token = r.token_hash;
      r.token_hash = null;
      r.deadline = null;
      if (r.command === "plan" && !rep.ok && r.tx_id) this.pendAbort(pull, r, r.tx_id, "the plan failed");
      this.putRun(r);
      this.setWaits(r, waits);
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

  /**
   * Starts plan runs that waited for an apply to finish: those without a deadline. A plan whose dispatch is to be
   * tried again, or whose last attempt's workflow may still claim it, is left to the alarm. Each run is read again
   * before it is dispatched, since dispatching one awaits GitHub.
   */
  private async pump(pull: PullRow): Promise<void> {
    for (const { id } of this.runs(pull)) {
      const r = this.getRun(id);
      if (r && r.command === "plan" && r.status === "waiting" && r.deadline === null) await this.dispatch(pull, r);
    }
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
      if (r.status !== "dispatched" && r.status !== "running" && !(r.status === "waiting" && r.gh_run_id === null)) continue;
      // A claimed run is ended only by its own workflow run. Before the claim, only a workflow
      // run dispatched on this repository's default branch can be the one started for it: a copy
      // on another branch, or in a fork whose branch has the same name, could carry the same title.
      if (r.gh_run_id !== null) {
        if (r.gh_run_id !== String(w.id)) continue;
      } else {
        const branch = this.pull(r.repo, r.number)?.default_branch ?? repo.default_branch;
        if (w.event !== "workflow_dispatch" || w.head_repository?.full_name !== repo.full_name || w.head_branch !== branch) continue;
        // A run whose workflow was started more than once is not ended by one of them: another may still claim it,
        // and the claim deadline ends it if none does.
        if ((r.dispatch_tries ?? 0) > 1) continue;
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
  private async fail(r: RunRow, why: string, logUrl?: string, ended = false, caller?: PullRow): Promise<void> {
    const applying = r.command === "apply" && r.started_at !== null && r.status === "running";
    // Its runner may have been told that others reserved what the plan changes, and not have reported it.
    const waits = await this.blockersOf(r);
    r.status = "failed";
    r.error = why;
    r.finished_at = Date.now();
    // A job that is known to have ended cannot report late.
    if (!applying || ended) r.token_hash = null;
    r.deadline = null;
    if (logUrl) r.log_url ??= safeLink(logUrl);
    const p = JSON.parse(r.project_json) as Project;
    if (r.command === "apply" && r.tx_id && r.started_at === null) r.error += this.neverStarted(r, p);
    else if (r.command === "apply" && r.tx_id) {
      r.error += `. The apply may have changed resources, so transaction ${r.tx_id} on ${p.state}/${p.workspace} is kept open: check the job, then run ${txCommand("commit", r.tx_id!, `--state ${this.tenant()}/${p.state}/${p.workspace}`)} or ${txCommand("abort", r.tx_id!, `--state ${this.tenant()}/${p.state}/${p.workspace}`)}`;
    }
    // The caller's copy of the pull request, when it has one, so that the comment this posts is the one the caller
    // updates after: a copy read here would post its own.
    const pull = caller ?? this.pull(r.repo, r.number)!;
    // Held first, with the change, so that it is listed whatever happens below.
    if (applying && r.tx_id) this.hold(pull, r, r.tx_id, `apply run ${r.id} stopped reporting: ${why}`);
    if (r.command === "plan" && r.tx_id) this.pendAbort(pull, r, r.tx_id, why);
    this.putRun(r);
    this.setWaits(r, waits);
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
    const abort = txCommand("abort", r.tx_id!, `--state ${this.tenant()}/${p.state}/${p.workspace}`);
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
  /** Sets the alarm for what is due, as after a migration that made runs due (see migrateOrchestration). */
  armDue(): Promise<void> | null {
    return this.armAlarm();
  }

  private armAlarm(): Promise<void> | null {
    const next = this.sql.exec<{ t: number | null }>(
      `SELECT MIN(t) AS t FROM (SELECT MIN(deadline) AS t FROM runs WHERE deadline IS NOT NULL AND status IN ('waiting', 'dispatched', 'running')
         UNION ALL SELECT MIN(e.next_at) AS t FROM events e WHERE NOT EXISTS (SELECT 1 FROM events o WHERE o.key = e.key
           AND (o.received_at < e.received_at OR (o.received_at = e.received_at AND o.rowid < e.rowid)))
         UNION ALL SELECT MIN(check_at) AS t FROM runs WHERE check_at IS NOT NULL
         UNION ALL SELECT MIN(publish_at) AS t FROM pulls WHERE publish_at IS NOT NULL)`,
    ).one().t;
    const now = Date.now();
    const soonest = this.sealPending ? Math.min(next ?? now, now) : next;
    if (soonest === null) return null;
    const at = Math.max(soonest, now + 1000);
    // An earlier alarm that this object set is still to come; it sets the next one when it runs.
    if (this.armed !== null && this.armed > now && this.armed <= at) return null;
    this.armed = at;
    const set = this.ctx.storage.setAlarm(at);
    set.catch((e: unknown) => console.error("setting the alarm", e));
    return set;
  }

  async alarm(): Promise<void> {
    this.armed = null;
    await this.sealTextOutputs();
    await this.serialize(async () => {
      const now = Date.now();
      const due = this.sql
        .exec<RunRow>("SELECT * FROM runs WHERE deadline IS NOT NULL AND deadline <= ? AND status IN ('waiting', 'dispatched', 'running')", now)
        .toArray();
      for (const { id } of due) {
        // Handling a run before it may have changed this one, while it awaited GitHub: it is read again, and left
        // alone unless it is still due.
        const r = this.getRun(id);
        if (!r || r.deadline === null || r.deadline > now || !ACTIVE.includes(r.status)) continue;
        if (r.status === "waiting") {
          try {
            await this.dispatchAgain(r);
          } catch (e) {
            console.error("dispatching run", r.id, e);
          }
          continue;
        }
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
        const wait = this.claimWait();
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
      // The oldest plan goes first.
      const checks = this.sql.exec<{ id: string }>("SELECT id FROM runs WHERE check_at IS NOT NULL AND check_at <= ? ORDER BY created_at, id LIMIT ?", now, CHECK_BATCH).toArray();
      for (const { id } of checks) {
        try {
          await this.checkWait(id);
        } catch (e) {
          console.error("looking at run", id, "that waits", e);
          this.sql.exec("UPDATE runs SET check_at = ? WHERE id = ? AND check_at IS NOT NULL", Date.now() + RETRY_MAX, id);
        }
      }
      await this.drainEvents();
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
   * the comment cannot be. Returns whether what a held transaction holds,
   * or the default branch's settings, could not be found out.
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
    // Settings recorded at an earlier head, as when handling a push was cut short, or before the head they were read at
    // was recorded, do not say what this head changes.
    const stale = !!cfg && cfg.sha !== pull.head_sha;
    // A pull request that changes no project gets only the statuses, unless there is something to tell it.
    const listed = (JSON.parse(pull.projects) as string[]).length > 0;
    const comment = !!((cfg && (listed || stale)) || pull.config_error || pull.note || held.length || pull.comment_id);
    const withStatuses = !!(cfg || pull.config_error || held.length || posted);
    if (!comment && !withStatuses) return unknown;
    const { projects, leftOut } = await this.openViews(pull);
    const gh = await this.gh(pull.installation_id);
    // With apply on merge, a plan that a merge would not apply, because how the pull request applies changed since
    // it was planned, keeps the apply status pending: a required status must not let the merge through. A merge
    // applies only under the default branch's settings as they are then, and only on states the repository may
    // still use (see closeNow), so both are read again here: a change to the default branch's file or to the
    // tenant's repo_states while a plan ran is not in the settings stored with the pull request.
    let replan: string[] = [];
    let unread = false;
    if (cfg?.apply === "on_merge") {
      const planned = projects.filter((v) => v.plan?.status === "succeeded" && planHasChanges(v.plan.summary) && !v.apply);
      let effective: string | null = null;
      // A merge applies a plan only under both the settings recorded with the pull request and the default branch's.
      const recorded = await this.policyDigest(cfg);
      if (planned.length && recorded) {
        try {
          const live = await this.defaultBranchPolicy(gh, pull);
          effective = await this.policyDigest({ ...cfg, runner: live.runner, apply: live.apply, require: [...new Set([...live.require, ...cfg.require])], base_require: live.require });
        } catch (e) {
          // A merge does not apply under an invalid file on the default branch. What could not be read is read again later.
          if (!(e instanceof ConfigError)) {
            console.error("reading the default branch's settings of", pull.repo, pull.number, e);
            unread = true;
          }
        }
      }
      replan = planned
        .filter(
          (v) =>
            !effective ||
            !this.frozenPlan(pull, v.plan!.tx_id) ||
            this.planPolicy(pull, v.plan!.tx_id) !== effective ||
            this.planPolicy(pull, v.plan!.tx_id) !== recorded ||
            this.runRefusal(pull.repo, this.projectsOf(cfg, [v.name])) !== null,
        )
        .map((v) => v.name);
    }
    // With apply on merge, a pull request into another branch than the default one applies nothing when merged.
    const offBase = cfg?.apply === "on_merge" && pull.default_branch && pull.base_ref !== pull.default_branch ? { base: pull.base_ref, default: pull.default_branch } : null;
    // So there is nothing to confirm for it either.
    const confirm = offBase ? null : await this.commentConfirmations(pull, cfg);
    const input: CommentInput = { pull: { repo: pull.repo, number: pull.number }, sha: pull.head_sha, apply: cfg?.apply ?? "before_merge", projects, note: pull.note, configError: pull.config_error, unread: stale, held, leftOut, replan, offBase, confirm };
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
    return unknown || unread;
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

  /**
   * Runs, newest first, without their output, which a list of hundreds of
   * runs could not hold; reading one run has it. With states, only the runs
   * of states matching one of those globs.
   */
  listRuns(q: { repo?: string | null; number?: number; limit: number; states?: readonly string[] | null }): RunRow[] {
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
    if (q.states) {
      // The states that have runs are few; match them against the globs here, and let SQLite pick their runs.
      const states = q.states;
      const names = this.sql
        .exec<{ state: string }>("SELECT state FROM run_states")
        .toArray()
        .map((r) => r.state)
        .filter((n) => states.some((g) => globMatch(g, n)));
      where.push("state IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(names));
    }
    this.listColumns ??= this.sql
      .exec<{ name: string }>("PRAGMA table_info(runs)")
      .toArray()
      .map((c) => c.name)
      .filter((n) => n !== "output")
      .join(", ");
    const sql = `SELECT ${this.listColumns}, NULL AS output FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`;
    return this.sql.exec<RunRow>(sql, ...args, Math.max(0, q.limit)).toArray();
  }
}
