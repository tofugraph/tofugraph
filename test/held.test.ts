// An apply that changed resources but could not commit: the runner retries
// the commit while the state is locked, and when it gives up the
// transaction is kept and listed on the pull request until someone commits
// or discards it. Real OpenTofu or Terraform, run as the GitHub Actions job.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BIN, CLI, Harness, ok, run, until } from "./harness";

const h = new Harness();
const S = (rest = "") => `/api/v1/states/acme/app/default${rest}`;

interface Tx {
  id: string;
  status: string;
  label: string | null;
  intent: string[] | null;
  apply_started_at: number | null;
}

async function openTx(label: string): Promise<Tx> {
  const txs = (await h.api<{ transactions: Tx[] }>("GET", S("/transactions?status=open"), h.adminKey)).body.transactions;
  const t = txs.find((x) => x.label === label);
  if (!t) throw new Error(`no open transaction ${label} in ${JSON.stringify(txs)}`);
  return t;
}

/** Waits until an apply has written value into the transaction's state. */
async function applied(tx: string, value: string): Promise<void> {
  await until(`the apply to write ${value}`, async () => {
    const r = await fetch(`${h.url}${S(`/transactions/${tx}/state`)}`, { headers: { authorization: `Bearer ${h.adminKey}` } });
    return r.ok && (await r.text()).includes(`"${value}"`);
  });
}

const lock = (method: "LOCK" | "UNLOCK", id: string) =>
  fetch(`${h.url}/acme/app/lock`, { method, headers: { authorization: `Bearer ${h.adminKey}` }, body: JSON.stringify({ ID: id, Who: "test" }) });

function pull(n: number, sha: string): void {
  h.gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED" }] });
}

beforeAll(async () => {
  await h.start();
  await h.installApp();
  await h.applyBase("a1", "b1");
  h.gh.permissions.set("alice", "write");
});

afterAll(() => h.stop());

