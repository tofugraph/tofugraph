// tofugraph states import, against the built Worker on a local workerd: what it refuses to replace, and that nobody
// can write between its check and its write.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, type Socket, connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI, type Result, baseEnv, ok, run } from "./harness";
import { ROOT_KEY, startServer } from "./server";

const persist = mkdtempSync(join(tmpdir(), "tofugraph-import-"));
const dir = mkdtempSync(join(tmpdir(), "tofugraph-import-files-"));
let mf: Miniflare;
let url = "";
let key = "";

const stateFile = (serial: number, names: string[], lineage = "L") =>
  JSON.stringify({
    version: 4,
    terraform_version: "1.13.11",
    serial,
    lineage,
    outputs: {},
    resources: names.map((name) => ({
      mode: "managed",
      type: "terraform_data",
      name,
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { input: name } }],
    })),
  });

const call = (method: string, path: string, body?: string) => fetch(url + path, { method, headers: { authorization: `Bearer ${key}` }, body });

/** Runs states import on a file that holds text. */
function importText(state: string, text: string, args: string[] = [], server = url): Promise<Result> {
  writeFileSync(join(dir, `${state}.tfstate`), text);
  return run(process.execPath, [CLI, "states", "import", `${state}.tfstate`, "--state", `acme/${state}`, ...args], dir, { TOFUGRAPH_URL: server, TOFUGRAPH_API_KEY: key });
}

/** Runs a command whose stdin is non-blocking and has input at first, but ends only a second later. */
async function runWithStdin(args: string[], input: string): Promise<Result> {
  const server = createTcpServer({ pauseOnConnect: true });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const writer = connect((server.address() as AddressInfo).port, "127.0.0.1");
  const [stdin] = (await once(server, "connection")) as [Socket];
  writer.write(input);
  // Node makes the stdin it starts a process with blocking, so a shell puts the socket there.
  const child = spawn("sh", ["-c", 'exec "$@" <&3 3<&-', "sh", process.execPath, CLI, ...args], {
    cwd: dir,
    env: { ...baseEnv(), TOFUGRAPH_URL: url, TOFUGRAPH_API_KEY: key },
    stdio: ["ignore", "pipe", "pipe", stdin],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d: Buffer) => (stdout += d));
  child.stderr!.on("data", (d: Buffer) => (stderr += d));
  setTimeout(() => writer.end(), 1000);
  const [code] = (await once(child, "close")) as [number | null];
  stdin.destroy();
  writer.destroy();
  server.close();
  return { code: code ?? -1, stdout, stderr };
}

