// Requests that try to reach an operation other than the one their path
// names: encoded path segments, repeated query parameters, client-supplied
// internal headers, and calls made straight to a state object.

import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT_KEY, startServer } from "./server";

let mf: Miniflare;
let url: string;
const keys: Record<string, string> = {};
const ROLES = ["viewer", "planner", "applier", "admin"] as const;
const SECRET = "hunter2";
const OUT_SECRET = "out-secret";

interface Res {
  status: number;
  text: string;
  json: any;
}

/** Sends key as a bearer token, or as the password of Basic authentication when basic is set, as the HTTP backend does. */
async function call(method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}, basic = false): Promise<Res> {
  const auth = basic ? `Basic ${Buffer.from(`tofugraph:${key}`).toString("base64")}` : `Bearer ${key}`;
  const r = await fetch(url + path, {
    method,
    headers: { authorization: auth, ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, text, json };
}

function stateFile(lineage: string, serial: number, value: string) {
  return {
    version: 4,
    terraform_version: "1.13.11",
    serial,
    lineage,
    outputs: { pw: { value: OUT_SECRET, type: "string", sensitive: true } },
    resources: [
      {
        mode: "managed",
        type: "terraform_data",
        name: "a",
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { v: value, secret: SECRET }, sensitive_attributes: [[{ type: "get_attr", value: "secret" }]] }],
      },
    ],
  };
}

const S = (state: string, rest = "") => `/api/v1/states/acme/${state}/default${rest}`;
let txId = "";

/**
 * Everything the attacks below could change, read with the root key: the
 * state, its history, its pending transaction, a held lock, the tenant's
 * keys and retention. Tests that change things on purpose use their own
 * states, so this stays the same whatever order the tests run in.
 */
async function snapshot() {
  const meta = await call("GET", S("s"), ROOT_KEY);
  const revs = await call("GET", S("s", "/revisions"), ROOT_KEY);
  const res = await call("GET", S("s", "/resources?show_sensitive=true"), ROOT_KEY);
  const live = await call("GET", "/acme/s", ROOT_KEY);
  const tx = await call("GET", S("s", `/transactions/${txId}`), ROOT_KEY);
  const txs = await call("GET", S("s", "/transactions"), ROOT_KEY);
  const plan = await call("GET", S("s", `/transactions/${txId}/plan`), ROOT_KEY);
  const pending = await call("GET", S("s", `/transactions/${txId}/state`), ROOT_KEY);
  const locked = await call("GET", S("locked", "/lock"), ROOT_KEY);
  const lockedMeta = await call("GET", S("locked"), ROOT_KEY);
  const tenantKeys = await call("GET", "/api/v1/tenants/acme/keys", ROOT_KEY);
  const adminKeys = await call("GET", "/api/v1/admin-keys", ROOT_KEY);
  const tenantRetention = await call("GET", "/api/v1/tenants/acme/retention", ROOT_KEY);
  const stateRetention = await call("GET", S("s", "/retention"), ROOT_KEY);
  const states = await call("GET", "/api/v1/tenants/acme/states?deleted=true", ROOT_KEY);
  return {
    meta: meta.json,
    revisions: revs.json.revisions.map((r: { number: number }) => r.number),
    values: res.json.resources.map((r: { attrs: { v: string; secret: string } }) => [r.attrs.v, r.attrs.secret]),
    live: live.text,
    tx: { status: tx.json.status, intent: tx.json.intent, log: tx.json.log.map((l: { message: string }) => l.message) },
    txs: txs.json.transactions.map((t: { id: string; status: string }) => `${t.id}:${t.status}`),
    plan: plan.text,
    pending: pending.text,
    lock: locked.json?.id,
    locked: lockedMeta.json,
    tenantKeys: tenantKeys.json.keys.map((k: { id: string; role: string }) => `${k.id}:${k.role}`),
    adminKeys: adminKeys.json.keys.length,
    tenantRetention: tenantRetention.json,
    stateRetention: stateRetention.json,
    states: states.json.states,
  };
}

beforeAll(async () => {
  ({ mf, url } = await startServer());
  expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  for (const role of ROLES) keys[role] = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name: role, role })).json.secret;
  for (const serial of [1, 2, 3]) expect((await call("POST", "/acme/s", keys.applier!, stateFile("L", serial, `v${serial}`))).status).toBe(200);
  expect((await call("POST", "/acme/locked", keys.applier!, stateFile("L2", 1, "x"))).status).toBe(200);
  expect((await call("LOCK", "/acme/locked/lock", keys.applier!, { ID: "lock-1", Who: "applier" })).status).toBe(200);
  txId = (await call("POST", S("s", "/transactions"), keys.planner!, {})).json.id;
  expect((await call("PUT", S("s", `/transactions/${txId}/plan`), keys.planner!, "PLAN-BYTES")).status).toBe(200);
});

