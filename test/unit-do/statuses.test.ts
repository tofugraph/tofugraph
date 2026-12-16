// Commit statuses keep coming for a pull request that had them, also when GitHub took the first one without its
// answer arriving.

import { describe, expect, it } from "vitest";
import { addPull, json, orchDb, pullRow } from "./orchdb";

describe("statuses", () => {
  it("keep coming on a head without the file after the first one's answer was lost", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    addPull(t, 4, "s1");
    const sent: { sha: string; context: string; state: string }[] = [];
    let lost = true;
    const gh = {
      request: async (_: string, path: string, body: { context: string; state: string }) => {
        const sha = /\/statuses\/(\w+)$/.exec(path)?.[1];
        if (!sha) throw new Error(`unexpected ${path}`);
        sent.push({ sha, context: body.context, state: body.state });
        if (lost) {
          lost = false;
          throw new Error("the connection was reset");
        }
        return new Response("{}");
      },
    };
    t.o.gh = async () => gh;
    t.o.postComment = async () => undefined;
    t.o.views = () => [];
    // The head has the file: its first status reaches GitHub, but the answer is lost.
    t.o.config = (p: { head_sha: string }) => (p.head_sha === "s1" ? { apply: "before_merge", projects: [], runner: "actions", require: [] } : null);
    await expect(t.o.publishNow(pullRow(t, 4))).rejects.toThrow("the connection was reset");
    expect(sent.map((s) => s.sha)).toEqual(["s1"]);
    // The next head removes the file: a required status would wait forever on it without statuses.
    t.db.prepare("UPDATE pulls SET head_sha = 's2' WHERE number = 4").run();
    await t.o.publishNow(pullRow(t, 4));
    expect(sent.filter((s) => s.sha === "s2").map((s) => `${s.context}:${s.state}`).sort()).toEqual(["tofugraph/apply:success", "tofugraph/plan:success"]);
  });

  it("wait while the settings recorded are an earlier head's", async () => {
    const t = orchDb(() => json({ error: "unexpected" }, 500));
    addPull(t, 5, "s2");
    const sent = new Map<string, string>();
    let comment = "";
    t.o.gh = async () => ({
      request: async (_: string, path: string, body: { context: string; state: string }) => {
        if (!path.endsWith("/statuses/s2")) throw new Error(`unexpected ${path}`);
        sent.set(body.context, body.state);
        return new Response("{}");
      },
    });
    t.o.postComment = async (_: unknown, __: unknown, body: string) => void (comment = body);
    t.o.views = () => [];
    // Handling the push to s2 stopped before its settings were read: those of s1, which changed nothing, are recorded.
    let sha = "s1";
    t.o.config = () => ({ apply: "before_merge", projects: [], runner: "actions", require: [], sha });
    await t.o.publishNow(pullRow(t, 5));
    expect(Object.fromEntries(sent)).toEqual({ "tofugraph/plan": "pending", "tofugraph/apply": "pending" });
    expect(comment).toContain("The configuration was not read at s2 yet");
    // Nor do settings recorded before they named the head they were read at.
    comment = "";
    t.o.config = () => ({ apply: "before_merge", projects: [], runner: "actions", require: [] });
    await t.o.publishNow(pullRow(t, 5));
    expect(comment).toContain("The configuration was not read at s2 yet");
    t.o.config = () => ({ apply: "before_merge", projects: [], runner: "actions", require: [], sha });
    sha = "s2";
    await t.o.publishNow(pullRow(t, 5));
    expect(Object.fromEntries(sent)).toEqual({ "tofugraph/plan": "success", "tofugraph/apply": "success" });
  });
});
