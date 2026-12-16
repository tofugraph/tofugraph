// One apply at a time in a working directory: OpenTofu and Terraform write a state the backend refused to
// errored.tfstate there, and an apply sends the one it finds to its own transaction.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "../../src/cli/client";
import { APPLY_LOCK, Runner } from "../../src/cli/run";

const runner = () => new Runner({ client: new Client("http://127.0.0.1:1", "tg_acme_x"), state: { tenant: "acme", state: "app", workspace: "default" } }, "/bin/false", () => undefined);
const hold = (by: object) => writeFileSync(APPLY_LOCK, JSON.stringify(by) + "\n");

describe("the working directory of an apply", () => {
  const cwd = process.cwd();
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tofugraph-lock-"));
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it("is not applied in while another apply holds it", async () => {
    hold({ pid: process.pid, host: hostname(), tx: "OTHER" });
    await expect(runner().apply(join(dir, "p.tfplan"), "MINE", [])).rejects.toThrow(
      new RegExp(`another tofugraph apply of transaction OTHER \\(process ${process.pid}\\) is running in .*; nothing was applied`),
    );
    // Nor planned in: the one-shot apply asks before it plans.
    await expect(runner().planAndApply([], true)).rejects.toThrow(/another tofugraph apply of transaction OTHER/);
    // An apply on another machine that shares the directory holds it too, whatever its process.
    hold({ pid: 999_999_999, host: `${hostname()}-elsewhere`, tx: "FAR" });
    await expect(runner().apply(join(dir, "p.tfplan"), "MINE", [])).rejects.toThrow(/another tofugraph apply of transaction FAR \(process 999999999 on .*-elsewhere\)/);
    expect(JSON.parse(readFileSync(APPLY_LOCK, "utf8")).tx).toBe("FAR");
  });

  it("is taken over from an apply whose process ended, and given back after the apply", async () => {
    const ended = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    hold({ pid: ended, host: hostname(), tx: "GONE" });
    // The apply gets past the hold: what stops it here is the missing plan.
    await expect(runner().apply(join(dir, "p.tfplan"), "MINE", [])).rejects.toThrow(/no such file or directory, open '.*p\.tfplan'; nothing was applied/);
    expect(existsSync(APPLY_LOCK)).toBe(false);
    // So is the one-shot apply's, which holds it from before its plan.
    await expect(runner().planAndApply([], true)).rejects.toThrow();
    expect(existsSync(APPLY_LOCK)).toBe(false);
  });
});
