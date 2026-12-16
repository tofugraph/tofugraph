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

describe("a close tried again", () => {
  it("goes through the installation the close came through, also when the pull request was recorded under another", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      if (path === "transactions/C2/abort") return aborted.push("C2"), json({ status: "aborted" });
      if (path === "transactions/C2") return json({ status: "open", applied: null });
      return json({ error: `unexpected ${path}` }, 500);
    });
    // Recorded under installation 1; the App was installed again since, and the close comes through installation 2.
    addPull(t, 5, "s1");
    addRun(t, { id: "p2", number: 5, project: "app", command: "plan", status: "succeeded", tx: "C2", changes: 1 });
    let answers = 0;
    const gh = {
      json: async (_: string, path: string) => {
        if (path === "/repos/acme/infra/pulls/5") {
          if (++answers === 1) throw new GitHubError(502, "GitHub is unavailable");
          return { number: 5, state: "closed", merged: false, head: { sha: "s1", repo: { full_name: "acme/infra" } }, base: { ref: "main", repo: { full_name: "acme/infra" } } };
        }
        throw new Error(`unexpected ${path}`);
      },
      request: async (_: string, path: string) => {
        throw new Error(`unexpected ${path}`);
      },
      list: async () => [],
    };
    const gone = {
      json: async () => {
        throw new GitHubError(401, "installation 1 was removed");
      },
    };
    t.o.gh = async (installation: number) => (installation === 2 ? gh : gone);
    await expect(t.o.closed(2, { full_name: "acme/infra", id: 1 }, { number: 5 })).rejects.toThrow("GitHub is unavailable");
    expect(pullRow(t, 5)).toMatchObject({ installation_id: 2 });
    t.db.prepare("UPDATE pulls SET close_at = ? WHERE number = 5").run(Date.now() - 1);
    await t.o.alarm();
    expect(aborted).toEqual(["C2"]);
    expect(pullRow(t, 5)).toMatchObject({ state: "closed", close_at: null });
  });

  it("goes on with a merge it had recorded before its checks failed, and keeps the plans while GitHub fails", async () => {
    const aborted: string[] = [];
    const t = orchDb((_, path) => {
      if (path === "transactions/C3/abort") return aborted.push("C3"), json({ status: "aborted" });
      if (path === "transactions/C3") return json({ status: "open", applied: null });
      return json({ error: `unexpected ${path}` }, 500);
    });
    t.o.setCentral({ repos: ["acme/infra"], apply_modes: ["before_merge", "on_merge"] }, "test");
    addPull(t, 6, "s1");
    const cfg = {
      version: 1,
      projects: [{ name: "app", dir: "infra/app", state: "app", workspace: "default", when_modified: [], autoplan: true, var_files: [] }],
      runner: "actions",
      apply: "on_merge",
      require: [],
      base_require: [],
      policy: 1,
      sha: "s1",
    };
    t.db.prepare("UPDATE pulls SET config = ?, projects = ? WHERE number = 6").run(JSON.stringify(cfg), JSON.stringify(["app"]));
    addRun(t, { id: "p3", number: 6, project: "app", command: "plan", status: "succeeded", tx: "C3", changes: 1 });
    t.db.prepare("UPDATE runs SET plan_sha256 = 'f00d', policy = ? WHERE id = 'p3'").run(await t.o.policyDigest(cfg));
    let reads = 0;
    const gh = {
      json: async (_: string, path: string) => {
        if (path === "/repos/acme/infra/pulls/6") {
          return {
            number: 6,
            state: "closed",
            merged: true,
            merged_by: { login: "dave" },
            merge_commit_sha: "mc6",
            head: { sha: "s1", repo: { full_name: "acme/infra" } },
            base: { ref: "main", repo: { full_name: "acme/infra" } },
          };
        }
        throw new Error(`unexpected ${path}`);
      },
      request: async (_: string, path: string) => {
        if (path.startsWith("/repos/acme/infra/contents/.tofugraph.yml")) {
          // GitHub fails while the merge is checked, after the merge was recorded.
          if (++reads === 1) throw new GitHubError(502, "GitHub is unavailable");
          // Once it answers, the default branch no longer applies on merge: nothing is applied, and the plans end.
          return new Response("version: 1\nprojects:\n  - name: app\n    dir: infra/app\n    state: app\n");
        }
        throw new Error(`unexpected ${path}`);
      },
      list: async () => [],
    };
    t.o.gh = async () => gh;
    await expect(t.o.closed(1, { full_name: "acme/infra", id: 1 }, { number: 6 })).rejects.toThrow("GitHub is unavailable");
    expect(aborted).toEqual([]);
    expect(pullRow(t, 6)).toMatchObject({ state: "merged", close_tries: 1 });
    // A second delivery of the merge, before the retry is due, changes nothing, and leaves the retry.
    const at = pullRow(t, 6).close_at;
    await t.o.closed(1, { full_name: "acme/infra", id: 1 }, { number: 6 });
    expect(reads).toBe(1);
    expect(pullRow(t, 6)).toMatchObject({ close_at: at, close_tries: 1 });
    // The retry is due, as after a restart: it goes on although the merge is recorded.
    t.db.prepare("UPDATE pulls SET close_at = ? WHERE number = 6").run(Date.now() - 1);
    await t.o.alarm();
    expect(aborted).toEqual(["C3"]);
    expect(pullRow(t, 6)).toMatchObject({ state: "merged", close_at: null });
    expect(pullRow(t, 6).note).toContain("does not apply on merge");
  });
});
