// Revision retention.

export interface RetentionPolicy {
  /** Keep every revision younger than this many days. */
  keep_days?: number | null;
  /** Beyond keep_days, keep at most this many of the newest revisions. */
  keep_versions?: number | null;
  /** Delete every revision older than this many days. */
  max_days?: number | null;
}

export interface RevisionInfo {
  number: number;
  created_at: number; // milliseconds since the epoch
}

const DAY = 86_400_000;

export function validatePolicy(p: RetentionPolicy): string | null {
  for (const k of ["keep_days", "keep_versions", "max_days"] as const) {
    const v = p[k];
    if (v === undefined || v === null) continue;
    if (!Number.isInteger(v) || v < 1) return `${k} must be a positive whole number`;
  }
  if (p.keep_days && p.max_days && p.max_days < p.keep_days) return "max_days must not be less than keep_days";
  return null;
}

/** Merges a per-state override over the tenant policy, field by field. */
export function effectivePolicy(tenant: RetentionPolicy, override: RetentionPolicy | null): RetentionPolicy {
  return { ...tenant, ...Object.fromEntries(Object.entries(override ?? {}).filter(([, v]) => v !== undefined)) };
}

/**
 * Returns the revision numbers to delete. A revision is deleted when it is
 * older than max_days, or older than keep_days and outside the newest
 * keep_versions. The head revision and protected revisions (the bases of
 * open transactions) are never deleted. With no policy nothing is deleted.
 */
export function revisionsToDelete(
  revs: RevisionInfo[],
  policy: RetentionPolicy,
  head: number,
  protectedRevs: Set<number>,
  now: number,
): number[] {
  const newestFirst = [...revs].sort((a, b) => b.number - a.number);
  const out: number[] = [];
  newestFirst.forEach((r, rank) => {
    if (r.number === head || protectedRevs.has(r.number)) return;
    const age = now - r.created_at;
    const tooOld = policy.max_days ? age > policy.max_days * DAY : false;
    const pastFloor = policy.keep_days ? age > policy.keep_days * DAY : true;
    const pastCount = policy.keep_versions ? rank >= policy.keep_versions : false;
    if (tooOld || (pastFloor && pastCount)) out.push(r.number);
  });
  return out.sort((a, b) => a - b);
}
