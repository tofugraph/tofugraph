import { describe, expect, it } from "vitest";
import { backendPermission, pathSegment, pathSegments, stateRoute } from "../../src/lib/access";
import { HttpError } from "../../src/lib/http";

function status(fn: () => unknown): number | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof HttpError ? e.status : -1;
  }
}

describe("path segments", () => {
  it("accepts names and ids", () => {
    expect(pathSegments("states/acme/app.prod/default/transactions/Ab-_9z")).toEqual(["states", "acme", "app.prod", "default", "transactions", "Ab-_9z"]);
    expect(pathSegments("tenants/")).toEqual(["tenants"]);
    expect(pathSegments("")).toEqual([]);
    expect(pathSegment("%41b")).toBe("Ab");
  });

  it("refuses anything that could change the route", () => {
    for (const raw of ["x%2F..%2F..%2Fbackend%2Fdelete", "resources%3Fshow_sensitive%3Dtrue", "TX%2Fplan", "a%23b", "..", ".", "%2e%2e", "%2E", "a%5Cb", "a%00", "a b", "a%20b", "%E0%A4%A", "%", "a".repeat(257)]) {
      expect(status(() => pathSegment(raw)), raw).toBe(400);
    }
    expect(status(() => pathSegments("states//acme"))).toBe(400);
    expect(status(() => pathSegments("states/acme//"))).toBe(400);
  });
});

describe("permissions", () => {
  const q = (s = "") => new URLSearchParams(s);

  it("backend operations", () => {
    expect(backendPermission("get", false)).toBe("read");
    expect(backendPermission("getlock", false)).toBe("read");
    expect(backendPermission("lock", false)).toBe("plan");
    expect(backendPermission("unlock", false)).toBe("plan");
    expect(backendPermission("put", false)).toBe("apply");
    expect(backendPermission("put", true)).toBe("plan");
    expect(backendPermission("delete", false)).toBe("admin");
    expect(backendPermission("delete", true)).toBeNull();
    expect(backendPermission("prune", false)).toBeNull();
  });

  it("state API routes", () => {
    const q = (s = "") => new URLSearchParams(s);
    const perm = (m: string, path: string[], query = q()) => stateRoute(m, path, query)?.perm ?? null;
    expect(stateRoute("GET", ["meta"], q())).toEqual({ op: "meta", perm: "query" });
    expect(perm("GET", ["resources"], q("show_sensitive=true"))).toBe("apply");
    expect(perm("GET", ["outputs"], q("show_sensitive=false&show_sensitive=true"))).toBe("query");
    expect(perm("GET", ["outputs"], q("show_sensitive=true&show_sensitive=false"))).toBe("apply");
    expect(stateRoute("GET", ["transactions", "T", "plan"], q())).toEqual({ op: "tx.plan.get", perm: "plan" });
    // show_sensitive means nothing for a raw plan file, so it does not raise the permission.
    expect(perm("GET", ["transactions", "T", "plan"], q("show_sensitive=true"))).toBe("plan");
    expect(perm("PUT", ["transactions", "T", "plan"])).toBe("plan");
    expect(perm("GET", ["transactions", "T", "state"])).toBe("plan");
    expect(perm("GET", ["transactions", "T"])).toBe("query");
    // A revision is a whole state file.
    expect(perm("GET", ["revisions", "1"])).toBe("read");
    expect(perm("GET", ["retention"])).toBe("read");
    expect(perm("POST", ["transactions", "T", "freeze"])).toBe("admin");
    expect(perm("POST", ["transactions", "T", "blockers"])).toBe("admin");
    expect(perm("POST", ["transactions", "T", "applying"])).toBe("apply");
    expect(perm("POST", ["transactions"])).toBe("plan");
    expect(perm("PUT", ["transactions", "T", "intent"])).toBe("plan");
    expect(perm("POST", ["transactions", "T", "abort"])).toBe("plan");
    expect(perm("POST", ["transactions", "T", "commit"])).toBe("apply");
    expect(perm("GET", ["transactions", "T", "unsaved-state"])).toBe("plan");
    expect(perm("PUT", ["transactions", "T", "unsaved-state"])).toBe("apply");
    // The key that decrypts a copy of the state is read like the state.
    expect(perm("GET", ["transactions", "T", "recovery-key"])).toBe("plan");
    expect(perm("PUT", ["retention"])).toBe("admin");
    expect(perm("POST", ["prune"], q("show_sensitive=true"))).toBe("admin");
  });

  it("matches routes exactly", () => {
    const q = new URLSearchParams();
    // Extra, missing or unknown segments match no route, so neither the Worker nor the state object runs anything.
    for (const [m, path] of [
      ["GET", ["transactions", "T", "plan", "x"]],
      ["GET", ["transactions", "T", "plan", "plan"]],
      ["GET", ["transactions", "T", "state", "x"]],
      ["POST", ["transactions", "T", "commit", "x"]],
      ["GET", ["meta", "x"]],
      ["GET", ["revisions", "1", "x"]],
      ["GET", []],
      ["DELETE", ["anything"]],
      ["DELETE", ["transactions", "T"]],
      ["HEAD", ["meta"]],
      ["GET", ["transactions", "T", "commit"]],
      ["POST", ["meta"]],
    ] as [string, string[]][]) {
      expect(stateRoute(m, path, q), `${m} ${path.join("/")}`).toBeNull();
    }
  });
});
