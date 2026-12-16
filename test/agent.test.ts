// The self-hosted agent's failure paths, end to end: waiting for a free
// slot, runs no agent can take, failures after a claim, shutdown while a
// run is in progress, polling without a WebSocket, and running as another
// user. The server here gives up on unclaimed runs after 2 seconds.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, lookupUser, type AgentOptions } from "../src/cli/agent";
import { baseEnv, BIN, CLI, Harness, TOFUGRAPH_YML, until } from "./harness";

const h = new Harness();
const gh = h.gh;
const AGENT_YML = TOFUGRAPH_YML + "runner: agent\n";
/** Plans take a few seconds, so that runs overlap. */
let slowTf = "";
let pr = 0;

beforeAll(async () => {
  await h.start({ TOFUGRAPH_CLAIM_TIMEOUT_SECONDS: "2" });
  await h.installApp();
  await h.applyBase("a1", "b1");
  gh.configs.set("main", AGENT_YML);
  gh.permissions.set("alice", "write");
  gh.permissions.set("carol", "write");
  slowTf = join(mkdtempSync(join(tmpdir(), "tofugraph-slow-")), "tf");
  writeFileSync(slowTf, `#!/bin/sh\ncase "$1" in plan) sleep 3;; esac\nexec "${BIN}" "$@"\n`);
  chmodSync(slowTf, 0o755);
});

afterAll(() => h.stop());

async function agentKey(name: string): Promise<{ id: string; secret: string }> {
  const r = await h.api<{ key: { id: string }; secret: string }>("POST", "/api/v1/tenants/acme/keys", h.adminKey, { name, role: "agent", repos: ["acme/infra"] });
  expect(r.status).toBe(201);
  return { id: r.body.key.id, secret: r.body.secret };
}

function agent(key: string, logs: string[], o: Partial<AgentOptions> = {}): Agent {
  return new Agent({ url: h.url, key, concurrency: 1, log: (l) => logs.push(l), runnerCommand: [process.execPath, CLI], env: { ...baseEnv(), TF_CMD: BIN! }, ...o });
}

