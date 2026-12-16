// What a key can reach beyond single states: root-only endpoints, keys
// limited to some states on tenant endpoints, releasing another key's lock,
// and the audit log of state-level actions.

import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

interface Res {
  status: number;
  text: string;
  json: any;
  headers: Headers;
}

let mf: Miniflare;
let url: string;
const keys: Record<string, string> = {};
const ids: Record<string, string> = {};

async function call(method: string, path: string, key: string, body?: unknown): Promise<Res> {
  const r = await fetch(url + path, {
    method,
    headers: { authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, text, json, headers: r.headers };
}

function stateFile(serial: number, value: string) {
  return {
    version: 4,
    terraform_version: "1.13.11",
    serial,
    lineage: "L",
    outputs: {},
    resources: [
      {
        mode: "managed",
        type: "terraform_data",
        name: "a",
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { input: value } }],
      },
    ],
  };
}

async function newKey(name: string, role: string, states: string[] | null = null, as = ROOT_KEY): Promise<void> {
  const r = await call("POST", "/api/v1/tenants/acme/keys", as, { name, role, states });
  expect(r.status, r.text).toBe(201);
  keys[name] = r.json.secret;
  ids[name] = r.json.key.id;
}

async function audit(): Promise<{ actor: string; action: string; target: string; detail: string }[]> {
  const r = await call("GET", "/api/v1/tenants/acme/audit?limit=1000", ROOT_KEY);
  expect(r.status).toBe(200);
  return r.json.events;
}

beforeAll(async () => {
  ({ mf, url } = await startServer());
  expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  const admin = await call("POST", "/api/v1/admin-keys", ROOT_KEY, { name: "ops" });
  expect(admin.status).toBe(201);
  keys.ops = admin.json.secret;
  ids.ops = admin.json.key.id;
  await newKey("admin", "admin");
  await newKey("applier", "applier");
  await newKey("planner", "planner");
  await newKey("planner2", "planner");
  await newKey("a-admin", "admin", ["team-a-*"]);
  await newKey("a-viewer", "viewer", ["team-a-*"]);
  for (const s of ["team-a-1", "team-a-2", "team-b-1"]) expect((await call("POST", `/acme/${s}`, keys.applier!, stateFile(1, s))).status).toBe(200);
});

afterAll(() => mf?.dispose());

describe("root-only endpoints", () => {
  it("refuses an admin key what the docs reserve for the root key", async () => {
    for (const [method, path, body] of [
      ["POST", "/api/v1/tenants", { name: "other" }],
      ["GET", "/api/v1/admin-keys"],
      ["POST", "/api/v1/admin-keys", { name: "more" }],
      ["DELETE", `/api/v1/admin-keys/${ids.ops}`],
      ["GET", "/api/v1/github"],
      ["POST", "/api/v1/github/setup", { name: "app" }],
    ] as [string, string, unknown?][]) {
      const r = await call(method, path, keys.ops!, body);
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(403);
    }
    expect((await call("GET", "/api/v1/tenants", ROOT_KEY)).json.tenants.map((t: { name: string }) => t.name)).toEqual(["acme"]);
    expect((await call("GET", "/api/v1/admin-keys", ROOT_KEY)).json.keys.map((k: { id: string }) => k.id)).toEqual([ids.ops]);
  });

  it("still lets an admin key manage every tenant", async () => {
    expect((await call("GET", "/api/v1/tenants", keys.ops!)).json.tenants.map((t: { name: string }) => t.name)).toEqual(["acme"]);
    expect((await call("GET", "/api/v1/tenants/acme/keys", keys.ops!)).status).toBe(200);
    expect((await call("PUT", "/api/v1/tenants/acme/retention", keys.ops!, {})).status).toBe(200);
    expect((await call("GET", "/api/v1/tenants/acme/audit", keys.ops!)).status).toBe(200);
  });
});

