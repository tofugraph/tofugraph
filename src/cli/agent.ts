// tofugraph agent: a self-hosted executor for pull request runs. It keeps a
// WebSocket open to the server, which sends it the runs of the
// repositories its agent key covers, and polls once a minute in case a
// message was lost. For each run it claims, it downloads the commit with
// the read-only GitHub token that comes with the claim and starts
// "tofugraph runner" on it in a fresh directory, optionally as another user.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { RUNNER_PROTOCOL } from "../lib/orch/protocol";
import { UsageError } from "./client";
import { ERRORED_STATE, KEEP_DIR_EXIT, REPORT_LOST_EXIT, fileState } from "./run";
import { runApiPath, type ClaimedRun } from "./runner";

/** A run the server offers to agents. */
export interface Offer {
  run: string;
  repo: string;
  number: number;
  project: string;
  command: string;
}

/** The user runs are started as, with --run-as. */
export interface RunAs {
  name: string;
  uid: number;
  gid: number;
}

export interface AgentOptions {
  url: string;
  key: string;
  concurrency: number;
  log: (s: string) => void;
  /** Where runs are checked out; a fresh directory under it per run. */
  workDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Start the runner as this user. The agent must run as root. */
  runAs?: RunAs;
  /** The command that starts "tofugraph runner"; the default re-runs this program. */
  runnerCommand?: string[];
  pollMs?: number;
  /** Set false to only poll. */
  websocket?: boolean;
}

const PING_MS = 30_000;
const POLL_MS = 60_000;
/** How long the runner's output may stay open after it exits. */
const OUTPUT_GRACE_MS = 5_000;
/** Variables the runs never see. The runs execute pull request code. */
const PRIVATE_ENV = ["TOFUGRAPH_API_KEY", "TOFUGRAPH_AGENT_KEY", "TOFUGRAPH_AGENT_KEY_FILE"];
/** A WebSocket close code the server uses when the agent key was deleted. */
const KEY_DELETED = 4001;

/** Looks up a user for --run-as. */
export function lookupUser(name: string): RunAs {
  const id = (flag: string) => {
    const r = spawnSync("id", [flag, name], { encoding: "utf8" });
    const n = Number(r.stdout.trim());
    if (r.status !== 0 || r.stdout.trim() === "" || !Number.isInteger(n)) throw new UsageError(`--run-as: no such user ${name}`);
    return n;
  };
  return { name, uid: id("-u"), gid: id("-g") };
}

export class Agent {
  private readonly base: string;
  private readonly queue = new Map<string, Offer>();
  private readonly active = new Map<string, Promise<void>>();
  /** Run directories to keep instead of deleting, because they hold the only copy of an apply's state. */
  private readonly keep = new Set<string>();
  private ws: WebSocket | null = null;
  private timers: NodeJS.Timeout[] = [];
  private stopping = false;
  private retryMs = 1000;
  private announced = false;
  private finish!: (e?: Error) => void;
  /** Settles when the agent has stopped: resolves after stop(), rejects when the server refuses its key. */
  readonly done: Promise<void>;

  constructor(private readonly o: AgentOptions) {
    if (!/^tgk_.+_[A-Za-z0-9_-]{43}$/.test(o.key)) throw new UsageError("the agent needs an agent key (tgk_…); create one with: tofugraph keys create --agent");
    if (!Number.isInteger(o.concurrency) || o.concurrency < 1) throw new UsageError("--concurrency must be at least 1");
    if (o.runAs && process.getuid?.() !== 0) throw new UsageError("--run-as needs the agent to run as root");
    this.base = o.url.replace(/\/+$/, "");
    this.done = new Promise<void>((resolve, reject) => {
      this.finish = (e) => (e ? reject(e) : resolve());
    });
    // Callers that only await stop() must not see an unhandled rejection.
    this.done.catch(() => undefined);
  }

  /** Starts taking runs. Throws when the server refuses the key. */
  async start(): Promise<void> {
    await this.poll(true);
    if (this.o.websocket !== false) this.connect();
    this.timers.push(setInterval(() => void this.poll(false), this.o.pollMs ?? POLL_MS));
  }

