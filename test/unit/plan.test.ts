// A plan is made, shown and hashed in a file of its own, and moved to where it was asked for only once it is bound
// to its transaction: another plan into the same path meanwhile cannot pair its file with this plan's changes.

import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "../../src/cli/client";
import { readPlanFile, Runner } from "../../src/cli/run";

describe("a plan saved to a path that another plan also writes", () => {
  const cwd = process.cwd();
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tofugraph-plan-"));
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it("binds its own changes and digest, and ends up at the path", async () => {
    const shared = resolve("shared.tfplan");
    // The binary plans "a" into its -out file; while it is shown, another plan writes "b" to the shared path.
    writeFileSync(
      "bin.sh",
      `#!/bin/sh
case "$1" in
  plan) for a in "$@"; do case "$a" in -out=*) printf a > "\${a#-out=}";; esac; done; exit 2;;
  show) x=$(cat "$3"); printf b > "${shared}"; printf '{"resource_changes":[{"address":"terraform_data.%s","change":{"actions":["create"]}}]}' "$x";;
esac
`,
    );
    chmodSync("bin.sh", 0o755);
    const client = new Client("http://127.0.0.1:1", "tg_acme_x");
    const intents: { addresses: string[]; plan_sha256: string }[] = [];
    (client as unknown as { json: unknown }).json = async (method: string, path: string, body?: { addresses: string[]; plan_sha256: string }) => {
      if (method === "POST" && path.endsWith("/transactions")) return { id: "T1", log: [], changes: [] };
      if (method === "PUT" && path.endsWith("/T1/intent")) return intents.push(body!), { id: "T1", log: [], changes: [] };
      throw new Error(`unexpected ${method} ${path}`);
    };
    const r = new Runner({ client, state: { tenant: "acme", state: "app", workspace: "default" } }, resolve("bin.sh"), () => undefined);
    const tx = await r.plan(shared, []);
    expect(tx.hasChanges).toBe(true);
    expect(intents).toEqual([{ addresses: ["terraform_data.a"], plan_sha256: createHash("sha256").update("a").digest("hex") }]);
    expect(readFileSync(shared, "utf8")).toBe("a");
    expect(readPlanFile(shared).tx_id).toBe("T1");
    // Its own directory is gone.
    expect(readdirSync(".").filter((n) => n.startsWith(".tofugraph-plan-"))).toEqual([]);
  });
});