/** Opens a pull request. Without values it changes nothing, so its plan holds no reservations. */
async function open(a = "a1", b = "b1"): Promise<number> {
  const n = ++pr;
  h.commit(`agent${n}`, a, b, AGENT_YML);
  gh.pulls.set(n, { number: n, sha: `agent${n}`, ref: `agent-${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "carol", state: "APPROVED" }] });
  expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n))).status).toBe(202);
  return n;
}

const run = async (n: number, command = "plan") => (await h.runsOf(n)).filter((r) => r.command === command)[0];

describe.skipIf(!BIN)("self-hosted agents", () => {
  let first = 0;

  it("keeps runs queued while a busy agent can take them, and stops when its key is deleted", async () => {
    const key = await agentKey("busy");
    const logs: string[] = [];
    // The runner stays a moment after it reports, as when a large checkout is being deleted:
    // the agent's slot looks free then, but it is not.
    const lingering = ["sh", "-c", `"${process.execPath}" "${CLI}" "$@"; s=$?; sleep 2.5; exit $s`, "sh"];
    const a = agent(key.secret, logs, { env: { ...baseEnv(), TF_CMD: slowTf }, runnerCommand: lingering });
    await a.start();
    // Each plan takes over 3 seconds and the agent takes one run at a time, so the
    // second run waits longer than the 2-second claim timeout.
    first = await open("a2", "b1");
    const second = await open();
    const [p1] = await h.finished(first, "plan");
    const [p2] = await h.finished(second, "plan");
    expect(p1!.status, JSON.stringify({ p1, logs })).toBe("succeeded");
    expect(p2!.status, JSON.stringify({ p2, logs })).toBe("succeeded");

    // Deleting the key closes the agent's connection, and the agent stops.
    expect((await h.api("DELETE", `/api/v1/tenants/acme/keys/${key.id}`, h.adminKey)).status).toBe(204);
    await expect(a.done).rejects.toThrow(/deleted/);
  });

  it("fails runs no agent can take, and keeps the plan of an apply that never started", async () => {
    const n = await open();
    const [p] = await h.finished(n, "plan");
    expect(p).toMatchObject({ status: "failed", error: expect.stringContaining("no agent claimed the run within 2 seconds") });

    await gh.webhook(h.url, "issue_comment", gh.commentEvent(first, "alice", "tofugraph apply"));
    const [apply] = await h.finished(first, "apply");
    expect(apply!.status).toBe("failed");
    expect(apply!.error).toMatch(/The apply never started, so the plan in transaction \S+ is kept: comment tofugraph apply to try again, or drop it with tofugraph tx abort \S+ --state acme\/app\/default/);
    expect(apply!.error).not.toContain("may have changed resources");
  });

  it("reports every failure after a claim", async () => {
    const key = await agentKey("broken");
    const logs: string[] = [];

    // A work directory it cannot use: the agent does not claim at all. It is
    // connected with a free slot, so the run does not wait for it.
    const notADir = join(mkdtempSync(join(tmpdir(), "tofugraph-")), "file");
    writeFileSync(notADir, "");
    const a1 = agent(key.secret, logs, { workDir: notADir, pollMs: 300 });
    await a1.start();
    const n0 = await open();
    const [p0] = await h.finished(n0, "plan", 1, 10_000);
    expect(p0!.error).toBe("an agent that covers acme/infra had a free slot but did not claim the run within 2 seconds; check the agent's log");
    expect(logs.some((l) => l.includes("ENOTDIR") || l.includes("EEXIST"))).toBe(true);
    await a1.stop();

    // A runner that exits without reporting.
    const a2 = agent(key.secret, logs, { runnerCommand: ["sh", "-c", "exit 3", "sh"] });
    await a2.start();
    const n1 = await open();
    const [p1] = await h.finished(n1, "plan", 1, 10_000);
    expect(p1).toMatchObject({ status: "failed", error: "tofugraph agent: the runner exited with code 3" });
    await a2.stop();

    // A runner that finished but could not report its result: the agent reports nothing either, since a failure
    // would turn a finished run into a failed one, and leaves the run to time out.
    const a4 = agent(key.secret, logs, { runnerCommand: ["sh", "-c", "exit 4", "sh"] });
    await a4.start();
    const n4 = await open();
    const lost = () => logs.some((l) => l.includes("finished, but the runner could not report the result"));
    for (let i = 0; i < 100 && !lost(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(lost()).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect((await h.runsOf(n4)).find((r) => r.command === "plan")?.status).toBe("running");
    await a4.stop();

    // A runner that cannot start.
    const a3 = agent(key.secret, logs, { runnerCommand: ["/nonexistent/tofugraph"] });
    await a3.start();
    const n2 = await open();
    const [p2] = await h.finished(n2, "plan", 1, 10_000);
    expect(p2!.error).toContain("the runner could not start");

    // A commit it cannot download.
    const n3 = ++pr;
    gh.configs.set(`agent${n3}`, AGENT_YML);
    gh.pulls.set(n3, { number: n3, sha: `agent${n3}`, ref: `agent-${n3}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n3));
    const [p3] = await h.finished(n3, "plan", 1, 10_000);
    expect(p3!.error).toContain(`downloading acme/infra at agent${n3}: 404`);
    await a3.stop();
    await h.api("DELETE", `/api/v1/tenants/acme/keys/${key.id}`, h.adminKey);
  });

  it("keeps the checkout of a failed apply that left an errored.tfstate", async () => {
    const key = await agentKey("errored");
    const logs: string[] = [];
    const workDir = mkdtempSync(join(tmpdir(), "tofugraph-agent-"));
    // Plans run for real. The apply fails as if the runner were killed after tofu wrote errored.tfstate, without
    // saying that the checkout holds it.
    const runner = [
      "sh",
      "-c",
      `c=$(cat); case "$c" in *'"command":"apply"'*) echo '{"version":4}' > infra/app/errored.tfstate; exit 1;; esac; printf %s "$c" | "${process.execPath}" "${CLI}" "$@"`,
      "sh",
    ];
    const a = agent(key.secret, logs, { workDir, runnerCommand: runner });
    await a.start();
    try {
      // A change, so that there is something to apply, to b, which no other pull request here reserves.
      const n = await open("a1", "b7");
      const [p] = await h.finished(n, "plan");
      expect(p!.status, JSON.stringify({ p, logs })).toBe("succeeded");
      await gh.webhook(h.url, "issue_comment", gh.commentEvent(n, "alice", "tofugraph apply"));
      const [apply] = await h.finished(n, "apply");
      expect(apply!.status).toBe("failed");
      const kept = () => logs.find((l) => l.includes("because its checkout holds the only copy of the state an apply wrote"));
      await until("the agent keeps the checkout", async () => kept());
      const dirs = readdirSync(workDir);
      expect(dirs).toHaveLength(1);
      expect(readdirSync(join(workDir, dirs[0]!), { recursive: true }).map(String)).toContain(join("src", "infra", "app", "errored.tfstate"));
    } finally {
      await a.stop();
      await h.api("DELETE", `/api/v1/tenants/acme/keys/${key.id}`, h.adminKey);
    }
  });

  it("reports a run it cannot unpack and keeps going", async () => {
    const key = await agentKey("no-tar");
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-agent-"));
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, key.secret + "\n", { mode: 0o600 });
    // No tar on its PATH: unpacking fails to start a process.
    const child = spawn(process.execPath, [CLI, "agent", "--key-file", keyFile, "--concurrency", "1"], {
      env: { ...baseEnv(), PATH: "/nonexistent", TOFUGRAPH_URL: h.url },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stderr.on("data", (d: Buffer) => (out += d));
    child.stdout.on("data", (d: Buffer) => (out += d));
    const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    try {
      await until("agent connected", async () =>
        (await h.api<{ agents: { id: string; connections: number }[] }>("GET", "/api/v1/tenants/acme/agents", h.adminKey)).body.agents.some((x) => x.id === key.id && x.connections > 0),
      );
      const n = await open();
      const [p] = await h.finished(n, "plan", 1, 10_000);
      expect(p!.error, out).toMatch(/^tofugraph agent: unpacking acme\/infra at agent\d+: spawn tar ENOENT/);
      expect(child.exitCode, out).toBe(null);
      child.kill("SIGTERM");
      expect(await exited, out).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await h.api("DELETE", `/api/v1/tenants/acme/keys/${key.id}`, h.adminKey);
  });

  it("finishes the runs in progress when it is stopped", async () => {
    const key = await agentKey("service");
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-agent-"));
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, key.secret + "\n", { mode: 0o600 });
    // The agent leads its own process group, like a shell job or a service.
    const child = spawn(process.execPath, [CLI, "agent", "--key-file", keyFile, "--concurrency", "1"], {
      env: { ...baseEnv(), TOFUGRAPH_URL: h.url, TF_CMD: slowTf },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stderr.on("data", (d: Buffer) => (out += d));
    const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    try {
      await until("agent connected", async () =>
        (await h.api<{ agents: { id: string; connections: number }[] }>("GET", "/api/v1/tenants/acme/agents", h.adminKey)).body.agents.some((x) => x.id === key.id && x.connections > 0),
      );
      const n = await open();
      await until("run started", async () => (await run(n))?.status === "running");
      // Ctrl-C reaches every process in the group. The run has its own group, so it carries on.
      process.kill(-child.pid!, "SIGINT");
      expect(await exited, out).toBe(0);
      expect((await run(n))!.status, out).toBe("succeeded");
      expect(out).toContain("waiting for 1 run(s) in progress");
    } finally {
      if (child.exitCode === null) process.kill(-child.pid!, "SIGKILL");
    }
    await h.api("DELETE", `/api/v1/tenants/acme/keys/${key.id}`, h.adminKey);
  });

  it("polls without a WebSocket, from a work directory inside a git repository", async () => {
    const key = await agentKey("poller");
    const repo = mkdtempSync(join(tmpdir(), "tofugraph-repo-"));
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    const logs: string[] = [];
    const a = agent(key.secret, logs, { websocket: false, pollMs: 300, workDir: join(repo, "runs") });
    await a.start();
    try {
      const n = await open();
      const [p] = await h.finished(n, "plan", 1, 30_000);
      expect(p!.status, JSON.stringify({ p, logs })).toBe("succeeded");
    } finally {
      await a.stop();
    }
    await h.api("DELETE", `/api/v1/tenants/acme/keys/${key.id}`, h.adminKey);
  });

  it.skipIf(process.getuid?.() !== 0)("runs as another user with --run-as, and leaves nothing behind", async () => {
    const key = await agentKey("sandboxed");
    // Plan code that leaves a process running in the background.
    const bin = mkdtempSync(join(tmpdir(), "tofugraph-bin-"));
    chmodSync(bin, 0o755);
    const tf = join(bin, "tf");
    writeFileSync(tf, `#!/bin/sh\ncase "$1" in plan) sleep 3107 >/dev/null 2>&1 & ;; esac\nexec "${BIN}" "$@"\n`);
    chmodSync(tf, 0o755);
    const work = mkdtempSync(join(tmpdir(), "tofugraph-work-"));
    chmodSync(work, 0o755);
    const logs: string[] = [];
    const a = agent(key.secret, logs, { runAs: lookupUser("nobody"), workDir: work, env: { ...baseEnv(), TF_CMD: tf } });
    await a.start();
    try {
      const n = await open();
      const [p] = await h.finished(n, "plan", 1, 30_000);
      expect(p!.status, JSON.stringify({ p, logs })).toBe("succeeded");
      // The run's process group is killed and its directory deleted once it ends.
      await until("run cleaned up", async () => a.running === 0);
      expect(spawnSync("pgrep", ["-u", "nobody", "-f", "sleep 3107"]).status, "a leftover process").toBe(1);
      expect(readdirSync(work), logs.join("\n")).toEqual([]);
    } finally {
      await a.stop();
      spawnSync("pkill", ["-u", "nobody", "-f", "sleep 3107"]);
    }
  });
});
