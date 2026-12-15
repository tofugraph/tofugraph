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
}

/** Claims a dispatched run as its job would. */
async function claim(d: Dispatch): Promise<Claimed> {
  const oidc = (await (await fetch(`${h.gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}`)).json()) as { value: string };
  const ghRun = (JSON.parse(Buffer.from(oidc.value.split(".")[1]!, "base64url").toString()) as { run_id: string }).run_id;
  const id = d.inputs.run!.split("/")[1]!;
  const r = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: "{}" });
  expect(r.status).toBe(201);
  return { id, ghRun, ...((await r.json()) as { token: string; run: Claimed["run"] }) };
}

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

    // Once GitHub says the job ended, the token stops working.
    await h.gh.webhook(h.url, "workflow_run", {
      action: "completed",
      workflow_run: {
        id: Number(apply.ghRun),
        event: "workflow_dispatch",
        head_branch: "main",
        head_repository: { full_name: "acme/infra" },
        path: ".github/workflows/tofugraph.yml",
        display_title: `tofugraph acme/${apply.id}`,
        conclusion: "failure",
        html_url: `${h.gh.url}/runs/${apply.ghRun}`,
      },
    });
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
