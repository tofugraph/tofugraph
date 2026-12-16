// The Worker keeps the GitHub App it read for a minute. Another isolate may replace the App meanwhile: linking an
// installation, and webhooks signed by the new App, must go by the App as it is now.

import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitHubApp } from "../../src/do/root";
import type { Env } from "../../src/env";
import { handleGitHub } from "../../src/github";

const appA: GitHubApp = { app_id: 1, slug: "a", owner: "acme", html_url: "", public_url: "https://tg.test", private_key: "", webhook_secret: "s1", client_id: "c1", client_secret: "x1" };
const appB: GitHubApp = { ...appA, app_id: 2, slug: "b", webhook_secret: "s2", client_id: "c2", client_secret: "x2" };
let current = appA;
let reads = 0;
const tickets: Record<string, string> = { "t-a": JSON.stringify({ app_id: 1 }), "t-b": JSON.stringify({ app_id: 2 }) };
const root = {
  gitHubApp: async () => (reads++, current),
  takeTicket: async (secret: string) => tickets[secret] ?? null,
  createTicket: async () => "auth",
};
const env = { ROOT: { getByName: () => root }, TOFUGRAPH_GITHUB_URL: "https://gh.test" } as unknown as Env;
const call = (path: string, init?: RequestInit) => handleGitHub(new Request(`https://tg.test${path}`, init), new URL(`https://tg.test${path}`), env);
const ping = (secret: string) => {
  const body = JSON.stringify({ zen: "hi" });
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return call("/github/webhook", { method: "POST", body, headers: { "x-github-event": "ping", "x-hub-signature-256": sig } });
};

afterEach(() => vi.useRealTimers());

describe("a GitHub App replaced in another isolate", () => {
  it("links an installation of the new App at once", async () => {
    current = appA;
    expect((await call("/github/installed?state=t-a&installation_id=5")).status).toBe(302);
    current = appB;
    const res = await call("/github/installed?state=t-b&installation_id=5");
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("client_id")).toBe("c2");
  });

  it("takes webhooks signed by the new App, and reads it again at most every few seconds for bad signatures", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    current = appA;
    vi.setSystemTime(Date.now() + 120_000);
    expect((await ping("s1")).status).toBe(200);
    current = appB;
    // Within a few seconds of reading it, a bad signature does not read the App again.
    const before = reads;
    expect((await ping("s2")).status).toBe(401);
    expect(reads).toBe(before);
    vi.setSystemTime(Date.now() + 6_000);
    expect((await ping("s2")).status).toBe(200);
    expect(reads).toBe(before + 1);
  });
});
