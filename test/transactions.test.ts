// Who may use a transaction, and what happens to one that an apply may have
// changed: it is kept until someone commits it or discards it on purpose.

import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ROOT_KEY, startServer } from "./server";
import { until } from "./harness";

interface Res {
  status: number;
  text: string;
  json: any;
}

function client(url: () => string) {
  return async (method: string, path: string, key: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const r = await fetch(url() + path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...headers },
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
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function stateFile(serial: number, values: Record<string, string>) {
  return {
    version: 4,
    terraform_version: "1.13.11",
    serial,
    lineage: "L",
    outputs: {},
    resources: Object.entries(values).map(([name, v]) => ({
      mode: "managed",
      type: "terraform_data",
      name,
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { input: v } }],
    })),
  };
}

/** A server with tenant acme and one key per role, plus a second planner. */
async function setup(vars: Record<string, string> = {}) {
  const { mf, url } = await startServer(vars);
  const call = client(() => url);
  expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "acme" })).status).toBe(201);
  const keys: Record<string, string> = {};
  for (const [name, role] of [
    ["viewer", "viewer"],
    ["planner", "planner"],
    ["planner2", "planner"],
    ["applier", "applier"],
    ["admin", "admin"],
  ] as const) {
    keys[name] = (await call("POST", "/api/v1/tenants/acme/keys", ROOT_KEY, { name, role })).json.secret;
  }
  return { mf, url, call, keys };
}

const S = (rest = "") => `/api/v1/states/acme/s/default${rest}`;
const T = (id: string, rest = "") => S(`/transactions/${id}${rest}`);