afterAll(async () => {
  await mf?.dispose();
});

describe("encoded path segments", () => {
  const evil = JSON.stringify(stateFile("L", 9, "evil"));
  const attacks = (tx: string): [string, string, unknown?][] => [
    ["GET", S("s", "/x%2F..%2F..%2Fbackend%2Fdelete")],
    ["POST", S("s", "/x%2F..%2F..%2Fbackend%2Fdelete"), {}],
    ["GET", S("locked", "/x%2F..%2F..%2Fbackend%2Funlock")],
    ["POST", S("locked", "/transactions/x%2F..%2F..%2F..%2Fbackend%2Funlock"), {}],
    ["GET", S("s", "/resources%3Fshow_sensitive%3Dtrue")],
    ["GET", S("s", "/outputs%3Fshow_sensitive%3Dtrue")],
    ["GET", S("s", `/transactions/${tx}%2Fplan`)],
    ["PUT", S("s", `/transactions/${tx}%2Fplan`), "REPLACED"],
    ["POST", S("s", "/transactions/x%2F..%2F..%2F..%2Fbackend%2Fput"), evil],
    ["POST", S("s", "/transactions/x%5C..%5C..%5C..%5Cbackend%5Cput"), evil],
    ["POST", S("s", `/transactions/${tx}%2Fcommit`), {}],
    ["POST", S("s", `/transactions/${tx}%2Fabort`), {}],
    ["POST", S("s", "/transactions/x%2F..%2F..%2Fprune"), { keep_versions: 1 }],
    ["PUT", S("s", "/transactions/x%2F..%2F..%2Fretention"), { max_days: 1 }],
    ["PUT", S("s", `/transactions/${tx}%2Fintent`), { addresses: ["terraform_data.a"] }],
    ["GET", S("s", "/transactions/%2e%2e%2f%2e%2e%2fbackend%2fdelete")],
    ["GET", S("s", "/resources%23x")],
    ["GET", S("s", "/resources%00")],
    ["GET", "/api/v1/states/acme/%E0%A4%A/default"],
    ["GET", "/api/v1/states/acme/s//default"],
    ["GET", "/api/v1/tenants/acme%2Fkeys"],
    ["GET", "/api/v1/tenants/acme/audit%3Flimit%3D1"],
    ["POST", "/api/v1/tenants/acme/keys%2F..%2Fkeys", { name: "x", role: "admin" }],
    ["POST", "/api/v1/tenants/acme%ZZ/runs/x/claim", {}],
  ];

  for (const role of ROLES) {
    it(`gets 400 for every attack with a ${role} key, and changes nothing`, async () => {
      const before = await snapshot();
      for (const [method, path, body] of attacks(txId)) {
        const r = await call(method, path, keys[role]!, body);
        expect(r.status, `${role} ${method} ${path}: ${r.text.slice(0, 200)}`).toBe(400);
        expect(r.text).not.toContain(SECRET);
        expect(r.text).not.toContain(OUT_SECRET);
        expect(r.text).not.toContain("PLAN-BYTES");
      }
      expect(await snapshot()).toEqual(before);
    });
  }

  it("gets 400 when any slash of any route is encoded, for every role, and changes nothing", async () => {
    const before = await snapshot();
    const routes: [string, string][] = [
      ["GET", "whoami"],
      ["GET", "tenants"],
      ["POST", "tenants"],
      ["GET", "admin-keys"],
      ["DELETE", "admin-keys/ID"],
      ["GET", "github"],
      ["POST", "github/setup"],
      ["GET", "agent/runs"],
      ["GET", "tenants/acme/keys"],
      ["DELETE", "tenants/acme/keys/ID"],
      ["PUT", "tenants/acme/retention"],
      ["GET", "tenants/acme/states"],
      ["GET", "tenants/acme/audit"],
      ["GET", "tenants/acme/resources"],
      ["GET", "tenants/acme/resources/summary"],
      ["PUT", "tenants/acme/orchestration"],
      ["GET", "tenants/acme/github"],
      ["POST", "tenants/acme/github/install"],
      ["GET", "tenants/acme/github/workflow"],
      ["GET", "tenants/acme/agents"],
      ["GET", "tenants/acme/runs/ID"],
      ["POST", "tenants/acme/runs/ID/claim"],
      ["POST", "tenants/acme/runs/ID/heartbeat"],
      ["POST", "tenants/acme/runs/ID/report"],
      ["GET", "states/acme/s/default/revisions/1"],
      ["GET", "states/acme/s/default/outputs"],
      ["GET", "states/acme/s/default/lock"],
      ["PUT", "states/acme/s/default/retention"],
      ["POST", "states/acme/s/default/prune"],
      ["POST", "states/acme/s/default/transactions"],
      ["PUT", "states/acme/s/default/transactions/TX/intent"],
      ["POST", "states/acme/s/default/transactions/TX/commit"],
      ["POST", "states/acme/s/default/transactions/TX/abort"],
      ["GET", "states/acme/s/default/transactions/TX/state"],
      ["GET", "states/acme/s/default/transactions/TX/plan"],
      ["PUT", "states/acme/s/default/transactions/TX/plan"],
    ];
    for (const role of ROLES) {
      for (const [method, route] of routes) {
        const segs = route.replace("TX", txId).split("/");
        for (let i = 1; i < segs.length; i++) {
          for (const slash of ["%2F", "%2f", "%252F"]) {
            const path = `/api/v1/${segs.slice(0, i).join("/")}${slash}${segs.slice(i).join("/")}`;
            const r = await call(method, path, keys[role]!, method === "GET" ? undefined : {});
            expect(r.status, `${role} ${method} ${path}: ${r.text.slice(0, 200)}`).toBe(400);
          }
        }
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("leave the state, its history, the lock, the transaction and its plan as they were set up", async () => {
    const snap = await snapshot();
    expect(snap).toMatchObject({
      meta: expect.objectContaining({ deleted: false, revision: 3, instances: 1, retention: null }),
      revisions: [3, 2, 1],
      values: [["v3", SECRET]],
      tx: { status: "open", intent: null, log: ["opened on revision 3", expect.stringMatching(/^plan file saved \(10 bytes, sha256 [0-9a-f]{64}\)$/)] },
      plan: "PLAN-BYTES",
      lock: "lock-1",
      adminKeys: 0,
    });
    expect(snap.tenantRetention).toEqual({ policy: {} });
    expect(snap.stateRetention).toEqual({ policy: null });
    expect(snap.tenantKeys.map((k: string) => k.split(":")[1])).toEqual(["viewer", "planner", "applier", "admin"]);
  });

  it("still serves the plain routes", async () => {
    expect((await call("GET", S("s") + "/", keys.viewer!)).status).toBe(200);
    expect((await call("GET", S("s", "/revisions/2"), keys.viewer!)).status).toBe(200);
    expect((await call("GET", S("s", `/transactions/${txId}/plan`), keys.planner!)).text).toBe("PLAN-BYTES");
    expect((await call("GET", S("s", `/transactions/${txId}/plan?show_sensitive=true`), keys.planner!)).text).toBe("PLAN-BYTES");
    expect((await call("GET", S("s", `/transactions/${txId}/plan`), keys.viewer!)).status).toBe(403);
    expect((await call("GET", "/api/v1/tenants/acme/keys/", keys.admin!)).status).toBe(200);
  });
});

describe("transaction ids in the password", () => {
  it("are refused unless they are ids, so a write cannot fall back to the live state", async () => {
    const before = await snapshot();
    for (const role of ROLES) {
      for (const bad of ["", " ", "  ", "\t", "a b", "../x", "x/y", "x#y", "x%2Fy", "a".repeat(65)]) {
        for (const [method, path, body] of [
          ["POST", "/acme/s", stateFile("L", 9, "evil")],
          ["GET", "/acme/s"],
          ["LOCK", "/acme/locked/lock", { ID: "x" }],
          ["UNLOCK", "/acme/locked/lock", { ID: "lock-1" }],
          ["DELETE", "/acme/s"],
        ] as [string, string, unknown?][]) {
          const r = await call(method, path, `${keys[role]!}#${bad}`, body, {}, true);
          expect(r.status, `${role} ${method} ${path} with #${JSON.stringify(bad)}: ${r.text.slice(0, 200)}`).toBe(400);
          expect(r.text).not.toContain(SECRET);
        }
      }
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("routes outside a state", () => {
  it("match exactly too", async () => {
    const before = await snapshot();
    for (const [method, path, body] of [
      ["GET", "/api/v1/whoami/x"],
      ["GET", "/api/v1/tenants/acme/retention/x"],
      ["PUT", "/api/v1/tenants/acme/retention/x", { keep_days: 1 }],
      ["GET", "/api/v1/tenants/acme/audit/x"],
      ["GET", "/api/v1/tenants/acme/resources/summary/x"],
      ["GET", "/api/v1/tenants/acme/states/x"],
      ["GET", "/api/v1/tenants/acme/agents/x"],
      ["PUT", "/api/v1/tenants/acme/orchestration/x", {}],
      ["POST", "/api/v1/tenants/acme/keys/x", { name: "x", role: "admin" }],
      ["GET", "/api/v1/tenants/acme/runs/x/y"],
      ["GET", "/api/v1/admin-keys/x/y"],
    ] as [string, string, unknown?][]) {
      const r = await call(method, path, ROOT_KEY, body);
      expect(r.status, `${method} ${path}: ${r.text.slice(0, 200)}`).toBe(404);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("agent endpoints", () => {
  it("follow the same path rule, before the key is checked", async () => {
    for (const path of ["/api/v1/agent/runs%2F..", "/api/v1/agent/connect%3Fx", "/api/v1/agent/%E0%A4%A", "/api/v1/agent//runs"]) {
      const r = await fetch(url + path);
      expect(r.status, path).toBe(400);
    }
    expect((await fetch(url + "/api/v1/agent/runs")).status).toBe(401);
  });
});

describe("paths that are longer or shorter than a route", () => {
  it("match no route, for every role, and change nothing", async () => {
    const before = await snapshot();
    const paths: [string, string, unknown?][] = [
      ["GET", S("s", `/transactions/${txId}/plan/x`)],
      ["GET", S("s", `/transactions/${txId}/plan/plan`)],
      ["GET", S("s", `/transactions/${txId}/plan/`) + "x"],
      ["GET", S("s", `/transactions/${txId}/state/x`)],
      ["GET", S("s", "/outputs/x?show_sensitive=true")],
      ["GET", S("s", "/meta/x")],
      ["GET", S("s", "/revisions/1/x")],
      ["PUT", S("s", `/transactions/${txId}/plan/x`), "REPLACED"],
      ["PUT", S("s", `/transactions/${txId}/intent/x`), { addresses: ["terraform_data.a"] }],
      ["POST", S("s", `/transactions/${txId}/commit/x`), {}],
      ["POST", S("s", `/transactions/${txId}/abort/x`), {}],
      ["POST", S("s", "/prune/x"), { keep_versions: 1 }],
      ["PUT", S("s", "/retention/x"), { max_days: 1 }],
      ["DELETE", S("s", `/transactions/${txId}`)],
      ["HEAD", S("s", `/transactions/${txId}/plan`)],
    ];
    for (const role of ROLES) {
      for (const [method, path, body] of paths) {
        const r = await call(method, path, keys[role]!, body);
        expect(r.status, `${role} ${method} ${path}: ${r.text.slice(0, 200)}`).toBe(404);
        expect(r.text).not.toContain("PLAN-BYTES");
        expect(r.text).not.toContain(OUT_SECRET);
      }
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("repeated query parameters", () => {
  it("cannot unmask sensitive values for a viewer", async () => {
    for (const path of [S("s", "/resources"), S("s", "/outputs"), "/api/v1/tenants/acme/resources?state=s"]) {
      const sep = path.includes("?") ? "&" : "?";
      const hidden = await call("GET", `${path}${sep}show_sensitive=false&show_sensitive=true`, keys.viewer!);
      expect(hidden.status, path).toBe(200);
      expect(hidden.text, path).not.toContain(SECRET);
      expect(hidden.text, path).not.toContain(OUT_SECRET);
      // The masked values are there, so the test does not pass on an empty answer.
      if (path.includes("outputs")) expect(hidden.json.outputs).toEqual([expect.objectContaining({ name: "pw", sensitive: true, value: "(sensitive)" })]);
      else expect(hidden.json.resources).toEqual([expect.objectContaining({ attrs: expect.objectContaining({ v: "v3", secret: "(sensitive)" }) })]);
      expect((await call("GET", `${path}${sep}show_sensitive=true&show_sensitive=false`, keys.viewer!)).status, path).toBe(403);
    }
    const tenantShown = await call("GET", "/api/v1/tenants/acme/resources?state=s&show_sensitive=true&show_sensitive=false", keys.applier!);
    expect(tenantShown.json.resources).toEqual([expect.objectContaining({ attrs: expect.objectContaining({ v: "v3", secret: SECRET }) })]);
    const shown = await call("GET", `${S("s", "/outputs")}?show_sensitive=true&show_sensitive=false`, keys.applier!);
    expect(shown.status).toBe(200);
    expect(shown.text).toContain(OUT_SECRET);
    const found = await call("GET", `${S("s", "/resources")}?show_sensitive=true&show_sensitive=false`, keys.applier!);
    expect(found.status).toBe(200);
    expect(found.text).toContain(SECRET);
    const masked = await call("GET", `${S("s", "/resources")}?show_sensitive=false&show_sensitive=true`, keys.applier!);
    expect(masked.status).toBe(200);
    expect(masked.text).not.toContain(SECRET);
  });
});

describe("internal headers sent by a client", () => {
  it("are ignored", async () => {
    // This test writes, so it has a state and a transaction of its own.
    expect((await call("POST", "/acme/hdr", keys.applier!, stateFile("H", 1, "h1"))).status).toBe(200);
    const hTx = (await call("POST", S("hdr", "/transactions"), keys.planner!, {})).json.id;
    // A write with x-tg-tx goes to the live state, not into the transaction.
    const before = (await call("GET", S("hdr"), keys.admin!)).json.revision;
    const staged = (await call("GET", S("hdr", `/transactions/${hTx}/state`), keys.admin!)).text;
    const log = (await call("GET", S("hdr", `/transactions/${hTx}`), keys.admin!)).json.log;
    const w = await call("POST", "/acme/hdr", keys.applier!, stateFile("H", 2, "h2"), { "x-tg-tx": hTx });
    expect(w.status).toBe(200);
    expect((await call("GET", S("hdr"), keys.admin!)).json.revision).toBe(before + 1);
    expect(JSON.parse((await call("GET", "/acme/hdr", keys.admin!)).text).resources[0].instances[0].attributes.v).toBe("h2");
    expect((await call("GET", S("hdr", `/transactions/${hTx}/state`), keys.admin!)).text).toBe(staged);
    expect((await call("GET", S("hdr", `/transactions/${hTx}`), keys.admin!)).json.log).toEqual(log);

    // A role or another state's name in the headers changes nothing.
    const asAdmin = { "x-tg-role": "admin", "x-tg-ref": JSON.stringify({ tenant: "acme", state: "locked", workspace: "default" }), "x-tg-actor": "someone else" };
    expect((await call("DELETE", "/acme/hdr", keys.viewer!, undefined, asAdmin)).status).toBe(403);
    const masked = await call("GET", S("hdr", "/outputs"), keys.viewer!, undefined, asAdmin);
    expect(masked.json.outputs).toEqual([expect.objectContaining({ name: "pw", value: "(sensitive)" })]);
    // A lower role in the headers does not reach the state object either: if it did, this write would get 403.
    const asViewer = { "x-tg-role": "viewer", "x-tg-ref": JSON.stringify({ tenant: "acme", state: "locked", workspace: "default" }), "x-tg-actor": "someone else" };
    expect((await call("POST", "/acme/hdr", keys.applier!, stateFile("H", 3, "h3"), asViewer)).status).toBe(200);
    expect(JSON.parse((await call("GET", "/acme/hdr", keys.admin!)).text).resources[0].instances[0].attributes.v).toBe("h3");
    const meta = (await call("GET", S("hdr"), keys.admin!)).json;
    expect(meta.state).toBe("hdr");
    const revs = (await call("GET", S("hdr", "/revisions?limit=1"), keys.admin!)).json.revisions;
    expect(revs[0].actor).toBe(`applier (${(await call("GET", "/api/v1/whoami", keys.applier!)).json.id})`);
    expect((await call("GET", S("locked"), keys.admin!)).json.revision).toBe(1);
  });
});

describe("a state object", () => {
  async function direct(path: string, init: RequestInit & { role?: string | null; tx?: string; state?: string; principal?: string } = {}): Promise<number> {
    const state = init.state ?? "s";
    const ns = await mf.getDurableObjectNamespace("STATE");
    const stub = ns.get(ns.idFromName(`acme/${state}/default`));
    const headers: Record<string, string> = { "x-tg-ref": JSON.stringify({ tenant: "acme", state, workspace: "default" }), "x-tg-actor": "test" };
    if (init.role !== null) headers["x-tg-role"] = init.role ?? "viewer";
    if (init.tx !== undefined) headers["x-tg-tx"] = init.tx;
    if (init.principal) headers["x-tg-principal"] = init.principal;
    const r = await stub.fetch(`https://state${path}`, { method: init.method ?? "GET", headers, body: init.body as string | undefined });
    await r.arrayBuffer();
    return r.status;
  }

  it("refuses a request without a role", async () => {
    expect(await direct("/api/meta", { role: null })).toBe(403);
    expect(await direct("/backend/get", { role: "superuser" })).toBe(403);
  });

  it("matches its routes exactly", async () => {
    expect(await direct(`/api/transactions/${txId}/plan/x`)).toBe(404);
    expect(await direct(`/api/transactions/${txId}/plan/x`, { role: "admin" })).toBe(404);
    expect(await direct(`/api/transactions/${txId}/state/x`, { role: "admin" })).toBe(404);
    expect(await direct("/api/outputs/x?show_sensitive=true")).toBe(404);
    expect(await direct(`/api/transactions/${txId}/commit/x`, { method: "POST", role: "admin", body: "{}" })).toBe(404);
    expect(await direct("/api/prune/x", { method: "POST", role: "admin", body: "{}" })).toBe(404);
  });

  it("refuses a transaction header that is not an id", async () => {
    const before = await snapshot();
    for (const tx of ["", " ", "../x", "a b"]) {
      for (const role of ROLES) {
        expect(await direct("/backend/put", { method: "POST", body: JSON.stringify(stateFile("L", 99, "evil")), role, tx }), `${role} ${JSON.stringify(tx)}`).toBe(400);
        expect(await direct("/backend/get", { role, tx })).toBe(400);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("checks the role against the operation it runs", async () => {
    const before = await snapshot();
    const evil = JSON.stringify(stateFile("L", 99, "evil"));
    expect(await direct("/api/meta")).toBe(200);
    expect(await direct("/backend/get")).toBe(200);
    expect(await direct("/backend/delete", { method: "POST" })).toBe(403);
    expect(await direct("/backend/delete", { method: "GET" })).toBe(405);
    expect(await direct("/backend/unlock", { method: "POST", body: "" })).toBe(403);
    expect(await direct("/backend/put", { method: "POST", body: evil })).toBe(403);
    expect(await direct("/backend/put", { method: "POST", body: evil, role: "planner" })).toBe(403);
    expect(await direct("/backend/delete", { method: "POST", role: "applier" })).toBe(403);
    expect(await direct("/api/resources?show_sensitive=true")).toBe(403);
    expect(await direct("/api/outputs?show_sensitive=true", { role: "planner" })).toBe(403);
    expect(await direct(`/api/transactions/${txId}/plan`)).toBe(403);
    expect(await direct(`/api/transactions/${txId}/commit`, { method: "POST", role: "planner", body: "{}" })).toBe(403);
    expect(await direct("/api/prune", { method: "POST", role: "applier", body: "{}" })).toBe(403);
    expect(await direct("/api/retention", { method: "PUT", role: "applier", body: "{}" })).toBe(403);
    expect(await direct("/backend/delete", { method: "POST", role: "admin", tx: txId })).toBe(405);
    expect(await direct("/backend/nothing", { method: "POST", role: "admin" })).toBe(404);
    expect(await direct("/backend/get/extra", { role: "admin" })).toBe(404);
    expect(await snapshot()).toEqual(before);
  });

  it("writes a transaction's state for the plan permission and the key that opened it, and leaves the live state alone", async () => {
    // This test writes, so it has a state and a transaction of its own.
    expect((await call("POST", "/acme/d", keys.applier!, stateFile("D", 1, "d1"))).status).toBe(200);
    const dTx = (await call("POST", S("d", "/transactions"), keys.planner!, {})).json.id;
    const live = (await call("GET", "/acme/d", keys.admin!)).text;
    const planner = (await call("GET", "/api/v1/whoami", keys.planner!)).json.id;
    const write = (principal?: string) =>
      direct("/backend/put", { method: "POST", body: JSON.stringify(stateFile("D", 2, "in-tx")), role: "planner", tx: dTx, state: "d", principal });
    expect(await write()).toBe(403);
    expect(await write("someone-else")).toBe(403);
    expect(await write(planner)).toBe(200);
    expect((await call("GET", "/acme/d", keys.admin!)).text).toBe(live);
    expect(JSON.parse((await call("GET", S("d", `/transactions/${dTx}/state`), keys.admin!)).text).resources[0].instances[0].attributes.v).toBe("in-tx");
  });
});
