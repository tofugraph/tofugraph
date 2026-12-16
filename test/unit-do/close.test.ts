// A close that could not be handled, because GitHub did not answer, is tried again from the alarm: nothing else would
// release what the pull request's plans reserved before they expire.

import { describe, expect, it } from "vitest";
import { GitHubError } from "../../src/lib/github";
import { addPull, addRun, json, orchDb, pullRow } from "./orchdb";

describe("a close that GitHub did not answer for", () => {
  it("is handled again from the alarm", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      if (path === "transactions/C1/abort") return aborted.push("C1"), json({ status: "aborted" });
      if (path === "transactions/C1") return json({ status: "open", applied: null });
      return json({ error: `unexpected ${path}` }, 500);
    });
    addPull(t, 4, "s1");
    addRun(t, { id: "p1", number: 4, project: "app", command: "plan", status: "succeeded", tx: "C1", changes: 1 });
    let answers = 0;
    const gh = {
      json: async (_: string, path: string) => {
        if (path === "/repos/acme/infra/pulls/4") {
          if (++answers === 1) throw new GitHubError(502, "GitHub is unavailable");
          return { number: 4, state: "closed", merged: false, head: { sha: "s1", repo: { full_name: "acme/infra" } }, base: { ref: "main", repo: { full_name: "acme/infra" } } };
        }
        throw new Error(`unexpected ${path}`);
      },
      request: async (_: string, path: string) => {
        throw new Error(`unexpected ${path}`);
      },
      list: async () => [],
    };
    t.o.gh = async () => gh;
    await expect(t.o.closed(1, { full_name: "acme/infra", id: 1 }, { number: 4 })).rejects.toThrow("GitHub is unavailable");
    expect(pullRow(t, 4)).toMatchObject({ state: "open", close_tries: 1 });
    expect(pullRow(t, 4).close_at).toBeGreaterThan(Date.now());
    expect(aborted).toEqual([]);
    // Its time comes.
    t.db.prepare("UPDATE pulls SET close_at = ? WHERE number = 4").run(Date.now() - 1);
    await t.o.alarm();
    expect(aborted).toEqual(["C1"]);
    expect(pullRow(t, 4)).toMatchObject({ state: "closed", close_at: null, close_tries: 0 });
  });
});
