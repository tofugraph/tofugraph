// What the server and the runners agree on when a runner claims a run.

/**
 * The version of the runner protocol. A runner sends it when it claims a
 * run; the server refuses runners older than MIN_RUNNER_PROTOCOL. Version 2
 * runners check with the server before an apply changes anything and
 * heartbeat as often as the server asks. Version 3 runners bind the plan
 * to its transaction when they reserve its changes, and keep an encrypted
 * copy of a state that the server did not take, for example as too large,
 * where the workflow keeps it, before they send it to the server: an older
 * runner may delete the only copy of such a state.
 */
export const RUNNER_PROTOCOL = 3;
export const MIN_RUNNER_PROTOCOL = 3;

/** How often a runner sends a heartbeat for a run whose heartbeat timeout is timeoutMs: four times per timeout, at most every two minutes. */
export function heartbeatEvery(timeoutMs: number): number {
  return Math.max(1000, Math.min(120_000, Math.floor(timeoutMs / 4)));
}