  /** Stops taking runs, then waits for the runs in progress to finish. */
  async stop(error?: Error): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      for (const t of this.timers) clearInterval(t);
      this.ws?.close(1000, "agent stopping");
    }
    await Promise.allSettled([...this.active.values()]);
    this.finish(error);
  }

  get running(): number {
    return this.active.size;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.o.key}` };
  }

  /** The key was deleted or is not an agent key: finish the runs in progress and stop. */
  private refused(why: string): void {
    if (this.stopping) return;
    this.o.log(`tofugraph agent: ${why}; stopping`);
    void this.stop(new Error(why));
  }

  private async poll(first: boolean): Promise<void> {
    if (this.stopping) return;
    try {
      const res = await fetch(`${this.base}/api/v1/agent/runs?concurrency=${this.o.concurrency}`, { headers: this.headers() });
      const body = (await res.json().catch(() => ({}))) as { error?: string; tenant?: string; agent?: string; runs?: Offer[] };
      if (res.status === 401) {
        if (first) throw new UsageError(`the server refused the agent key: ${body.error ?? ""}`);
        return this.refused("the server no longer accepts the agent key");
      }
      if (!res.ok) {
        if (first) throw new Error(`polling for runs: ${res.status} ${body.error ?? ""}`);
        this.o.log(`tofugraph agent: polling for runs: ${res.status} ${body.error ?? ""}`);
        return;
      }
      if (!this.announced) {
        this.announced = true;
        this.o.log(`tofugraph agent: ${body.agent} for tenant ${body.tenant}, up to ${this.o.concurrency} runs at a time`);
      }
      this.offer(body.runs ?? []);
    } catch (e) {
      if (first) throw e;
      this.o.log(`tofugraph agent: polling for runs: ${(e as Error).message}`);
    }
  }

  private connect(): void {
    if (this.stopping) return;
    if (typeof WebSocket === "undefined") {
      this.o.log("tofugraph agent: WebSocket is not available in this Node.js; polling only");
      return;
    }
    // Node's WebSocket takes headers in its second argument.
    const ws = new WebSocket(`${this.base.replace(/^http/, "ws")}/api/v1/agent/connect?concurrency=${this.o.concurrency}`, { headers: this.headers() } as unknown as string[]);
    this.ws = ws;
    let ping: NodeJS.Timeout | undefined;
    ws.onopen = () => {
      this.retryMs = 1000;
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), PING_MS);
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== "string" || ev.data === "pong") return;
      try {
        const m = JSON.parse(ev.data) as { type?: string; runs?: Offer[] };
        if (m.type === "runs" && Array.isArray(m.runs)) this.offer(m.runs);
      } catch {
        // Not a message for this version of the agent.
      }
    };
    ws.onclose = (ev: CloseEvent) => {
      clearInterval(ping);
      if (this.ws === ws) this.ws = null;
      if (this.stopping) return;
      if (ev.code === KEY_DELETED) return this.refused(ev.reason || "the agent key was deleted");
      // Reconnect with backoff; the poll covers the gap.
      setTimeout(() => this.connect(), this.retryMs).unref();
      this.retryMs = Math.min(this.retryMs * 2, 60_000);
    };
    ws.onerror = () => undefined;
  }

  private offer(runs: Offer[]): void {
    for (const r of runs) if (!this.active.has(r.run)) this.queue.set(r.run, r);
    this.pump();
  }

  private pump(): void {
    while (!this.stopping && this.active.size < this.o.concurrency && this.queue.size) {
      const [ref, offer] = this.queue.entries().next().value as [string, Offer];
      this.queue.delete(ref);
      const p = this.take(offer)
        .catch((e: unknown) => this.o.log(`tofugraph agent: ${ref}: ${(e as Error).message}`))
        .finally(() => {
          this.active.delete(ref);
          this.pump();
        });
      this.active.set(ref, p);
    }
  }

  /** Claims a run, checks out its commit and runs it. A run another agent took is skipped. */
  private async take(offer: Offer): Promise<void> {
    // What can fail before the run starts is done before the claim, so a
    // broken agent does not take runs it cannot run.
    const root = this.o.workDir ?? tmpdir();
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "tofugraph-run-"));
    try {
      const [tenant, id] = offer.run.split("/") as [string, string];
      const res = await fetch(`${this.base}${runApiPath(tenant, id)}/claim`, {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ protocol: RUNNER_PROTOCOL }),
      });
      if (res.status === 409 || res.status === 404) return; // Taken, cancelled or gone.
      if (res.status === 401) return this.refused("the server no longer accepts the agent key");
      if (res.status === 426) return this.refused("the server needs a newer tofugraph agent; upgrade it");
      if (!res.ok) throw new Error(`claiming: ${res.status} ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? ""}`);
      const claimed = (await res.json()) as ClaimedRun;
      const label = `${offer.repo}#${offer.number} ${offer.project} ${offer.command}`;
      this.o.log(`tofugraph agent: ${label}: claimed run ${offer.run}`);
      // From here on every failure is reported, so the run fails at once instead of timing out.
      let failure: string | null | false;
      try {
        failure = await this.runClaimed(claimed, dir, label);
      } catch (e) {
        failure = (e as Error).message;
      }
      if (failure === false) {
        // A failure report now would turn a finished run into a failed one; the server times the run out instead.
        this.o.log(`tofugraph agent: ${label}: finished, but the runner could not report the result, so the server will time the run out`);
      } else if (failure) {
        this.o.log(`tofugraph agent: ${label}: ${failure}`);
        await this.reportFailure(claimed, failure);
      } else {
        this.o.log(`tofugraph agent: ${label}: done`);
      }
    } finally {
      if (this.keep.delete(dir)) {
        this.o.log(`tofugraph agent: kept ${dir}, because its checkout holds the only copy of the state an apply wrote (${ERRORED_STATE}); delete it once the state is safe`);
      } else await this.cleanUp(dir);
    }
  }

  /**
   * Deletes a run's directory. With --run-as, what the run's user owns is
   * deleted as that user, so root never walks a tree that user can change.
   */
  private async cleanUp(dir: string): Promise<void> {
    if (this.o.runAs) {
      // The user empties its two directories; root then removes only empty directories and its own tarball.
      // A claim another agent won leaves neither directory.
      const r = !existsSync(join(dir, "src")) && !existsSync(join(dir, "home")) ? 0 : await asUser(this.o.runAs, "sh", ["-c", "chmod -R u+rwX -- src home 2>/dev/null; find src home -mindepth 1 -depth -delete"], dir);
      if (r !== 0) this.o.log(`tofugraph agent: emptying ${dir} as ${this.o.runAs.name}: find exited with ${r}`);
      rmSync(join(dir, "src.tar.gz"), { force: true });
      try {
        for (const d of ["src", "home"]) if (existsSync(join(dir, d))) rmdirSync(join(dir, d));
        rmdirSync(dir);
      } catch (e) {
        this.o.log(`tofugraph agent: could not remove ${dir}: ${(e as Error).message}`);
      }
      return;
    }
    rmSync(dir, { recursive: true, force: true });
  }

  /** Runs a claimed run. Returns null on success, why it failed, or false if it finished but could not report that. */
  private async runClaimed(claimed: ClaimedRun, dir: string, label: string): Promise<string | null | false> {
    const src = join(dir, "src");
    const home = join(dir, "home");
    let tarball: string;
    try {
      tarball = await download(claimed, dir);
    } catch (e) {
      return `downloading ${claimed.run.repo} at ${claimed.run.sha}: ${(e as Error).message}`;
    }
    mkdirSync(src);
    mkdirSync(home);
    if (this.o.runAs) {
      // The run's user may pass through the run directory, and owns only its checkout and home.
      // The commit is unpacked as that user, so root never works inside a tree that user controls.
      chmodSync(dir, 0o711);
      for (const d of [src, home]) chownSync(d, this.o.runAs.uid, this.o.runAs.gid);
    }
    try {
      await unpack(tarball, src, this.o.runAs);
    } catch (e) {
      return `unpacking ${claimed.run.repo} at ${claimed.run.sha}: ${(e as Error).message}`;
    } finally {
      rmSync(tarball, { force: true });
    }
    const { checkout: _checkout, ...forRunner } = claimed;
    const result = await this.spawnRunner(JSON.stringify(forRunner), src, home, label);
    // A failed apply's checkout is kept when the runner says it holds the only copy of a state, and also when the
    // runner ended without saying, for example because it was killed, while an errored.tfstate may be there.
    const errored = claimed.run.command === "apply" && result !== 0 ? fileState(join(src, claimed.run.project.dir || ".", ERRORED_STATE)) : "absent";
    if (result === KEEP_DIR_EXIT || errored !== "absent") this.keep.add(dir);
    if (result === REPORT_LOST_EXIT) return false;
    // A runner that reported a failure exits non-zero too; the server ignores a second report.
    return result === 0 ? null : typeof result === "string" ? result : `the runner exited with code ${result}`;
  }

  /** Starts the runner on a claim. Resolves to its exit code, or to why it did not finish. */
  private spawnRunner(claim: string, cwd: string, home: string, label: string): Promise<number | string> {
    const env: NodeJS.ProcessEnv = { ...(this.o.env ?? process.env), TOFUGRAPH_URL: this.base };
    for (const k of PRIVATE_ENV) delete env[k];
    if (this.o.runAs) Object.assign(env, { HOME: home, USER: this.o.runAs.name, LOGNAME: this.o.runAs.name });
    const [cmd, ...args] = this.o.runnerCommand ?? [process.execPath, process.argv[1]!];
    return new Promise((done) => {
      // Its own process group: a Ctrl-C or a service stop meant for the agent does not reach the run.
      const child = spawn(cmd!, [...args, "runner", "--claimed", "-"], {
        cwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...(this.o.runAs ? { uid: this.o.runAs.uid, gid: this.o.runAs.gid } : {}),
      });
      // The claim, with its run token, goes over stdin, never to a file or the command line.
      child.stdin.on("error", () => undefined);
      child.stdin.end(claim);
      const lines = (chunk: Buffer, rest: { s: string }) => {
        rest.s += chunk.toString("utf8");
        const all = rest.s.split("\n");
        rest.s = all.pop()!;
        for (const l of all) this.o.log(`[${label}] ${l}`);
      };
      const out = { s: "" };
      const errs = { s: "" };
      child.stdout.on("data", (c: Buffer) => lines(c, out));
      child.stderr.on("data", (c: Buffer) => lines(c, errs));
      let failed: string | null = null;
      child.on("error", (e) => (failed = `the runner could not start: ${e.message}`));
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        for (const r of [out, errs]) if (r.s) this.o.log(`[${label}] ${r.s}`);
        done(failed ?? (signal ? `the runner was killed by ${signal}` : (code ?? -1)));
      };
      child.on("exit", (code, signal) => {
        // Whatever the run left running in its process group ends with it.
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // The group is already empty.
          }
        }
        // A process that left the group may still hold the output pipes open; do not wait for it.
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(code, signal);
        }, OUTPUT_GRACE_MS).unref();
      });
      child.on("close", finish);
    });
  }

  private async reportFailure(c: ClaimedRun, error: string): Promise<void> {
    await fetch(`${this.base}${runApiPath(c.run.tenant, c.run.id)}/report`, {
      method: "POST",
      headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ok: false, error: `tofugraph agent: ${error}` }),
    }).catch(() => undefined);
  }
}

