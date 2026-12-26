// Run output is stored sealed when the deployment has an encryption key, and
// output stored as text before a key was set is sealed once it is. The test
// plays the GitHub Actions jobs itself, so it needs no OpenTofu, and reads the
// tenant's SQLite file to see what is stored.

import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Dispatch } from "./fakegithub";
import { Harness, until } from "./harness";

const h = new Harness();
const persist = mkdtempSync(join(tmpdir(), "tofugraph-output-"));
const key = Buffer.alloc(32, 5).toString("base64");

/** Claims a dispatched run as its job would and reports it failed with this output. */
async function reportOutput(d: Dispatch, output: string): Promise<string> {
  const oidc = (await (await fetch(`${h.gh.url}/oidc-token?audience=${encodeURIComponent(h.url)}&run_id=${d.run_id}`)).json()) as { value: string };
  const id = d.inputs.run!.split("/")[1]!;
  const r = await fetch(`${h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 3 }) });
  expect(r.status).toBe(201);
  const { token } = (await r.json()) as { token: string };
  const rep = await h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${id}/report`, token, { ok: false, error: "planned to fail", output });
  expect(rep.body.status).toBe("failed");
  return id;
}

/** The runs table as stored, read with the Worker stopped. */
function storedRuns(): { id: string; output: string | null; output_format: number }[] {
  const root = join(persist, "do");
  const dir = readdirSync(root).find((d) => d.endsWith("TenantDO"))!;
  const rows: { id: string; output: string | null; output_format: number }[] = [];
  for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(root, dir, f));
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'runs'").get()) continue;
      rows.push(...(db.prepare("SELECT id, output, output_format FROM runs").all() as typeof rows));
    } finally {
      db.close();
    }
  }
  return rows;
}

async function planWithOutput(n: number, sha: string, output: string): Promise<string> {
  h.commit(sha, `a${n}`, `b${n}`);
  h.gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
  const seen = h.gh.dispatches.length;
  await h.gh.webhook(h.url, "pull_request", h.gh.pullEvent("opened", n));
  return reportOutput(await until("the plan's dispatch", async () => h.gh.dispatches[seen]), output);
}

const runOutput = async (id: string) => (await h.api<{ output: string | null }>("GET", `/api/v1/tenants/acme/runs/${id}`, h.adminKey)).body.output;

beforeAll(async () => {
  await h.start({}, persist);
  await h.installApp();
  h.gh.onDispatch = () => undefined; // the test plays the jobs
});

afterAll(() => h.stop());

describe("run output at rest", () => {
  it("is sealed once the deployment has a key, and reads back the same", async () => {
    // Before the key: stored as text, even text that looks like the sealed form of earlier versions.
    const legacy = "sealed:this is plan output, not ciphertext";
    const first = await planWithOutput(1, "s1", legacy);
    expect(await runOutput(first)).toBe(legacy);
    await h.mf.dispose();
    expect(storedRuns().find((r) => r.id === first)).toMatchObject({ output: legacy, output_format: 0 });

    // With the key, the tenant seals what it stored as text when it starts, and new output is sealed when reported.
    await h.restart(undefined, { TOFUGRAPH_ENCRYPTION_KEY: key });
    expect(await runOutput(first)).toBe(legacy);
    const second = await planWithOutput(2, "s2", "secret plan output");
    expect(await runOutput(second)).toBe("secret plan output");
    expect(h.gh.comment(2)).toContain("secret plan output");
    // A key that may only query learns that there is output, and no more.
    const querier = (await h.api<{ secret: string }>("POST", "/api/v1/tenants/acme/keys", h.adminKey, { name: "q", role: "querier" })).body.secret;
    const hidden = { id: second, status: "failed", output: "(sensitive)", error: "(sensitive)" };
    expect((await h.api("GET", `/api/v1/tenants/acme/runs/${second}`, querier)).body).toMatchObject(hidden);
    const listed = await h.api<{ runs: { id: string }[] }>("GET", "/api/v1/tenants/acme/runs", querier);
    expect(listed.body.runs.find((r) => r.id === second)).toMatchObject({ ...hidden, output: null });
    await h.mf.dispose();
    for (const id of [first, second]) {
      const row = storedRuns().find((r) => r.id === id)!;
      expect(row.output_format).toBe(1);
      expect(row.output).not.toContain("plan output");
    }

    // Without the key, sealed output cannot be read, and says so.
    await h.restart(undefined, { TOFUGRAPH_ENCRYPTION_KEY: Buffer.alloc(32, 6).toString("base64") });
    expect(await runOutput(second)).toBe("(the output could not be decrypted)");
  });
});
