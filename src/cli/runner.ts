// tofugraph runner: runs one pull request run. Inside a GitHub Actions job
// it claims the run with the job's OIDC token; under tofugraph agent it is
// handed a run the agent claimed. Either way it plans or applies the
// project in the run's transaction and reports the result.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { StateRef } from "../lib/names";
import type { Project } from "../lib/orch/config";
import { RUNNER_PROTOCOL } from "../lib/orch/protocol";
import { ApiError, apiStatePath, Client, UsageError } from "./client";
import { ReportLostError, Runner, tfCommand } from "./run";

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
    /** For an apply, the SHA-256 of the approved plan file. */
    plan_sha256?: string | null;
  };
  /** How often to send a heartbeat, in seconds. */
  heartbeat_seconds?: number;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** How long to wait before each new attempt to send a report. */
const REPORT_RETRY_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * Sends a run's report. A lost connection, a server error or a 429 is tried
 * again after each wait in waits; the server accepts a report it already has.
 */
export async function sendReport<T>(send: () => Promise<T>, log: (s: string) => void, waits = REPORT_RETRY_MS): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await send();
    } catch (e) {
      const retry = !(e instanceof ApiError) || e.status >= 500 || e.status === 429;
      if (!retry || i >= waits.length) throw e;
      log(`tofugraph: reporting the result failed (${(e as Error).message.split("\n")[0]}); trying again in ${waits[i]! / 1000} s`);
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

interface PlanJson {
  resource_changes?: { change: { actions: string[]; importing?: unknown } }[];
  output_changes?: Record<string, { actions: string[] }>;
}

/**
 * Counts a plan's changes the way "tofu plan" summarises them. changes is whether the plan changes anything at all,
 * as the binary's exit code said: a plan can change only outputs, or only import.
 */
export function planSummary(showJson: string, instances: number, changes: boolean) {
  const p = JSON.parse(showJson) as PlanJson;
  const s = { add: 0, change: 0, destroy: 0, import: 0, outputs: 0, instances, changes };
  for (const rc of p.resource_changes ?? []) {
    const a = rc.change.actions;
    if (a.includes("create")) s.add++;
    if (a.includes("delete")) s.destroy++;
    if (a.includes("update")) s.change++;
    if (rc.change.importing !== undefined && rc.change.importing !== null) s.import++;
  }
  for (const o of Object.values(p.output_changes ?? {})) if (!(o.actions.length === 1 && o.actions[0] === "no-op")) s.outputs++;
  return s;
}

/** How often to send a heartbeat when the server does not say. */
const HEARTBEAT_MS = 2 * 60_000;
const OUTPUT_KEEP = 256 * 1024;

/**
 * Returns a function that takes a text piece by piece and returns each piece without the escape sequences that color
 * it in a terminal or a job's log. A sequence that a piece ends in the middle of is held back until the next one.
 */
export function withoutColor(): (piece: string) => string {
  let held = "";
  return (piece) => {
    const text = held + piece;
    held = /\x1b(\[[0-?]*[ -/]*)?$/.exec(text)?.[0] ?? "";
    return text.slice(0, text.length - held.length).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  };
}

/** Asks GitHub Actions for an OIDC token with the given audience. */
async function actionsToken(audience: string, env = process.env): Promise<string> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token) throw new UsageError("no GitHub OIDC token is available; the workflow needs \"permissions: id-token: write\"");
  const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}audience=${encodeURIComponent(audience)}`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`requesting a GitHub OIDC token: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { value: string }).value;
}

export const runApiPath = (tenant: string, id: string) => `/api/v1/tenants/${encodeURIComponent(tenant)}/runs/${encodeURIComponent(id)}`;

/** Claims a run with the GitHub Actions job's OIDC token, then runs it in the current directory. */
export async function runRunner(opts: { url: string; run: string; log: (s: string) => void; env?: NodeJS.ProcessEnv }): Promise<void> {
  const env = opts.env ?? process.env;
  const base = opts.url.replace(/\/+$/, "");
  const m = /^([^/]+)\/([^/]+)$/.exec(opts.run);
  if (!m) throw new UsageError("the run must look like TENANT/ID");
  const [, tenant, id] = m as unknown as [string, string, string];

  const oidc = await actionsToken(base, env);
  const logUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
  const res = await fetch(base + runApiPath(tenant, id) + "/claim", {
    method: "POST",
    headers: { authorization: `Bearer ${oidc}`, "content-type": "application/json" },
    body: JSON.stringify({ log_url: logUrl, protocol: RUNNER_PROTOCOL }),
  });
  if (!res.ok) throw new Error(`claiming run ${opts.run}: ${res.status} ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? ""}`);
  await executeRun((await res.json()) as ClaimedRun, { url: base, log: opts.log, env, logUrl, verifyCheckout: true });
}

