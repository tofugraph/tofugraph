// The "checks" apply requirement: every other commit status and check run of the head commit passed.

export interface CommitStatus {
  context: string;
  state: string;
  /** Who set the status. */
  creator?: { login: string } | null;
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

/** At most this many commit statuses, check runs and reviews are read. */
export const MAX_CHECKS = 1000;

/** The commit statuses Tofugraph sets itself. Its workflow's jobs run on the default branch, so their check runs are not on a pull request's commit. */
export const OWN_STATUSES: readonly string[] = ["tofugraph/plan", "tofugraph/apply"];

/** The latest status of each context, from a commit's statuses as GitHub lists them: newest first. */
export function latestStatuses(statuses: CommitStatus[]): CommitStatus[] {
  const out = new Map<string, CommitStatus>();
  for (const s of statuses) if (!out.has(s.context)) out.set(s.context, s);
  return [...out.values()];
}

/**
 * Why the checks of a commit do not count as passed, or null. statuses are
 * all of the commit's statuses, newest first. Tofugraph's own statuses are
 * left out only when one of bots, the logins of the App that Tofugraph runs
 * as and of the Apps it replaced, set them: a status of the same name set by
 * anyone else counts like any other check, and so does a check whose name
 * only starts like one of them. A commit that nothing else has reported on
 * yet has not passed: its CI may not have started. A commit with more
 * statuses or check runs than are read has not passed either, since one
 * that was not read may have failed.
 */
export function checksProblem(statuses: CommitStatus[], runs: CheckRun[], bots: readonly string[]): string | null {
  if (statuses.length >= MAX_CHECKS || runs.length >= MAX_CHECKS) {
    return `The head commit has at least ${MAX_CHECKS} statuses or check runs, as many as Tofugraph reads, so one it did not read may have failed.`;
  }
  const ours = new Set(bots.map((b) => b.toLowerCase()));
  const own = (s: CommitStatus) => OWN_STATUSES.includes(s.context) && !!s.creator && ours.has(s.creator.login.toLowerCase());
  // The App's own statuses are left out before taking the latest of each context, so a newer one cannot hide another producer's status of that name.
  const others = latestStatuses(statuses.filter((s) => !own(s)));
  if (!others.length && !runs.length) return "No checks have reported on the head commit yet.";
  const bad = others.filter((s) => s.state !== "success").map((s) => s.context);
  for (const r of runs) {
    if (r.status !== "completed" || !["success", "neutral", "skipped"].includes(r.conclusion ?? "")) bad.push(r.name);
  }
  return bad.length ? `These checks have not passed: ${[...new Set(bad)].join(", ")}.` : null;
}