/** Downloads the run's commit as a tarball, streaming it to disk. Returns its path. */
async function download(c: ClaimedRun, dir: string): Promise<string> {
  if (!c.checkout) throw new Error("the server sent no checkout for this run");
  const res = await fetch(c.checkout.tarball_url, { headers: { authorization: `token ${c.checkout.token}`, accept: "application/vnd.github+json" } });
  if (!res.ok || !res.body) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  const tarball = join(dir, "src.tar.gz");
  await pipeline(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), createWriteStream(tarball, { mode: 0o600 }));
  return tarball;
}

/** Unpacks a commit's tarball into src, as the run's user when there is one. */
async function unpack(tarball: string, src: string, runAs?: RunAs): Promise<void> {
  // GitHub's tarballs hold one top-level directory, OWNER-REPO-SHA. tar reads
  // the tarball from stdin, because the run's user cannot open it.
  const tar = spawn("tar", ["-xzf", "-", "-C", src, "--strip-components=1", "--no-same-owner", "--no-same-permissions"], {
    stdio: ["pipe", "ignore", "pipe"],
    ...(runAs ? { uid: runAs.uid, gid: runAs.gid } : {}),
  });
  let stderr = "";
  tar.stderr.on("data", (d: Buffer) => (stderr += d));
  const exited = new Promise<number | null>((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", resolve);
  });
  // Both are awaited together: tar may fail to start while the tarball is still being piped.
  const [code] = await Promise.all([exited, pipeline(createReadStream(tarball), tar.stdin).catch(() => undefined)]);
  if (code !== 0) throw new Error(stderr.trim() || `tar exited with ${code}`);
}

/** Runs a command as a user and resolves to its exit code. */
function asUser(user: RunAs, cmd: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, uid: user.uid, gid: user.gid, stdio: "ignore" });
    p.on("error", () => resolve(-1));
    p.on("close", (code) => resolve(code ?? -1));
  });
}
