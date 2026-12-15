// The "checks" apply requirement: every other commit status and check run of the head commit passed.

export interface CommitStatus {
  context: string;
  state: string;
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

/** At most this many commit statuses and this many check runs are read. */
export const MAX_CHECKS = 1000;

/** The commit statuses Tofugraph sets itself. Its workflow's jobs run on the default branch, so their check runs are not on a pull request's commit. */
export const OWN_STATUSES: readonly string[] = ["tofugraph/plan", "tofugraph/apply"];

/**
 * Why the checks of a commit do not count as passed, or null. Tofugraph's own
 * statuses are left out, and nothing else: a check whose name only starts
 * like one of them counts. A commit that nothing else has reported on yet
 * has not passed: its CI may not have started.
 */
export function checksProblem(statuses: CommitStatus[], runs: CheckRun[]): string | null {
  if (statuses.length >= MAX_CHECKS || runs.length >= MAX_CHECKS) {
    return `The head commit has more than ${MAX_CHECKS} statuses or check runs, more than Tofugraph reads.`;
  }
  const others = statuses.filter((s) => !OWN_STATUSES.includes(s.context));
  if (!others.length && !runs.length) return "No checks have reported on the head commit yet.";
  const bad = others.filter((s) => s.state !== "success").map((s) => s.context);
  for (const r of runs) {
    if (r.status !== "completed" || !["success", "neutral", "skipped"].includes(r.conclusion ?? "")) bad.push(r.name);
  }
  return bad.length ? `These checks have not passed: ${[...new Set(bad)].join(", ")}.` : null;
}
