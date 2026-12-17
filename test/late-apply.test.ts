// An apply whose runner stops sending heartbeats: its transaction is listed
// on the pull request and is not applied a second time, and its run token
// keeps working for its own transaction until GitHub says its job ended.
// The test plays the GitHub Actions jobs itself, so it needs no OpenTofu.

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Dispatch } from "./fakegithub";
import { Harness, type Run, TOFUGRAPH_YML, until } from "./harness";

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
  const oidc = (await (await fetch(`${h.gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}&run_id=${d.run_id}`)).json()) as { value: string };
  const ghRun = (JSON.parse(Buffer.from(oidc.value.split(".")[1]!, "base64url").toString()) as { run_id: string }).run_id;
  const id = d.inputs.run!.split("/")[1]!;
  const res = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify(body) });
  return { id, ghRun, res };
}

async function claim(d: Dispatch): Promise<Claimed> {
  const { id, ghRun, res } = await claimAs(d, { protocol: 3 });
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
async function planned(n: number, sha: string, a: string, address = "terraform_data.a"): Promise<{ tx: string; planSha: string }> {
  h.commit(sha, a, "b1");
  h.gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED" }] });
  const seen = h.gh.dispatches.length;
  await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", n));
  const plan = await claim(await until("the plan's dispatch", async () => h.gh.dispatches[seen]));
  const tx = plan.run.tx_id;
  const reserved = await h.api<{ intent: string[] }>("PUT", T(tx, "/intent"), plan.token, { addresses: [address] });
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
  await h.start({ TOFUGRAPH_HEARTBEAT_TIMEOUT_SECONDS: "3" }, mkdtempSync(join(tmpdir(), "tofugraph-late-")));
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

  it("keeps a run's token from writing or keeping the state of an apply someone else started", async () => {
    const { tx } = await planned(15, "r15", "a18");
    const run = await applyJob(15);
    expect((await h.api("POST", T(tx, "/applying"), h.adminKey, {})).status).toBe(200);
    const kept = await fetch(h.url + T(tx, "/unsaved-state"), {
      method: "PUT",
      headers: { authorization: `Bearer ${run.token}`, "content-type": "application/json" },
      body: JSON.stringify(stateFile(2, "a13")),
    });
    expect(kept.status).toBe(409);
    expect(await kept.text()).toContain(`the apply of transaction ${tx} was started by someone else; this run may not keep its state`);
    const written = await backend("POST", `${run.token}#${tx}`, stateFile(2, "a13"));
    expect(written.status).toBe(409);
    expect(await written.text()).toContain("this run may not write its state");
    // Neither left anything with the transaction.
    expect((await h.api("GET", T(tx, "/unsaved-state"), h.adminKey)).status).toBe(404);
    expect((await h.api<{ attention: string | null }>("GET", T(tx), h.adminKey)).body.attention).toBeNull();
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
    await h.api("POST", `/api/v1/tenants/acme/runs/${run.id}/report`, run.token, { ok: false, error: "stopped by the test" });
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
    // Nor may it commit before it started the apply: that would end the transaction with its plan unapplied.
    const early = await stub.fetch(`http://state/api/transactions/${tx}/commit`, { method: "POST", headers: as("run:quiet", false), body: "{}" });
    expect(early.status, await early.text()).toBe(409);
    expect((await h.api<{ status: string }>("GET", T(tx), h.adminKey)).body.status).toBe("open");
    const refused = await start("run:quiet", true);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("did not start the apply of transaction");
    // Nor may it read the transaction, its intent or its log.
    expect((await stub.fetch(`http://state/api/transactions/${tx}`, { headers: as("run:quiet", true) })).status).toBe(409);
    expect((await start("run:quiet", false)).status).toBe(200);
    // Once it started the apply, it may still read and finish it.
    const read = await stub.fetch(`http://state/api/transactions/${tx}/plan`, { headers: as("run:quiet", true) });
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("PLAN 6");
    expect((await stub.fetch(`http://state/api/transactions/${tx}/plan`, { headers: as("run:other", true) })).status).toBe(409);
    expect((await stub.fetch(`http://state/api/transactions/${tx}`, { headers: as("run:quiet", true) })).status).toBe(200);
    expect((await stub.fetch(`http://state/api/transactions/${tx}`, { headers: as("run:other", true) })).status).toBe(409);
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

  it("lets the token of a failed run from before runners asked first finish only its own apply", async () => {
    const state = await h.mf.getDurableObjectNamespace("STATE");
    const stub = state.get(state.idFromName("acme/app/default"));
    const as = (principal: string, tx: string) => ({
      "x-tg-ref": JSON.stringify({ tenant: "acme", state: "app", workspace: "default" }),
      "x-tg-actor": principal,
      "x-tg-principal": principal,
      "x-tg-role": "applier",
      "x-tg-bound-tx": tx,
      "x-tg-recovery-only": "1",
      "x-tg-legacy-run": "1",
    });
    // Its runner never said whether it started; a state write is taken as its apply.
    const mine = (await planned(8, "r8", "a9")).tx;
    const w = await stub.fetch("http://state/backend/put", { method: "POST", headers: { ...as("run:old", mine), "x-tg-tx": mine }, body: JSON.stringify(stateFile(2, "a9")) });
    expect(w.status, await w.text()).toBe(200);
    const t = await h.api<{ apply_started_by: string; attention: string }>("GET", T(mine), h.adminKey);
    expect(t.body.apply_started_by).toBe("run:old");
    expect(t.body.attention).toContain("from before the server was upgraded");
    expect((await h.api("POST", T(mine, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
    // An apply someone else started is not its to read or discard.
    const theirs = (await planned(9, "r9", "a10")).tx;
    expect((await h.api("POST", T(theirs, "/applying"), h.adminKey, {})).status).toBe(200);
    const discard = await stub.fetch(`http://state/api/transactions/${theirs}/abort`, { method: "POST", headers: as("run:old2", theirs), body: JSON.stringify({ discard_state: true }) });
    expect(discard.status).toBe(409);
    expect((await stub.fetch(`http://state/api/transactions/${theirs}/plan`, { headers: as("run:old2", theirs) })).status).toBe(409);
    expect((await h.api<{ status: string }>("GET", T(theirs), h.adminKey)).body.status).toBe("open");
    // Nor to commit, once the one who started it wrote its state, also while the run may still be applying.
    expect((await backend("POST", `${h.adminKey}#${theirs}`, stateFile(2, "a10"))).status).toBe(200);
    const { "x-tg-recovery-only": _, ...running } = as("run:old2", theirs);
    const commit = await stub.fetch(`http://state/api/transactions/${theirs}/commit`, { method: "POST", headers: running, body: "{}" });
    expect(commit.status, await commit.text()).toBe(409);
    expect((await h.api<{ status: string }>("GET", T(theirs), h.adminKey)).body.status).toBe("open");
    expect((await h.api("POST", T(theirs, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
    // Nor is one that ended before its run used it: the run never started an apply there.
    const ended = (await planned(22, "r22", "a22")).tx;
    expect((await h.api("POST", T(ended, "/abort"), h.adminKey, {})).status).toBe(200);
    expect((await stub.fetch(`http://state/api/transactions/${ended}`, { headers: as("run:old3", ended) })).status).toBe(409);
  });

  it("refuses runners older than the server, failing the run with what to do", async () => {
    h.commit("r3", "a4", "b1");
    h.gh.pulls.set(3, { number: 3, sha: "r3", ref: "pr3", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 3));
    const old = await claimAs(await until("the plan's dispatch", async () => h.gh.dispatches[seen]), { protocol: 2 });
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
  // Last, since it restarts the server.
  it("keeps an apply from before the upgrade listed and its transaction open, even when its job ended first", async () => {
    const { tx } = await planned(10, "r10", "a11");
    const run = await applyJob(10);
    // Another run of the older server had failed; someone else started the apply of its transaction since.
    const other = (await planned(11, "r11", "a13", "terraform_data.b")).tx;
    const failed = await applyJob(11);
    expect((await h.api("POST", T(other, "/applying"), h.adminKey, {})).status).toBe(200);
    // The server is upgraded while the run applies: an older server had no runner protocol, and the run's deadline is far off.
    await h.restart((persist) => {
      const root = join(persist, "do");
      for (const dir of readdirSync(root).filter((d) => d.endsWith("TenantDO"))) {
        for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
          const db = new DatabaseSync(join(root, dir, f));
          try {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'runs'").get()) continue;
            db.prepare("UPDATE runs SET deadline = ? WHERE id = ?").run(Date.now() + 3_600_000, run.id);
            db.prepare("UPDATE runs SET status = 'failed', finished_at = ?, deadline = NULL WHERE id = ?").run(Date.now(), failed.id);
            db.exec("ALTER TABLE runs DROP COLUMN protocol");
          } finally {
            db.close();
          }
        }
      }
    });
    // The running run's token is taken as applying its transaction once it uses it: a commit before anything was
    // written is refused, since the apply may have changed resources it has not recorded yet.
    const early = await h.api<{ applied: string }>("POST", T(tx, "/commit"), run.token, {});
    expect(early.status, JSON.stringify(early.body)).toBe(409);
    expect(early.body.applied).toBe("apply");
    expect((await h.api<{ status: string; apply_started_by: string }>("GET", T(tx), h.adminKey)).body).toMatchObject({ status: "open", apply_started_by: `run:${run.id}` });
    // The failed run's token may not discard the apply someone else started.
    const discard = await h.api("POST", T(other, "/abort"), failed.token, { discard_state: true });
    expect(discard.status).toBe(409);
    expect((await h.api<{ status: string }>("GET", T(other), h.adminKey)).body.status).toBe("open");
    expect((await h.api("POST", T(other, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
    // GitHub says the job ended before the server looked at the run: the run fails and its token stops working.
    await completed(run, "success");
    await until("the run to fail", async () => (await runOf(10, run.id)).status === "failed");
    expect((await h.api("GET", T(tx), run.token)).status).toBe(401);
    // The state object records the run as applying, and the transaction stays listed for a person.
    await until("the transaction to be recorded as applied", async () => (await h.api<{ applied: string | null }>("GET", T(tx), h.adminKey)).body.applied === "apply");
    expect((await h.api<{ attention: string }>("GET", T(tx), h.adminKey)).body.attention).toContain("from before the server was upgraded");
    await until("the comment to list the transaction", async () => h.gh.comment(10).includes(`transaction \`${tx}\``));
    // A push does not abort it.
    h.commit("r10b", "a12", "b1");
    h.gh.pulls.get(10)!.sha = "r10b";
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("synchronize", 10));
    await until("a plan of r10b", async () => (await h.runsOf(10)).some((r) => r.sha === "r10b" && r.command === "plan"));
    expect((await h.api<{ status: string }>("GET", T(tx), h.adminKey)).body.status).toBe("open");
    expect(h.gh.comment(10)).toContain(`transaction \`${tx}\``);
  });

  it("keeps an apply from before the upgrade that failed long before it, also when only the state object wakes", async () => {
    const quiet = (await planned(12, "r12", "a14", "terraform_data.c")).tx;
    const q = await applyJob(12);
    const pushed = (await planned(13, "r13", "a15", "terraform_data.d")).tx;
    const p = await applyJob(13);
    // Both applies failed two days before the upgrade, without state written; nothing woke the tenant since. The
    // transaction of the first expires once the day the upgrade gives it is over, here a moment from now, and the
    // state object's alarm fires just after that.
    const expiresAt = Date.now() + 4000;
    const alarmAt = BigInt(expiresAt + 100) * 1_000_000n;
    await h.restart((persist) => {
      const root = join(persist, "do");
      for (const dir of readdirSync(root).filter((d) => d.endsWith("TenantDO") || d.endsWith("StateDO"))) {
        for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
          const db = new DatabaseSync(join(root, dir, f));
          try {
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'runs'").get()) {
              const longAgo = Date.now() - 2 * 86_400_000;
              db.prepare("UPDATE runs SET status = 'failed', finished_at = ?, deadline = NULL, token_hash = NULL WHERE id IN (?, ?)").run(longAgo, q.id, p.id);
              db.exec("ALTER TABLE runs DROP COLUMN protocol");
            }
            if (db.prepare("SELECT 1 FROM transactions WHERE id = ?").get(quiet)) {
              db.prepare("UPDATE transactions SET expires_at = ? WHERE id = ?").run(expiresAt, quiet);
              db.prepare("UPDATE transactions SET expires_at = ? WHERE id = ?").run(Date.now() + 3_600_000, pushed);
              db.prepare("UPDATE transactions SET legacy_wait = 1, apply_started_at = NULL, apply_started_by = NULL WHERE id IN (?, ?)").run(quiet, pushed);
              db.prepare("UPDATE _cf_METADATA SET value = ? WHERE key = 1").run(alarmAt);
            }
          } catch {
            // Not a database with these tables.
          } finally {
            db.close();
          }
        }
      }
      // Miniflare keeps alarms, in nanoseconds, beside the objects: the tenant has none that would wake it, and the
      // state object's wakes it when the first transaction expires.
      for (const [dir, at] of [["tofugraph-TenantDO", null], ["tofugraph-StateDO", alarmAt]] as const) {
        const db = new DatabaseSync(join(root, dir, "metadata.sqlite"));
        try {
          if (at === null) db.exec("DELETE FROM _cf_ALARM");
          else db.prepare("UPDATE _cf_ALARM SET scheduled_time = ?").run(at);
        } finally {
          db.close();
        }
      }
    });
    // Only the state object wakes, for its alarm, when the first one expires.
    const ns = await h.mf.getDurableObjectNamespace("STATE");
    const stub = ns.get(ns.idFromName("acme/app/default"));
    const admin = { "x-tg-ref": JSON.stringify({ tenant: "acme", state: "app", workspace: "default" }), "x-tg-actor": "test", "x-tg-principal": "test", "x-tg-role": "admin" };
    const view = async (id: string) => (await (await stub.fetch(`http://state/api/transactions/${id}`, { headers: admin })).json()) as { status: string; applied: string | null; apply_started_by: string | null };
    // Nothing else is asked until then. It asks the tenant before it ends the transaction, and the run is taken as
    // having applied it.
    await new Promise((r) => setTimeout(r, 6000));
    await until("the expired transaction to be settled", async () => (await view(quiet)).applied === "apply" || (await view(quiet)).status !== "open", 20_000);
    expect(await view(quiet)).toMatchObject({ status: "open", applied: "apply", apply_started_by: `run:${q.id}` });
    await until("the comment to list it", async () => h.gh.comment(12).includes(`transaction \`${quiet}\``));
    // A push to the other pull request does not abort its transaction either.
    h.commit("r13b", "a16", "b1");
    h.gh.pulls.get(13)!.sha = "r13b";
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("synchronize", 13));
    await until("a plan of r13b", async () => (await h.runsOf(13)).some((r) => r.sha === "r13b" && r.command === "plan"));
    await until("the comment to list it", async () => h.gh.comment(13).includes(`transaction \`${pushed}\``));
    expect((await h.api<{ status: string }>("GET", T(pushed), h.adminKey)).body.status).toBe("open");
  });

  it("asks whether a run from before the upgrade may be applying a transaction before anyone commits or aborts it", async () => {
    const { tx } = await planned(20, "r20", "a20", "terraform_data.e");
    const run = await applyJob(20);
    const other = (await planned(21, "r21", "a21", "terraform_data.f")).tx;
    const second = await applyJob(21);
    const written = (await planned(23, "r23", "a23", "terraform_data.g")).tx;
    const third = await applyJob(23);
    // The run failed just before the upgrade, without state written, and nothing has settled its transaction since.
    await h.restart((persist) => {
      const root = join(persist, "do");
      for (const dir of readdirSync(root).filter((d) => d.endsWith("TenantDO") || d.endsWith("StateDO"))) {
        for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
          const db = new DatabaseSync(join(root, dir, f));
          try {
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'runs'").get()) {
              db.prepare("UPDATE runs SET status = 'failed', finished_at = ?, deadline = NULL, token_hash = NULL WHERE id IN (?, ?, ?)").run(Date.now(), run.id, second.id, third.id);
              db.exec("ALTER TABLE runs DROP COLUMN protocol");
            }
            if (db.prepare("SELECT 1 FROM transactions WHERE id = ?").get(tx)) {
              db.exec("ALTER TABLE transactions DROP COLUMN legacy_wait; ALTER TABLE transactions DROP COLUMN apply_started_at; ALTER TABLE transactions DROP COLUMN apply_started_by");
            }
          } catch {
            // Not a database with these tables.
          } finally {
            db.close();
          }
        }
      }
    });
    // A state write through the backend, first thing after the upgrade, asks the tenant first: the run is taken as
    // applying it, and the write does not take its apply.
    expect((await backend("POST", `${h.adminKey}#${written}`, stateFile(2, "a23"))).status).toBe(200);
    expect((await h.api<{ apply_started_by: string }>("GET", T(written), h.adminKey)).body.apply_started_by).toBe(`run:${third.id}`);
    // A commit with no state, or an abort that keeps nothing, would drop what the run may have changed: the state object
    // asks the tenant first, and the run is taken as applying it.
    const commit = await h.api<{ applied: string }>("POST", T(tx, "/commit"), h.adminKey, {});
    expect(commit.status, JSON.stringify(commit.body)).toBe(409);
    expect(commit.body.applied).toBe("apply");
    expect((await h.api("POST", T(other, "/abort"), h.adminKey, {})).status).toBe(409);
    expect((await h.api<{ status: string; apply_started_by: string }>("GET", T(tx), h.adminKey)).body).toMatchObject({ status: "open", apply_started_by: `run:${run.id}` });
    expect((await h.api<{ status: string; apply_started_by: string }>("GET", T(other), h.adminKey)).body).toMatchObject({ status: "open", apply_started_by: `run:${second.id}` });
    await until("the comment to list it", async () => h.gh.comment(20).includes(`transaction \`${tx}\``));
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
    expect((await h.api("POST", T(written, "/abort"), h.adminKey, { discard_state: true })).status).toBe(200);
  });

  it("gives a transaction from before the upgrade a day to show that an apply wrote to it, also with no run behind it", async () => {
    // A transaction of a laptop apply from before runners asked first: no run of the tenant stands for it.
    const tx = (await h.api<{ id: string }>("POST", `${S}/transactions`, h.adminKey, {})).body.id;
    const expiresAt = Date.now() + 2000;
    const alarmAt = BigInt(expiresAt + 100) * 1_000_000n;
    await h.restart((persist) => {
      const root = join(persist, "do");
      for (const dir of readdirSync(root).filter((d) => d.endsWith("StateDO"))) {
        for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
          const db = new DatabaseSync(join(root, dir, f));
          try {
            if (!db.prepare("SELECT 1 FROM transactions WHERE id = ?").get(tx)) continue;
            db.prepare("UPDATE transactions SET expires_at = ? WHERE id = ?").run(expiresAt, tx);
            db.exec("ALTER TABLE transactions DROP COLUMN legacy_wait; ALTER TABLE transactions DROP COLUMN apply_started_at; ALTER TABLE transactions DROP COLUMN apply_started_by");
            db.prepare("UPDATE _cf_METADATA SET value = ? WHERE key = 1").run(alarmAt);
          } catch {
            // Not a database with these tables.
          } finally {
            db.close();
          }
        }
      }
      const db = new DatabaseSync(join(root, "tofugraph-StateDO", "metadata.sqlite"));
      try {
        db.prepare("UPDATE _cf_ALARM SET scheduled_time = ?").run(alarmAt);
      } finally {
        db.close();
      }
    });
    // Its apply may not have written its first state yet: it does not expire when it was to, but a day after the upgrade.
    const view = async () => (await h.api<{ status: string; expires_at: string }>("GET", T(tx), h.adminKey)).body;
    expect(Date.parse((await view()).expires_at)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    await new Promise((r) => setTimeout(r, 4000));
    expect((await view()).status).toBe("open");
    expect((await h.api("POST", T(tx, "/abort"), h.adminKey, {})).status).toBe(200);
  });

  it("releases a plan from before plans were frozen when another project of the pull request is applied on merge", async () => {
    const yml = `${TOFUGRAPH_YML}  - name: other\n    dir: infra/app\n    state: other\napply: on_merge\n`;
    expect((await h.api("POST", "/acme/other", h.adminKey, stateFile(1, "o1"))).status).toBe(200);
    // How a pull request applies comes from the default branch.
    const main = h.gh.configs.get("main");
    h.gh.configs.set("main", yml);
    h.commit("r14", "a17", "b1", yml);
    h.gh.pulls.set(14, { number: 14, sha: "r14", ref: "pr14", files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED" }] });
    const seen = h.gh.dispatches.length;
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 14));
    await until("both plans' dispatches", async () => h.gh.dispatches.length >= seen + 2);
    const txOf: Record<string, string> = {};
    for (const d of h.gh.dispatches.slice(seen, seen + 2)) {
      const plan = await claim(d);
      const project = ((await h.runsOf(14)) as (Run & { project: string })[]).find((r) => r.id === plan.id)!.project;
      const tx = plan.run.tx_id;
      txOf[project] = tx;
      const base = `/api/v1/states/acme/${project === "app" ? "app" : "other"}/default/transactions/${tx}`;
      const reserved = await h.api<{ intent: string[] }>("PUT", `${base}/intent`, plan.token, { addresses: ["terraform_data.e"] });
      expect(reserved.status).toBe(200);
      const saved = await fetch(h.url + `${base}/plan`, { method: "PUT", headers: { authorization: `Bearer ${plan.token}` }, body: `PLAN 14 ${project}` });
      const planSha = ((await saved.json()) as { plan_sha256: string }).plan_sha256;
      const reported = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${plan.id}/report`, plan.token, {
        ok: true,
        summary: { add: 0, change: 1, destroy: 0, instances: 1 },
        plan_sha256: planSha,
        intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
      });
      expect(reported.body.status).toBe("succeeded");
    }
    // The plan of other is from before plans were frozen for their apply: the server never learned its plan file.
    await h.restart((persist) => {
      const root = join(persist, "do");
      for (const dir of readdirSync(root).filter((d) => d.endsWith("TenantDO"))) {
        for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite")) {
          const db = new DatabaseSync(join(root, dir, f));
          try {
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'runs'").get()) db.prepare("UPDATE runs SET plan_sha256 = NULL WHERE tx_id = ?").run(txOf.other!);
          } finally {
            db.close();
          }
        }
      }
    });
    h.gh.configs.set("merge14", yml);
    Object.assign(h.gh.pulls.get(14)!, { state: "closed", merged: true, mergedBy: "alice", mergeCommit: "merge14" });
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("closed", 14));
    // app is applied; other is not, and what its plan reserved is released now rather than when it expires.
    await until("the apply of app", async () => ((await h.runsOf(14)) as (Run & { project: string })[]).some((r) => r.command === "apply" && r.project === "app"));
    const other = `/api/v1/states/acme/other/default/transactions/${txOf.other}`;
    await until("other's plan to be released", async () => (await h.api<{ status: string }>("GET", other, h.adminKey)).body.status !== "open", 10_000);
    expect((await h.api<{ status: string }>("GET", other, h.adminKey)).body.status).toBe("aborted");
    expect((await h.api<{ status: string }>("GET", T(txOf.app!), h.adminKey)).body.status).toBe("open");
    await until("the note", async () => h.gh.comment(14).includes("planned before plans were frozen for their apply: other"));
    if (main === undefined) h.gh.configs.delete("main");
    else h.gh.configs.set("main", main);
  });
});

describe("a command on a pull request from a fork", () => {
  it("is ignored before anything is read or planned for it", async () => {
    h.commit("f9", "a9", "b9");
    h.gh.pulls.set(19, { number: 19, sha: "f9", ref: "main", files: ["infra/app/main.tf"], mergeable: true, reviews: [], fork: true });
    const seen = h.gh.dispatches.length;
    const from = h.gh.requests.length;
    expect((await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(19, "alice", "tofugraph plan"))).status).toBe(202);
    await until("the pull request to be read", async () => h.gh.requests.slice(from).includes("GET /repos/acme/infra/pulls/19"), 10_000);
    await new Promise((r) => setTimeout(r, 1000));
    // Only the pull request itself was read: not its files, its configuration or the commenter's permission.
    expect(h.gh.requests.slice(from).filter((r) => !r.startsWith("POST /app/installations/"))).toEqual(["GET /repos/acme/infra/pulls/19"]);
    expect(h.gh.dispatches.length).toBe(seen);
    expect(h.gh.comment(19)).toBe("");
  });
});
