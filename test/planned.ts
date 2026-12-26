// Pull requests of acme/infra with a plan, for tests that play the GitHub Actions jobs themselves and so need no
// OpenTofu.

import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { Dispatch } from "./fakegithub";
import { TOFUGRAPH_YML, until, type Harness } from "./harness";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A .tofugraph.yml that requires nothing itself. */
export const YML = TOFUGRAPH_YML.replace("require: [approved]", "require: []");

export interface Claimed {
  id: string;
  status: number;
  body: { error: string; token: string; run: { tx_id: string; state: { state: string } } };
}

export class Planned {
  /** What a plan prints besides its run's id. */
  prints = "";
  /** How many instances a plan destroys. */
  destroys = 0;
  /** The next pull request's title, if not the usual one. */
  title: string | undefined;
  /** The pull requests' .tofugraph.yml, and the files they change. */
  yml = YML;
  files = ["infra/app/main.tf"];

  constructor(private readonly h: Harness) {}

  /** The path of a transaction of a project's state. */
  tx(id: string, rest = "", state = "app"): string {
    return `/api/v1/states/acme/${state}/default/transactions/${id}${rest}`;
  }

  async claim(d: Dispatch): Promise<Claimed> {
    const oidc = (await (await fetch(`${this.h.gh.url}/oidc-token?audience=${encodeURIComponent(this.h.url)}&run_id=${d.run_id}`)).json()) as { value: string };
    return this.claimWith(oidc.value, d.inputs.run!);
  }

  /** Claims the run waiting for agents with an agent key. */
  async claimAsAgent(key: string): Promise<Claimed> {
    const run = await until("a run for the agent", async () => (await this.h.api<{ runs: { run: string }[] }>("GET", "/api/v1/agent/runs", key)).body.runs[0]);
    return this.claimWith(key, run.run);
  }

  private async claimWith(token: string, run: string): Promise<Claimed> {
    const id = run.split("/")[1]!;
    const res = await fetch(`${this.h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ protocol: 3 }) });
    return { id, status: res.status, body: (await res.json()) as Claimed["body"] };
  }

  /** Plays the plan job of dispatch number seen. */
  async planJob(seen: number, changes = 1): Promise<{ id: string; tx: string }> {
    return this.plan(await this.claim(await until("the plan's dispatch", async () => this.h.gh.dispatches[seen])), changes);
  }

  /** Plays the job of a claimed plan. */
  async plan({ id, status, body }: Claimed, changes = 1): Promise<{ id: string; tx: string }> {
    expect(status).toBe(201);
    const { tx_id: tx, state: { state } } = body.run;
    const reserved = await this.h.api<{ intent: string[] }>("PUT", this.tx(tx, "/intent", state), body.token, { addresses: changes ? ["terraform_data.a"] : [] });
    const saved = await fetch(this.h.url + this.tx(tx, "/plan", state), { method: "PUT", headers: { authorization: `Bearer ${body.token}` }, body: `PLAN ${id}` });
    const reported = await this.h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${id}/report`, body.token, {
      ok: true,
      summary: { add: 0, change: changes, destroy: this.destroys, instances: changes },
      output: `~ terraform_data.a ${this.prints} run ${id}`,
      plan_sha256: ((await saved.json()) as { plan_sha256: string }).plan_sha256,
      intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
    });
    expect(reported.body.status).toBe("succeeded");
    return { id, tx };
  }

  /** Opens pull request n at commit sha, and plays its plan job. */
  async opened(n: number, sha: string): Promise<{ id: string; tx: string }> {
    const seen = this.h.gh.dispatches.length;
    await this.open(n, sha);
    return this.planJob(seen);
  }

  async open(n: number, sha: string): Promise<void> {
    const { gh } = this.h;
    this.h.commit(sha, "a2", "b1", this.yml);
    gh.pulls.set(n, { number: n, title: this.title, sha, ref: `pr${n}`, files: this.files, mergeable: true, reviews: [] });
    await gh.webhook(this.h.url, "pull_request", gh.pullEvent("opened", n));
  }

  say(n: number, text: string): Promise<unknown> {
    return this.h.gh.webhook(this.h.url, "issue_comment", this.h.gh.commentEvent(n, "alice", text));
  }

  commented(n: number, text: string): Promise<unknown> {
    return until(`"${text}" on #${n}, not:\n${this.h.gh.comment(n)}`, async () => this.h.gh.comment(n).includes(text), 15_000);
  }

  /** The confirmation link of pull request n's comment. */
  async linkOf(n: number): Promise<string> {
    return (await until(`the link on #${n}`, async () => /\]\((http[^)]*\/ui\/confirm\/[^)]*)\)/.exec(this.h.gh.comment(n)), 15_000))[1]!;
  }
}