/** Plans or applies a claimed run in the current directory, which holds the run's commit, and reports the result. */
export async function executeRun(
  claimed: ClaimedRun,
  opts: { url: string; log: (s: string) => void; env?: NodeJS.ProcessEnv; logUrl?: string | null; verifyCheckout?: boolean },
): Promise<void> {
  const env = opts.env ?? process.env;
  const base = opts.url.replace(/\/+$/, "");
  const logUrl = opts.logUrl ?? null;
  const { run } = claimed;
  const runPath = runApiPath(run.tenant, run.id);
  const client = new Client(base, claimed.token);
  const txPath = `${apiStatePath(run.state)}/transactions/${encodeURIComponent(run.tx_id)}`;
  opts.log(`tofugraph: ${run.command} of ${run.project.name} (${run.repo}#${run.number}) at ${run.sha.slice(0, 7)} on ${run.state.state}/${run.state.workspace}`);

  let output = "";
  const plain = withoutColor();
  const tee = (s: string) => {
    output += plain(s);
    if (output.length > OUTPUT_KEEP * 2) output = output.slice(-OUTPUT_KEEP);
  };
  const report = (body: Record<string, unknown>) =>
    sendReport(() => client.json<{ status?: string }>("POST", runPath + "/report", { log_url: logUrl, ...body, output: output.slice(-OUTPUT_KEEP) }), opts.log);
  // Set once the plan or apply has finished; a report that fails after that must not turn the run into a failure.
  let succeeded = false;
  // Set once the server has the result, which it may still turn into a failure, for example when the plan could not
  // be frozen; nothing is reported after that.
  let alreadyReported = false;
  const reported = async (body: Record<string, unknown>) => {
    const res = await report(body);
    alreadyReported = true;
    if (res?.status !== "succeeded") throw new Error(`the server recorded the ${run.command} as ${res?.status ?? "unknown"}; see the pull request for why`);
  };
  const every = claimed.heartbeat_seconds && claimed.heartbeat_seconds > 0 ? Math.max(1000, claimed.heartbeat_seconds * 1000) : HEARTBEAT_MS;
  const beat = setInterval(() => void client.json("POST", runPath + "/heartbeat").catch(() => undefined), every);
  beat.unref();

  const work = mkdtempSync(join(tmpdir(), "tofugraph-run-"));
  const cwd = process.cwd();
  try {
    // An Actions job checks out the commit with git; an agent unpacks a tarball, which has no .git to ask.
    const head = opts.verifyCheckout ? spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }) : null;
    if (head && head.status === 0 && head.stdout.trim() !== run.sha) throw new Error(`the checkout is at ${head.stdout.trim()}, but the run is for ${run.sha}`);
    process.chdir(resolve(cwd, run.project.dir || "."));
    // A GitHub Actions log shows colors; an agent's log may be a file or a journal. What is reported has none.
    const color = env.GITHUB_ACTIONS === "true" && !env.NO_COLOR;
    const r = new Runner({ client, state: run.state }, tfCommand(env), opts.log, true, color);
    const varArgs = run.project.var_files.map((f) => `-var-file=${f}`);
    await r.init(run.tx_id, tee);
    const planPath = join(work, "plan.tfplan");
    if (run.command === "plan") {
      const tx = await r.plan(planPath, varArgs, run.tx_id, tee);
      const instances = tx.intent?.length ?? 0;
      let planSha: string | null = null;
      if (tx.hasChanges) {
        const plan = readFileSync(planPath);
        planSha = sha256(plan);
        await client.request("PUT", `${txPath}/plan`, plan);
      }
      // Nothing to apply: end the transaction now. A plan writes no state, so there is nothing to commit.
      else await client.json("POST", `${txPath}/abort`, { reason: "the plan has no changes" });
      // The changes the plan reserved, as the server stored them, so that the server freezes exactly these.
      const intentSha = tx.hasChanges ? sha256(new TextEncoder().encode(JSON.stringify(tx.intent ?? []))) : null;
      succeeded = true;
      await reported({ ok: true, summary: planSummary(tx.showJson, instances, tx.hasChanges), plan_sha256: planSha, intent_sha256: intentSha });
    } else {
      // Apply only the plan that was approved, which the server froze with its digest.
      if (!run.plan_sha256) throw new Error("this run has no approved plan digest; plan the pull request again; nothing was applied");
      const res = await client.request("GET", `${txPath}/plan`);
      const plan = new Uint8Array(await res.arrayBuffer());
      if (sha256(plan) !== run.plan_sha256) {
        throw new Error(`the downloaded plan (sha256 ${sha256(plan)}) is not the plan that was approved (sha256 ${run.plan_sha256}); nothing was applied`);
      }
      writeFileSync(planPath, plan, { mode: 0o600 });
      await r.apply(planPath, run.tx_id, [], tee);
      succeeded = true;
      await reported({ ok: true });
    }
    opts.log(`tofugraph: ${run.command} of ${run.project.name} succeeded`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (succeeded && !alreadyReported) throw new ReportLostError(`the ${run.command} succeeded, but its result could not be reported: ${msg}`);
    if (!alreadyReported) await report({ ok: false, error: msg }).catch((re: unknown) => opts.log(`tofugraph: reporting the failure: ${(re as Error).message}`));
    if (e instanceof ApiError && e.status === 409 && !msg.includes("conflict")) throw new Error(`the run was cancelled or changed: ${msg}`);
    throw e;
  } finally {
    clearInterval(beat);
    process.chdir(cwd);
    rmSync(work, { recursive: true, force: true });
  }
}