/** A server in front of the real one, which runs then once, when it has read a state's metadata and before it answers. */
async function proxy(then: () => Promise<void>): Promise<{ url: string; close: () => void }> {
  let ran = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = await fetch(url + req.url, { method: req.method, headers: { authorization: req.headers.authorization! }, body: chunks.length ? Buffer.concat(chunks) : undefined });
    const body = Buffer.from(await r.arrayBuffer());
    if (req.url!.endsWith("/meta") && !ran) {
      ran = true;
      await then();
    }
    res.writeHead(r.status, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

const current = async (state: string) => (await call("GET", `/acme/${state}`)).text();
const revisions = async (state: string) => ((await (await call("GET", `/api/v1/states/acme/${state}/default/revisions`)).json()) as { revisions: unknown[] }).revisions.length;
const lockStatus = async (state: string) => (await call("GET", `/acme/${state}/lock`)).status;

beforeAll(async () => {
  ({ mf, url } = await startServer({}, 0, persist));
  const root = (path: string, body: unknown) => fetch(url + path, { method: "POST", headers: { authorization: `Bearer ${ROOT_KEY}` }, body: JSON.stringify(body) });
  expect((await root("/api/v1/tenants", { name: "acme" })).status).toBe(201);
  key = ((await (await root("/api/v1/tenants/acme/keys", { name: "admin", role: "admin" })).json()) as { secret: string }).secret;
});

afterAll(async () => {
  await mf?.dispose();
});

describe("input from stdin", () => {
  it("is read to its end when stdin is non-blocking", async () => {
    const text = stateFile(1, ["a"]);
    expect(ok(await runWithStdin(["states", "import", "-", "--state", "acme/piped"], text)).stderr).toContain("Imported acme/piped/default as revision 1 (1 instances).");
    expect(await current("piped")).toBe(text);
    const set = ok(await runWithStdin(["config", "set", "-", "--tenant", "acme"], '{"repos":["acme/infra"]}'));
    expect(JSON.parse(set.stdout)).toMatchObject({ repos: ["acme/infra"] });
  });
});

describe("states import", () => {
  it("creates a state, and replaces it with a later one of the same lineage", async () => {
    expect(ok(await importText("grow", stateFile(3, ["a"]))).stderr).toContain("Imported acme/grow/default as revision 1 (1 instances).");
    ok(await importText("grow", stateFile(4, ["a", "b"])));
    expect(await current("grow")).toBe(stateFile(4, ["a", "b"]));
    expect(await lockStatus("grow")).toBe(404);
  });

  it("refuses an older state unless forced", async () => {
    ok(await importText("older", stateFile(7, ["a", "b"])));
    const r = await importText("older", stateFile(6, ["a"]));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("older.tfstate is older than acme/older/default: it has serial 6, and revision 1 has serial 7");
    expect(r.stderr).toContain("--force");
    expect(await current("older")).toBe(stateFile(7, ["a", "b"]));
    expect(await revisions("older")).toBe(1);
    expect(await lockStatus("older")).toBe(404);

    ok(await importText("older", stateFile(6, ["a"]), ["--force"]));
    expect(await current("older")).toBe(stateFile(6, ["a"]));
  });

  it("refuses a state of another lineage unless forced, whatever its serial", async () => {
    ok(await importText("other", stateFile(1, ["a"])));
    const r = await importText("other", stateFile(9, ["b"], "M"));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("other.tfstate is not a version of acme/other/default: it has lineage M, and revision 1 has lineage L");
    expect(await current("other")).toBe(stateFile(1, ["a"]));

    ok(await importText("other", stateFile(9, ["b"], "M"), ["--force"]));
    expect(await current("other")).toBe(stateFile(9, ["b"], "M"));
  });

  it("refuses a different state with the same serial unless forced, but takes the same file again", async () => {
    ok(await importText("same", stateFile(2, ["a"])));
    ok(await importText("same", stateFile(2, ["a"])));
    const r = await importText("same", stateFile(2, ["b"]));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("same.tfstate differs from acme/same/default, but both have serial 2");
    expect(await current("same")).toBe(stateFile(2, ["a"]));

    ok(await importText("same", stateFile(2, ["b"]), ["--force"]));
    expect(await current("same")).toBe(stateFile(2, ["b"]));
  });

  it("imports any state over a deleted one", async () => {
    ok(await importText("gone", stateFile(5, ["a"])));
    expect((await call("DELETE", "/acme/gone")).status).toBe(200);
    ok(await importText("gone", stateFile(1, ["b"], "M")));
    expect(await current("gone")).toBe(stateFile(1, ["b"], "M"));
  });

  it("refuses a file that is not a state, before it locks anything", async () => {
    const r = await importText("bad", "{}");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("bad.tfstate: missing version field");
    expect(await lockStatus("bad")).toBe(404);
  });

  it("leaves another holder's lock in place and says who holds it, also when forced", async () => {
    ok(await importText("held", stateFile(1, ["a"])));
    expect((await call("LOCK", "/acme/held/lock", JSON.stringify({ ID: "their-lock", Who: "ann@laptop", Operation: "OperationTypeApply" }))).status).toBe(200);
    for (const args of [[], ["--force"]]) {
      const r = await importText("held", stateFile(2, ["a", "b"]), args);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("acme/held/default is locked by ann@laptop (OperationTypeApply, lock their-lock)");
      expect(r.stderr).toContain("tofu force-unlock their-lock");
    }
    expect(await lockStatus("held")).toBe(200);
    expect(await current("held")).toBe(stateFile(1, ["a"]));
  });

  it("holds the lock from its check to its write", async () => {
    ok(await importText("race", stateFile(1, ["a"])));
    // Once the import has read what the state holds, somebody else writes a later state.
    const between: number[] = [];
    const server = await proxy(async () => void between.push((await call("POST", "/acme/race", stateFile(5, ["a", "new"]))).status));
    try {
      ok(await importText("race", stateFile(2, ["a", "b"]), [], server.url));
    } finally {
      server.close();
    }
    expect(between).toEqual([423]);
    expect(await current("race")).toBe(stateFile(2, ["a", "b"]));
    expect(await lockStatus("race")).toBe(404);
  });

  it("releases a lock whose answer was lost, and leaves another holder's alone without a word", async () => {
    // Passes requests on, but answers LOCK by closing the connection, or with a 502.
    for (const status of [0, 502]) {
      const lossy = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const r = await fetch(url + req.url, { method: req.method, headers: { authorization: req.headers.authorization! }, body: chunks.length ? Buffer.concat(chunks) : undefined });
        const body = Buffer.from(await r.arrayBuffer());
        if (req.method !== "LOCK") res.writeHead(r.status).end(body);
        else if (status) res.writeHead(status).end();
        else req.socket.destroy();
      });
      await new Promise<void>((done) => lossy.listen(0, "127.0.0.1", done));
      const server = `http://127.0.0.1:${(lossy.address() as AddressInfo).port}`;
      const state = `lossy${status}`;
      try {
        const own = await importText(state, stateFile(1, ["a"]), [], server);
        expect(own.code).toBe(1);
        expect(own.stderr).not.toContain("force-unlock");
        expect(await lockStatus(state)).toBe(404);

        expect((await call("LOCK", `/acme/${state}/lock`, JSON.stringify({ ID: "their-lock" }))).status).toBe(200);
        const theirs = await importText(state, stateFile(1, ["a"]), [], server);
        expect(theirs.code).toBe(1);
        expect(theirs.stderr).not.toContain("force-unlock");
        expect(await lockStatus(state)).toBe(200);
      } finally {
        lossy.close();
      }
    }
  });

  it("does not speak of a lock when the server cannot be reached", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const { port } = closed.address() as AddressInfo;
    await new Promise((done) => closed.close(done));
    const r = await importText("unreachable", stateFile(1, ["a"]), [], `http://127.0.0.1:${port}`);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("tofugraph: fetch failed\n");
  });

  it("finishes and releases the lock when it is interrupted", async () => {
    writeFileSync(join(dir, "stop.tfstate"), stateFile(1, ["a"]));
    const server = await proxy(async () => {
      child.kill("SIGINT");
      // Until the signal has arrived.
      while (!stderr.includes("finishing the import")) await new Promise((r) => setTimeout(r, 20));
    });
    let stderr = "";
    const child = spawn(process.execPath, [CLI, "states", "import", "stop.tfstate", "--state", "acme/stop"], { cwd: dir, env: { ...baseEnv(), TOFUGRAPH_URL: server.url, TOFUGRAPH_API_KEY: key } });
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    const code = await new Promise((done) => child.on("close", done));
    server.close();
    expect(code, stderr).toBe(0);
    expect(await current("stop")).toBe(stateFile(1, ["a"]));
    expect(await lockStatus("stop")).toBe(404);
  });

  it("restores a state whose stored data is missing", async () => {
    ok(await importText("lost", stateFile(1, ["only-in-lost"])));
    ok(await importText("lost", stateFile(2, ["only-in-lost", "b"])));
    await mf.dispose();
    const root = join(persist, "do");
    const objects = join(root, readdirSync(root).find((d) => d.endsWith("StateDO"))!);
    for (const f of readdirSync(objects).filter((x) => x.endsWith(".sqlite"))) {
      const db = new DatabaseSync(join(objects, f));
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'instances'").get() && db.prepare("SELECT 1 FROM instances WHERE name = 'only-in-lost'").get()) {
        db.exec("DELETE FROM revision_chunks WHERE number = 2");
      }
      db.close();
    }
    ({ mf, url } = await startServer({}, 0, persist));
    expect((await call("GET", "/acme/lost")).status).toBe(500);

    // From the older revision that is left, with --force; or from a copy of the lost one, without.
    const older = await (await call("GET", "/api/v1/states/acme/lost/default/revisions/1")).text();
    expect((await importText("lost", older)).stderr).toContain("--force");
    ok(await importText("lost", stateFile(2, ["only-in-lost", "b"])));
    expect(await current("lost")).toBe(stateFile(2, ["only-in-lost", "b"]));
    ok(await importText("lost", older, ["--force"]));
    expect(await current("lost")).toBe(stateFile(1, ["only-in-lost"]));
  });
});
