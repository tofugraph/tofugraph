import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseStateName, stateFromAddress } from "../../src/cli/client";
import { pendingMigrations, scriptMetadata } from "../../src/cli/deploy";
import { ReportLostError, UnsavedStateError, checkPlanArgs, exitCode, plannedChanges } from "../../src/cli/run";
import { planSummary, sendReport } from "../../src/cli/runner";
import { ApiError } from "../../src/cli/client";
import { planCell, planHasChanges } from "../../src/lib/orch/render";
import { MIGRATIONS } from "../../src/manifest";
import { txCommand } from "../../src/lib/names";

describe("state names", () => {
  it("parses names and backend addresses", () => {
    expect(parseStateName("acme/net/prod")).toEqual({ tenant: "acme", state: "net", workspace: "prod" });
    expect(parseStateName("net", { TOFUGRAPH_TENANT: "acme" })).toEqual({ tenant: "acme", state: "net", workspace: "default" });
    expect(() => parseStateName("net", {})).toThrow(/TOFUGRAPH_TENANT/);
    expect(stateFromAddress("https://tg.example.com/acme/net", "")).toEqual({ ref: { tenant: "acme", state: "net", workspace: "default" }, base: "https://tg.example.com" });
    expect(stateFromAddress("https://tg.example.com/x/acme/net/ws", "https://tg.example.com/x")?.ref.workspace).toBe("ws");
    expect(stateFromAddress("https://other.example.com/acme/net", "https://tg.example.com")).toBeNull();
  });
});

describe("plannedChanges", () => {
  it("lists changed instances, moves and deposed objects, but not reads or no-ops", () => {
    const plan = {
      resource_changes: [
        { address: "a.x", change: { actions: ["no-op"] } },
        { address: "data.d.x", change: { actions: ["read"] } },
        { address: "a.y", change: { actions: ["update"] } },
        { address: "a.z", change: { actions: ["delete", "create"] } },
        { address: "a.new", previous_address: "a.old", change: { actions: ["no-op"] } },
        { address: "a.w", deposed: "00ab", change: { actions: ["delete"] } },
      ],
    };
    expect(plannedChanges(JSON.stringify(plan))).toEqual(["a.new", "a.old", "a.w (deposed 00ab)", "a.y", "a.z"]);
  });

  it("refuses plan arguments that would hide the plan's changes", () => {
    for (const a of ["-detailed-exitcode=false", "--detailed-exitcode", "-out=other.tfplan", "-out", "-Detailed-Exitcode=false"]) {
      expect(() => checkPlanArgs(["-var", "x=1", a]), a).toThrow(/tofugraph sets/);
    }
    expect(() => checkPlanArgs(["-var", "out=1", "-var-file=prod.tfvars", "-target=a.b", "-refresh=false", "-outputs"])).not.toThrow();
  });

  it("lists an instance that is only imported", () => {
    const plan = { resource_changes: [{ address: "a.i", change: { actions: ["no-op"], importing: { id: "abc" } } }] };
    expect(plannedChanges(JSON.stringify(plan))).toEqual(["a.i"]);
  });
});

describe("planSummary", () => {
  it("counts imports and outputs, and takes whether anything changes from the plan's exit code", () => {
    const plan = {
      resource_changes: [
        { address: "a.i", change: { actions: ["no-op"], importing: { id: "abc" } } },
        { address: "a.y", change: { actions: ["update"] } },
      ],
      output_changes: { same: { actions: ["no-op"] }, extra: { actions: ["create"] } },
    };
    expect(planSummary(JSON.stringify(plan), 2, true)).toEqual({ add: 0, change: 1, destroy: 0, import: 1, outputs: 1, instances: 2, changes: true });
    const outputsOnly = { output_changes: { extra: { actions: ["create"] } } };
    const s = planSummary(JSON.stringify(outputsOnly), 0, true);
    expect(planHasChanges(s)).toBe(true);
    expect(planCell({ status: "succeeded", summary: s } as never)).toBe("+0 ~0 -0, 1 output changed");
    expect(planCell({ status: "succeeded", summary: planSummary("{}", 0, false) } as never)).toBe("no changes");
    // A plan waits for an apply under way, or to be dispatched again.
    expect(planCell({ status: "waiting" } as never, true)).toBe("waiting for the running apply");
    expect(planCell({ status: "waiting" } as never, false)).toBe("queued");
    // A summary from a runner that does not report changes is judged by its instances.
    expect(planHasChanges({ add: 1, change: 0, destroy: 0, instances: 1 })).toBe(true);
    expect(planHasChanges({ add: 0, change: 0, destroy: 0, instances: 0 })).toBe(false);
  });
});

