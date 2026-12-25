// A harness for the pull request tests: the built Worker on a local
// workerd, a fake GitHub with the App installed for tenant acme, and
// helpers to make commits, play GitHub Actions jobs and wait for runs.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { FakeGitHub, type Dispatch } from "./fakegithub";
import { ROOT_KEY, startServer } from "./server";

export const CLI = resolve("dist/cli.js");

function which(name: string): string | null {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
export const BIN = process.env.TERRAFORM_BIN || which("terraform") || process.env.TOFU_BIN || which("tofu");

export const config = (a: string, b: string) => `
terraform {
  backend "http" {}
}
resource "terraform_data" "a" { input = "${a}" }
resource "terraform_data" "b" { input = "${b}" }
resource "terraform_data" "c" { input = terraform_data.a.output }
`;

export const TOFUGRAPH_YML = `
version: 1
require: [approved]
projects:
  - name: app
    dir: infra/app
    state: app
`;

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** A minimal environment for the commands the tests start. */
export const baseEnv = () => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1" });

export function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd, env: { ...baseEnv(), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
  });
}

export function ok(r: Result): Result {
  if (r.code !== 0) throw new Error(`exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  return r;
}

export async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export interface Run {
  id: string;
  number: number;
  command: string;
  project: string;
  executor: string;
  agent: string | null;
  status: string;
  error: string | null;
  output?: string | null;
  sha: string;
  tx_id: string | null;
}

export class Harness {
  mf!: Miniflare;
  url = "";
  adminKey = "";
  readonly gh = new FakeGitHub();
  /** Checkouts by commit. */
  readonly checkouts = new Map<string, string>();
  readonly runnerResults: Result[] = [];
  /** More environment for the GitHub Actions jobs' runner. */
  readonly runnerEnv: Record<string, string> = {};

  private vars: Record<string, string> = {};
  private persist: string | undefined;

  /** Starts the built Worker and the fake GitHub, and installs the App for tenant acme. persist keeps storage in that directory. */
  async start(vars: Record<string, string> = {}, persist?: string): Promise<void> {
    await this.gh.start();
    this.gh.onDispatch = (d) => void this.actionsJob(d);
    const gh = this.gh.url;
    this.vars = { TOFUGRAPH_GITHUB_URL: gh, TOFUGRAPH_GITHUB_API_URL: gh, TOFUGRAPH_GITHUB_OIDC_ISSUER: gh, ...vars };
    this.persist = persist;
    ({ mf: this.mf, url: this.url } = await startServer(this.vars, 0, persist));
    expect((await this.api("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
    this.adminKey = (await this.api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: "admin", role: "admin" })).body.secret;
    // Pull requests of acme/infra may use the tenant's states.
    expect((await this.api("PUT", "/api/v1/tenants/acme/orchestration", this.adminKey, { repos: ["acme/infra"] })).status).toBe(200);
  }

  async stop(): Promise<void> {
    await this.mf?.dispose();
    await this.gh?.stop();
  }

  /**
   * Stops the Worker, runs between on its stored files, and starts it again on the same port and storage, with
   * these variables added.
   */
  async restart(between: (persist: string) => void = () => undefined, vars: Record<string, string> = {}): Promise<void> {
    if (!this.persist) throw new Error("restart needs a harness started with persist");
    const port = Number(new URL(this.url).port);
    await this.mf.dispose();
    between(this.persist);
    this.vars = { ...this.vars, ...vars };
    ({ mf: this.mf, url: this.url } = await startServer(this.vars, port, this.persist));
  }

  /** Creates the App and links the installation to tenant acme. */
  async installApp(): Promise<void> {
    const setup = await this.api<{ url: string }>("POST", "/api/v1/github/setup", ROOT_KEY, { name: "tofugraph-test" });
    const ticket = new URL(setup.body.url).searchParams.get("ticket")!;
    expect((await fetch(`${this.url}/github/created?code=abc&state=${encodeURIComponent(ticket)}`)).status).toBe(200);
    const install = await this.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", this.adminKey, { account: "acme" });
    const state = new URL(install.body.url).searchParams.get("state")!;
    expect((await this.finishInstall(state, this.gh.installation, "acme-owner")).status).toBe(200);
  }

  /**
   * Plays GitHub and the browser after an installation: GitHub sends the
   * person to /github/installed, which sends them to sign in; GitHub sends
   * them back to /github/authorized signed in as user, which asks them to
   * confirm; and they confirm. Returns the first response that is not the
   * next step, or the confirmation's.
   */
  async finishInstall(state: string, installation: number, user: string): Promise<Response> {
    const signIn = await this.signIn(state, installation, user);
    if ("response" in signIn) return signIn.response;
    if (signIn.authorized.status !== 200) return signIn.authorized;
    return this.confirmLink(await signIn.authorized.text(), signIn.cookie);
  }

  /** The first two steps of finishInstall: the browser's link cookie and /github/authorized's response. */
  async signIn(state: string, installation: number, user: string): Promise<{ cookie: string; authorized: Response } | { response: Response }> {
    const installed = await fetch(`${this.url}/github/installed?installation_id=${installation}&setup_action=install&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    if (installed.status !== 302) return { response: installed };
    const cookie = (installed.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toMatch(/^tg_link=[A-Za-z0-9_-]{43}$/);
    const to = new URL(installed.headers.get("location")!);
    expect(`${to.origin}${to.pathname}`).toBe(`${this.gh.url}/login/oauth/authorize`);
    expect(to.searchParams.get("client_id")).toBe(this.gh.clientId);
    expect(to.searchParams.get("redirect_uri")).toBe(`${this.url}/github/authorized`);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    const code = `code-${Math.random().toString(36).slice(2)}`;
    this.gh.oauthCodes.set(code, user);
    this.gh.oauthChallenges.set(code, to.searchParams.get("code_challenge")!);
    const authorized = await fetch(`${this.url}/github/authorized?code=${code}&state=${encodeURIComponent(to.searchParams.get("state")!)}`, { headers: { cookie } });
    return { cookie, authorized };
  }

  /** Submits the confirmation form of a /github/authorized page, with the browser's cookie. */
  confirmLink(page: string, cookie: string): Promise<Response> {
    const confirm = /name="confirm" value="([^"]+)"/.exec(page)?.[1];
    expect(confirm, page).toBeTruthy();
    expect(page).toContain(`action="${this.url}/github/link"`);
    return fetch(`${this.url}/github/link`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: `confirm=${encodeURIComponent(confirm!)}` });
  }

  async api<T = unknown>(method: string, path: string, key: string, body?: unknown): Promise<{ status: number; body: T }> {
    const r = await fetch(this.url + path, { method, headers: { authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as T };
  }

  /** Makes a commit: a checkout with the given configuration and .tofugraph.yml. */
  commit(sha: string, a: string, b: string, yml = TOFUGRAPH_YML): string {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-pr-"));
    spawnSync("mkdir", ["-p", join(dir, "infra/app")]);
    writeFileSync(join(dir, "infra/app/main.tf"), config(a, b));
    this.checkouts.set(sha, dir);
    this.gh.trees.set(sha, dir);
    this.gh.configs.set(sha, yml);
    return dir;
  }

  private runnerFile: Promise<string> | null = null;

  /** Downloads the runner from the server once, as the workflow does, and checks that it is the one the build made. */
  runner(): Promise<string> {
    this.runnerFile ??= (async () => {
      const res = await fetch(`${this.url}/api/v1/runner.js`);
      expect(res.status).toBe(200);
      const body = new Uint8Array(await res.arrayBuffer());
      const sha = createHash("sha256").update(body).digest("hex");
      expect(sha).toBe(createHash("sha256").update(readFileSync(resolve("dist/runner.js"))).digest("hex"));
      expect(res.headers.get("x-tofugraph-sha256")).toBe(sha);
      const file = join(mkdtempSync(join(tmpdir(), "tofugraph-runner-")), "tofugraph-runner.mjs");
      writeFileSync(file, body);
      return file;
    })();
    return this.runnerFile;
  }

  /** Plays the GitHub Actions job: runs the runner downloaded from the server in the commit's checkout. */
  async actionsJob(d: Dispatch): Promise<void> {
    const dir = this.checkouts.get(d.inputs.sha!)!;
    const r = await run(process.execPath, [await this.runner()], dir, {
      GITHUB_ACTIONS: "true",
      TOFUGRAPH_URL: this.url,
      TOFUGRAPH_RUN: d.inputs.run!,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${this.gh.url}/oidc-token?workflow=${d.workflow}&ref=${encodeURIComponent(d.ref)}&run_id=${d.run_id}`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job-token",
      TF_CMD: BIN!,
      ...this.runnerEnv,
    });
    this.runnerResults.push(r);
  }

  /** Applies the given values outside of pull requests, as the starting state. */
  async applyBase(a: string, b: string): Promise<void> {
    const dir = join(this.commit("base", a, b), "infra/app");
    const env = { TOFUGRAPH_URL: this.url, TOFUGRAPH_API_KEY: this.adminKey, TOFUGRAPH_STATE: "acme/app", TF_CMD: BIN! };
    ok(await run(BIN!, ["init", "-input=false"], dir, { TF_HTTP_ADDRESS: `${this.url}/acme/app`, TF_HTTP_USERNAME: "tofugraph", TF_HTTP_PASSWORD: this.adminKey }));
    ok(await run(process.execPath, [CLI, "apply", "--auto-approve"], dir, env));
  }

  async runsOf(n: number, repo = "acme/infra"): Promise<Run[]> {
    return (await this.api<{ runs: Run[] }>("GET", `/api/v1/tenants/acme/runs?repo=${repo}&pr=${n}`, this.adminKey)).body.runs;
  }

  /** Waits until the pull request's newest runs of a command have finished. */
  async finished(n: number, command: string, count = 1, ms?: number): Promise<Run[]> {
    return until(
      `${command} of #${n}`,
      async () => {
        const rs = (await this.runsOf(n)).filter((r) => r.command === command);
        return rs.length >= count && rs.slice(0, count).every((r) => !["waiting", "dispatched", "running"].includes(r.status)) && rs;
      },
      ms,
    );
  }

  async state(): Promise<Record<string, string>> {
    const r = await this.api<{ resources: { address: string; attrs: { input: unknown } }[] }>("GET", "/api/v1/states/acme/app/default/resources", this.adminKey);
    // terraform_data keeps a dynamic value as { value, type }.
    const v = (x: unknown) => (x && typeof x === "object" && "value" in x ? (x as { value: string }).value : (x as string));
    return Object.fromEntries(r.body.resources.map((x) => [x.address, v(x.attrs.input)]));
  }
}
