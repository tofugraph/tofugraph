import { describe, expect, it } from "vitest";
import { backendPermission, pathSegment, pathSegments, statePermission } from "../../src/lib/access";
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
    expect(statePermission("GET", ["meta"], q())).toBe("read");
    expect(statePermission("GET", ["resources"], q("show_sensitive=true"))).toBe("apply");
    expect(statePermission("GET", ["outputs"], q("show_sensitive=false&show_sensitive=true"))).toBe("read");
    expect(statePermission("GET", ["outputs"], q("show_sensitive=true&show_sensitive=false"))).toBe("apply");
    expect(statePermission("GET", ["transactions", "T", "plan"], q())).toBe("plan");
    expect(statePermission("PUT", ["transactions", "T", "plan"], q())).toBe("plan");
    expect(statePermission("GET", ["transactions", "T", "state"], q())).toBe("read");
    expect(statePermission("POST", ["transactions"], q())).toBe("plan");
    expect(statePermission("PUT", ["transactions", "T", "intent"], q())).toBe("plan");
    expect(statePermission("POST", ["transactions", "T", "abort"], q())).toBe("plan");
    expect(statePermission("POST", ["transactions", "T", "commit"], q())).toBe("apply");
    expect(statePermission("PUT", ["retention"], q())).toBe("admin");
    expect(statePermission("POST", ["prune"], q("show_sensitive=true"))).toBe("admin");
    expect(statePermission("DELETE", ["anything"], q())).toBe("admin");
  });
});
