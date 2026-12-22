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
  body: { error: string; token: string; run: { tx_id: string } };
}

export class Planned {
  /** What a plan prints besides its run's id. */
  prints = "";

  constructor(private readonly h: Harness) {}

  /** The path of a transaction of the project's state. */
  tx(id: string, rest = ""): string {
    return `/api/v1/states/acme/app/default/transactions/${id}${rest}`;
  }

  async claim(d: Dispatch): Promise<Claimed> {
    const oidc = (await (await fetch(`${this.h.gh.url}/oidc-token?audience=${encodeURIComponent(this.h.url)}&run_id=${d.run_id}`)).json()) as { value: string };
    const id = d.inputs.run!.split("/")[1]!;
    const res = await fetch(`${this.h.url}/api/v1/tenants/acme/runs/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${oidc.value}` }, body: JSON.stringify({ protocol: 3 }) });
    return { id, status: res.status, body: (await res.json()) as Claimed["body"] };
  }

  /** Plays the plan job of dispatch number seen. */
  async planJob(seen: number, changes = 1): Promise<{ id: string; tx: string }> {
    const { id, status, body } = await this.claim(await until("the plan's dispatch", async () => this.h.gh.dispatches[seen]));
    expect(status).toBe(201);
    const tx = body.run.tx_id;
    const reserved = await this.h.api<{ intent: string[] }>("PUT", this.tx(tx, "/intent"), body.token, { addresses: changes ? ["terraform_data.a"] : [] });
    const saved = await fetch(this.h.url + this.tx(tx, "/plan"), { method: "PUT", headers: { authorization: `Bearer ${body.token}` }, body: `PLAN ${id}` });
    const reported = await this.h.api<{ status: string }>("POST", `/api/v1/tenants/acme/runs/${id}/report`, body.token, {
      ok: true,
      summary: { add: 0, change: changes, destroy: 0, instances: changes },
      output: `~ terraform_data.a ${this.prints} run ${id}`,
      plan_sha256: ((await saved.json()) as { plan_sha256: string }).plan_sha256,
      intent_sha256: sha256(JSON.stringify(reserved.body.intent)),
    });
    expect(reported.body.status).toBe("succeeded");
    return { id, tx };
  }

  /** Opens pull request n at commit sha, and plays its plan job. */
  async opened(n: number, sha: string): Promise<{ id: string; tx: string }> {
    const { gh } = this.h;
    this.h.commit(sha, "a2", "b1", YML);
    gh.pulls.set(n, { number: n, sha, ref: `pr${n}`, files: ["infra/app/main.tf"], mergeable: true, reviews: [] });
    const seen = gh.dispatches.length;
    await gh.webhook(this.h.url, "pull_request", gh.pullEvent("opened", n));
    return this.planJob(seen);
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