describe.skipIf(!BIN)("an apply that cannot commit", () => {
  it("retries the commit while someone holds the state's lock", async () => {
    h.runnerEnv.TOFUGRAPH_COMMIT_RETRY_SECONDS = "120";
    h.commit("r1", "a2", "b1");
    pull(1, "r1");
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 1));
    const [p] = await h.finished(1, "plan");
    expect(p!.status, p!.error ?? "").toBe("succeeded");
    const tx = await openTx("acme/infra#1 (app)");

    expect((await lock("LOCK", "held-by-test")).status).toBe(200);
    await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(1, "alice", "tofugraph apply"));
    await applied(tx.id, "a2");
    // The commit is refused while the lock is held; let it go after a few tries.
    await new Promise((r) => setTimeout(r, 2500));
    expect((await h.api<Tx>("GET", S(`/transactions/${tx.id}`), h.adminKey)).body.status).toBe("open");
    expect((await lock("UNLOCK", "held-by-test")).status).toBe(200);

    const [a] = await h.finished(1, "apply");
    expect(a!.status, a!.error ?? "").toBe("succeeded");
    // The apply's own runner retried the commit; its result may land after the run reported.
    const mine = await until("the apply runner's result", async () => h.runnerResults.find((r) => r.stderr.includes(`apply of app (acme/infra#1)`)));
    expect(mine.stderr).toContain(`committing transaction ${tx.id} failed`);
    expect((await h.state())["terraform_data.a"]).toBe("a2");
    expect(h.gh.comment(1)).not.toContain("Needs attention");
  });

  it("keeps the transaction and lists it on the pull request when the commit gives up", async () => {
    h.runnerEnv.TOFUGRAPH_COMMIT_RETRY_SECONDS = "0";
    h.commit("r2", "a3", "b1");
    pull(2, "r2");
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 2));
    const [p] = await h.finished(2, "plan");
    expect(p!.status, p!.error ?? "").toBe("succeeded");
    const tx = await openTx("acme/infra#2 (app)");

    expect((await lock("LOCK", "held-by-test")).status).toBe(200);
    await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(2, "alice", "tofugraph apply"));
    const [a] = await h.finished(2, "apply");
    expect(a!.status).toBe("failed");
    // The apply changed a, and the transaction that knows it is still open with its reservation.
    const kept = (await h.api<Tx>("GET", S(`/transactions/${tx.id}`), h.adminKey)).body;
    expect(kept).toMatchObject({ status: "open", intent: expect.arrayContaining(["terraform_data.a"]) });
    expect(kept.apply_started_at).not.toBeNull();
    await until("the comment to list the transaction", async () => h.gh.comment(2).includes("**Needs attention:**"));
    expect(h.gh.comment(2)).toContain(`transaction \`${tx.id}\``);
    expect(h.gh.comment(2)).toContain(`tofugraph tx commit ${tx.id} --state acme/app/default`);
    await until("a failed apply status", async () =>
      h.gh.latestStatuses("r2").some((s) => s.context === "tofugraph/apply" && s.state === "failure" && (s.description ?? "").includes("need")),
    );

    // A new push plans again, but does not abort the transaction or drop it from the comment.
    h.commit("r2b", "a4", "b1");
    h.gh.pulls.get(2)!.sha = "r2b";
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("synchronize", 2));
    await until("a plan of r2b to finish", async () => (await h.runsOf(2)).some((r) => r.sha === "r2b" && r.command === "plan" && !["waiting", "dispatched", "running"].includes(r.status)));
    expect((await h.api<Tx>("GET", S(`/transactions/${tx.id}`), h.adminKey)).body.status).toBe("open");
    expect(h.gh.comment(2)).toContain(`transaction \`${tx.id}\``);
    // The kept transaction still reserves a, so the new plan cannot take it.
    const newer = (await h.runsOf(2)).find((r) => r.sha === "r2b" && r.command === "plan")!;
    expect(newer.status).toBe("failed");
    expect(newer.error).toContain("terraform_data.a");

    // Once the lock is gone, someone commits it with the command the comment gives.
    expect((await lock("UNLOCK", "held-by-test")).status).toBe(200);
    ok(await run(process.execPath, [CLI, "tx", "commit", tx.id, "--state", "acme/app/default"], process.cwd(), { TOFUGRAPH_URL: h.url, TOFUGRAPH_API_KEY: h.adminKey }));
    expect((await h.state())["terraform_data.a"]).toBe("a3");
    // The pull request drops it without waiting for another event.
    await until("the comment to drop the transaction", async () => !h.gh.comment(2).includes("Needs attention"), 10_000);
  });

  it("does not list an apply that stopped before changing anything", async () => {
    h.commit("r3", "a3", "b4");
    pull(3, "r3");
    await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", 3));
    const [p] = await h.finished(3, "plan");
    expect(p!.status, p!.error ?? "").toBe("succeeded");
    const tx = await openTx("acme/infra#3 (app)");
    // Someone writes b straight to the state after the plan, so the plan can no longer be applied.
    const live = JSON.parse(await (await fetch(`${h.url}/acme/app`, { headers: { authorization: `Bearer ${h.adminKey}` } })).text());
    live.serial += 1;
    for (const r of live.resources) if (r.name === "b") r.instances[0].attributes.input = { value: "b-direct", type: "string" };
    expect((await fetch(`${h.url}/acme/app`, { method: "POST", headers: { authorization: `Bearer ${h.adminKey}` }, body: JSON.stringify(live) })).status).toBe(200);

    await h.gh.webhook(h.url, "issue_comment", h.gh.commentEvent(3, "alice", "tofugraph apply"));
    const [a] = await h.finished(3, "apply");
    expect(a!.status).toBe("failed");
    expect(a!.error).toContain("nothing was changed");
    const t = (await h.api<Tx & { applied: string | null }>("GET", S(`/transactions/${tx.id}`), h.adminKey)).body;
    expect(t).toMatchObject({ apply_started_at: null, applied: null });
    await until("the comment to show the failed apply", async () => h.gh.comment(3).includes("failed"));
    expect(h.gh.comment(3)).not.toContain("Needs attention");
    expect((await h.state())["terraform_data.b"]).toBe("b-direct");
  });
});
