import { describe, expect, it } from "vitest";
import { effectivePolicy, revisionsToDelete, validatePolicy } from "../../src/lib/retention";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 14);
/** n revisions, one per day, the newest today. */
const revs = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i + 1, created_at: now - (n - 1 - i) * DAY }));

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
    const old = [{ number: 7, created_at: now - 1000 * DAY }];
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
  });
});
