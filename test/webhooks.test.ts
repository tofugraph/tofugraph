// Webhook deliveries that fail, for example during a GitHub outage, are kept
// and tried again, in order per pull request, and only a delivery that was
// handled counts as delivered.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BIN, Harness, until } from "./harness";

const h = new Harness();
const gh = h.gh;

beforeAll(async () => {
  await h.start({ TOFUGRAPH_EVENT_RETRY_SECONDS: "1" });
  await h.installApp();
  await h.applyBase("a1", "b1");
});

afterAll(() => h.stop());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!BIN)("webhook deliveries", () => {
  it("tries a delivery again after GitHub failed, and ignores a redelivery once it was handled", async () => {
    h.commit("w1", "a2", "b1");
    gh.pulls.set(1, { number: 1, sha: "w1", ref: "pr1", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    gh.outage = true;
    expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 1), gh.repo, "delivery-1")).status).toBe(202);
    // Redelivering it while it waits for a retry does not queue it twice.
    expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 1), gh.repo, "delivery-1")).status).toBe(202);
    await sleep(2500);
    expect(await h.runsOf(1)).toEqual([]);
    gh.outage = false;
    const [plan] = await h.finished(1, "plan");
    expect(plan!.status, plan!.error ?? "").toBe("succeeded");
    // A redelivery of a handled delivery changes nothing.
    expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 1), gh.repo, "delivery-1")).status).toBe(202);
    await sleep(1500);
    expect((await h.runsOf(1)).length).toBe(1);
    expect(gh.dispatches.length).toBe(1);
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
      const open = await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey);
      // The push is handled first: it finds the pull request closed by now, so it plans nothing, and the close
      // discards what was left.
      const asked = gh.requests.slice(from).includes("GET /repos/acme/infra/pulls/1");
      return asked && runs.every((r) => !["waiting", "dispatched", "running"].includes(r.status)) && open.body.transactions.length === 0;
    });
    expect((await h.runsOf(1)).filter((r) => r.sha === "w2")).toEqual([]);
    const later = await h.runsOf(1);
    await sleep(2500);
    // Nothing reopened the pull request afterwards.
    expect(await h.runsOf(1)).toEqual(later);
    expect((await h.api<{ transactions: unknown[] }>("GET", "/api/v1/states/acme/app/default/transactions?status=open", h.adminKey)).body.transactions).toEqual([]);
  });
});
