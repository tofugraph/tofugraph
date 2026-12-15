// What the server and the runners agree on when a runner claims a run.

/**
 * The version of the runner protocol. A runner sends it when it claims a
 * run; the server refuses runners older than MIN_RUNNER_PROTOCOL. Version 2
 * runners check with the server before an apply changes anything and
 * heartbeat as often as the server asks.
 */
export const RUNNER_PROTOCOL = 2;
export const MIN_RUNNER_PROTOCOL = 2;

/** How often a runner sends a heartbeat for a run whose heartbeat timeout is timeoutMs: four times per timeout, at most every two minutes. */
export function heartbeatEvery(timeoutMs: number): number {
  return Math.max(1000, Math.min(120_000, Math.floor(timeoutMs / 4)));
}