describe("scriptMetadata", () => {
  it("keeps the deployed Worker's secrets and variables", () => {
    const m = scriptMetadata([], "v1", []);
    expect(m.keep_bindings).toEqual(expect.arrayContaining(["secret_text", "plain_text", "json"]));
    expect("migrations" in m).toBe(false);
    expect(scriptMetadata([], undefined, MIGRATIONS).migrations?.new_tag).toBe(MIGRATIONS[MIGRATIONS.length - 1]!.tag);
  });

  it("turns Workers Logs on unless asked not to", () => {
    // Console logs only: invocation logs would record query strings that carry one-time codes.
    expect(scriptMetadata([], "v1", []).observability).toEqual({
      enabled: true,
      head_sampling_rate: 1,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 },
    });
    expect(scriptMetadata([], "v1", [], false).observability.enabled).toBe(false);
    expect(scriptMetadata([], "v1", [], false).observability.logs.enabled).toBe(false);
  });
});

describe("pendingMigrations", () => {
  it("applies the migrations after the deployed tag", () => {
    expect(pendingMigrations(undefined)).toEqual(MIGRATIONS);
    expect(pendingMigrations(MIGRATIONS[MIGRATIONS.length - 1]!.tag)).toEqual([]);
    expect(() => pendingMigrations("v999")).toThrow(/does not know/);
  });
});

describe("uploadScript", () => {
  it("sends the metadata as JSON and the module as a file part", async () => {
    const { createServer } = await import("node:http");
    const { uploadScript } = await import("../../src/cli/deploy");
    let seen: { method?: string; url?: string; auth?: string; form?: FormData } = {};
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = new Request("http://x", { method: "POST", headers: { "content-type": req.headers["content-type"]! }, body: Buffer.concat(chunks) });
      seen = { method: req.method, url: req.url, auth: req.headers.authorization, form: await r.formData() };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ success: true, errors: [] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      await uploadScript("tok", "acct", "tofugraph", { main_module: "worker.js" }, new TextEncoder().encode("export default {}"), `http://127.0.0.1:${port}`);
    } finally {
      server.close();
    }
    expect(seen.method).toBe("PUT");
    expect(seen.url).toBe("/accounts/acct/workers/scripts/tofugraph");
    expect(seen.auth).toBe("Bearer tok");
    const meta = seen.form!.get("metadata") as File;
    expect(JSON.parse(await meta.text())).toEqual({ main_module: "worker.js" });
    const mod = seen.form!.get("worker.js") as File;
    expect(mod.name).toBe("worker.js");
    expect(mod.type).toBe("application/javascript+module");
    expect(await mod.text()).toBe("export default {}");
  });
});

describe("sending a run's report", () => {
  it("tries again after lost connections and server errors, but not after a refusal", async () => {
    const log: string[] = [];
    let calls = 0;
    await sendReport(async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      if (calls === 2) throw new ApiError(503, "unavailable");
    }, (s) => log.push(s), [1, 1, 1]);
    expect(calls).toBe(3);
    expect(log).toHaveLength(2);
    calls = 0;
    await expect(sendReport(async () => {
      calls++;
      throw new ApiError(409, "the run was cancelled");
    }, () => undefined, [1, 1])).rejects.toThrow(/cancelled/);
    expect(calls).toBe(1);
    calls = 0;
    await expect(sendReport(async () => {
      calls++;
      throw new ApiError(500, "boom");
    }, () => undefined, [1, 1])).rejects.toThrow(/boom/);
    expect(calls).toBe(3);
  });
});

