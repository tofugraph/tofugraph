// Runs OpenTofu or Terraform inside a Tofugraph transaction.
//
// plan opens a transaction, runs "plan -out", reads the planned changes
// with "show -json" and reserves them on the transaction. apply applies
// the saved plan and commits the transaction, which merges the changed
// resource instances into the latest state. Two runs that change
// different resources of one state can therefore plan and apply at the
// same time.

import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { sealRecovery } from "../lib/recovery";
import { DEFAULT_WORKSPACE, type StateRef, refString, txCommand } from "../lib/names";
import { ApiError, type Client, type Connection, UsageError, apiStatePath, backendAddress, backendConfig, statePath } from "./client";
import { checkPlanBackend } from "./planfile";

export interface Tx {
  id: string;
  status: string;
  base_revision: number;
  revision: number | null;
  changes: { key: string; action: string }[];
  intent: string[] | null;
  log: { level: string; message: string }[];
}

interface PlanFile {
  tx_id: string;
  state: StateRef;
  url: string;
  /** The digest of the plan saved with this sidecar; sidecars from before it was recorded have none. */
  plan_sha256?: string;
}

/** The OpenTofu or Terraform binary: TF_CMD, or tofu, or terraform. */
export function tfCommand(env = process.env): string {
  if (env.TF_CMD) return env.TF_CMD;
  for (const name of ["tofu", "terraform"]) {
    for (const dir of (env.PATH ?? "").split(":")) {
      if (!dir) continue;
      try {
        accessSync(join(dir, name), constants.X_OK);
        return join(dir, name);
      } catch {
        /* not here */
      }
    }
  }
  throw new UsageError("neither tofu nor terraform was found on PATH; set TF_CMD");
}

export const sidecar = (plan: string) => plan + ".tofugraph.json";

/**
 * Returns the instance keys a plan (as "show -json") will change, including the ones it imports or moves. Reads of
 * data sources are refreshes and are left out.
 */
/** Plan flags that tofugraph sets itself: it reads the plan's exit code and the file it saved. */
const OWN_PLAN_FLAGS = ["detailed-exitcode", "out"];

/** Refuses arguments that would change one of OWN_PLAN_FLAGS, so that a plan's changes cannot go unnoticed. */
export function checkPlanArgs(extra: string[]): void {
  for (const a of extra) {
    const m = /^--?([A-Za-z-]+)(=|$)/.exec(a);
    if (m && OWN_PLAN_FLAGS.includes(m[1]!.toLowerCase())) throw new UsageError(`tofugraph sets -${m[1]} for the plan itself; leave out ${a}`);
  }
}

export function plannedChanges(showJson: string): string[] {
  const p = JSON.parse(showJson) as {
    resource_changes?: { address: string; previous_address?: string; deposed?: string; change: { actions: string[]; importing?: unknown } }[];
  };
  const seen = new Set<string>();
  for (const rc of p.resource_changes ?? []) {
    const a = rc.change.actions;
    const moved = !!rc.previous_address && rc.previous_address !== rc.address;
    const imported = rc.change.importing !== undefined && rc.change.importing !== null;
    if (!moved && !imported && (a.length === 0 || (a.length === 1 && (a[0] === "no-op" || a[0] === "read")))) continue;
    seen.add(rc.deposed ? `${rc.address} (deposed ${rc.deposed})` : rc.address);
    if (moved) seen.add(rc.previous_address!);
  }
  return [...seen].sort();
}

/**
 * Returns a function that takes a text piece by piece and returns each piece without the escape sequences that color
 * it in a terminal or a job's log. A sequence that a piece ends in the middle of is held back until the next one.
 */
