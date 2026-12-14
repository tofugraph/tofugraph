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