describe("applying a saved plan", () => {
  it("sends the API key only to the server TOFUGRAPH_URL names, never to the URL beside the plan", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      res.statusCode = 500;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const elsewhere = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-sidecar-"));
    try {
      writeFileSync(join(dir, "p.tfplan"), "not a plan");
      writeFileSync(join(dir, "p.tfplan.tofugraph.json"), JSON.stringify({ tx_id: "t1", state: { tenant: "acme", state: "net", workspace: "default" }, url: elsewhere }));
      // Started without blocking, so that the server can answer if the command does call it.
      const cli = (env: Record<string, string>) =>
        new Promise<{ status: number | null; stderr: string }>((done) => {
          const child = spawn(process.execPath, [resolve("dist/cli.js"), "apply", "p.tfplan"], {
            cwd: dir,
            env: { PATH: process.env.PATH ?? "", HOME: dir, TOFUGRAPH_API_KEY: "tg_acme_secret", TF_CMD: "/bin/false", ...env },
          });
          let stderr = "";
          child.stderr.on("data", (d: Buffer) => (stderr += d));
          child.on("close", (status) => done({ status, stderr }));
        });
      const unset = await cli({});
      expect(unset.status).toBe(1);
      expect(unset.stderr).toContain(`set TOFUGRAPH_URL to the server p.tfplan was planned on (${elsewhere})`);
      const other = await cli({ TOFUGRAPH_URL: "https://tg.example.com" });
      expect(other.status).toBe(1);
      expect(other.stderr).toContain(`p.tfplan was planned on ${elsewhere}, but TOFUGRAPH_URL is https://tg.example.com`);
      expect(seen).toEqual([]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("downloading a kept state", () => {
  it("fails when the bytes do not match the digest the server sent", async () => {
    const body = JSON.stringify({ version: 4, serial: 2 });
    let digest = createHash("sha256").update(body).digest("hex");
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.setHeader("x-tofugraph-sha256", digest);
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-download-"));
    const cli = () =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
        const child = spawn(process.execPath, [resolve("dist/cli.js"), "tx", "state", "t1", "--unsaved", "--state", "acme/net"], {
          cwd: dir,
          env: { PATH: process.env.PATH ?? "", HOME: dir, TOFUGRAPH_URL: at, TOFUGRAPH_API_KEY: "tg_acme_secret" },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => (stdout += d));
        child.stderr.on("data", (d: Buffer) => (stderr += d));
        child.on("close", (status) => done({ status, stdout, stderr }));
      });
    try {
      const good = await cli();
      expect(good.status).toBe(0);
      expect(good.stdout).toBe(body);
      digest = "0".repeat(64);
      const bad = await cli();
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(`is not the one the server holds (sha256 ${digest}); download it again`);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("exit codes", () => {
  it("tells the agent to keep a run's directory, or to report nothing", () => {
    expect(exitCode(new UnsavedStateError("only copy", "errored.tfstate"))).toBe(3);
    expect(exitCode(new ReportLostError("not reported"))).toBe(4);
    expect(exitCode(new Error("other"))).toBe(1);
  });
});

describe("ids that start with -", () => {
  it("are taken after --, and the CLI says so", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-dash-id-"));
    const cli = (...args: string[]) =>
      new Promise<{ status: number | null; stderr: string }>((done) => {
        const child = spawn(process.execPath, [resolve("dist/cli.js"), ...args], {
          cwd: dir,
          env: { PATH: process.env.PATH ?? "", HOME: dir, TOFUGRAPH_URL: at, TOFUGRAPH_API_KEY: "tg_acme_secret" },
        });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => (stderr += d));
        child.on("close", (status) => done({ status, stderr }));
      });
    try {
      const plain = await cli("tx", "commit", "-AbCdEfGhIjKlMnO", "--state", "acme/net");
      expect(plain.status).not.toBe(0);
      expect(plain.stderr).toContain('An id that starts with "-" goes last, after "--"');
      expect(paths).toEqual([]);
      const after = await cli("tx", "commit", "--state", "acme/net", "--", "-AbCdEfGhIjKlMnO");
      expect(after.status, after.stderr).toBe(0);
      expect(paths).toEqual(["/api/v1/states/acme/net/default/transactions/-AbCdEfGhIjKlMnO/commit"]);
      // Other mistakes get no such hint.
      expect((await cli("tx", "commit", "t1", "--nope")).stderr).not.toContain("goes last");
      // The commands printed for such an id work as printed.
      for (const line of [txCommand("commit", "-AbCdEfGhIjKlMnO", "--state acme/net"), txCommand("abort", "-AbCdEfGhIjKlMnO", "--state acme/net --discard-state")]) {
        const r = await cli(...line.split(" ").slice(1));
        expect(r.status, `${line}: ${r.stderr}`).toBe(0);
      }
      expect(paths.slice(-2)).toEqual(["/api/v1/states/acme/net/default/transactions/-AbCdEfGhIjKlMnO/commit", "/api/v1/states/acme/net/default/transactions/-AbCdEfGhIjKlMnO/abort"]);
      expect(txCommand("recover", "-AbCdEfGhIjKlMnO", "--state acme/net", "<file>")).toBe("tofugraph tx recover --state acme/net -- -AbCdEfGhIjKlMnO <file>");
      // Other ids are printed as before.
      expect(txCommand("recover", "AbCdEfGhIjKlMnO", "--state acme/net", "<file>")).toBe("tofugraph tx recover AbCdEfGhIjKlMnO <file> --state acme/net");
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
