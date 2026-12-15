// A queued run whose only agent has a free slot but does not take it fails
// after two checks, even when nothing else wakes the tenant's Durable Object
// in between, so it hibernates. The claim timeout here is 6 seconds, which
// makes the second check come 12 seconds after the first.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../src/cli/agent";
import { baseEnv, BIN, CLI, Harness, TOFUGRAPH_YML } from "./harness";

const h = new Harness();
const gh = h.gh;

beforeAll(async () => {
  await h.start({ TOFUGRAPH_CLAIM_TIMEOUT_SECONDS: "6" });
  await h.installApp();
  await h.applyBase("a1", "b1");
  gh.configs.set("main", TOFUGRAPH_YML + "runner: agent\n");
});

afterAll(() => h.stop());

describe.skipIf(!BIN)("an agent that cannot take runs", () => {
  it("fails the run after two checks while the tenant is quiet", { timeout: 90_000 }, async () => {
    const key = (await h.api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", h.adminKey, { name: "broken", role: "agent", repos: ["acme/infra"] })).body.secret;
    // A work directory it cannot use: it stays connected with a free slot and never claims.
    const notADir = join(mkdtempSync(join(tmpdir(), "tofugraph-")), "file");
    writeFileSync(notADir, "");
    const logs: string[] = [];
    const agent = new Agent({ url: h.url, key, concurrency: 1, workDir: notADir, pollMs: 3600_000, log: (l) => logs.push(l), runnerCommand: [process.execPath, CLI], env: { ...baseEnv(), TF_CMD: BIN! } });
    await agent.start();
    try {
      h.commit("idle1", "a2", "b1", TOFUGRAPH_YML + "runner: agent\n");
      gh.pulls.set(1, { number: 1, sha: "idle1", ref: "idle", files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
      expect((await gh.webhook(h.url, "pull_request", gh.pullEvent("opened", 1))).status).toBe(202);
      // No requests to the tenant until well after the second check: only the agent's pings, which do not wake it.
      await new Promise((r) => setTimeout(r, 30_000));
      const [run] = await h.runsOf(1);
      expect(run, JSON.stringify(logs)).toMatchObject({
        status: "failed",
        error: "an agent that covers acme/infra had a free slot but did not claim the run within 6 seconds; check the agent's log",
      });
    } finally {
      await agent.stop();
    }
  });
});