describe("transaction owners", () => {
  let mf: Miniflare;
  let call: ReturnType<typeof client>;
  let keys: Record<string, string>;
  let tx = "";

  beforeAll(async () => {
    ({ mf, call, keys } = await setup());
    expect((await call("POST", "/acme/s", keys.applier!, stateFile(1, { a: "a1", b: "b1" }))).status).toBe(200);
    const t = await call("POST", S("/transactions"), keys.planner!, { label: "mine" });
    expect(t.status).toBe(201);
    tx = t.json.id;
    expect(t.json.owner).toBe((await call("GET", "/api/v1/whoami", keys.planner!)).json.id);
    expect((await call("PUT", T(tx, "/intent"), keys.planner!, { addresses: ["terraform_data.a"] })).status).toBe(200);
    expect((await call("PUT", T(tx, "/plan"), keys.planner!, "PLAN-1")).status).toBe(200);
  });

  afterAll(() => mf?.dispose());

  it("refuses another planner key everything but the transaction's metadata", async () => {
    const other = keys.planner2!;
    expect((await call("GET", T(tx), other)).status).toBe(200);
    expect((await call("GET", S("/transactions"), other)).status).toBe(200);
    for (const [method, path, body] of [
      ["GET", T(tx, "/plan")],
      ["PUT", T(tx, "/plan"), "REPLACED"],
      ["PUT", T(tx, "/intent"), { addresses: ["terraform_data.b"] }],
      ["GET", T(tx, "/state")],
      ["POST", T(tx, "/abort"), {}],
      ["POST", T(tx, "/abort"), { discard_state: true }],
    ] as [string, string, unknown?][]) {
      const r = await call(method, path, other, body);
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(403);
      expect(r.text).not.toContain("PLAN-1");
    }
    // Nor through the backend with KEY#TXID.
    const asOther = `${other}#${tx}`;
    expect((await call("GET", "/acme/s", asOther)).status).toBe(403);
    expect((await call("POST", "/acme/s", asOther, stateFile(2, { a: "evil", b: "b1" }))).status).toBe(403);
    expect((await call("LOCK", "/acme/s/lock", asOther, { ID: "x" })).status).toBe(403);
    const t = (await call("GET", T(tx), keys.admin!)).json;
    expect(t.status).toBe("open");
    expect(t.intent).toEqual(["terraform_data.a"]);
    expect((await call("GET", T(tx, "/plan"), keys.applier!)).text).toBe("PLAN-1");
  });

  it("lets the owner and appliers use it", async () => {
    expect((await call("GET", T(tx, "/plan"), keys.planner!)).text).toBe("PLAN-1");
    expect((await call("GET", "/acme/s", `${keys.planner!}#${tx}`)).status).toBe(200);
    expect((await call("GET", T(tx, "/state"), keys.applier!)).status).toBe(200);
    // A viewer cannot read a transaction's pending state, which holds the same secrets as the state.
    expect((await call("GET", T(tx, "/state"), keys.viewer!)).status).toBe(403);
  });

  it("lets only an admin open a transaction for another key", async () => {
    expect((await call("POST", S("/transactions"), keys.planner!, { owner: "someone" })).status).toBe(403);
    expect((await call("POST", S("/transactions"), keys.applier!, { owner: "someone" })).status).toBe(403);
    const t = await call("POST", S("/transactions"), keys.admin!, { owner: "run:abc" });
    expect(t.status).toBe(201);
    expect(t.json.owner).toBe("run:abc");
    expect((await call("POST", T(t.json.id, "/abort"), keys.admin!, {})).status).toBe(200);
  });

  it("cannot be reached from another workspace, another tenant or with internal headers", async () => {
    // The same id names no transaction in another workspace of the state.
    expect((await call("GET", `/api/v1/states/acme/s/w2/transactions/${tx}`, keys.admin!)).status).toBe(404);
    expect((await call("GET", "/acme/s/w2", `${keys.applier!}#${tx}`)).status).toBe(404);
    expect((await call("GET", `/api/v1/states/acme/s/w2/transactions/${tx}/plan`, keys.admin!)).status).toBe(404);
    // A key of another tenant, even its admin, reaches nothing in this one.
    expect((await call("POST", "/api/v1/tenants", ROOT_KEY, { name: "other" })).status).toBe(201);
    const foreign = (await call("POST", "/api/v1/tenants/other/keys", ROOT_KEY, { name: "admin", role: "admin" })).json.secret;
    for (const [method, path, body] of [
      ["GET", T(tx)],
      ["GET", T(tx, "/plan")],
      ["PUT", T(tx, "/plan"), "REPLACED"],
      ["POST", T(tx, "/abort"), {}],
      ["POST", T(tx, "/commit"), {}],
      ["GET", "/acme/s"],
    ] as [string, string, unknown?][]) {
      expect((await call(method, path, foreign, body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await call("GET", "/acme/s", `${foreign}#${tx}`)).status).toBe(403);
    // Internal headers a client sends do not make another key the owner, or raise its role.
    const owner = (await call("GET", "/api/v1/whoami", keys.planner!)).json.id;
    const forged = { "x-tg-principal": owner, "x-tg-role": "admin", "x-tg-bound-tx": tx };
    expect((await call("GET", T(tx, "/plan"), keys.planner2!, undefined, forged)).status).toBe(403);
    expect((await call("PUT", T(tx, "/plan"), keys.planner2!, "REPLACED", forged)).status).toBe(403);
    expect((await call("GET", "/acme/s", `${keys.planner2!}#${tx}`, undefined, forged)).status).toBe(403);
    // Nor do they bind a key to a transaction: an applier still reaches the live state.
    expect((await call("GET", "/acme/s", keys.applier!, undefined, { "x-tg-bound-tx": tx })).status).toBe(200);
    expect((await call("GET", T(tx, "/plan"), keys.applier!)).text).toBe("PLAN-1");
  });

  it("freezes the plan and the intent", async () => {
    const t = await call("POST", S("/transactions"), keys.planner!, {});
    const id = t.json.id;
    const intentSha = sha256(JSON.stringify(["terraform_data.b"]));
    // Both digests are required.
    expect((await call("POST", T(id, "/freeze"), keys.admin!, {})).status).toBe(400);
    expect((await call("POST", T(id, "/freeze"), keys.admin!, { plan_sha256: "0".repeat(64) })).status).toBe(400);
    expect((await call("POST", T(id, "/freeze"), keys.admin!, { plan_sha256: "0".repeat(64), intent_sha256: intentSha })).status).toBe(409); // no plan yet
    expect((await call("PUT", T(id, "/intent"), keys.planner!, { addresses: ["terraform_data.b"] })).status).toBe(200);
    const saved = await call("PUT", T(id, "/plan"), keys.planner!, "PLAN-2");
    const sha = saved.json.plan_sha256;
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect((await call("POST", T(id, "/freeze"), keys.applier!, { plan_sha256: sha, intent_sha256: intentSha })).status).toBe(403);
    expect((await call("POST", T(id, "/freeze"), keys.admin!, { plan_sha256: "0".repeat(64), intent_sha256: intentSha })).status).toBe(409);
    // The intent must be the one the run planned: here someone else's change to it is refused.
    expect((await call("POST", T(id, "/freeze"), keys.admin!, { plan_sha256: sha, intent_sha256: sha256(JSON.stringify(["terraform_data.a"])) })).status).toBe(409);
    const frozen = await call("POST", T(id, "/freeze"), keys.admin!, { plan_sha256: sha, intent_sha256: intentSha });
    expect(frozen.status, frozen.text).toBe(200);
    expect(frozen.json.frozen).toBe(true);
    // Nobody can replace the plan or the intent now, and the owner can no longer change the transaction.
    for (const key of [keys.planner!, keys.applier!, keys.admin!]) {
      expect((await call("PUT", T(id, "/plan"), key, "REPLACED")).status).toBeGreaterThanOrEqual(403);
      expect((await call("PUT", T(id, "/intent"), key, { addresses: ["terraform_data.a", "terraform_data.b"] })).status).toBeGreaterThanOrEqual(403);
    }
    expect((await call("POST", "/acme/s", `${keys.planner!}#${id}`, stateFile(2, { a: "a1", b: "evil" }))).status).toBe(403);
    expect((await call("POST", T(id, "/abort"), keys.planner!, {})).status).toBe(403);
    expect((await call("GET", T(id, "/plan"), keys.applier!)).text).toBe("PLAN-2");
    const after = (await call("GET", T(id), keys.viewer!)).json;
    expect(after.intent).toEqual(["terraform_data.b"]);
    expect(after.plan_sha256).toBe(sha);
    expect((await call("POST", T(id, "/abort"), keys.applier!, { reason: "test done" })).status).toBe(200);
    expect((await call("GET", T(id), keys.viewer!)).json.log.map((l: { message: string }) => l.message)).toContain("aborted by applier (" + (await call("GET", "/api/v1/whoami", keys.applier!)).json.id + "): test done");
  });
});

describe("plan files", () => {
  let mf: Miniflare;
  let url = "";
  let call: ReturnType<typeof client>;
  let keys: Record<string, string>;

  beforeAll(async () => {
    ({ mf, url, call, keys } = await setup());
  });

  afterAll(() => mf?.dispose());

  it("never mixes two plans when the plan is replaced while it is read", { timeout: 60_000 }, async () => {
    const id = (await call("POST", S("/transactions"), keys.planner!, {})).json.id as string;
    const size = 24 * 1024 * 1024;
    const put = (fill: number) =>
      fetch(url + T(id, "/plan"), { method: "PUT", headers: { authorization: `Bearer ${keys.planner!}` }, body: new Uint8Array(size).fill(fill) });
    expect((await put(1)).status).toBe(200);
    const res = await fetch(url + T(id, "/plan"), { headers: { authorization: `Bearer ${keys.planner!}` } });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value![0]).toBe(1);
    expect((await put(2)).status).toBe(200);
    // The rest of the download either fails or holds only the first plan's bytes.
    let got = first.value!.length;
    let mixed = false;
    let failed = false;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        got += r.value.length;
        if (r.value.some((b) => b !== 1)) mixed = true;
      }
    } catch {
      failed = true;
    }
    expect(mixed).toBe(false);
    expect(failed || got === size).toBe(true);
    // A download that starts now gets the new plan whole.
    const fresh = new Uint8Array(await (await fetch(url + T(id, "/plan"), { headers: { authorization: `Bearer ${keys.planner!}` } })).arrayBuffer());
    expect(fresh.length).toBe(size);
    expect(fresh.every((b) => b === 2)).toBe(true);
  });
});

