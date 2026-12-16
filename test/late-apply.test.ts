// An apply whose runner stops sending heartbeats: its transaction is listed
// on the pull request and is not applied a second time, and its run token
// keeps working for its own transaction until GitHub says its job ended.
// The test plays the GitHub Actions jobs itself, so it needs no OpenTofu.

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Dispatch } from "./fakegithub";
import { Harness, until } from "./harness";

const h = new Harness();
const S = "/api/v1/states/acme/app/default";
const T = (tx: string, rest = "") => `${S}/transactions/${tx}${rest}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

interface Claimed {
  id: string;
  token: string;
  /** The GitHub Actions run id the job's OIDC token carries. */
  ghRun: string;
  run: { tx_id: string; plan_sha256?: string | null };
  heartbeat_seconds: number;
}

/** Claims a dispatched run as its job would, with a runner that speaks the given protocol. */
async function claimAs(d: Dispatch, body: unknown): Promise<{ id: string; ghRun: string; res: Response }> {
  const oidc = (await (await fetch(`${h.gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}`)).json()) as { value: string };
  const ghRun = (JSON.parse(Buffer.from(oidc.value.split(".")[1]!, "base64url").toString()) as { run_id: string }).run_id;
  const id = d.inputs.run!.split("/")[1]!;
  const res = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify(body) });
  return { id, ghRun, res };
}

async function claim(d: Dispatch): Promise<Claimed> {
  const { id, ghRun, res } = await claimAs(d, { protocol: 2 });
  expect(res.status).toBe(201);
  return { id, ghRun, ...((await res.json()) as Omit<Claimed, "id" | "ghRun">) };
}

/** Says, as GitHub would, that a run's workflow run completed. */
const completed = (c: Pick<Claimed, "id" | "ghRun">, conclusion: string) =>
  h.gh.webhook(h.url, "workflow_run", {
    action: "completed",
    workflow_run: {
      id: Number(c.ghRun),
      event: "workflow_dispatch",
      head_branch: "main",
      head_repository: { full_name: "acme/infra" },
      path: ".github/workflows/tofugraph.yml",
      display_title: `tofugraph acme/${c.id}`,
      conclusion,
      html_url: `${h.gh.url}/runs/${c.ghRun}`,
    },
  });

/** Plans pull request n at commit sha as its plan job would, and returns the plan's transaction. */
async function planned(n: number, sha: string, a: string): Promise<{ tx: string; planSha: string }> {
  h.commit(sha, a, "b1");
  h.gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED" }] });
  const seen = h.gh.dispatches.length;
  await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", n));
  const plan = await claim(await until("the plan's dispatch", async () => h.gh.dispatches[seen]));
  const tx = plan.run.tx_id;
  const reserved = await h.api<{ intent: string[] }>("PUT", T(tx, "/intent"), plan.token, { addresses: ["terraform_data.a"] });
  expect(reserved.status).toBe(200);
  const saved = await fetch(h.url + T(tx, "/plan"), { method: "PUT", headers: { authorization: `Bearer ${plan.token}` }, body: `PLAN ${n}` });
  const planSha = ((await saved.json()) as { plan_sha256: string }).plan_sha256;
  const reported = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${plan.id}/report`, plan.token, {
    ok: true,
    summary: { add: 0, change: 1, destroy: 0, instances: 1 },
    plan_sha256: planSha,
    intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
  });
  expect(reported.body.status).toBe("succeeded");
  return { tx, planSha };
}

/** Comments tofugraph apply on pull request n and claims the apply as its job would. */
async function applyJob(n: number): Promise<Claimed> {
  const seen = h.gh.dispatches.length;
  await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(n, "alice", "tofugraph apply"));
  return claim(await until("the apply's dispatch", async () => h.gh.dispatches[seen]));
}

const beat = (c: Claimed) => h.api("POST", `/api/v1/tenants/acme/runs/${c.id}/heartbeat`, c.token, {});
const runOf = async (n: number, id: string) => (await h.runsOf(n)).find((r) => r.id === id)!;