export function withoutColor(): (piece: string) => string {
  let held = "";
  return (piece) => {
    const text = held + piece;
    held = /\x1b(\[[0-?]*[ -/]*)?$/.exec(text)?.[0] ?? "";
    return text.slice(0, text.length - held.length).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  };
}

export class Runner {
  private readonly client: Client;
  private readonly state: StateRef;
  /** The working directory this runner holds for an apply, while planAndApply plans and applies in it. */
  /** The hold on the working directory while this runner applies in it, and the directory. */
  private held: { dir: string; hold: DirHold } | null = null;

  /**
   * With pin, as for a pull request run, the run always uses the state's own addresses on this server: they override
   * any address in the project's backend block or in the environment, and apply checks that a saved plan names them.
   */
  constructor(
    conn: Connection,
    private readonly bin: string,
    private readonly log: (s: string) => void = (s) => process.stderr.write(s + "\n"),
    private readonly pin = false,
    /** Whether output that is also handed to a tee is in color; without a tee, the binary decides. */
    private readonly color = false,
  ) {
    this.client = conn.client;
    this.state = conn.state!;
  }

  private txPath(id: string, rest = "") {
    return `${apiStatePath(this.state)}/transactions/${encodeURIComponent(id)}${rest}`;
  }

  /** The state's backend addresses on this server. */
  addresses(): { address: string; lock_address: string; unlock_address: string } {
    const address = this.client.url + statePath(this.state);
    return { address, lock_address: address + "/lock", unlock_address: address + "/lock" };
  }

  /**
   * Every spelling of the state's backend addresses on this server: the server takes /TENANT/STATE for the default
   * workspace as well as /TENANT/STATE/default, and the documented backend block uses the short one.
   */
  acceptedAddresses(): { address: string; lock_address: string; unlock_address: string }[] {
    const all = [this.addresses()];
    if (this.state.workspace === DEFAULT_WORKSPACE) {
      const address = `${this.client.url}/${encodeURIComponent(this.state.tenant)}/${encodeURIComponent(this.state.state)}`;
      all.push({ address, lock_address: address + "/lock", unlock_address: address + "/lock" });
    }
    return all;
  }

  /**
   * The environment for a run in a transaction: the key is sent as KEY#TXID. With pinned, the backend addresses are
   * always the state's own; otherwise addresses already in the environment are kept.
   */
  env(txId: string, base = process.env, pinned = this.pin): NodeJS.ProcessEnv {
    const env = { ...base };
    if (pinned || !base.TF_HTTP_ADDRESS) {
      const a = this.addresses();
      env.TF_HTTP_ADDRESS = a.address;
      env.TF_HTTP_LOCK_ADDRESS = a.lock_address;
      env.TF_HTTP_UNLOCK_ADDRESS = a.unlock_address;
    }
    env.TF_HTTP_USERNAME ||= "tofugraph";
    env.TF_HTTP_PASSWORD = `${this.client.key}#${txId}`;
    env.TF_IN_AUTOMATION = "1";
    return env;
  }

  /**
   * Runs the binary. With capture, returns its stdout instead of passing it
   * through. With tee, output is passed through and also handed to tee, without its colors.
   */
  async run(txId: string, args: string[], capture = false, tee?: (s: string) => void): Promise<string> {
    return (await this.exec(txId, args, capture, tee)).out;
  }

  /** Runs the binary like run, and also accepts the exit codes in ok. With pinned, the state's own addresses are used. */
  private exec(
    txId: string,
    args: string[],
    capture = false,
    tee?: (s: string) => void,
    ok: number[] = [0],
    pinned = this.pin,
  ): Promise<{ code: number; out: string }> {
    return new Promise((resolve, reject) => {
      const piped = capture || !!tee;
      // While the directory is held, the hold names the binary's process too: if this process ends first, the
      // binary may go on applying, and the directory is not taken over while it runs. Before the binary starts, the
      // hold says one is starting, which is never taken over: should this process end before it names the binary's
      // process, no other apply starts while that one may run.
      const hold = this.held?.hold;
      hold?.starting();
      const child = spawn(this.bin, args, { env: this.env(txId, process.env, pinned), stdio: ["inherit", piped ? "pipe" : "inherit", tee ? "pipe" : "inherit"] });
      hold?.child(child.pid);
      const chunks: Buffer[] = [];
      // One for each stream: a piece of one can come while an escape sequence of the other is not complete.
      const plain = { out: withoutColor(), err: withoutColor() };
      child.stdout?.on("data", (c: Buffer) => {
        if (capture) chunks.push(c);
        else {
          process.stdout.write(c);
          tee?.(plain.out(c.toString("utf8")));
        }
      });
      child.stderr?.on("data", (c: Buffer) => {
        process.stderr.write(c);
        tee?.(plain.err(c.toString("utf8")));
      });
      child.on("error", (e) => {
        hold?.child(undefined);
        reject(e);
      });
      child.on("close", (code) => {
        hold?.child(undefined);
        if (code !== null && ok.includes(code)) resolve({ code, out: Buffer.concat(chunks).toString("utf8") });
        else reject(new Error(`${args[0]} exited with status ${code}`));
      });
    });
  }

  private async abort(id: string) {
    await this.client.json("POST", this.txPath(id, "/abort")).catch(() => undefined);
  }

  /**
   * Plans into planPath and reserves the planned changes. Opens a
   * transaction, unless txId names one that is already open. hasChanges says
   * whether the plan changes anything, outputs and imports included, as the
   * binary's exit code tells.
   */
  async plan(planPath: string, extra: string[], txId?: string, tee?: (s: string) => void): Promise<Tx & { showJson: string; hasChanges: boolean }> {
    checkPlanArgs(extra);
    if (backendAddress(".").hasPassword) {
      throw new UsageError(
        "the backend configuration sets a password; remove it and pass the API key in TOFUGRAPH_API_KEY or TF_HTTP_PASSWORD, so that tofugraph can route the run to its transaction",
      );
    }
    let tx = txId ? await this.client.json<Tx>("GET", this.txPath(txId)) : await this.client.json<Tx>("POST", `${apiStatePath(this.state)}/transactions`);
    let showJson: string;
    // The plan is made, shown and hashed in a directory of its own next to planPath, and moved into place only once
    // it is bound to the transaction: another plan into the same path meanwhile cannot mix its file with this one's.
    let work: string | null = null;
    try {
      work = mkdtempSync(join(dirname(resolve(planPath)), ".tofugraph-plan-"));
      const own = join(work, "plan.tfplan");
      // With -detailed-exitcode, 0 means no changes and 2 means changes.
      const planned = await this.exec(tx.id, ["plan", "-input=false", "-detailed-exitcode", ...(tee && !this.color ? ["-no-color"] : []), `-out=${own}`, ...extra], false, tee, [0, 2]);
      const hasChanges = planned.code === 2;
      showJson = await this.run(tx.id, ["show", "-json", own], true);
      const keys = plannedChanges(showJson);
      const digest = fileSha256(own);
      try {
        // The plan file is bound to the transaction with its digest: only this plan can be applied in it.
        tx = await this.client.json<Tx>("PUT", this.txPath(tx.id, "/intent"), { addresses: keys, plan_sha256: digest });
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) throw new Error(`the plan conflicts with other changes to this state; nothing was applied:\n${e.message}`);
        throw e;
      }
      const pf: PlanFile = { tx_id: tx.id, state: this.state, url: this.client.url, plan_sha256: digest };
      writeFileSync(sidecar(own), JSON.stringify(pf, null, 2) + "\n", { mode: 0o600 });
      // The sidecar goes into place before the plan: an apply checks the sidecar after it reads the plan (see
      // checkSaved), so an apply that read this plan finds this plan's sidecar, and not an earlier plan's.
      publishPlan(own, planPath);
      this.log(`\ntofugraph: transaction ${tx.id} reserves ${keys.length} planned changes on ${refString(this.state)}.`);
      return { ...tx, showJson, hasChanges };
    } catch (e) {
      await this.abort(tx.id);
      throw e;
    } finally {
      if (work) rmSync(work, { recursive: true, force: true });
    }
  }

  /**
   * Applies a saved plan in its transaction and commits the transaction.
   * Before anything changes, the server checks that the plan can still be
   * committed and marks the transaction as being applied, so it is kept
   * until someone commits or discards it, whatever happens to this process.
   */
  async apply(planPath: string, txId: string, extra: string[], tee?: (s: string) => void, starting?: () => void, saved = false): Promise<Tx> {
    // One apply at a time in a working directory: an apply takes the errored.tfstate it finds there for its own.
    if (this.held?.dir === process.cwd()) return this.applyLocked(planPath, txId, extra, tee, starting, saved);
    const hold = lockApplyDir(txId);
    this.held = { dir: process.cwd(), hold };
    try {
      return await this.applyLocked(planPath, txId, extra, tee, starting, saved);
    } finally {
      this.held = null;
      hold.release();
    }
  }

  /**
   * saved says that planPath is a plan that tofugraph plan saved there, whose sidecar named txId when it was read:
   * another plan may be saved to the same path since, and only the plan of txId is applied in it.
   */
  private async applyLocked(planPath: string, txId: string, extra: string[], tee?: (s: string) => void, starting?: () => void, saved = false): Promise<Tx> {
    // The plan is applied from a copy that only this process writes: whatever replaces the file meanwhile, for
    // example another plan into the same path, the bytes that are checked and hashed are the bytes applied.
    const copyDir = mkdtempSync(join(tmpdir(), "tofugraph-apply-"));
    let applyErr: unknown = null;
    let recoveryKey: string | null = null;
    try {
      const copy = join(copyDir, "plan.tfplan");
      let planSha: string;
      try {
        const plan = readFileSync(planPath);
        writeFileSync(copy, plan, { flag: "wx", mode: 0o600 });
        planSha = createHash("sha256").update(plan).digest("hex");
        if (saved) checkSaved(planPath, txId, planSha);
        // A saved plan carries its own backend addresses, which apply uses instead of the working directory's, and
        // the key goes to them. Whoever made the plan, it must name this state, and an address it leaves out comes
        // from the environment, which apply sets to this state's addresses whatever it held before.
        checkPlanBackend(plan, this.acceptedAddresses(), this.addresses());
      } catch (e) {
        throw new Error(`${(e as Error).message}; nothing was applied`);
      }
      noErroredState();
      // From here on the server may take the transaction as being applied.
      starting?.();
      try {
        recoveryKey = (await this.client.json<Tx & { recovery_key?: string }>("POST", this.txPath(txId, "/applying"), { plan_sha256: planSha })).recovery_key ?? null;
      } catch (e) {
        // Any refusal the server answers before it marks the apply as started, such as a key that may plan but not
        // apply (403), means nothing was applied. A timeout or too many requests may come from a request it took.
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
          throw new ApplyRefusedError(`the plan can no longer be applied; nothing was changed:\n${e.message}`);
        }
        throw e;
      }
      try {
        await this.exec(txId, ["apply", "-input=false", ...(tee && !this.color ? ["-no-color"] : []), ...extra, copy], false, tee, [0], true);
      } catch (e) {
        applyErr = e;
      }
    } finally {
      rmSync(copyDir, { recursive: true, force: true });
    }
    // When the server refuses the state, for example because it is larger than the server takes, OpenTofu and
    // Terraform write it to errored.tfstate in the working directory instead. Committing now would record an older
    // state than the resources that exist, so the transaction stays open and the state is kept. A file that cannot
    // be checked is taken to hold such a state.
    if (fileState(ERRORED_STATE) !== "absent") await this.keepUnsaved(txId, applyErr ? (applyErr as Error).message : `it wrote ${ERRORED_STATE}`, recoveryKey);
    // Commit even when apply failed part way: the state it wrote describes what now exists.
    let tx: Tx;
    try {
      tx = await this.commit(txId);
    } catch (e) {
      // An apply that wrote no state left nothing to commit; the server's message says what to check.
      if (e instanceof ApiError && e.status === 409 && e.applied === "apply") throw new Error(`could not commit transaction ${txId}:\n${e.message}`);
      const what = await this.recovery(txId);
      if (e instanceof ApiError && e.status === 409) throw new Error(`could not commit transaction ${txId}:\n${e.message}\n${what}`);
      throw new Error(`committing transaction ${txId}: ${(e as Error).message}\n${what}`);
    }
    for (const l of tx.log) if (l.level === "warn") this.log(`tofugraph: warning: ${l.message}`);
    if (tx.revision) this.log(`tofugraph: committed transaction ${txId} as revision ${tx.revision} (${tx.changes.length} instances changed).`);
    else this.log(`tofugraph: committed transaction ${txId} with no state changes.`);
    dropSidecar(planPath, txId);
    if (applyErr) throw new Error(`apply failed: ${(applyErr as Error).message}`);
    return tx;
  }

  /** What a transaction whose commit failed holds, as the server says, and how to finish it. */
  private async recovery(txId: string): Promise<string> {
    const finish = `${txCommand("commit", txId)}, or ${txCommand("abort", txId, "--discard-state")}`;
    try {
      const t = await this.client.json<Tx & { applied?: string | null }>("GET", this.txPath(txId));
      if (t.status !== "open") return `Transaction ${txId} is ${t.status}.`;
      if (t.applied === "state") return `The applied state is kept in the transaction until it is committed or discarded: ${finish}. Download it with: ${txCommand("state", txId)}`;
      return `The apply wrote no state to transaction ${txId}, so resources it changed may not be recorded: check what exists, then ${finish}.`;
    } catch {
      return `Whatever state the apply wrote is kept in transaction ${txId} until it is committed or discarded: ${finish}. ${txCommand("show", txId)} tells whether it holds state.`;
    }
  }

  /**
   * Keeps the state an apply wrote but could not save: on the server with the transaction, which stays open, and
   * in errored.tfstate. Always throws: an UnsavedStateError when only the file holds it.
   */
  private async keepUnsaved(txId: string, why: string, recoveryKey: string | null): Promise<never> {
    const file = resolve(ERRORED_STATE);
    const next = `Once the server can take the whole state, write it to the transaction and run ${txCommand("commit", txId)}; or discard the transaction with ${txCommand("abort", txId, "--discard-state")} after moving what it created elsewhere.`;
    let data: Uint8Array<ArrayBuffer>;
    try {
      data = readFileSync(file);
    } catch (e) {
      throw new UnsavedStateError(
        `apply failed (${why}), and ${file}, which may hold the only copy of the state it wrote, could not be read: ${(e as Error).message}. Keep it. Transaction ${txId} stays open; do not commit it before that state is safe. ${next}`,
        file,
      );
    }
    // A workflow job's files go with it: the state is left encrypted where the workflow keeps it as an artifact, at
    // once, so that it is there however long sending it to the server takes and wherever the job is stopped.
    const copy = await this.keepEncrypted(txId, data, recoveryKey);
    if (copy) this.log(`tofugraph: kept an encrypted copy of the state the server did not take in ${copy} while it is sent to the server`);
    try {
      // On a hosted runner nothing outlives the job, so the server is the only safe place: keep trying for as long
      // as a commit would.
      await this.retrying(`sending the state of transaction ${txId} that the server did not take`, () =>
        this.client.request("PUT", this.txPath(txId, "/unsaved-state"), data, { "content-type": "application/json" }),
      );
    } catch (e) {
      const failed = `apply failed (${why}), and the server did not take the state it wrote (${data.length} bytes), nor keep it with transaction ${txId}: ${(e as Error).message}.`;
      if (copy) {
        throw new UnsavedStateError(
          `${failed} It is in ${file}, and encrypted in ${copy}, which the workflow keeps as the artifact ${RECOVERY_ARTIFACT}. Download that artifact and decrypt the copy with ${txCommand("recover", txId, `--state ${refString(this.state)}`, "<file>")}. Transaction ${txId} stays open. ${next}`,
          file,
        );
      }
      const hosted = process.env.GITHUB_ACTIONS === "true" ? " This machine's files may be deleted when the job ends, and that state with them." : "";
      throw new UnsavedStateError(`${failed} The only copy of that state is ${file}: keep it.${hosted} Transaction ${txId} stays open. ${next}`, file);
    }
    // The server keeps the state now: the copy is not needed.
    if (copy) {
      try {
        unlinkSync(copy);
      } catch {
        /* already gone */
      }
    }
    throw new Error(
      `apply failed (${why}), and the server did not take the state it wrote (${data.length} bytes). The state is kept with transaction ${txId}, which stays open: read it with ${txCommand("state", txId, "--unsaved")}. It is also in ${file}. ${next}`,
    );
  }

  /**
   * Writes the state encrypted with the transaction's recovery key to the directory TOFUGRAPH_RECOVERY_DIR names, which
   * the workflow keeps as an artifact. Returns the file, or null when there is no such directory or key, or the copy
   * could not be written.
   */
  private async keepEncrypted(txId: string, data: Uint8Array, recoveryKey: string | null): Promise<string | null> {
    const dir = process.env.TOFUGRAPH_RECOVERY_DIR;
    if (!dir || !recoveryKey) return null;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, `${txId}.tfstate.enc`);
      writeFileSync(file, await sealRecovery(Buffer.from(recoveryKey, "base64"), txId, data), { mode: 0o600 });
      return file;
    } catch (e) {
      this.log(`tofugraph: could not keep an encrypted copy of the state: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Commits a transaction. A held lock (423), a server error or a lost
   * connection is retried for up to TOFUGRAPH_COMMIT_RETRY_SECONDS (600 by
   * default), since the apply has already changed resources.
   */
  private commit(txId: string): Promise<Tx> {
    return this.retrying(`committing transaction ${txId}`, () => this.client.json<Tx>("POST", this.txPath(txId, "/commit")));
  }

  /** Calls fn until it succeeds, trying again after a held lock (423), a server error or a lost connection. */
  private async retrying<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const s = Number(process.env.TOFUGRAPH_COMMIT_RETRY_SECONDS);
    const deadline = Date.now() + (Number.isFinite(s) && s >= 0 ? s : 600) * 1000;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const retry = !(e instanceof ApiError) || e.status === 423 || e.status >= 500;
        const wait = Math.min(30_000, 1000 * 2 ** attempt);
        if (!retry || Date.now() + wait > deadline) throw e;
        this.log(`tofugraph: ${what} failed (${(e as Error).message.split("\n")[0]}); trying again in ${wait / 1000} s`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /**
   * Runs "init" for a working directory whose state lives in transaction txId.
   * A pinned runner gives the state's addresses on the command line, where they
   * override any address in the project's backend block, and init fails
   * unless the project then uses the http backend at exactly those addresses.
   * A pull request run pins them, so that a backend block in the pull request
   * cannot send the run's token and state to another server.
   */
  async init(txId: string, tee?: (s: string) => void): Promise<void> {
    const args = ["init", "-input=false", ...(tee && !this.color ? ["-no-color"] : [])];
    const want = this.addresses();
    if (this.pin) {
      args.push(
        "-reconfigure",
        `-backend-config=address=${want.address}`,
        `-backend-config=lock_address=${want.lock_address}`,
        `-backend-config=unlock_address=${want.unlock_address}`,
      );
    }
    await this.run(txId, args, false, tee);
    if (this.pin) {
      const got = backendConfig(".", this.env(txId));
      if (got.type !== "http" || got.address !== want.address || got.lock_address !== want.lock_address || got.unlock_address !== want.unlock_address) {
        const at = got.address ? ` at ${got.address} (lock ${got.lock_address || "not set"}, unlock ${got.unlock_address || "not set"})` : "";
        throw new Error(`the project must use the http backend with an empty block (backend "http" {}); init configured ${got.type || "no"} backend${at}`);
      }
    }
  }

  /** Plans, asks for confirmation unless autoApprove, applies and commits. */
  async planAndApply(extra: string[], autoApprove: boolean): Promise<void> {
    // Checked before the plan as well as before the apply, so that a refusal leaves no reservations behind; the
    // working directory is held from before the plan for the same reason.
    const hold = lockApplyDir(null);
    this.held = { dir: process.cwd(), hold };
    let dir: string | null = null;
    try {
      noErroredState();
      dir = mkdtempSync(join(tmpdir(), "tofugraph-"));
      const planPath = join(dir, "plan.tfplan");
      const tx = await this.plan(planPath, extra);
      if (!tx.hasChanges) {
        await this.client.json("POST", this.txPath(tx.id, "/commit")).catch(() => undefined);
        this.log("tofugraph: no changes to apply.");
        return;
      }
      if (!autoApprove) {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        const answer = await rl.question("\nDo you want to apply this plan? Only 'yes' will be accepted: ");
        rl.close();
        if (answer.trim() !== "yes") {
          await this.abort(tx.id);
          throw new UsageError("apply cancelled");
        }
      }
      let started = false;
      try {
        await this.apply(planPath, tx.id, [], undefined, () => (started = true));
      } catch (e) {
        // Refused before the server could take it as being applied, or by the server when asked to start it: the
        // plan file goes with this directory, so its transaction and reservations go too. Otherwise the server may
        // have taken it as being applied, and keeps a transaction that may stand for changed resources, whatever
        // is asked.
        if (!started || e instanceof ApplyRefusedError) await this.abort(tx.id);
        throw e;
      }
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
      this.held = null;
      hold.release();
    }
  }
}

/** The SHA-256 of a file, in hex. */
function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The file that holds a working directory for one apply; see lockApplyDir. */
export const APPLY_LOCK = ".tofugraph-apply.lock";

/** A hold on a working directory for one apply (see lockApplyDir). */
export interface DirHold {
  /** Gives the directory back. */
  release(): void;
  /** Records in the hold that the apply's binary is starting; throws if it cannot. */
  starting(): void;
  /** Names the process of the binary the apply runs, or none once it ended, in the hold. */
  child(pid: number | undefined): void;
}

/** What a hold names for a binary that is starting: no process to check, so the hold is never taken over. */
const STARTING = "starting";

/**
 * Holds the working directory for one apply, and returns the hold. OpenTofu and Terraform write a state that the
 * backend refused to errored.tfstate there, and an apply sends the one it finds to its own transaction: two applies
 * at once in one directory could send one's state to the other's transaction. A hold left by a process on this
 * machine that is no longer running, and whose binary is not running either, is taken over; one that says its
 * binary was starting is not, since that binary's process is not known.
 */
export function lockApplyDir(txId: string | null): DirHold {
  const file = resolve(APPLY_LOCK);
  const host = hostname();
  const mine: { pid: number; host: string; tx: string | null; token: string; at: string; child?: number | typeof STARTING } = {
    pid: process.pid,
    host,
    tx: txId,
    token: randomUUID(),
    at: new Date().toISOString(),
  };
  const owned = () => {
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as { token?: string }).token === mine.token;
    } catch {
      return false;
    }
  };
  // Replaced whole, so that a reader never sees it half written.
  const write = (): boolean => {
    const next = `${file}.${mine.token}`;
    try {
      writeFileSync(next, JSON.stringify(mine) + "\n", { mode: 0o600 });
      renameSync(next, file);
      return true;
    } catch {
      return false;
    }
  };
  for (let tries = 0; ; tries++) {
    try {
      writeFileSync(file, JSON.stringify(mine) + "\n", { flag: "wx", mode: 0o600 });
      return {
        release: () => {
          try {
            if (owned()) unlinkSync(file);
          } catch {
            /* already gone */
          }
        },
        starting: () => {
          mine.child = STARTING;
          if (!owned() || !write()) {
            throw new Error(`could not record in ${file} that the apply's binary is starting; nothing was applied`);
          }
        },
        child: (pid) => {
          if (pid === undefined) delete mine.child;
          else mine.child = pid;
          // A hold that still says the binary is starting is not taken over, so a failure here leaves it safe.
          if (owned()) write();
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`could not hold ${process.cwd()} for the apply (${file}): ${(e as Error).message}; nothing was applied`);
    }
    let raw = "";
    let other: { pid?: unknown; host?: unknown; tx?: unknown; child?: unknown } = {};
    try {
      raw = readFileSync(file, "utf8");
      other = JSON.parse(raw) as typeof other;
    } catch {
      /* still being written, or unreadable: taken as held */
    }
    const ended = (pid: unknown) => pid === undefined || (typeof pid === "number" && !running(pid));
    if (tries === 0 && raw && other.host === host && typeof other.pid === "number" && ended(other.pid) && ended(other.child)) {
      takeOverStale(file, raw);
      continue;
    }
    const who = [typeof other.tx === "string" ? `of transaction ${other.tx}` : "", typeof other.pid === "number" ? `(process ${other.pid}${typeof other.host === "string" && other.host !== host ? ` on ${other.host}` : ""})` : ""]
      .filter(Boolean)
      .join(" ");
    throw new UsageError(
      `another tofugraph apply${who ? ` ${who}` : ""} is running in ${process.cwd()}, and an apply takes the ${ERRORED_STATE} it finds there for its own. Wait for it to end, or delete ${file} if no apply is running; nothing was applied`,
    );
  }
}

