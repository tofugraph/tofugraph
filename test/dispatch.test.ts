// Starting a run's workflow is tried again while GitHub does not confirm it, at most six times, and a workflow that
// any attempt started may claim the run until its time is up. A run stays bound to the App installation it was
// first sent through. A delivery whose handling was cut short after it queued runs does not queue them again when
// it is tried again, and plans that wait for a pull request's applies start once the last of those ends, however
// it ends. The test plays the GitHub Actions jobs itself, so it needs no OpenTofu.

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Dispatch } from "./fakegithub";
import { Harness, TOFUGRAPH_YML, until } from "./harness";

const h = new Harness();
const gh = h.gh;
const T = (tx: string, rest = "", state = "app") => `/api/v1/states/acme/${state}/default/transactions/${tx}${rest}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const TWO = TOFUGRAPH_YML + "  - name: app2\n    dir: infra/app2\n    state: app2\n";
const DISPATCH = /^POST \/repos\/acme\/infra\/actions\/workflows\/[^/]+\/dispatches$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const posts = (from: number) => gh.requests.slice(from).filter((r) => DISPATCH.test(r)).length;

/** Claims a dispatched run as its job would. */
async function claimAs(d: Dispatch): Promise<{ id: string; res: Response }> {
  const oidc = (await (await fetch(`${gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}&run_id=${d.run_id}`)).json()) as { value: string };
  const id = d.inputs.run!.split("/")[1]!;
  const res = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 3 }) });
  return { id, res };
}

/** Plays the plan job of a dispatch: reserves a change, saves a plan and reports. */
async function planJob(d: Dispatch, state = "app"): Promise<string> {
  const { id, res } = await claimAs(d);
  expect(res.status).toBe(201);
  const plan = (await res.json()) as { token: string; run: { tx_id: string } };
  const tx = plan.run.tx_id;
  const reserved = await h.api<{ intent: string[] }>("PUT", T(tx, "/intent", state), plan.token, { addresses: ["terraform_data.a"] });
  expect(reserved.status).toBe(200);
  const saved = await fetch(h.url + T(tx, "/plan", state), { method: "PUT", headers: { authorization: `Bearer ${plan.token}` }, body: `PLAN ${id}` });
  const reported = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${id}/report`, plan.token, {
    ok: true,
    summary: { add: 0, change: 1, destroy: 0, instances: 1 },
    plan_sha256: ((await saved.json()) as { plan_sha256: string }).plan_sha256,
    intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
  });
  expect(reported.body.status).toBe("succeeded");
  return id;
}

/** Records pull request n at commit sha, approved by alice. */
function pull(n: number, sha: string, yml = TOFUGRAPH_YML): void {
  h.commit(sha, "a2", "b1", yml);
  gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [{ user: "alice", state: "APPROVED", commit: sha }] });
}

/** Opens pull request n at commit sha and plays its plan job. */
async function opened(n: number, sha: string, yml = TOFUGRAPH_YML): Promise<string> {
  pull(n, sha, yml);
  const seen = gh.dispatches.length;
  await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", n));
  return planJob(await until("the plan's dispatch", async () => gh.dispatches[seen]));
}

const say = (n: number, text: string) => gh.webhook(h.url, "issue_comment", gh.commentEvent(n, "alice", text));

/** Runs fn on the stopped server's SQLite file of the tenant object. */
function onTenantDb(persist: string, fn: (db: DatabaseSync) => void): void {
  const root = join(persist, "do");
  for (const dir of readdirSync(root).filter((x) => x.endsWith("TenantDO"))) {
    for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
      const db = new DatabaseSync(join(root, dir, f));
      try {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events'").get()) fn(db);
      } finally {
        db.close();
      }
    }
  }
}

/** The workflow run of dispatch d ends as cancelled, before it claimed its run. */
const cancelled = (d: Dispatch, id: number) =>
  gh.webhook(h.url, "workflow_run", {
    action: "completed",
    workflow_run: {
      id,
      event: "workflow_dispatch",
      head_branch: "main",
      head_repository: { full_name: "acme/infra" },
      path: ".github/workflows/tofugraph.yml",
      display_title: `tofugraph ${d.inputs.run}`,
      conclusion: "cancelled",
      html_url: `${gh.url}/runs/${id}`,
    },
  });