describe("a transaction that an apply may have changed", () => {
  let mf: Miniflare;
  let call: ReturnType<typeof client>;
  let keys: Record<string, string>;

  beforeAll(async () => {
    ({ mf, call, keys } = await setup());
    expect((await call("POST", "/acme/s", keys.applier!, stateFile(1, { a: "a1", b: "b1" }))).status).toBe(200);
  });

  afterAll(() => mf?.dispose());

  async function open(addresses: string[]) {
    const id = (await call("POST", S("/transactions"), keys.planner!, {})).json.id as string;
    expect((await call("PUT", T(id, "/intent"), keys.planner!, { addresses })).status).toBe(200);
    return id;
  }

  it("is not aborted while it holds applied state, unless an applier discards it", async () => {
    const id = await open(["terraform_data.a", "terraform_data.n"]);
    // The apply writes a state with a new resource n.
    expect((await call("POST", "/acme/s", `${keys.applier!}#${id}`, stateFile(2, { a: "a2", b: "b1", n: "new" }))).status).toBe(200);
    // An applier's write starts the apply and freezes the transaction, so its owner, a planner, can no longer change it.
    expect((await call("POST", T(id, "/abort"), keys.planner!, { reason: "a newer commit was pushed" })).status).toBe(403);
    expect((await call("GET", T(id), keys.viewer!)).json.apply_started_at).not.toBeNull();
    // An applier and an admin are refused too: the apply may have changed resources.
    for (const key of [keys.applier!, keys.admin!]) {
      const r = await call("POST", T(id, "/abort"), key, { reason: "a newer commit was pushed" });
      expect(r.status, r.text).toBe(409);
    }
    // Another planner may not touch it at all.
    expect((await call("POST", T(id, "/abort"), keys.planner2!, {})).status).toBe(403);
    const refused = await call("POST", T(id, "/abort"), keys.admin!, {});
    expect(refused.json.applied).toBe("state");
    expect(refused.json.error).toContain("--discard-state");
    // Its reservations still hold.
    const other = (await call("POST", S("/transactions"), keys.planner2!, {})).json.id;
    expect((await call("PUT", T(other, "/intent"), keys.planner2!, { addresses: ["terraform_data.n"] })).status).toBe(409);
    // The owner, a planner, cannot discard it.
    expect((await call("POST", T(id, "/abort"), keys.planner!, { discard_state: true })).status).toBe(403);
    const discarded = await call("POST", T(id, "/abort"), keys.applier!, { discard_state: true, reason: "nothing was created" });
    expect(discarded.status, discarded.text).toBe(200);
    expect(discarded.json.status).toBe("aborted");
    // What it held stays readable.
    const held = await call("GET", T(id, "/state"), keys.applier!);
    expect(held.status).toBe(200);
    expect(held.text).toContain('"new"');
    expect((await call("PUT", T(other, "/intent"), keys.planner2!, { addresses: ["terraform_data.n"] })).status).toBe(200);
    expect((await call("POST", T(other, "/abort"), keys.planner2!, {})).status).toBe(200);
  });

  it("checks before the apply that the plan can still be committed, and marks the apply as started", async () => {
    const id = await open(["terraform_data.a"]);
    const stale = await open(["terraform_data.b"]);
    // A plain write changes b after stale was planned.
    expect((await call("POST", "/acme/s", keys.applier!, stateFile(3, { a: "a1", b: "b3" }))).status).toBe(200);
    const refused = await call("POST", T(stale, "/applying"), keys.applier!, {});
    expect(refused.status).toBe(409);
    expect(refused.json.conflicts).toEqual([expect.objectContaining({ address: "terraform_data.b", reason: "committed" })]);
    expect((await call("GET", T(stale), keys.viewer!)).json.apply_started_at).toBeNull();
    expect((await call("POST", T(stale, "/abort"), keys.planner!, {})).status).toBe(200);

    expect((await call("POST", T(id, "/applying"), keys.planner!, {})).status).toBe(403);
    const started = await call("POST", T(id, "/applying"), keys.applier!, {});
    expect(started.status, started.text).toBe(200);
    expect(started.json.apply_started_at).not.toBeNull();
    expect(started.json.frozen).toBe(true);
    // No state was written yet, but the apply may already have changed resources.
    const r = await call("POST", T(id, "/abort"), keys.admin!, {});
    expect(r.status).toBe(409);
    expect(r.json.applied).toBe("apply");
    // Committing it works as usual.
    expect((await call("POST", "/acme/s", `${keys.applier!}#${id}`, stateFile(4, { a: "a4", b: "b3" }))).status).toBe(200);
    const c = await call("POST", T(id, "/commit"), keys.applier!, {});
    expect(c.status, c.text).toBe(200);
    expect(c.json.status).toBe("committed");
  });

  it("starts an apply once", async () => {
    const id = await open(["terraform_data.b"]);
    expect((await call("POST", T(id, "/applying"), keys.applier!, {})).status).toBe(200);
    const again = await call("POST", T(id, "/applying"), keys.applier!, {});
    expect(again.status).toBe(409);
    expect(again.json.applied).toBe("apply");
    // An apply that wrote no state is not committed: what it changed would be lost. A lock on the state does not hide that.
    expect((await call("LOCK", "/acme/s/lock", keys.applier!, { ID: "held" })).status).toBe(200);
    const c = await call("POST", T(id, "/commit"), keys.applier!, {});
    expect(c.status, c.text).toBe(409);
    expect(c.json.applied).toBe("apply");
    expect((await call("UNLOCK", "/acme/s/lock", keys.applier!, { ID: "held" })).status).toBe(200);
    const t = (await call("GET", T(id), keys.viewer!)).json;
    expect(t).toMatchObject({ status: "open", applied: "apply", intent: ["terraform_data.b"] });
    // Once someone made sure it changed nothing, an applier discards it; there is no state to read.
    expect((await call("POST", T(id, "/abort"), keys.applier!, { discard_state: true })).status).toBe(200);
    expect((await call("GET", T(id, "/state"), keys.applier!)).status).toBe(410);
  });

  it("does not take state written before its apply as the apply's", async () => {
    const id = await open(["terraform_data.b"]);
    // Its owner, a planner, writes a state of its own into the transaction.
    expect((await call("POST", "/acme/s", `${keys.planner!}#${id}`, stateFile(5, { a: "a4", b: "planner" }))).status).toBe(200);
    expect((await call("GET", T(id), keys.viewer!)).json).toMatchObject({ apply_started_at: null, applied: null });
    // Such a transaction is neither frozen for an apply nor applied.
    const saved = await call("PUT", T(id, "/plan"), keys.planner!, "PLAN-3");
    const digests = { plan_sha256: saved.json.plan_sha256, intent_sha256: sha256(JSON.stringify(["terraform_data.b"])) };
    expect((await call("POST", T(id, "/freeze"), keys.admin!, digests)).status).toBe(409);
    expect((await call("POST", T(id, "/applying"), keys.applier!, {})).status).toBe(409);
    expect((await call("GET", T(id), keys.viewer!)).json).toMatchObject({ apply_started_at: null, frozen: false });
    // Its owner may still drop it.
    expect((await call("POST", T(id, "/abort"), keys.planner!, {})).status).toBe(200);
    expect((await call("GET", S(), keys.viewer!)).json.revision).toBe(3);
  });

  it("answers a repeated commit with the committed transaction", async () => {
    const id = await open(["terraform_data.b"]);
    expect((await call("POST", T(id, "/applying"), keys.applier!, {})).status).toBe(200);
    expect((await call("POST", "/acme/s", `${keys.applier!}#${id}`, stateFile(6, { a: "a4", b: "b6" }))).status).toBe(200);
    const first = await call("POST", T(id, "/commit"), keys.applier!, {});
    expect(first.status, first.text).toBe(200);
    const second = await call("POST", T(id, "/commit"), keys.applier!, {});
    expect(second.status, second.text).toBe(200);
    expect(second.json).toMatchObject({ status: "committed", revision: first.json.revision });
    expect((await call("GET", T(id, "/state"), keys.applier!)).text).toContain('"b6"');
  });

  it("refuses to start an apply once the state was replaced by one with another lineage", async () => {
    const id = await open(["terraform_data.z"]);
    const head = (await call("GET", S(), keys.viewer!)).json;
    const replaced = await call("POST", "/acme/s", keys.applier!, { ...stateFile(head.serial + 1, { a: "a4", b: "b6" }), lineage: "L-other" });
    expect(replaced.status, replaced.text).toBe(200);
    const start = await call("POST", T(id, "/applying"), keys.applier!, {});
    expect(start.status, start.text).toBe(409);
    expect(start.json.error).toContain("the state was replaced after transaction");
    expect((await call("GET", T(id), keys.viewer!)).json.apply_started_at).toBeNull();
    expect((await call("POST", T(id, "/abort"), keys.planner!, {})).status).toBe(200);
    // Back to the lineage the other tests use.
    expect((await call("POST", "/acme/s", keys.applier!, stateFile(head.serial + 2, { a: "a4", b: "b6" }))).status).toBe(200);
  });

  it("refuses a transaction that began before its state was deleted and written again", async () => {
    const G = (rest = "") => `/api/v1/states/acme/gen/default${rest}`;
    expect((await call("POST", "/acme/gen", keys.applier!, stateFile(1, { a: "a1" }))).status).toBe(200);
    const id = (await call("POST", G("/transactions"), keys.planner!, {})).json.id;
    expect((await call("PUT", G(`/transactions/${id}/intent`), keys.planner!, { addresses: ["terraform_data.n"] })).status).toBe(200);
    expect((await call("DELETE", "/acme/gen", keys.admin!)).status).toBe(200);
    // Written again, with another lineage, past the revision the transaction began at.
    for (const serial of [1, 2]) {
      const r = await call("POST", "/acme/gen", keys.applier!, { ...stateFile(serial, { x: `x${serial}` }), lineage: "L2" });
      expect(r.status, r.text).toBe(200);
    }
    const start = await call("POST", G(`/transactions/${id}/applying`), keys.applier!, {});
    expect(start.status, start.text).toBe(409);
    expect(start.json.deleted).toBe(true);
    expect((await call("PUT", G(`/transactions/${id}/intent`), keys.planner!, { addresses: ["terraform_data.n"] })).status).toBe(409);
    expect((await call("POST", "/acme/gen", `${keys.applier!}#${id}`, { ...stateFile(3, { x: "x2", n: "new" }), lineage: "L2" })).status).toBe(200);
    expect((await call("POST", G(`/transactions/${id}/commit`), keys.applier!, {})).status).toBe(409);
    expect(JSON.parse((await call("GET", "/acme/gen", keys.admin!)).text).resources.map((r: { name: string }) => r.name)).toEqual(["x"]);
  });
});

