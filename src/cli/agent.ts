// tofugraph agent: a self-hosted executor for pull request runs. It keeps a
// WebSocket open to the server, which sends it the runs of the
// repositories its agent key covers, and polls once a minute in case a
// message was lost. For each run it claims, it downloads the commit with
// the read-only GitHub token that comes with the claim and starts
// "tofugraph runner" on it in a fresh directory.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "./client";
import { runApiPath, type ClaimedRun } from "./runner";

/** A run the server offers to agents. */
export interface Offer {
  run: string;
  repo: string;
  number: number;
  project: string;
  command: string;
}

export interface AgentOptions {
  url: string;
  key: string;
  concurrency: number;
  log: (s: string) => void;
  /** Where runs are checked out; a fresh directory under it per run. */
  workDir?: string;
  env?: NodeJS.ProcessEnv;
  /** The command that starts "tofugraph runner"; the default re-runs this program. */
  runnerCommand?: string[];
  pollMs?: number;
}

const PING_MS = 30_000;
const POLL_MS = 60_000;
/** Variables the agent's runs never see. The runs execute pull request code. */
const PRIVATE_ENV = ["TOFUGRAPH_API_KEY", "TOFUGRAPH_AGENT_KEY"];

export class Agent {
  private readonly base: string;
  private readonly queue = new Map<string, Offer>();
  private readonly active = new Map<string, Promise<void>>();
  private ws: WebSocket | null = null;
  private timers: NodeJS.Timeout[] = [];
  private stopping = false;
  private retryMs = 1000;
  private announced = false;

  constructor(private readonly o: AgentOptions) {
    if (!/^tgk_.+_[A-Za-z0-9_-]{43}$/.test(o.key)) throw new UsageError("the agent needs an agent key (tgk_…); create one with: tofugraph keys create --agent");
    if (!Number.isInteger(o.concurrency) || o.concurrency < 1) throw new UsageError("--concurrency must be at least 1");
    this.base = o.url.replace(/\/+$/, "");
  }

  /** Runs until stop() is called. */
  async start(): Promise<void> {
    await this.poll(true);
    this.connect();
    this.timers.push(setInterval(() => void this.poll(false), this.o.pollMs ?? POLL_MS));
  }

  /** Stops taking runs, then waits for the runs in progress to finish. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.ws?.close(1000, "agent stopping");
    await Promise.allSettled([...this.active.values()]);
  }

  get running(): number {
    return this.active.size;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.o.key}` };
  }

  private async poll(first: boolean): Promise<void> {
    if (this.stopping) return;
    try {
      const res = await fetch(`${this.base}/api/v1/agent/runs`, { headers: this.headers() });
      const body = (await res.json().catch(() => ({}))) as { error?: string; tenant?: string; agent?: string; runs?: Offer[] };
      if (!res.ok) {
        if (first) throw new UsageError(`the server refused the agent key: ${res.status} ${body.error ?? ""}`);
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
    const ws = new WebSocket(`${this.base.replace(/^http/, "ws")}/api/v1/agent/connect`, { headers: this.headers() } as unknown as string[]);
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
      if (ev.code === 4001) this.o.log(`tofugraph agent: ${ev.reason}`);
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
    const [tenant, id] = offer.run.split("/") as [string, string];
    const res = await fetch(`${this.base}${runApiPath(tenant, id)}/claim`, { method: "POST", headers: { ...this.headers(), "content-type": "application/json" }, body: "{}" });
    if (res.status === 409 || res.status === 404) return; // Taken, cancelled or gone.
    if (!res.ok) throw new Error(`claiming: ${res.status} ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? ""}`);
    const claimed = (await res.json()) as ClaimedRun;
    const label = `${offer.repo}#${offer.number} ${offer.project} ${offer.command}`;
    this.o.log(`tofugraph agent: ${label}: claimed run ${offer.run}`);

    const root = this.o.workDir ?? tmpdir();
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "tofugraph-run-"));
    try {
      const src = join(dir, "src");
      try {
        await download(claimed, dir, src);
      } catch (e) {
        await this.reportFailure(claimed, `downloading ${claimed.run.repo} at ${claimed.run.sha}: ${(e as Error).message}`);
        throw e;
      }
      // The runner reads the claim from a file only it can read, then deletes it.
      const { checkout: _checkout, ...forRunner } = claimed;
      const claimFile = join(dir, "claim.json");
      writeFileSync(claimFile, JSON.stringify(forRunner), { mode: 0o600 });
      const code = await this.spawnRunner(claimFile, src, label);
      this.o.log(`tofugraph agent: ${label}: ${code === 0 ? "done" : `failed (exit ${code})`}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private spawnRunner(claimFile: string, cwd: string, label: string): Promise<number> {
    const env: NodeJS.ProcessEnv = { ...(this.o.env ?? process.env), TOFUGRAPH_URL: this.base };
    for (const k of PRIVATE_ENV) delete env[k];
    const [cmd, ...args] = this.o.runnerCommand ?? [process.execPath, process.argv[1]!];
    return new Promise((done) => {
      const child = spawn(cmd!, [...args, "runner", "--claimed", claimFile], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      const prefix = (chunk: Buffer, rest: { s: string }) => {
        rest.s += chunk.toString("utf8");
        const lines = rest.s.split("\n");
        rest.s = lines.pop()!;
        for (const l of lines) this.o.log(`[${label}] ${l}`);
      };
      const out = { s: "" };
      const errs = { s: "" };
      child.stdout.on("data", (c: Buffer) => prefix(c, out));
      child.stderr.on("data", (c: Buffer) => prefix(c, errs));
      child.on("error", (e) => {
        this.o.log(`[${label}] ${e.message}`);
        done(-1);
      });
      child.on("close", (code) => {
        for (const r of [out, errs]) if (r.s) this.o.log(`[${label}] ${r.s}`);
        done(code ?? -1);
      });
    });
  }

  private async reportFailure(c: ClaimedRun, error: string): Promise<void> {
    await fetch(`${this.base}${runApiPath(c.run.tenant, c.run.id)}/report`, {
      method: "POST",
      headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ok: false, error }),
    }).catch(() => undefined);
  }
}

/** Downloads the run's commit as a tarball and unpacks it into src. */
async function download(c: ClaimedRun, dir: string, src: string): Promise<void> {
  if (!c.checkout) throw new Error("the server sent no checkout for this run");
  const res = await fetch(c.checkout.tarball_url, { headers: { authorization: `token ${c.checkout.token}`, accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  const tarball = join(dir, "src.tar.gz");
  writeFileSync(tarball, new Uint8Array(await res.arrayBuffer()), { mode: 0o600 });
  mkdirSync(src);
  // GitHub's tarballs hold one top-level directory, OWNER-REPO-SHA.
  const r = spawnSync("tar", ["-xzf", tarball, "-C", src, "--strip-components=1"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`unpacking: ${r.error?.message ?? r.stderr}`);
  rmSync(tarball);
}
