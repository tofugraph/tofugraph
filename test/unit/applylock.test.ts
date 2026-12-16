// One apply at a time in a working directory: OpenTofu and Terraform write a state the backend refused to
// errored.tfstate there, and an apply sends the one it finds to its own transaction.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "../../src/cli/client";
import { APPLY_LOCK, lockApplyDir, Runner, takeOverStale } from "../../src/cli/run";

const runner = (bin = "/bin/false") => new Runner({ client: new Client("http://127.0.0.1:1", "tg_acme_x"), state: { tenant: "acme", state: "app", workspace: "default" } }, bin, () => undefined);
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

  it("is not taken over while the binary that an ended apply ran still runs", async () => {
    const ended = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    hold({ pid: ended, host: hostname(), tx: "GONE", child: process.pid });
    await expect(runner().apply(join(dir, "p.tfplan"), "MINE", [])).rejects.toThrow(/another tofugraph apply of transaction GONE/);
    expect(JSON.parse(readFileSync(APPLY_LOCK, "utf8")).tx).toBe("GONE");
  });

  it("is not taken over from an ended apply whose binary was starting, since that binary's process is not known", async () => {
    const ended = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    hold({ pid: ended, host: hostname(), tx: "GONE", child: "starting" });
    await expect(runner().apply(join(dir, "p.tfplan"), "MINE", [])).rejects.toThrow(/another tofugraph apply of transaction GONE/);
    expect(JSON.parse(readFileSync(APPLY_LOCK, "utf8"))).toMatchObject({ tx: "GONE", child: "starting" });
  });

  it("does not start the binary when the hold cannot say that it is starting", async () => {
    writeFileSync("bin.sh", "#!/bin/sh\ntouch ran\n");
    chmodSync("bin.sh", 0o755);
    const r = runner(resolve("bin.sh"));
    const mine = lockApplyDir("MINE");
    (r as unknown as { held: unknown }).held = { dir: process.cwd(), hold: mine };
    // Someone deleted the hold and another apply took the directory.
    hold({ pid: process.pid, host: hostname(), tx: "OTHER", token: "theirs" });
    await expect(r.run("MINE", ["apply"])).rejects.toThrow(/could not record in .* that the apply's binary is starting; nothing was applied/);
    expect(existsSync("ran")).toBe(false);
  });

  it("names the binary's process in the hold while it runs", async () => {
    // The binary records its process id and the hold as it finds it.
    writeFileSync("bin.sh", `#!/bin/sh\necho $$ > pid.txt\ncat ${APPLY_LOCK} > seen.json\n`);
    chmodSync("bin.sh", 0o755);
    const r = runner(resolve("bin.sh"));
    const hold = lockApplyDir("MINE");
    (r as unknown as { held: unknown }).held = { dir: process.cwd(), hold };
    await r.run("MINE", ["apply"]);
    expect(JSON.parse(readFileSync("seen.json", "utf8"))).toMatchObject({ tx: "MINE", pid: process.pid, child: Number(readFileSync("pid.txt", "utf8").trim()) });
    // Once it ended, the hold no longer names it.
    expect(JSON.parse(readFileSync(APPLY_LOCK, "utf8")).child).toBeUndefined();
    hold.release();
    expect(existsSync(APPLY_LOCK)).toBe(false);
  });

  it("is taken over by one apply only, when two find the same hold left behind", () => {
    const ended = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    hold({ pid: ended, host: hostname(), tx: "GONE" });
    const left = readFileSync(APPLY_LOCK, "utf8");
    // One apply takes it over; another, which read the same hold before, goes on to take it over too.
    const first = lockApplyDir("FIRST");
    takeOverStale(resolve(APPLY_LOCK), left);
    expect(JSON.parse(readFileSync(APPLY_LOCK, "utf8")).tx).toBe("FIRST");
    first.release();
    // While one takes over a hold, another leaves it to that one.
    hold({ pid: ended, host: hostname(), tx: "GONE AGAIN" });
    const again = readFileSync(APPLY_LOCK, "utf8");
    const guard = `${resolve(APPLY_LOCK)}.takeover-${createHash("sha256").update(again).digest("hex").slice(0, 16)}`;
    writeFileSync(guard, "");
    takeOverStale(resolve(APPLY_LOCK), again);
    expect(JSON.parse(readFileSync(APPLY_LOCK, "utf8")).tx).toBe("GONE AGAIN");
  });
});
