// tofugraph states import: uploads a state file as a state's next revision.

import { createHash, randomUUID } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { refString } from "../lib/names";
import { type State, StateError, parseState } from "../lib/tfstate";
import { ApiError, type Connection, UsageError, apiStatePath, statePath } from "./client";

interface Meta {
  revision: number;
  serial: number;
  lineage: string;
  deleted: boolean;
  instances: number;
}

/**
 * Uploads bytes, the state file called name, as the next revision of c's state, and returns that revision. The state
 * stays locked from the check to the write, so that nobody can write a newer state in between. Unless force is set,
 * the file must be a later version of the state, as tofu state push requires, or the current revision itself.
 */
export async function importState(c: Connection, name: string, bytes: Uint8Array<ArrayBuffer>, force: boolean, log: (s: string) => void): Promise<Meta> {
  const { client } = c;
  const ref = c.state!;
  const meta = () => client.json<Meta>("GET", `${apiStatePath(ref)}/meta`);
  const text = new TextDecoder().decode(bytes);
  let file: State;
  try {
    file = parseState(text);
  } catch (e) {
    if (e instanceof StateError) throw new UsageError(`${name}: ${e.message}`);
    throw e;
  }

  return locked(c, log, async (lockId) => {
    if (!force) {
      const head = await meta().catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      });
      const why = head && !head.deleted ? await refusal(c, name, file, text, head) : null;
      if (why) throw new UsageError(`${why}. Nothing was imported; to replace the state anyway, use --force`);
    }
    await client.request("POST", `${statePath(ref)}?ID=${encodeURIComponent(lockId)}`, bytes, { "content-type": "application/json" });
    return meta();
  });
}

/** Says why file must not replace the state's current revision, or returns null when it may. */
async function refusal(c: Connection, name: string, file: State, text: string, head: Meta): Promise<string | null> {
  const state = refString(c.state!);
  if (file.lineage !== head.lineage) {
    return `${name} is not a version of ${state}: it has lineage ${file.lineage}, and revision ${head.revision} has lineage ${head.lineage}`;
  }
  if (file.serial < head.serial) return `${name} is older than ${state}: it has serial ${file.serial}, and revision ${head.revision} has serial ${head.serial}`;
  if (file.serial > head.serial) return null;
  // The recorded hash tells also when the stored data of the revision is lost and has to be restored from a copy.
  const { revisions } = await c.client.json<{ revisions: { number: number; sha256: string }[] }>("GET", `${apiStatePath(c.state!)}/revisions?limit=1`);
  const same = revisions[0]?.number === head.revision && revisions[0].sha256 === createHash("sha256").update(text).digest("hex");
  return same ? null : `${name} differs from ${state}, but both have serial ${head.serial}`;
}

/** Runs fn while this process holds the state's lock. */
async function locked<T>(c: Connection, log: (s: string) => void, fn: (lockId: string) => Promise<T>): Promise<T> {
  const state = refString(c.state!);
  const path = `${statePath(c.state!)}/lock`;
  const id = randomUUID();
  const body = JSON.stringify({ ID: id, Operation: "tofugraph states import", Info: "", Who: who(), Version: "", Created: new Date().toISOString(), Path: state });
  // The first signal lets the import finish, so that it does not leave its lock behind; a second one ends it.
  const wait = () => log("tofugraph: finishing the import, to release the state's lock; interrupt again to stop now");
  const signals = ["SIGINT", "SIGTERM"] as const;
  for (const s of signals) process.once(s, wait);
  let held = false;
  try {
    try {
      await c.client.request("LOCK", path, body);
      held = true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 423) throw new UsageError(await holder(c));
      // After a lost answer or a server error the lock may have been taken.
      held = e instanceof ApiError ? e.status >= 500 : !neverConnected(e);
      throw e;
    }
    return await fn(id);
  } finally {
    if (held) {
      await c.client.request("UNLOCK", path, body).catch((e: unknown) => {
        // 409: someone else holds the lock, so this one is not held.
        if (e instanceof ApiError && e.status === 409) return;
        log(`tofugraph: could not release lock ${id} of ${state} (${(e as Error).message}); if it is still held, release it with tofu force-unlock ${id}`);
      });
    }
    for (const s of signals) process.removeListener(s, wait);
  }
}

/** Whether a request failed before it reached the server, so that it cannot have done anything there. */
function neverConnected(e: unknown): boolean {
  const code = (e as { cause?: { code?: unknown } }).cause?.code;
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(String(code));
}

/** Says who holds the state's lock. */
async function holder(c: Connection): Promise<string> {
  const state = refString(c.state!);
  try {
    const l = await c.client.json<{ id: string; actor: string; info: { Who?: unknown; Operation?: unknown } | null }>("GET", `${apiStatePath(c.state!)}/lock`);
    return `${state} is locked by ${l.info?.Who || l.actor} (${l.info?.Operation ? `${l.info.Operation}, ` : ""}lock ${l.id}); nothing was imported. If the holder is gone, release the lock with tofu force-unlock ${l.id}`;
  } catch {
    return `${state} is locked; nothing was imported`;
  }
}

/** Who holds the lock, as OpenTofu and Terraform write it. */
function who(): string {
  try {
    return `${userInfo().username}@${hostname()}`;
  } catch {
    // There may be no user name, as in a container that runs as an unknown user id.
    return hostname();
  }
}
