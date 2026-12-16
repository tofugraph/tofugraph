// Webhook deliveries that fail, for example during a GitHub outage, are kept
// and tried again, in order per pull request, and only a delivery that was
// handled counts as delivered.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BIN, Harness, TOFUGRAPH_YML, until } from "./harness";

const h = new Harness();
const gh = h.gh;

beforeAll(async () => {
  await h.start({ TOFUGRAPH_EVENT_RETRY_SECONDS: "1" });
  await h.installApp();
  await h.applyBase("a1", "b1");
});

afterAll(() => h.stop());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Closes pull request n and waits until none of its runs is active and none of its plans holds a transaction. */
async function close(n: number): Promise<void> {
  Object.assign(gh.pulls.get(n)!, { state: "closed" });
  await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", n));
  await until(`#${n} closed`, async () => {
    const open = await h.api<{ transactions: { label: string | null }[] }>(
      "GET",
      "/api/v1/states/acme/app/default/transactions?status=open",
      h.adminKey,
    );
    const runs = await h.runsOf(n);
    return (
      !open.body.transactions.some((t) =>
        t.label?.startsWith(`acme/infra#${n} `),
      ) &&
      runs.every(
        (r) => !["waiting", "dispatched", "running"].includes(r.status),
      )
    );
  });
}

