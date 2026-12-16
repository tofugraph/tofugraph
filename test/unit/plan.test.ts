// A plan is made, shown and hashed in a file of its own, and moved to where it was asked for only once it is bound
// to its transaction: another plan into the same path meanwhile cannot pair its file with this plan's changes.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "../../src/cli/client";
import { dropSidecar, planHold, publishPlan, readPlanFile, Runner, sidecar } from "../../src/cli/run";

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
    expect(readPlanFile(shared)).toMatchObject({ tx_id: "T1", plan_sha256: createHash("sha256").update("a").digest("hex") });
    // Its own directory is gone.
    expect(readdirSync(".").filter((n) => n.startsWith(".tofugraph-plan-"))).toEqual([]);
  });
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const state = { tenant: "acme", state: "app", workspace: "default" };

describe("a saved plan whose path another plan is saved to", () => {
  const cwd = process.cwd();
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tofugraph-saved-"));
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  /** A runner whose server records what it is asked, and answers nothing. */
  const runner = () => {
    const asked: string[] = [];
    const client = new Client("http://127.0.0.1:1", "tg_acme_x");
    (client as unknown as { json: unknown }).json = async (method: string, path: string) => {
      asked.push(`${method} ${path}`);
      throw new Error(`unexpected ${method} ${path}`);
    };
    return { r: new Runner({ client, state }, "/bin/false", () => undefined), asked };
  };
  const save = (path: string, plan: string, pf: object) => {
    writeFileSync(path, plan);
    writeFileSync(sidecar(path), JSON.stringify({ state, url: "http://127.0.0.1:1", ...pf }));
  };

  it("is saved sidecar first, with the plan's digest", () => {
    const moves: string[][] = [];
    publishPlan("own/plan.tfplan", "shared.tfplan", (from, to) => void moves.push([from, to]));
    expect(moves).toEqual([
      ["own/plan.tfplan.tofugraph.json", "shared.tfplan.tofugraph.json"],
      ["own/plan.tfplan", "shared.tfplan"],
    ]);
    // The path was held while both moved, and is not held after.
    expect(existsSync(planHold("shared.tfplan"))).toBe(false);
  });

  /** Makes plan x in a directory of its own, with its sidecar, and returns its path. */
  const made = (x: string) => {
    mkdirSync(x);
    save(join(x, "plan.tfplan"), x, { tx_id: x.toUpperCase(), plan_sha256: sha(x) });
    return join(x, "plan.tfplan");
  };

  it("is saved whole before another plan saved to the same path moves either of its files", () => {
    const a = made("a");
    const b = made("b");
    let during: unknown = null;
    publishPlan(a, "shared.tfplan", (from, to) => {
      renameSync(from, to);
      // Between the moves of A's two files, B is saved to the same path: it waits for A, here only briefly.
      if (during === null) during = (() => {
        try {
          publishPlan(b, "shared.tfplan", renameSync, 50);
          return "saved";
        } catch (e) {
          return (e as Error).message;
        }
      })();
    });
    expect(during).toMatch(/another tofugraph process holds .*shared\.tfplan .*shared\.tfplan\.tofugraph\.lock/);
    expect(readFileSync("shared.tfplan", "utf8")).toBe("a");
    expect(readPlanFile("shared.tfplan")).toMatchObject({ tx_id: "A", plan_sha256: sha("a") });
    // Once A is in place, B is saved whole after it.
    publishPlan(b, "shared.tfplan");
    expect(readFileSync("shared.tfplan", "utf8")).toBe("b");
    expect(readPlanFile("shared.tfplan")).toMatchObject({ tx_id: "B", plan_sha256: sha("b") });
  });

  it("waits for a hold whose takeover was cut short, and gives up when it stays", () => {
    const ended = spawnSync("true").pid!;
    const raw = JSON.stringify({ pid: ended, host: hostname(), token: "t" });
    writeFileSync(planHold("shared.tfplan"), raw);
    // A takeover of that hold stopped after it created its guard: no process may take the hold over now.
    writeFileSync(`${planHold("shared.tfplan")}.takeover-${sha(raw).slice(0, 16)}`, "");
    const started = Date.now();
    expect(() => publishPlan(made("a"), "shared.tfplan", renameSync, 200)).toThrow(/another tofugraph process holds .*delete that file/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(existsSync("shared.tfplan")).toBe(false);
  });

  it("takes over a hold on its path left by a process that is no longer running", () => {
    const ended = spawnSync("true").pid!;
    writeFileSync(planHold("shared.tfplan"), JSON.stringify({ pid: ended, host: hostname(), token: "t" }));
    publishPlan(made("a"), "shared.tfplan", renameSync, 50);
    expect(readPlanFile("shared.tfplan").tx_id).toBe("A");
    expect(existsSync(planHold("shared.tfplan"))).toBe(false);
  });

  it("is not applied when another plan was saved there after its sidecar was read", async () => {
    // The apply found A's sidecar; by the time it reads the plan, B's plan and sidecar are there.
    save("shared.tfplan", "b", { tx_id: "B", plan_sha256: sha("b") });
    const { r, asked } = runner();
    await expect(r.apply(resolve("shared.tfplan"), "A", [], undefined, undefined, true)).rejects.toThrow(
      /another tofugraph plan was saved to .*shared\.tfplan while it was read; check which plan it holds now, then apply it again; nothing was applied/,
    );
    // Nor when the plan read is not the one the sidecar names, as while B's plan is being moved into place.
    save("shared.tfplan", "a", { tx_id: "B", plan_sha256: sha("b") });
    await expect(r.apply(resolve("shared.tfplan"), "B", [], undefined, undefined, true)).rejects.toThrow(/another tofugraph plan was saved to/);
    expect(asked).toEqual([]);
    // B's sidecar stays.
    expect(readPlanFile("shared.tfplan").tx_id).toBe("B");
  });

  it("is applied as before when its sidecar, from before digests were recorded, still names its transaction", async () => {
    save("shared.tfplan", "not a plan", { tx_id: "A" });
    const { r } = runner();
    // What stops it is the plan itself, which is not one: the sidecar was taken.
    const e = await r.apply(resolve("shared.tfplan"), "A", [], undefined, undefined, true).catch((x: Error) => x);
    expect((e as Error).message).not.toMatch(/another tofugraph plan/);
    expect((e as Error).message).toMatch(/nothing was applied/);
  });

  it("keeps its sidecar when the plan applied before it removes its own", () => {
    save("shared.tfplan", "b", { tx_id: "B", plan_sha256: sha("b") });
    dropSidecar(resolve("shared.tfplan"), "A");
    expect(readPlanFile("shared.tfplan")).toMatchObject({ tx_id: "B", plan_sha256: sha("b") });
    dropSidecar(resolve("shared.tfplan"), "B");
    expect(existsSync(sidecar("shared.tfplan"))).toBe(false);
    // Nothing is left aside, and a sidecar already gone is no error.
    dropSidecar(resolve("shared.tfplan"), "B");
    expect(readdirSync(".")).toEqual(["shared.tfplan"]);
  });

  it("is no error to keep when its path cannot be held, as in a directory it cannot write", () => {
    expect(() => dropSidecar(resolve("gone/shared.tfplan"), "B", 50)).not.toThrow();
  });

  it("removes its sidecar only while no other process holds the path", () => {
    save("shared.tfplan", "b", { tx_id: "B", plan_sha256: sha("b") });
    // Another process, still running, is saving a plan there: the sidecar is left as it is.
    writeFileSync(planHold(resolve("shared.tfplan")), JSON.stringify({ pid: process.pid, host: hostname(), token: "t" }));
    dropSidecar(resolve("shared.tfplan"), "B", 50);
    expect(readPlanFile("shared.tfplan").tx_id).toBe("B");
    rmSync(planHold(resolve("shared.tfplan")));
    dropSidecar(resolve("shared.tfplan"), "B", 50);
    expect(existsSync(sidecar("shared.tfplan"))).toBe(false);
  });
});