describe("keys limited to some states", () => {
  it("cannot change tenant-wide settings or read the audit log", async () => {
    const k = keys["a-admin"]!;
    for (const [method, path, body] of [
      ["PUT", "/api/v1/tenants/acme/retention", { keep_days: 1 }],
      ["PUT", "/api/v1/tenants/acme/orchestration", {}],
      ["POST", "/api/v1/tenants/acme/github/install", { account: "someone" }],
      ["GET", "/api/v1/tenants/acme/audit"],
      // Reading them is refused too: the pull request settings name the states each repository may use.
      ["GET", "/api/v1/tenants/acme/retention"],
      ["GET", "/api/v1/tenants/acme/orchestration"],
      ["GET", "/api/v1/tenants/acme/agents"],
      // So are the tenant's GitHub installations and workflow file, which cover all its repositories.
      ["GET", "/api/v1/tenants/acme/github"],
      ["GET", "/api/v1/tenants/acme/github/workflow"],
    ] as [string, string, unknown?][]) {
      const r = await call(method, path, k, body);
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(403);
    }
    for (const path of ["/api/v1/tenants/acme/retention", "/api/v1/tenants/acme/orchestration", "/api/v1/tenants/acme/agents"]) {
      expect((await call("GET", path, keys.planner!)).status, path).toBe(200);
    }
    expect((await call("GET", "/api/v1/states/acme/team-b-1/default", k)).status).toBe(403);
    expect((await call("GET", "/api/v1/states/acme/team-a-1/default", k)).status).toBe(200);
  });

  it("is not told the tenant's retention policy by a state's prune or retention", async () => {
    const tenant = { keep_days: 30, keep_versions: 7, max_days: 400 };
    expect((await call("PUT", "/api/v1/tenants/acme/retention", ROOT_KEY, tenant)).status).toBe(200);
    try {
      const S = "/api/v1/states/acme/team-a-1/default";
      const pruned = await call("POST", `${S}/prune`, keys["a-admin"]!, {});
      expect(pruned.status, pruned.text).toBe(200);
      expect(pruned.json.policy).toBeUndefined();
      const low = await call("POST", `${S}/prune`, keys["a-admin"]!, { keep_days: 1 });
      expect(low.status).toBe(400);
      expect(low.text).not.toContain("30");
      const set = await call("PUT", `${S}/retention`, keys["a-admin"]!, { keep_days: 1 });
      expect(set.status).toBe(400);
      expect(set.text).not.toContain("30");
      // A key for all states is told.
      expect((await call("POST", `${S}/prune`, keys.admin!, {})).json.policy).toMatchObject(tenant);
    } finally {
      expect((await call("PUT", "/api/v1/tenants/acme/retention", ROOT_KEY, {})).status).toBe(200);
    }
  });

  it("creates only keys within its own states, and no agent keys", async () => {
    const k = keys["a-admin"]!;
    for (const body of [
      { name: "x", role: "admin" },
      { name: "x", role: "admin", states: null },
      { name: "x", role: "viewer", states: ["team-b-*"] },
      { name: "x", role: "viewer", states: ["team-a-*", "team-b-1"] },
      { name: "x", role: "viewer", states: ["*"] },
      { name: "x", role: "viewer", states: ["team-*"] },
      { name: "x", role: "viewer", states: ["team-a-?"] },
      { name: "x", role: "viewer", states: [] },
      { name: "x", role: "agent", repos: ["acme/*"] },
    ]) {
      const r = await call("POST", "/api/v1/tenants/acme/keys", k, body);
      expect(r.status, `${JSON.stringify(body)}: ${r.text}`).toBe(403);
    }
    await newKey("a-sub", "admin", ["team-a-*"], k);
    await newKey("a-one", "applier", ["team-a-1"], k);
    // The unrestricted key it might have made would read team-b; none exists.
    const listed = (await call("GET", "/api/v1/tenants/acme/keys", k)).json.keys.map((x: { name: string }) => x.name);
    expect(listed.sort()).toEqual(["a-admin", "a-one", "a-sub", "a-viewer"]);
    expect((await call("GET", "/api/v1/states/acme/team-a-1/default", keys["a-one"]!)).status).toBe(200);
    expect((await call("GET", "/api/v1/states/acme/team-a-2/default", keys["a-one"]!)).status).toBe(403);
  });

  it("deletes only keys within its own states", async () => {
    const k = keys["a-admin"]!;
    for (const name of ["admin", "applier", "planner"]) {
      const r = await call("DELETE", `/api/v1/tenants/acme/keys/${ids[name]}`, k);
      expect(r.status, `${name}: ${r.text}`).toBe(403);
    }
    expect((await call("DELETE", "/api/v1/tenants/acme/keys/nosuchkey", k)).status).toBe(404);
    expect((await call("DELETE", `/api/v1/tenants/acme/keys/${ids["a-one"]}`, k)).status).toBe(204);
    const all = (await call("GET", "/api/v1/tenants/acme/keys", ROOT_KEY)).json.keys.map((x: { name: string }) => x.name);
    expect(all).toContain("admin");
    expect(all).not.toContain("a-one");
  });

  it("sees only its own states in tenant-wide reads", async () => {
    const k = keys["a-viewer"]!;
    const states = (await call("GET", "/api/v1/tenants/acme/states", k)).json.states.map((s: { state: string }) => s.state);
    expect(states).toEqual(["team-a-1", "team-a-2"]);
    const summary = (await call("GET", "/api/v1/tenants/acme/resources/summary", k)).json;
    expect(Object.keys(summary.by_state).sort()).toEqual(["team-a-1/default", "team-a-2/default"]);
    const found = (await call("GET", "/api/v1/tenants/acme/resources", k)).json.resources.map((r: { state: string }) => r.state);
    expect(found.sort()).toEqual(["team-a-1", "team-a-2"]);
  });
});