/** Closes pull request n and waits until none of its runs is active and no plan holds a transaction. */
async function close(n: number): Promise<void> {
  gh.pulls.get(n)!.state = "closed";
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
  await until(`#${n} released`, async () => {
    for (const state of ["app", "app2"]) {
      const open = await h.api<{ transactions?: unknown[] }>("GET", `/api/v1/states/acme/${state}/default/transactions?status=open`, h.adminKey);
      if (open.body.transactions?.length) return false;
    }
    return (await h.runsOf(n)).every((r) => !["waiting", "dispatched", "running"].includes(r.status));
  });
}

beforeAll(async () => {
  // A retry waits a tenth of a second at first, doubling each time; a workflow has eight seconds to claim its run.
  await h.start({ TOFUGRAPH_EVENT_RETRY_SECONDS: "0.1", TOFUGRAPH_CLAIM_TIMEOUT_SECONDS: "8" }, mkdtempSync(join(tmpdir(), "tofugraph-dispatch-")));
  await h.installApp();
  gh.permissions.set("alice", "write");
  gh.onDispatch = () => undefined; // the test plays the jobs
});

afterAll(() => h.stop());

describe("starting a run's workflow", () => {
  it("lets a workflow that the last attempt started claim the run, for as long as any workflow may", async () => {
    pull(1, "d1");
    const from = gh.requests.length;
    const seen = gh.dispatches.length;
    // GitHub refuses five attempts; it starts the workflow on the sixth, and its answer is lost.
    gh.failDispatches = 5;
    gh.loseDispatches = 1;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 1));
    const d = await until("the sixth attempt", async () => gh.dispatches[seen], 30_000);
    expect(posts(from)).toBe(6);
    // Longer than a seventh attempt would have waited: the run still waits for the workflow, which claims it.
    await sleep(4500);
    expect((await h.runsOf(1))[0]).toMatchObject({ command: "plan", status: "waiting" });
    await planJob(d);
    expect(posts(from)).toBe(6);
    await close(1);
  });

  it("sends at most six attempts, and ends the run once a workflow the last one started had its time to claim it", async () => {
    pull(2, "d2");
    const from = gh.requests.length;
    gh.failDispatches = 100;
    try {
      await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 2));
      const [plan] = await until("the plan ended", async () => {
        const rs = await h.runsOf(2);
        return rs[0]?.status === "failed" && rs;
      }, 40_000);
      expect(plan!.error).toContain("GitHub did not confirm any of 6 attempts, and no workflow claimed the run");
      expect(posts(from)).toBe(6);
    } finally {
      gh.failDispatches = 0;
    }
    await close(2);
  });

  it("starts a plan that waited for the pull request's apply once that apply is cancelled", async () => {
    await opened(3, "d3", TWO);
    // The apply of app waits for GitHub; app2, planned now, waits for the apply.
    gh.failDispatches = 100;
    await say(3, "tofugraph apply -p app");
    const apply = await until("the apply waiting", async () => (await h.runsOf(3)).find((r) => r.command === "apply" && r.status === "waiting"));
    await say(3, "tofugraph plan -p app2");
    const waiting = await until("app2's plan waiting", async () => (await h.runsOf(3)).find((r) => r.project === "app2" && r.status === "waiting"));
    gh.failDispatches = 0;
    // Planning app again cancels its apply: app2's plan starts, as it would once the apply ended.
    const seen = gh.dispatches.length;
    await say(3, "tofugraph plan -p app");
    await until("app2's plan dispatched", async () => gh.dispatches.slice(seen).find((x) => x.inputs.run === `acme/${waiting.id}`), 15_000);
    expect((await h.runsOf(3)).find((r) => r.id === apply.id)).toMatchObject({ status: "cancelled" });
    await close(3);
  });

  it("does not send a run again through another installation of the App", async () => {
    await opened(4, "d4");
    const seen = gh.dispatches.length;
    // The first attempt starts the workflow, and its answer is lost; GitHub refuses the attempts after it.
    gh.loseDispatches = 1;
    gh.onDispatch = () => {
      gh.failDispatches = 100;
    };
    try {
      await say(4, "tofugraph plan");
      const d = await until("the first attempt", async () => gh.dispatches[seen]);
      const id = d.inputs.run!.split("/")[1]!;
      // The App is installed again, and the new installation is linked to the tenant; a comment comes through it.
      gh.installations.set(12, { login: "acme", type: "Organization" });
      gh.installation = 12;
      const install = await h.api<{ url: string }>("POST", "/api/v1/tenants/acme/github/install", h.adminKey, { account: "acme" });
      expect((await h.finishInstall(new URL(install.body.url).searchParams.get("state")!, 12, "acme-owner")).status).toBe(200);
      await say(4, "tofugraph help");
      const run = await until("the plan ended", async () => (await h.runsOf(4)).find((r) => r.id === id && r.status !== "waiting"), 30_000);
      expect(run).toMatchObject({ status: "failed" });
      expect(run.error).toContain("the GitHub App or its installation changed after the run was queued");
      // The workflow that the first attempt started cannot claim it under the new installation.
      expect((await claimAs(d)).res.status).toBe(409);
    } finally {
      gh.failDispatches = 0;
      gh.onDispatch = () => undefined;
    }
    await close(4);
  });

  it("leaves a plan whose last attempt's workflow may still claim it waiting when the pull request's apply ends", async () => {
    await opened(6, "d6", TWO);
    // app2's plan: GitHub refuses five attempts, and starts the workflow on the sixth, whose answer is lost.
    let seen = gh.dispatches.length;
    gh.failDispatches = 5;
    gh.loseDispatches = 1;
    await say(6, "tofugraph plan -p app2");
    const plan = await until("the sixth attempt", async () => gh.dispatches[seen], 30_000);
    // app's apply starts and ends while that workflow has yet to claim the plan.
    seen = gh.dispatches.length;
    await say(6, "tofugraph apply -p app");
    const apply = await claimAs(await until("the apply's dispatch", async () => gh.dispatches[seen]));
    expect(apply.res.status).toBe(201);
    const claimed = (await apply.res.json()) as { token: string };
    await h.api("POST", `/api/v1/tenants/acme/runs/${apply.id}/report`, claimed.token, { ok: false, error: "stopped by the test" });
    await until("the apply ended", async () => (await h.runsOf(6)).find((r) => r.id === apply.id && r.status === "failed"));
    // The plan's workflow still claims it.
    await planJob(plan, "app2");
    await close(6);
  });

  it("lets a workflow that an earlier attempt started claim a plan that waits for the pull request's apply", async () => {
    await opened(11, "d11", TWO);
    // app2's plan: the first attempt starts the workflow and its answer is lost. GitHub refuses every attempt after
    // it, and app's apply is approved at once: it waits for GitHub, and app2's plan, tried again, waits for it.
    const seen = gh.dispatches.length;
    gh.loseDispatches = 1;
    gh.onDispatch = () => {
      gh.onDispatch = () => undefined;
      gh.failDispatches = 100;
      void say(11, "tofugraph apply -p app");
    };
    try {
      await say(11, "tofugraph plan -p app2");
      const plan = await until("app2's first attempt", async () => gh.dispatches[seen]);
      await until("the apply waiting", async () => (await h.runsOf(11)).find((r) => r.command === "apply" && r.status === "waiting"));
      // Longer than the attempts before the plan was put to wait for the apply.
      await sleep(2000);
      expect((await h.runsOf(11)).find((r) => r.project === "app2" && r.command === "plan")).toMatchObject({ status: "waiting" });
      // The workflow that the first attempt started still claims the plan.
      await planJob(plan, "app2");
    } finally {
      gh.failDispatches = 0;
      gh.onDispatch = () => undefined;
    }
    await close(11);
  });

  it("ends an apply once the last attempt's workflow had its time, even when GitHub cannot be asked then", async () => {
    await opened(7, "d7");
    const from = gh.requests.length;
    const seen = gh.dispatches.length;
    gh.failDispatches = 5;
    gh.loseDispatches = 1;
    await say(7, "tofugraph apply");
    await until("the sixth attempt", async () => gh.dispatches[seen], 30_000);
    // When its time to be claimed is up, GitHub cannot say whether the apply may still start.
    gh.onRequest = (m, path) => {
      if (m === "GET" && path === "/repos/acme/infra/pulls/7") throw new Error("unavailable");
    };
    try {
      const run = await until("the apply ended", async () => (await h.runsOf(7)).find((r) => r.command === "apply" && r.status === "failed"), 30_000);
      expect(run.error).toContain("GitHub did not confirm any of 6 attempts, and no workflow claimed the run");
    } finally {
      gh.onRequest = () => undefined;
    }
    expect(posts(from)).toBe(6);
    await close(7);
  });

  it("runs a comment's command when it is tried again after the head it brought was planned", async () => {
    await opened(8, "d8", TWO);
    // A commit is pushed, and a comment is the first the server hears of it; reading alice's access fails once.
    h.commit("d8b", "a3", "b1", TWO);
    gh.pulls.get(8)!.sha = "d8b";
    let fail = true;
    gh.onRequest = (m, path) => {
      if (fail && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        fail = false;
        throw new Error("unavailable");
      }
    };
    const seen = gh.dispatches.length;
    try {
      await say(8, "tofugraph plan -p app2");
      // The new head's plan of app, then, once the comment is tried again, the plan of app2 it asked for.
      await until("app2's plan", async () => {
        const plans = (await h.runsOf(8)).filter((r) => r.command === "plan" && r.sha === "d8b");
        return plans.some((r) => r.project === "app2") && gh.dispatches.length - seen === 2;
      }, 30_000);
    } finally {
      gh.onRequest = () => undefined;
    }
    expect(fail).toBe(false);
    await close(8);
  });

  it("keeps an apply, and projects planned by name, when a late event for the same head is tried again", async () => {
    await opened(9, "d9", TWO);
    let seen = gh.dispatches.length;
    await say(9, "tofugraph plan -p app2");
    await planJob(await until("app2's plan", async () => gh.dispatches[seen]), "app2");
    seen = gh.dispatches.length;
    await say(9, "tofugraph apply -p app");
    const id = (await until("the apply's dispatch", async () => gh.dispatches[seen])).inputs.run!.split("/")[1]!;
    // A late event for the same head fails once while GitHub is asked, and is tried again.
    const from = gh.requests.length;
    let fail = true;
    gh.onRequest = (m, path) => {
      if (fail && m === "GET" && path === "/repos/acme/infra/contents/.tofugraph.yml") {
        fail = false;
        throw new Error("unavailable");
      }
    };
    try {
      await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 9));
      await until("the event tried again", async () => !fail && gh.requests.slice(from).filter((r) => r.startsWith("GET /repos/acme/infra/pulls/9/files")).length >= 1, 30_000);
      await sleep(1000);
    } finally {
      gh.onRequest = () => undefined;
    }
    expect((await h.runsOf(9)).find((r) => r.id === id)).toMatchObject({ status: "dispatched" });
    expect(gh.comment(9)).toContain("app2");
    await close(9);
  });

  it("does not apply a head pushed after an apply comment was first read, when the comment is tried again", async () => {
    await opened(13, "d13");
    let failing = true;
    let fails = 0;
    gh.onRequest = (m, path) => {
      if (failing && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        fails++;
        throw new Error("unavailable");
      }
    };
    const seen = gh.dispatches.length;
    try {
      await say(13, "tofugraph apply");
      await until("the first attempt", async () => fails >= 1);
      // A commit is pushed and approved too; the comment, tried again, plans it, and that plan succeeds.
      h.commit("d13b", "a3", "b1");
      Object.assign(gh.pulls.get(13)!, { sha: "d13b", reviews: [{ user: "alice", state: "APPROVED", commit: "d13b" }] });
      await planJob(await until("the new head's plan", async () => gh.dispatches[seen], 30_000));
    } finally {
      failing = false;
    }
    await until("the refusal", async () => gh.comment(13).includes("`tofugraph apply` refused: a commit was pushed after this comment was first read at d13;"), 30_000);
    gh.onRequest = () => undefined;
    expect((await h.runsOf(13)).filter((r) => r.command === "apply")).toEqual([]);
    await close(13);
  });

  it("does not apply a head pushed after an apply comment was first read, when GitHub sends the comment again after its tries ran out", async () => {
    await opened(14, "d14");
    let failing = true;
    let fails = 0;
    gh.onRequest = (m, path) => {
      if (failing && m === "GET" && path === "/repos/acme/infra/collaborators/alice/permission") {
        fails++;
        throw new Error("unavailable");
      }
    };
    const event = gh.commentEvent(14, "alice", "tofugraph apply");
    const seen = gh.dispatches.length;
    try {
      await gh.webhook(h.url, "issue_comment", event, undefined, "redelivered-14");
      // Every attempt fails, and the delivery is dropped.
      await until("the last attempt", async () => fails >= 8, 60_000);
      await sleep(1000);
    } finally {
      failing = false;
      gh.onRequest = () => undefined;
    }
    // A commit is pushed and approved; then GitHub sends the comment again, as the same delivery.
    h.commit("d14b", "a3", "b1");
    Object.assign(gh.pulls.get(14)!, { sha: "d14b", reviews: [{ user: "alice", state: "APPROVED", commit: "d14b" }] });
    await gh.webhook(h.url, "issue_comment", event, undefined, "redelivered-14");
    await planJob(await until("the new head's plan", async () => gh.dispatches[seen], 30_000));
    await until("the refusal", async () => gh.comment(14).includes("`tofugraph apply` refused: a commit was pushed after this comment was first read at d14;"), 30_000);
    expect((await h.runsOf(14)).filter((r) => r.command === "apply")).toEqual([]);
    await close(14);
  });

  // Last, since it restarts the server.
  it("does not queue runs again when a delivery that queued them is tried again", async () => {
    await opened(5, "d5");
    let seen = gh.dispatches.length;
    const comment = gh.commentEvent(5, "alice", "tofugraph apply");
    await gh.webhook(h.url, "issue_comment", comment, undefined, "apply-5");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    const id = d.inputs.run!.split("/")[1]!;
    // Its workflow is cancelled before it claims the run.
    await gh.webhook(h.url, "workflow_run", {
      action: "completed",
      workflow_run: {
        id: 95,
        event: "workflow_dispatch",
        head_branch: "main",
        head_repository: { full_name: "acme/infra" },
        path: ".github/workflows/tofugraph.yml",
        display_title: `tofugraph ${d.inputs.run}`,
        conclusion: "cancelled",
        html_url: `${gh.url}/runs/95`,
      },
    });
    await until("the apply failed", async () => (await h.runsOf(5)).find((r) => r.id === id && r.status === "failed"));
    // The comment's delivery is stored again, as it is when the server stops after queuing the apply and before it
    // counts the delivery as handled.
    await h.restart((persist) => {
      const root = join(persist, "do");
      for (const dir of readdirSync(root).filter((x) => x.endsWith("TenantDO"))) {
        for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
          const db = new DatabaseSync(join(root, dir, f));
          try {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events'").get()) continue;
            db.prepare("DELETE FROM deliveries WHERE id = ?").run("apply-5");
            db.prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, ?, ?, ?, 1, 0, ?, NULL)").run(
              "apply-5",
              "acme/infra#5",
              "issue_comment",
              JSON.stringify({ ...comment, repository: gh.repo, installation: { id: gh.installation } }),
              Date.now() - 60_000,
            );
          } finally {
            db.close();
          }
        }
      }
    });
    // A later comment is handled after the stored delivery is tried again: that only shows the apply it queued.
    seen = gh.dispatches.length;
    await say(5, "tofugraph plan");
    const runs = await until("the second plan", async () => {
      const rs = await h.runsOf(5);
      return rs.filter((r) => r.command === "plan").length === 2 && rs;
    });
    expect(runs.filter((r) => r.command === "apply").map((r) => r.id)).toEqual([id]);
    await until("the plan's dispatch", async () => gh.dispatches[seen]);
    expect(gh.dispatches.slice(seen).map((x) => x.inputs.run)).toEqual([`acme/${runs.find((r) => r.command === "plan")!.id}`]);
    await close(5);
  });

  it("does not queue runs again for a delivery whose last attempt was cut short after it queued them, or that is sent again", async () => {
    await opened(10, "d10");
    let seen = gh.dispatches.length;
    const comment = gh.commentEvent(10, "alice", "tofugraph apply");
    await gh.webhook(h.url, "issue_comment", comment, undefined, "apply-10");
    const d = await until("the apply's dispatch", async () => gh.dispatches[seen]);
    const id = d.inputs.run!.split("/")[1]!;
    await cancelled(d, 96);
    await until("the apply failed", async () => (await h.runsOf(10)).find((r) => r.id === id && r.status === "failed"));
    // The delivery's last attempt was cut short after it queued the apply.
    await h.restart((persist) =>
      onTenantDb(persist, (db) => {
        db.prepare("DELETE FROM deliveries WHERE id = ?").run("apply-10");
        db.prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error) VALUES (?, ?, ?, ?, 8, 0, ?, NULL)").run(
          "apply-10",
          "acme/infra#10",
          "issue_comment",
          JSON.stringify({ ...comment, repository: gh.repo, installation: { id: gh.installation } }),
          Date.now() - 60_000,
        );
      }),
    );
    seen = gh.dispatches.length;
    await say(10, "tofugraph plan");
    await planJob(await until("the plan's dispatch", async () => gh.dispatches[seen]));
    // It counts as delivered.
    let remembered = false;
    await h.restart((persist) =>
      onTenantDb(persist, (db) => {
        remembered = !!db.prepare("SELECT 1 FROM deliveries WHERE id = ?").get("apply-10");
        // And is forgotten, as it is once it is older than the server remembers deliveries.
        db.prepare("DELETE FROM deliveries WHERE id = ?").run("apply-10");
      }),
    );
    expect(remembered).toBe(true);
    // GitHub sends it again, while a finished plan could be applied: that only shows the apply it queued.
    await gh.webhook(h.url, "issue_comment", comment, undefined, "apply-10");
    seen = gh.dispatches.length;
    await say(10, "tofugraph plan");
    await until("the plan's dispatch", async () => gh.dispatches[seen]);
    expect((await h.runsOf(10)).filter((r) => r.command === "apply").map((r) => r.id)).toEqual([id]);
    await close(10);
  });

  it("plans the head a comment brought when the comment is tried again after an attempt that recorded the head was cut short", async () => {
    await opened(12, "d12", TWO);
    // A commit is pushed, and a comment is the first the server hears of it. Its attempt recorded the new head and
    // was cut short before it planned that head.
    h.commit("d12b", "a3", "b1", TWO);
    gh.pulls.get(12)!.sha = "d12b";
    const comment = gh.commentEvent(12, "alice", "tofugraph plan -p app2");
    await h.restart((persist) =>
      onTenantDb(persist, (db) => {
        db.prepare("UPDATE pulls SET head_sha = 'd12b' WHERE number = 12").run();
        db.prepare("INSERT INTO events (delivery, key, name, payload, attempts, next_at, received_at, error, moved) VALUES (?, ?, ?, ?, 1, 0, ?, NULL, 1)").run(
          "plan-12",
          "acme/infra#12",
          "issue_comment",
          JSON.stringify({ ...comment, repository: gh.repo, installation: { id: gh.installation } }),
          Date.now() - 60_000,
        );
      }),
    );
    // The next delivery about the pull request has the cut-short one handled first, which plans the new head.
    await say(12, "tofugraph plan -p app2");
    await until("app's plan of the new head", async () => (await h.runsOf(12)).some((r) => r.command === "plan" && r.sha === "d12b" && r.project === "app"), 30_000);
    await close(12);
  });

  it("handles a close that the server before the queue of deliveries was still trying again when it was replaced", async () => {
    await opened(15, "d15");
    // The pull request was closed; that server could not handle it yet and was to try again in a minute.
    gh.pulls.get(15)!.state = "closed";
    await h.restart((persist) =>
      onTenantDb(persist, (db) => {
        db.exec("ALTER TABLE pulls ADD COLUMN close_at INTEGER");
        db.exec("ALTER TABLE pulls ADD COLUMN close_tries INTEGER NOT NULL DEFAULT 0");
        db.prepare("UPDATE pulls SET close_at = ?, close_tries = 1 WHERE number = 15").run(Date.now() + 60_000);
      }),
    );
    // The next request wakes the tenant's object, which takes the close up at once.
    await until(
      "#15 released",
      async () => {
        const open = await h.api<{ transactions?: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey);
        return !open.body.transactions?.length && (await h.runsOf(15)).every((r) => r.status === "cancelled");
      },
      30_000,
    );
  });

  it("hands over a run that a server from before every waiting run had a time left waiting, once it is upgraded", async () => {
    await opened(16, "d16");
    // The alarm that shows the plan on the pull request goes off first: nothing else is due after it.
    await until("#16's plan shown", async () => gh.comment(16).includes("| app | app/default | [+0 ~1 -0](https://github.example/"), 30_000);
    // That server recorded a plan of #16 and was replaced before it started its workflow: the run waits with no time.
    await h.restart((persist) =>
      onTenantDb(persist, (db) => {
        db.exec("CREATE TEMP TABLE left AS SELECT * FROM runs WHERE number = 16 AND command = 'plan'");
        db.exec(`UPDATE left SET id = 'left16', status = 'waiting', deadline = NULL, dispatch_tries = 0, installation = NULL, claim_by = NULL,
          tx_id = NULL, token_hash = NULL, summary = NULL, plan_sha256 = NULL, policy = NULL, gh_run_id = NULL, started_at = NULL, finished_at = NULL`);
        db.exec("INSERT INTO runs SELECT * FROM left");
        db.exec("DELETE FROM repairs WHERE name = 'orphaned-runs'");
        // Nothing else was due: no alarm is set (the object keeps it under key 1).
        db.exec("DELETE FROM _cf_METADATA WHERE key = 1");
      }),
    );
    // The next request wakes the tenant's object, whose alarm then hands the run over.
    await h.runsOf(16);
    await until("the left run's dispatch", async () => gh.dispatches.some((d) => d.inputs.run === "acme/left16"), 30_000);
    await close(16);
  });
});