describe.skipIf(!BIN)("webhook deliveries", () => {
  it("tries a delivery again after GitHub failed, and ignores a redelivery once it was handled", async () => {
    h.commit("w1", "a2", "b1");
    gh.pulls.set(1, {
      number: 1,
      sha: "w1",
      ref: "pr1",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [],
    });
    // A long description makes a payload larger than any that is stored whole; it is still kept and tried again.
    const opened = gh.pullEvent("opened", 1);
    Object.assign(opened.pull_request, { body: "x".repeat(3 * 1024 * 1024) });
    gh.outage = true;
    expect(
      (await gh.webhook(h.url, "pull_request", opened, gh.repo, "delivery-1"))
        .status,
    ).toBe(202);
    // Redelivering it while it waits for a retry does not queue it twice.
    expect(
      (await gh.webhook(h.url, "pull_request", opened, gh.repo, "delivery-1"))
        .status,
    ).toBe(202);
    await sleep(2500);
    expect(await h.runsOf(1)).toEqual([]);
    gh.outage = false;
    const [plan] = await h.finished(1, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    expect(gh.dispatches.length).toBe(1);
    // A redelivery of a handled delivery is not handled again: the server does not even look at the pull request.
    const from = gh.requests.length;
    expect(
      (
        await gh.webhook(
          h.url,
          "pull_request",
          gh.pullEvent("reopened", 1),
          gh.repo,
          "delivery-1",
        )
      ).status,
    ).toBe(202);
    await sleep(2000);
    expect(
      gh.requests
        .slice(from)
        .filter(
          (r) =>
            r === "GET /repos/acme/infra/pulls/1" || r.includes("/contents/"),
        ),
    ).toEqual([]);
    expect((await h.runsOf(1)).length).toBe(1);
  });

  it("handles a pull request's deliveries in the order they came", async () => {
    // A push fails to be handled; the close that follows must not overtake it.
    h.commit("w2", "a3", "b1");
    Object.assign(gh.pulls.get(1)!, { sha: "w2" });
    gh.outage = true;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("synchronize", 1));
    Object.assign(gh.pulls.get(1)!, { state: "closed" });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 1));
    await sleep(1500);
    const from = gh.requests.length;
    gh.outage = false;
    await until("the push and the close handled", async () => {
      const runs = await h.runsOf(1);
      const open = await h.api<{ transactions: unknown[] }>(
        "GET",
        "/api/v1/states/acme/app/default/transactions?status=open",
        h.adminKey,
      );
      // The push is handled first: it finds the pull request closed by now, so it plans nothing, and the close
      // discards what was left.
      const asked = gh.requests
        .slice(from)
        .includes("GET /repos/acme/infra/pulls/1");
      return (
        asked &&
        runs.every(
          (r) => !["waiting", "dispatched", "running"].includes(r.status),
        ) &&
        open.body.transactions.length === 0
      );
    });
    expect((await h.runsOf(1)).filter((r) => r.sha === "w2")).toEqual([]);
    const later = await h.runsOf(1);
    await sleep(2500);
    // Nothing reopened the pull request afterwards.
    expect(await h.runsOf(1)).toEqual(later);
    expect(
      (
        await h.api<{ transactions: unknown[] }>(
          "GET",
          "/api/v1/states/acme/app/default/transactions?status=open",
          h.adminKey,
        )
      ).body.transactions,
    ).toEqual([]);
  });

  it("starts a run's workflow again, as the same run, after GitHub failed to start it", async () => {
    h.commit("w3", "a1", "b3");
    gh.pulls.set(3, {
      number: 3,
      sha: "w3",
      ref: "pr3",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [],
    });
    const from = gh.requests.length;
    const dispatched = gh.dispatches.length;
    gh.failDispatches = 2;
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 3));
    const [plan] = await h.finished(3, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    expect((await h.runsOf(3)).length).toBe(1);
    expect(
      gh.requests
        .slice(from)
        .filter((r) =>
          /^POST \/repos\/acme\/infra\/actions\/workflows\/[^/]+\/dispatches$/.test(
            r,
          ),
        ).length,
    ).toBe(3);
    expect(gh.dispatches.slice(dispatched).map((d) => d.inputs.run)).toEqual([
      `acme/${plan!.id}`,
    ]);
  });

  it("checks an apply again before it starts its workflow again", async () => {
    const onMerge = TOFUGRAPH_YML + "apply: on_merge\n";
    gh.configs.set("main", onMerge);
    gh.permissions.set("carol", "write");
    h.commit("w4", "a4", "b1", onMerge);
    gh.pulls.set(4, {
      number: 4,
      sha: "w4",
      ref: "pr4",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [{ user: "carol", state: "APPROVED" }],
    });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 4));
    const [plan] = await h.finished(4, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    const dispatched = gh.dispatches.length;
    gh.failDispatches = 3;
    gh.configs.set("merge-w4", onMerge);
    Object.assign(gh.pulls.get(4)!, {
      state: "closed",
      merged: true,
      mergedBy: "carol",
      mergeCommit: "merge-w4",
    });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("closed", 4));
    await until("the apply waiting to be dispatched again", async () =>
      (await h.runsOf(4)).some(
        (r) => r.command === "apply" && r.status === "waiting",
      ),
    );
    // While it waits, a reviewer with write access requests changes.
    gh.permissions.set("erin", "write");
    gh.pulls.get(4)!.reviews.push({ user: "erin", state: "CHANGES_REQUESTED" });
    const [apply] = await h.finished(4, "apply");
    expect(apply!.status).toBe("failed");
    expect(apply!.error).toContain(
      "the apply was not started: A reviewer requested changes",
    );
    expect(gh.dispatches.slice(dispatched)).toEqual([]);
    expect(await h.state()).toMatchObject({ "terraform_data.a": "a1" });
    gh.failDispatches = 0;
    gh.configs.delete("main");
    gh.configs.delete("merge-w4");
  });

  it("lets a workflow claim its run when the answer to starting it was lost", async () => {
    await close(3);
    h.commit("w5", "a1", "b5");
    gh.pulls.set(5, {
      number: 5,
      sha: "w5",
      ref: "pr5",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [],
    });
    const dispatched = gh.dispatches.length;
    const job = gh.onDispatch;
    // The workflow starts, but the server hears that the request failed; it is not started a second time.
    gh.loseDispatches = 1;
    gh.onDispatch = (d) => {
      gh.failDispatches = 100;
      job(d);
    };
    try {
      await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 5));
      const [plan] = await h.finished(5, "plan");
      expect(plan!.status, plan!.error ?? "").toBe("succeeded");
      expect(gh.dispatches.slice(dispatched).map((d) => d.inputs.run)).toEqual([
        `acme/${plan!.id}`,
      ]);
    } finally {
      gh.failDispatches = 0;
      gh.onDispatch = job;
    }
    await close(5);
  });

  it("does not end a run whose workflow was started twice when one of them ends", async () => {
    h.commit("w6", "a1", "b6");
    gh.pulls.set(6, {
      number: 6,
      sha: "w6",
      ref: "pr6",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [],
    });
    const dispatched = gh.dispatches.length;
    const job = gh.onDispatch;
    // The first request starts a workflow that ends before it claims the run, and its answer is lost; the second
    // starts one that claims the run only after the first one's end is reported.
    gh.loseDispatches = 1;
    let release!: () => void;
    const second = new Promise<void>((r) => (release = r));
    let n = 0;
    gh.onDispatch = (d) => {
      if (++n === 2) void second.then(() => job(d));
    };
    try {
      await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 6));
      const first = await until(
        "the first dispatch",
        async () => gh.dispatches[dispatched],
      );
      await until(
        "the second dispatch",
        async () => gh.dispatches.length > dispatched + 1,
      );
      await gh.webhook(h.url, "workflow_run", {
        action: "completed",
        workflow_run: {
          id: 90,
          event: "workflow_dispatch",
          head_branch: "main",
          head_repository: { full_name: "acme/infra" },
          path: ".github/workflows/tofugraph.yml",
          display_title: `tofugraph ${first.inputs.run}`,
          conclusion: "failure",
          html_url: `${gh.url}/runs/90`,
        },
      });
      await sleep(1000);
      release();
      const [plan] = await h.finished(6, "plan");
      expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    } finally {
      release();
      gh.onDispatch = job;
    }
    await close(6);
  });

  it("does not start an apply again for someone who lost write access", async () => {
    gh.permissions.set("carol", "write");
    gh.permissions.set("dave", "write");
    h.commit("w7", "a1", "b7");
    gh.pulls.set(7, {
      number: 7,
      sha: "w7",
      ref: "pr7",
      files: ["infra/app/main.tf"],
      mergeable: true,
      reviews: [{ user: "carol", state: "APPROVED" }],
    });
    await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 7));
    const [plan] = await h.finished(7, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    const dispatched = gh.dispatches.length;
    gh.failDispatches = 1;
    try {
      await gh.webhook(
        h.url,
        "issue_comment",
        gh.commentEvent(7, "dave", "tofugraph apply"),
      );
      await until("the apply waiting to be dispatched again", async () =>
        (await h.runsOf(7)).some(
          (r) => r.command === "apply" && r.status === "waiting",
        ),
      );
      gh.permissions.set("dave", "read");
      const [apply] = await h.finished(7, "apply");
      expect(apply!.status).toBe("failed");
      expect(apply!.error).toContain(
        "@dave no longer has write access to the repository",
      );
      expect(gh.dispatches.slice(dispatched)).toEqual([]);
      expect(await h.state()).toMatchObject({ "terraform_data.a": "a1" });
    } finally {
      gh.failDispatches = 0;
    }
    await close(7);
  });
});
