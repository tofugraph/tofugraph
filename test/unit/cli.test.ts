import { describe, expect, it } from "vitest";
import { parseStateName, stateFromAddress } from "../../src/cli/client";
import { pendingMigrations } from "../../src/cli/deploy";
import { plannedChanges } from "../../src/cli/run";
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
