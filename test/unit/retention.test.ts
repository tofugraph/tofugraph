import { describe, expect, it } from "vitest";
import { effectivePolicy, floorError, parsePolicy, revisionsToDelete, validatePolicy } from "../../src/lib/retention";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 14);
/** n revisions, one replaced each day, the newest today. */
const revs = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i + 1, replaced_at: now - (n - 1 - i) * DAY }));

describe("revisionsToDelete", () => {
  it("keeps everything without a policy", () => {
    expect(revisionsToDelete(revs(500), {}, 500, new Set(), now)).toEqual([]);
  });

  it("keeps every revision inside keep_days even beyond keep_versions", () => {
    // 50 revisions, all within 90 days, cap 10: nothing goes.
    expect(revisionsToDelete(revs(50), { keep_days: 90, keep_versions: 10 }, 50, new Set(), now)).toEqual([]);
  });

  it("deletes revisions past keep_days and beyond keep_versions", () => {
    // 200 daily revisions: those older than 90 days and not among the newest 100 go.
    const del = revisionsToDelete(revs(200), { keep_days: 90, keep_versions: 100 }, 200, new Set(), now);
    expect(del).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });

  it("deletes everything past max_days, except the head and protected revisions", () => {
    const r = revs(400);
    const del = revisionsToDelete(r, { max_days: 360 }, 400, new Set([2]), now);
    expect(del).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39].slice(0, 38));
    // A state not written for a year keeps its head.
    const old = [{ number: 7, replaced_at: now - 1000 * DAY }];
    expect(revisionsToDelete(old, { max_days: 360 }, 7, new Set(), now)).toEqual([]);
  });
});

describe("policies", () => {
  it("validates", () => {
    expect(validatePolicy({ keep_days: 90, keep_versions: 100, max_days: 360 })).toBeNull();
    expect(validatePolicy({ keep_days: 0 })).toMatch(/keep_days/);
    expect(validatePolicy({ keep_days: 90, max_days: 30 })).toMatch(/max_days/);
  });

  it("merges a state override over the tenant policy", () => {
    expect(effectivePolicy({ keep_days: 90, keep_versions: 100, max_days: 360 }, { keep_versions: 10 })).toEqual({ keep_days: 90, keep_versions: 10, max_days: 360 });
    expect(effectivePolicy({ keep_days: 90 }, null)).toEqual({ keep_days: 90 });
    // Null in an override follows the tenant rather than removing its field.
    expect(effectivePolicy({ keep_days: 90, keep_versions: 100, max_days: 360 }, { keep_days: null, keep_versions: null, max_days: 400 })).toEqual({
      keep_days: 90,
      keep_versions: 100,
      max_days: 400,
    });
  });

  it("keeps the tenant's keep_days as a floor", () => {
    const tenant = { keep_days: 90, keep_versions: 100, max_days: 360 };
    expect(floorError(tenant, { max_days: 30 })).toMatch(/max_days must not be less than the tenant's keep_days \(90\)/);
    expect(floorError(tenant, { keep_days: 30 })).toMatch(/keep_days must not be less/);
    expect(floorError(tenant, { keep_days: 120, max_days: 120 })).toBeNull();
    expect(floorError({}, { keep_days: 1 })).toBeNull();
    // An override stored before the tenant raised its floor cannot delete inside it.
    expect(effectivePolicy({ keep_days: 120 }, { keep_days: 30, max_days: 60 })).toEqual({ keep_days: 120, max_days: 120 });
    const r = revs(200);
    const del = revisionsToDelete(r, effectivePolicy(tenant, { keep_days: null, keep_versions: null, max_days: 30 }), 200, new Set(), now);
    expect(del.every((n) => now - r[n - 1]!.replaced_at > 90 * DAY)).toBe(true);
  });

  it("never lets max_days delete inside keep_days, whichever policy sets each", () => {
    // The tenant caps revisions at 30 days, and the state's override, set before that, keeps 90.
    const p = effectivePolicy({ max_days: 30 }, { keep_days: 90, max_days: null });
    expect(p).toEqual({ keep_days: 90, max_days: 90 });
    const r = revs(200);
    const del = revisionsToDelete(r, p, 200, new Set(), now);
    expect(del.length).toBeGreaterThan(0);
    expect(del.every((n) => now - r[n - 1]!.replaced_at > 90 * DAY)).toBe(true);
    // And the other way round: the tenant keeps 90 days, an override caps at 30.
    expect(effectivePolicy({ keep_days: 90 }, { max_days: 30 })).toEqual({ keep_days: 90, max_days: 90 });
  });

  it("reads a policy from a request body", () => {
    expect(parsePolicy({ keep_days: 90, keep_versions: null })).toEqual({ policy: { keep_days: 90 } });
    expect(parsePolicy({})).toEqual({ policy: {} });
    expect(parsePolicy({ keep_versions: "all", max_days: -5 })).toEqual({ error: expect.stringMatching(/keep_versions must be a positive whole number/) });
    expect(parsePolicy({ keepdays: 5 })).toEqual({ error: expect.stringMatching(/unknown policy fields: keepdays/) });
    expect(parsePolicy([1])).toEqual({ error: expect.stringMatching(/JSON object/) });
    expect(parsePolicy("90")).toEqual({ error: expect.stringMatching(/JSON object/) });
  });
});
