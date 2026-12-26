import { describe, expect, it } from "vitest";
import { handleMcp, MCP_PATH } from "../../src/mcp";
import type { Principal } from "../../src/lib/roles";

describe("handleMcp", () => {
  const url = new URL(`https://tofugraph.example${MCP_PATH}`);
  const call = (p: Partial<Principal>) =>
    handleMcp(
      new Request(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }),
      url,
      { id: "k", name: "k", tenant: "acme", role: "planner", ...p },
      "0.0.0",
      () => Promise.reject(new Error("no request to the API was expected")),
    );

  it("refuses run tokens, whatever they may still do", async () => {
    expect((await call({})).status).toBe(200);
    for (const p of [{ tx: "T" }, { tx: "" }, { reportOnly: true }]) {
      const r = await call(p);
      expect(r.status).toBe(403);
      expect(await r.text()).toContain("run token");
    }
  });
});