/**
 * Removes the hold in file if it still reads raw, which was found to be left by processes that ended. Two applies
 * may find the same hold at once: only the one that creates the guard file named after that hold removes it, and
 * only while the file still holds it, so that one cannot remove the hold the other took meanwhile.
 */
export function takeOverStale(file: string, raw: string): void {
  const guard = `${file}.takeover-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
  try {
    writeFileSync(guard, "", { flag: "wx", mode: 0o600 });
  } catch {
    return; // another apply is taking it over
  }
  try {
    if (readFileSync(file, "utf8") === raw) unlinkSync(file);
  } catch {
    /* gone already */
  } finally {
    try {
      unlinkSync(guard);
    } catch {
      /* gone already */
    }
  }
}

/** Whether a process with this id runs on this machine. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * After an apply, errored.tfstate means the server refused the state it wrote. One from before would make that
 * unclear, and may itself be the only copy of an earlier apply's state.
 */
function noErroredState(): void {
  const before = fileState(ERRORED_STATE);
  if (before !== "absent") {
    throw new UsageError(
      `${resolve(ERRORED_STATE)} ${before === "present" ? "already exists" : "could not be checked"}; it may be the only copy of the state an earlier apply wrote. Move it somewhere safe, then apply again; nothing was applied`,
    );
  }
}

/** Where OpenTofu and Terraform write a state that the backend refused. */
export const ERRORED_STATE = "errored.tfstate";
/** The artifact the workflow keeps the encrypted copies of states in; see workflow.ts. */
export const RECOVERY_ARTIFACT = "tofugraph-recovery";

/** The exit code that tells tofugraph agent to keep a run's directory, because it holds the only copy of a state. */
export const KEEP_DIR_EXIT = 3;

/**
 * The exit code of a run that finished but could not report its result: tofugraph agent then reports nothing
 * either, since a failure report would turn a finished apply into a failed one.
 */
export const REPORT_LOST_EXIT = 4;

/** A run that finished, but whose result the server did not get. */
export class ReportLostError extends Error {}

/** The server refused to start an apply: it did not take the transaction as being applied. */
export class ApplyRefusedError extends Error {}

/** An apply's state that only a local file holds. */
export class UnsavedStateError extends Error {
  constructor(
    message: string,
    readonly file: string,
  ) {
    super(message);
  }
}

/** Whether file exists: "absent" only when it certainly does not; "unknown" when that could not be checked. */
export function fileState(file: string): "present" | "absent" | "unknown" {
  try {
    lstatSync(file);
    return "present";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
  }
}

/** The exit code for an error that ends the CLI. */
export function exitCode(e: unknown): number {
  return e instanceof UnsavedStateError ? KEEP_DIR_EXIT : e instanceof ReportLostError ? REPORT_LOST_EXIT : 1;
}

/** The file that holds a plan's path while a plan is moved into place there or a sidecar removed from it; see holdPlanPath. */
export const planHold = (plan: string) => plan + ".tofugraph.lock";

/**
 * Runs fn while this process holds planPath, so that one tofugraph process at a time moves a plan and its sidecar
 * into place there, or removes the sidecar there: each plan saved to the path moves both of its files before another
 * moves either, and a sidecar is removed only while it is still the applied plan's. fn only moves or removes files,
 * so a hold is short: another process waits up to waitMs for it. A hold left by a process on this machine that is no
 * longer running is taken over. Returns undefined, without running fn, when the path stays held.
 */
export function holdPlanPath<T>(planPath: string, fn: () => T, waitMs = 10_000): { done: T } | undefined {
  const file = planHold(planPath);
  const host = hostname();
  const mine = JSON.stringify({ pid: process.pid, host, token: randomUUID() }) + "\n";
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`could not hold ${planPath} (${file}): ${(e as Error).message}`);
    }
    let raw = "";
    let other: { pid?: unknown; host?: unknown } = {};
    try {
      raw = readFileSync(file, "utf8");
      other = JSON.parse(raw) as typeof other;
    } catch {
      /* still being written, or unreadable: taken as held */
    }
    if (raw && other.host === host && typeof other.pid === "number" && !running(other.pid)) {
      takeOverStale(file, raw);
      // Tried again at once only once the hold is gone or changed: another process may be taking it over, or a
      // takeover cut short may have left its guard, and then the hold is waited for like any other.
      if (!holds(file, raw)) continue;
    }
    if (Date.now() >= until) return undefined;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return { done: fn() };
  } finally {
    try {
      if (readFileSync(file, "utf8") === mine) unlinkSync(file);
    } catch {
      /* gone already */
    }
  }
}

/** Whether file still holds exactly raw. */
function holds(file: string, raw: string): boolean {
  try {
    return readFileSync(file, "utf8") === raw;
  } catch {
    return false;
  }
}

/**
 * Moves a plan made in a directory of its own, and its sidecar, to planPath, holding the path (see holdPlanPath): the
 * sidecar first (see checkSaved).
 */
export function publishPlan(own: string, planPath: string, move: (from: string, to: string) => void = renameSync, waitMs?: number): void {
  const held = holdPlanPath(
    planPath,
    () => {
      move(sidecar(own), sidecar(planPath));
      move(own, planPath);
    },
    waitMs,
  );
  if (!held) {
    throw new Error(`another tofugraph process holds ${planPath} (${planHold(planPath)}); delete that file if no tofugraph process is running`);
  }
}

/**
 * Checks that the plan read from planPath, whose digest is planSha, is the plan of transaction txId that tofugraph
 * plan saved there. Another plan may be saved to the same path at any time; it moves its sidecar into place before
 * its plan. The sidecar is read here, after the plan: if it still names txId, no later plan had moved its sidecar into
 * place yet when the plan was read, so the plan read was not a later one; a later plan's sidecar names its own
 * transaction. The digest a sidecar carries must match the bytes read as well.
 */
export function checkSaved(planPath: string, txId: string, planSha: string): void {
  const pf = readPlanFile(planPath);
  if (pf.tx_id !== txId || (pf.plan_sha256 !== undefined && pf.plan_sha256 !== planSha)) {
    throw new UsageError(`another tofugraph plan was saved to ${planPath} while it was read; check which plan it holds now, then apply it again`);
  }
}

/**
 * Removes the sidecar of planPath once the plan of transaction txId is applied, but only while it is that plan's:
 * another plan saved to the same path meanwhile keeps its own. The path is held while the sidecar is read and removed
 * (see holdPlanPath), so that no plan is saved there in between. A sidecar that cannot be removed, because the path
 * stays held or cannot be held or changed at all, as in a read-only directory, stays: it names a transaction that
 * was committed, which cannot be applied again.
 */
export function dropSidecar(planPath: string, txId: string, waitMs?: number): void {
  const file = sidecar(planPath);
  try {
    holdPlanPath(
      planPath,
      () => {
        let tx: unknown;
        try {
          tx = (JSON.parse(readFileSync(file, "utf8")) as Partial<PlanFile>).tx_id;
        } catch {
          return; // gone already, or not a sidecar tofugraph wrote
        }
        if (tx === txId) rmSync(file, { force: true });
      },
      waitMs,
    );
  } catch {
    /* the sidecar stays */
  }
}

/** Reads the sidecar of a saved plan. */
export function readPlanFile(planPath: string): PlanFile {
  let text: string;
  try {
    text = readFileSync(sidecar(planPath), "utf8");
  } catch {
    throw new UsageError(`${planPath} was not made by tofugraph plan (${sidecar(planPath)} is missing)`);
  }
  return JSON.parse(text) as PlanFile;
}