/** The backend with a run token, as OpenTofu would call it. */
const backend = (method: string, password: string, body?: unknown) =>
  fetch(`${h.url}/acme/app`, { method, headers: { authorization: `Basic ${btoa(`tofugraph:${password}`)}` }, body: body === undefined ? undefined : JSON.stringify(body) });

const stateFile = (serial: number, a: string) => ({
  version: 4,
  terraform_version: "1.13.11",
  serial,
  lineage: "L",
  outputs: {},
  resources: [{ mode: "managed", type: "terraform_data", name: "a", provider: 'provider["terraform.io/builtin/terraform"]', instances: [{ schema_version: 0, attributes: { input: a } }] }],
});

beforeAll(async () => {
  await h.start({ TOFUGRAPH_HEARTBEAT_TIMEOUT_SECONDS: "3" });
  await h.installApp();
  h.gh.permissions.set("alice", "write");
  h.gh.onDispatch = () => undefined; // the test plays the jobs
  expect((await h.api("POST", "/acme/app", h.adminKey, stateFile(1, "a1"))).status).toBe(200);
});

afterAll(() => h.stop());

describe("an apply that stops sending heartbeats", () => {
  it("is applied once, and its token works for its transaction until its job ends", async () => {
    h.commit("r1", "a2", "b1");
    h.gh.pulls.set(1, { number: 1, sha: "r1", ref: "pr1", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED" }] });
    let seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 1));

    // The plan job reserves a change, saves its plan and reports.
    const plan = await claim(await until("the plan's dispatch", async () => h.gh.dispatches[seen]));
    const tx = plan.run.tx_id;
    const reserved = await h.api<{ intent: string[] }>("PUT", T(tx, "/intent"), plan.token, { addresses: ["terraform_data.a"] });
    expect(reserved.status).toBe(200);
    const saved = await fetch(h.url + T(tx, "/plan"), { method: "PUT", headers: { authorization: `Bearer ${plan.token}` }, body: "PLAN" });
    const planSha = ((await saved.json()) as { plan_sha256: string }).plan_sha256;
    const reported = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${plan.id}/report`, plan.token, {
      ok: true,
      summary: { add: 0, change: 1, destroy: 0, instances: 1 },
      plan_sha256: planSha,
      intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
    });
    expect(reported.body.status).toBe("succeeded");
    expect((await h.api<{ frozen: boolean }>("GET", T(tx), h.adminKey)).body.frozen).toBe(true);
    // A runner whose answer was lost sends the report again and learns what was recorded, whatever it sends now.
    const repeated = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${plan.id}/report`, plan.token, { ok: false, error: "x" });
    expect(repeated.status).toBe(200);
    expect(repeated.body.status).toBe("succeeded");
    // That is all the token can still do.
    expect((await h.api("GET", T(tx), plan.token)).status).toBe(403);
    expect((await h.api("POST", `/api/v1/tenants/acme/runs/${plan.id}/heartbeat`, plan.token, {})).status).toBe(403);
    expect((await backend("POST", `${plan.token}#${tx}`, stateFile(2, "evil"))).status).toBe(403);
    expect((await h.api("GET", "/api/v1/tenants/acme/runs", plan.token)).status).toBe(403);

    seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(1, "alice", "tofugraph apply"));
    const apply = await claim(await until("the apply's dispatch", async () => h.gh.dispatches[seen]));
    expect(apply.run).toMatchObject({ tx_id: tx, plan_sha256: planSha });
    // The server says how often to send heartbeats: four times per timeout.
    expect(apply.heartbeat_seconds).toBe(1);

    // An apply's token reaches its own transaction, never the live state.
    expect((await backend("GET", apply.token)).status).toBe(403);
    expect((await backend("POST", apply.token, stateFile(2, "evil"))).status).toBe(403);
    expect((await h.api("GET", S, apply.token)).status).toBe(403);
    // Internal headers do not bind it to another transaction.
    const theirs = (await h.api<{ id: string }>("POST", `${S}/transactions`, h.adminKey, {})).body.id;
    const forged = { authorization: `Bearer ${apply.token}`, "x-tg-bound-tx": theirs, "x-tg-tx": theirs, "x-tg-role": "admin" };
    expect((await fetch(h.url + T(theirs), { headers: forged })).status).toBe(403);
    expect((await fetch(h.url + T(theirs, "/abort"), { method: "POST", headers: forged, body: "{}" })).status).toBe(403);
    expect((await fetch(`${h.url}/acme/app`, { method: "POST", headers: forged, body: JSON.stringify(stateFile(2, "evil")) })).status).toBe(403);
    expect((await h.api("POST", T(theirs, "/abort"), h.adminKey, {})).status).toBe(200);
    // Nor does it reach the same transaction id on another workspace.
    const other = "/api/v1/states/acme/app/other";
    expect((await h.api("GET", `${other}/transactions/${tx}`, apply.token)).status).toBe(403);
    expect((await h.api("POST", `${other}/transactions/${tx}/applying`, apply.token, {})).status).toBe(403);
    expect((await fetch(`${h.url}/acme/app/other`, { method: "POST", headers: { authorization: `Basic ${btoa(`tofugraph:${apply.token}#${tx}`)}` }, body: JSON.stringify(stateFile(1, "x")) })).status).toBe(403);
    // The apply starts once.
    expect((await h.api("POST", T(tx, "/applying"), apply.token, {})).status).toBe(200);
    const again = await h.api<{ applied: string }>("POST", T(tx, "/applying"), apply.token, {});
    expect(again.status).toBe(409);
    expect(again.body.applied).toBe("apply");
    expect((await backend("POST", `${apply.token}#${tx}`, stateFile(2, "a2"))).status).toBe(200);

    // The runner goes quiet: the run fails, and the transaction is listed on the pull request.
    const failed = await until("the apply to time out", async () => (await h.runsOf(1)).find((r) => r.command === "apply" && r.status === "failed"));
    expect(failed.error).toContain("the runner stopped sending heartbeats");
    await until("the comment to list the transaction", async () => h.gh.comment(1).includes(`transaction \`${tx}\``));
    expect(h.gh.comment(1)).toContain("**Needs attention:**");

    // Its job may still be running, so its token still works for its own transaction.
    expect((await h.api("GET", T(tx), apply.token)).status).toBe(200);
    expect((await backend("POST", `${apply.token}#${tx}`, stateFile(3, "a2"))).status).toBe(200);

    // Asking for the apply again does not start a second one while the first may still run.
    seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(1, "alice", "tofugraph apply"));
    await until("the refusal", async () => h.gh.comment(1).includes("already started and is waiting to be committed or discarded"));
    expect(h.gh.dispatches.length).toBe(seen);
    expect((await h.runsOf(1)).filter((r) => r.command === "apply")).toHaveLength(1);

    // Once GitHub says the job ended, the token stops working, even if the settings no longer name its workflow file or repository.
    const settings = (await h.api<{ config: Record<string, unknown> }>("GET", "/api/v1/tenants/acme/orchestration", h.adminKey)).body.config;
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, { repos: ["acme/elsewhere"], workflow: "renamed.yml" })).status).toBe(200);
    await completed(apply, "failure");
    expect((await h.api("PUT", "/api/v1/tenants/acme/orchestration", h.adminKey, settings)).status).toBe(200);
    expect((await h.api("GET", T(tx), apply.token)).status).toBe(401);
    expect((await backend("POST", `${apply.token}#${tx}`, stateFile(4, "late"))).status).toBe(401);
    expect((await h.api("POST", `/api/v1/tenants/acme/runs/${apply.id}/report`, apply.token, { ok: true })).status).toBe(401);

    // Someone commits it; the pull request drops it without waiting for another event.
    const committed = await h.api<{ status: string }>("POST", T(tx, "/commit"), h.adminKey, {});
    expect(committed.status).toBe(200);
    expect(committed.body.status).toBe("committed");
    await until("the comment to drop the transaction", async () => !h.gh.comment(1).includes("Needs attention"), 10_000);
    expect((await h.state())["terraform_data.a"]).toBe("a2");
  });

  it("may no longer start its apply once it timed out before starting it", async () => {
    const { tx } = await planned(2, "r2", "a3");
    const first = await applyJob(2);
    // The server settles whether the run started its apply; from then on it cannot start one.
    const fenced = await h.api<{ status: string; applied: string | null; started_by_run: boolean }>("POST", T(tx, "/fence"), h.adminKey, { principal: `run:${first.id}` });
    expect(fenced.body).toEqual({ status: "open", applied: null, started_by_run: false });
    expect((await h.api("POST", T(tx, "/fence"), first.token, { principal: `run:${first.id}` })).status).toBe(403);
    const late = await h.api<{ error: string }>("POST", T(tx, "/applying"), first.token, {});
    expect(late.status).toBe(409);
    expect(late.body.error).toContain("timed out before it started the apply");
    expect((await backend("POST", `${first.token}#${tx}`, stateFile(2, "late"))).status).toBe(409);

    // It times out: it never started, so its token stops working, and nothing is listed.
    const failed = await until("the apply to time out", async () => {
      const r = await runOf(2, first.id);
      return r.status === "failed" && r;
    });
    expect(failed.error).toContain("The apply never started, so the plan in transaction");
    expect((await h.api("GET", T(tx), first.token)).status).toBe(401);
    await until("the comment to show the failed apply", async () => h.gh.comment(2).includes("**failed**"));
    expect(h.gh.comment(2)).not.toContain("Needs attention");

    // The plan can be applied again. A job that ends, even successfully, without reporting fails its run, and its token stops working.
    const second = await applyJob(2);
    await completed(second, "success");
    const ended = await runOf(2, second.id);
    expect(ended).toMatchObject({ status: "failed" });
    expect(ended.error).toContain("the workflow run ended (success) before the run reported back");
    expect((await h.api("GET", T(tx), second.token)).status).toBe(401);

    // An apply whose transaction was discarded did not succeed, whatever its runner says.
    const third = await applyJob(2);
    expect((await h.api("POST", T(tx, "/applying"), third.token, {})).status).toBe(200);
    expect((await backend("POST", `${third.token}#${tx}`, stateFile(2, "a3"))).status).toBe(200);
    await beat(third);
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
    const said = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${third.id}/report`, third.token, { ok: true });
    expect(said.body.status).toBe("failed");
    expect((await runOf(2, third.id)).error).toContain(`the run reported success, but transaction ${tx} was discarded`);
    await until("a failed apply status", async () => h.gh.latestStatuses("r2").some((s) => s.context === "tofugraph/apply" && s.state === "failure"));
  });

  it("keeps the transaction listed when someone else started its apply before the run timed out", async () => {
    const { tx } = await planned(5, "r5", "a6");
    const run = await applyJob(5);
    // An applier starts the apply by hand and writes state; the run never starts it, and stops reporting.
    expect((await h.api("POST", T(tx, "/applying"), h.adminKey, {})).status).toBe(200);
    expect((await backend("POST", `${h.adminKey}#${tx}`, stateFile(2, "a6"))).status).toBe(200);
    const failed = await until("the apply to time out", async () => {
      const r = await runOf(5, run.id);
      return r.status === "failed" && r;
    });
    expect(failed.error).toContain("the runner stopped sending heartbeats");
    // The run can no longer use the transaction, but the transaction may hold changed resources, so it stays listed.
    expect((await h.api("GET", T(tx), run.token)).status).toBe(401);
    await until("the comment to list the transaction", async () => h.gh.comment(5).includes(`transaction \`${tx}\``));
    expect(h.gh.comment(5)).toContain("**Needs attention:**");
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
  });

  it("lets the token of a run that stopped reporting finish only an apply it started", async () => {
    const { tx } = await planned(6, "r6", "a7");
    const state = await h.mf.getDurableObjectNamespace("STATE");
    const stub = state.get(state.idFromName("acme/app/default"));
    const as = (principal: string, recoveryOnly: boolean) => ({
      "x-tg-ref": JSON.stringify({ tenant: "acme", state: "app", workspace: "default" }),
      "x-tg-actor": principal,
      "x-tg-principal": principal,
      "x-tg-role": "applier",
      "x-tg-bound-tx": tx,
      ...(recoveryOnly ? { "x-tg-recovery-only": "1" } : {}),
    });
    const start = (principal: string, recoveryOnly: boolean) =>
      stub.fetch(`http://state/api/transactions/${tx}/applying`, { method: "POST", headers: as(principal, recoveryOnly), body: "{}" });
    const refused = await start("run:quiet", true);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("stopped reporting before it started the apply");
    expect((await start("run:quiet", false)).status).toBe(200);
    // Once it started the apply, it may still read and finish it.
    const read = await stub.fetch(`http://state/api/transactions/${tx}/plan`, { headers: as("run:quiet", true) });
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("PLAN 6");
    expect((await stub.fetch(`http://state/api/transactions/${tx}/plan`, { headers: as("run:other", true) })).status).toBe(409);
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
  });

  it("records the apply of a run from before runners asked first as started", async () => {
    const { tx } = await planned(7, "r7", "a8");
    const fenced = await h.api<{ status: string; applied: string | null; started_by_run: boolean }>("POST", T(tx, "/fence"), h.adminKey, { principal: "run:legacy", legacy: true });
    expect(fenced.body, JSON.stringify(fenced.body)).toEqual({ status: "open", applied: "apply", started_by_run: true });
    const t = await h.api<{ attention: string; frozen: boolean }>("GET", T(tx), h.adminKey);
    expect(t.body.attention).toContain("from before the server was upgraded");
    // It is not aborted unless someone means to discard what it may have changed.
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, {})).status).toBe(409);
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
  });

  it("refuses runners older than the server, failing the run with what to do", async () => {
    h.commit("r3", "a4", "b1");
    h.gh.pulls.set(3, { number: 3, sha: "r3", ref: "pr3", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 3));
    const old = await claimAs(await until("the plan's dispatch", async () => h.gh.dispatches[seen]), {});
    expect(old.res.status).toBe(426);
    const r = await runOf(3, old.id);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("update .github/workflows/tofugraph.yml with tofugraph github workflow");
  });

  it("does not take a plan with no changes when its transaction reserves changes", async () => {
    h.commit("r4", "a5", "b1");
    h.gh.pulls.set(4, { number: 4, sha: "r4", ref: "pr4", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    let seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 4));
    const plan = await claim(await until("the plan's dispatch", async () => h.gh.dispatches[seen]));
    // b, which no other test here reserves.
    expect((await h.api("PUT", T(plan.run.tx_id, "/intent"), plan.token, { addresses: ["terraform_data.b"] })).status).toBe(200);
    const said = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${plan.id}/report`, plan.token, { ok: true, summary: { add: 0, change: 0, destroy: 0, instances: 0 } });
    expect(said.body.status).toBe("failed");
    expect((await runOf(4, plan.id)).error).toContain(`reserves 1 changes`);
    // Its transaction is aborted with the failed plan.
    expect((await h.api<{ status: string }>("GET", T(plan.run.tx_id), h.adminKey)).body.status).toBe("aborted");

    // A plan that really has no changes closes its transaction.
    seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(4, "alice", "tofugraph plan"));
    const empty = await claim(await until("the second plan's dispatch", async () => h.gh.dispatches[seen]));
    const none = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${empty.id}/report`, empty.token, { ok: true, summary: null });
    expect(none.body.status).toBe("succeeded");
    expect((await h.api<{ status: string }>("GET", T(empty.run.tx_id), h.adminKey)).body.status).toBe("aborted");
  });
});

describe("a command on a pull request from a fork", () => {
  it("is ignored before anything is read or planned for it", async () => {
    h.commit("f9", "a9", "b9");
    h.gh.pulls.set(9, { number: 9, sha: "f9", ref: "main", files: ["infra/app/main.tf"], mergeable: true, reviews: [], fork: true });
    const seen = h.gh.dispatches.length;
    const from = h.gh.requests.length;
    expect((await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(9, "alice", "tofugraph plan"))).status).toBe(202);
    await until("the pull request to be read", async () => h.gh.requests.slice(from).includes("GET /repos/acme/infra/pulls/9"), 10_000);
    await new Promise((r) => setTimeout(r, 1000));
    // Only the pull request itself was read: not its files, its configuration or the commenter's permission.
    expect(h.gh.requests.slice(from).filter((r) => !r.startsWith("POST /app/installations/"))).toEqual(["GET /repos/acme/infra/pulls/9"]);
    expect(h.gh.dispatches.length).toBe(seen);
    expect(h.gh.comment(9)).toBe("");
  });
});