describe("locks", () => {
  const info = (id: string) => ({ ID: id, Operation: "OperationTypeApply", Who: "someone", Version: "1.0.0", Created: new Date().toISOString(), Info: "" });

  it("lets the key that took a lock release it, also with force-unlock", async () => {
    expect((await call("LOCK", "/acme/team-a-1/lock", keys.planner!, info("L1"))).status).toBe(200);
    expect((await call("UNLOCK", "/acme/team-a-1/lock", keys.planner!, info("L1"))).status).toBe(200);
    expect((await call("LOCK", "/acme/team-a-1/lock", keys.planner!, info("L2"))).status).toBe(200);
    expect((await call("UNLOCK", "/acme/team-a-1/lock", keys.planner!, "")).status).toBe(200);
    expect((await call("GET", "/acme/team-a-1/lock", keys.planner!)).status).toBe(404);
    expect((await audit()).filter((e) => e.action === "state.force_unlock")).toEqual([]);
  });

  it("needs the applier role to release another key's lock, and audits it", async () => {
    expect((await call("LOCK", "/acme/team-a-2/lock", keys.applier!, info("L3"))).status).toBe(200);
    // The lock info is readable by any viewer, so knowing the ID is not enough.
    const held = await call("GET", "/acme/team-a-2/lock", keys.planner2!);
    expect(held.json.ID).toBe("L3");
    expect((await call("UNLOCK", "/acme/team-a-2/lock", keys.planner2!, held.text)).status).toBe(403);
    expect((await call("UNLOCK", "/acme/team-a-2/lock", keys.planner2!, "")).status).toBe(403);
    expect((await call("DELETE", "/acme/team-a-2/lock", keys.planner!, "")).status).toBe(403);
    expect((await call("GET", "/acme/team-a-2/lock", keys.planner2!)).json.ID).toBe("L3");

    const r = await call("UNLOCK", "/acme/team-a-2/lock", keys.admin!, "");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-tg-audit")).toBeNull();
    expect((await call("GET", "/acme/team-a-2/lock", keys.planner2!)).status).toBe(404);
    const events = (await audit()).filter((e) => e.action === "state.force_unlock");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: `admin (${ids.admin})`, target: "team-a-2/default" });
    expect(events[0]!.detail).toContain("lock L3 held by applier");
  });

  it("treats a lock without a recorded holder as another key's", async () => {
    // A lock taken before holders were recorded, written straight to the state object.
    const ns = await mf.getDurableObjectNamespace("STATE");
    const stub = ns.get(ns.idFromName("acme/team-a-1/default"));
    const headers = { "x-tg-ref": JSON.stringify({ tenant: "acme", state: "team-a-1", workspace: "default" }), "x-tg-actor": "old", "x-tg-role": "planner" };
    const taken = await stub.fetch("https://state/backend/lock", { method: "POST", headers, body: JSON.stringify(info("OLD")) });
    expect(taken.status).toBe(200);
    await taken.arrayBuffer();
    // Its lock info is not enough to release it.
    const held = await call("GET", "/acme/team-a-1/lock", keys.planner!);
    expect(held.json.ID).toBe("OLD");
    expect((await call("UNLOCK", "/acme/team-a-1/lock", keys.planner!, held.text)).status).toBe(403);
    const before = (await audit()).filter((e) => e.action === "state.force_unlock").length;
    expect((await call("UNLOCK", "/acme/team-a-1/lock", keys.applier!, held.text)).status).toBe(200);
    expect((await audit()).filter((e) => e.action === "state.force_unlock")).toHaveLength(before + 1);
  });
});

describe("the audit log", () => {
  it("records state deletes, prunes, retention changes and aborts of another key's transaction", async () => {
    const S = (rest: string) => `/api/v1/states/acme/team-b-1/default${rest}`;
    const ret = await call("PUT", S("/retention"), keys.admin!, { keep_versions: 5 });
    expect(ret.status, ret.text).toBe(200);
    expect(ret.headers.get("x-tg-audit")).toBeNull();
    expect((await call("POST", S("/prune"), keys.admin!, { keep_versions: 5 })).status).toBe(200);

    // A planner aborting its own transaction is routine; an applier aborting it is not.
    const own = (await call("POST", S("/transactions"), keys.planner!, {})).json.id;
    expect((await call("POST", S(`/transactions/${own}/abort`), keys.planner!, { reason: "changed my mind" })).status).toBe(200);
    const other = (await call("POST", S("/transactions"), keys.planner!, {})).json.id;
    const ab = await call("POST", S(`/transactions/${other}/abort`), keys.applier!, { reason: "stale" });
    expect(ab.status).toBe(200);
    expect(ab.headers.get("x-tg-audit")).toBeNull();

    // Refused actions are not recorded.
    expect((await call("DELETE", "/acme/team-b-1", keys.applier!)).status).toBe(403);
    expect((await call("DELETE", "/acme/no-such-state", keys.admin!)).status).toBe(404);
    expect((await call("DELETE", "/acme/team-b-1", keys.admin!)).status).toBe(200);

    const events = (await audit()).filter((e) => e.target === "team-b-1/default" || e.target === "no-such-state/default").reverse();
    expect(events.map((e) => [e.action, e.actor])).toEqual([
      ["state.retention", `admin (${ids.admin})`],
      ["state.prune", `admin (${ids.admin})`],
      ["tx.abort", `applier (${ids.applier})`],
      ["state.delete", `admin (${ids.admin})`],
    ]);
    expect(events[0]!.detail).toBe(JSON.stringify({ keep_versions: 5 }));
    expect(events[1]!.detail).toContain("deleted 0 revisions");
    expect(events[2]!.detail).toBe(`${other}: stale`);
  });
});