describe("expiry", () => {
  let mf: Miniflare;
  let call: ReturnType<typeof client>;
  let keys: Record<string, string>;

  beforeAll(async () => {
    // Transactions live about two seconds.
    ({ mf, call, keys } = await setup({ TOFUGRAPH_TX_TTL_HOURS: String(2 / 3600) }));
    expect((await call("POST", "/acme/s", keys.applier!, stateFile(1, { a: "a1", b: "b1" }))).status).toBe(200);
  });

  afterAll(() => mf?.dispose());

  it("aborts a plan that was never applied, and keeps one with applied state for a person", async () => {
    const idle = (await call("POST", S("/transactions"), keys.planner!, {})).json.id;
    const applied = (await call("POST", S("/transactions"), keys.planner!, {})).json.id;
    expect((await call("PUT", T(applied, "/intent"), keys.planner!, { addresses: ["terraform_data.a"] })).status).toBe(200);
    expect((await call("POST", "/acme/s", `${keys.applier!}#${applied}`, stateFile(2, { a: "a2", b: "b1" }))).status).toBe(200);
    await until("the idle transaction to expire", async () => (await call("GET", T(idle), keys.viewer!)).json.status === "aborted", 20_000);
    const kept = await until(
      "the applied transaction to be marked",
      async () => {
        const t = (await call("GET", T(applied), keys.viewer!)).json;
        return t.attention && t;
      },
      20_000,
    );
    expect(kept.status).toBe("open");
    expect(kept.expires_at).toBeNull();
    expect(kept.attention).toContain("holds state written by an apply");
    expect((await call("GET", S("/transactions?status=open"), keys.viewer!)).json.transactions.map((t: { id: string }) => t.id)).toContain(applied);
    // It can still be committed.
    const c = await call("POST", T(applied, "/commit"), keys.applier!, {});
    expect(c.status, c.text).toBe(200);
    expect(c.json.attention).toBeNull();
    expect((await call("GET", S(), keys.viewer!)).json.revision).toBe(2);
  });

  it("records what the alarm prunes in the tenant's audit log", async () => {
    for (const serial of [3, 4]) expect((await call("POST", "/acme/s", keys.applier!, stateFile(serial, { a: `a${serial}`, b: "b1" }))).status).toBe(200);
    expect((await call("PUT", "/api/v1/tenants/acme/retention", keys.admin!, { keep_versions: 1 })).status).toBe(200);
    // A transaction that expires sets the alarm, which also applies the retention policy.
    expect((await call("POST", S("/transactions"), keys.planner!, {})).status).toBe(201);
    const event = await until(
      "the prune in the audit log",
      async () => ((await call("GET", "/api/v1/tenants/acme/audit", keys.admin!)).json.events as { actor: string; action: string; target: string; detail: string }[]).find((e) => e.action === "state.prune"),
      20_000,
    );
    expect(event).toMatchObject({ actor: "retention", target: "s/default", detail: '{"keep_versions":1}; deleted 3 revisions' });
  });
});
