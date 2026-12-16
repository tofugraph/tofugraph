import { describe, expect, it } from "vitest";
import { parseStateName, stateFromAddress } from "../../src/cli/client";
import { pendingMigrations } from "../../src/cli/deploy";
import { checkPlanArgs, plannedChanges } from "../../src/cli/run";
import { planSummary } from "../../src/cli/runner";
import { planCell, planHasChanges } from "../../src/lib/orch/render";
import { MIGRATIONS } from "../../src/manifest";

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
