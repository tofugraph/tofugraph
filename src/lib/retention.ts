// Revision retention.

export interface RetentionPolicy {
  /** Keep every revision that stopped being current less than this many days ago. */
  keep_days?: number | null;
  /** Beyond keep_days, keep at most this many of the newest revisions. */
  keep_versions?: number | null;
  /** Delete every revision that stopped being current more than this many days ago. */
  max_days?: number | null;
}

export interface RevisionInfo {
  number: number;
  /**
   * When it stopped being the current one, in milliseconds since the epoch: when the next revision replaced it, or
   * the state was deleted. Its age counts from here. Not used for the head.
   */
  replaced_at: number;
}

const DAY = 86_400_000;

const FIELDS = ["keep_days", "keep_versions", "max_days"] as const;

export function validatePolicy(p: RetentionPolicy): string | null {
  for (const k of FIELDS) {
    const v = p[k];
    if (v === undefined || v === null) continue;
    if (!Number.isInteger(v) || v < 1) return `${k} must be a positive whole number`;
  }
  if (p.keep_days && p.max_days && p.max_days < p.keep_days) return "max_days must not be less than keep_days";
  return null;
}

/**
 * Reads a policy from a request body: an object with only the three fields, each a positive whole number, null or
 * left out. Returns the fields that are set, or an error.
 */
export function parsePolicy(body: unknown): { policy: RetentionPolicy } | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: "the policy must be a JSON object" };
  const unknown = Object.keys(body).filter((k) => !(FIELDS as readonly string[]).includes(k));
  if (unknown.length) return { error: `unknown policy fields: ${unknown.join(", ")}; use ${FIELDS.join(", ")}` };
  const msg = validatePolicy(body as RetentionPolicy);
  if (msg) return { error: msg };
  return { policy: given(body as RetentionPolicy) };
}

/** The fields of a policy that are set. */
function given(p: RetentionPolicy): RetentionPolicy {
  const out: RetentionPolicy = {};
  for (const k of FIELDS) if (p[k] !== undefined && p[k] !== null) out[k] = p[k];
  return out;
}

/**
 * Refuses a policy that would delete revisions younger than the tenant's keep_days, the floor that no state
 * override or prune may lower.
 */
export function floorError(tenant: RetentionPolicy, p: RetentionPolicy, showFloor = true): string | null {
  const floor = tenant.keep_days;
  if (!floor) return null;
  const what = showFloor ? `the tenant's keep_days (${floor})` : "the tenant's keep_days";
  if (p.keep_days != null && p.keep_days < floor) return `keep_days must not be less than ${what}`;
  if (p.max_days != null && p.max_days < floor) return `max_days must not be less than ${what}`;
  return null;
}

/**
 * Merges a per-state override over the tenant policy, field by field; a field the override leaves out or sets to
 * null follows the tenant. The tenant's keep_days stays a floor even for an override set before the tenant raised
 * it, and keep_days wins over max_days wherever each comes from: max_days is never less than keep_days, so that no
 * revision younger than keep_days is deleted, whichever of the two policies changed last.
 */
export function effectivePolicy(tenant: RetentionPolicy, override: RetentionPolicy | null): RetentionPolicy {
  const p = { ...given(tenant), ...given(override ?? {}) };
  const floor = tenant.keep_days;
  if (floor && (!p.keep_days || p.keep_days < floor)) p.keep_days = floor;
  if (p.keep_days && p.max_days && p.max_days < p.keep_days) p.max_days = p.keep_days;
  return p;
}

/**
 * Returns the revision numbers to delete. A revision is deleted when it is
 * older than max_days, or older than keep_days and outside the newest
 * keep_versions. Its age counts from when it stopped being current, not from
 * when it was written, so that a bad write to a state that had not changed
 * for long does not take the good revision with it. The head revision and protected revisions (the bases of
 * open transactions) are never deleted; head is 0 for a deleted state, which
 * has none. With no policy nothing is deleted.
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
    const age = now - r.replaced_at;
    const tooOld = policy.max_days ? age > policy.max_days * DAY : false;
    const pastFloor = policy.keep_days ? age > policy.keep_days * DAY : true;
    const pastCount = policy.keep_versions ? rank >= policy.keep_versions : false;
    if (tooOld || (pastFloor && pastCount)) out.push(r.number);
  });
  return out.sort((a, b) => a - b);
}
