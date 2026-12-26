import { describe, expect, it } from "vitest";
import { parseCommand } from "../../src/lib/orch/commands";
import { ConfigError, DEFAULT_CENTRAL, parseCentral, parseRepoConfig, projectMatches, repoStateGlobs } from "../../src/lib/orch/config";
import { checksProblem } from "../../src/lib/orch/checks";
import { escapeFence, renderComment, safeLink, statuses, tail, type CommentInput, type Confirmations, type PlanWait, type ProjectView, type RunView } from "../../src/lib/orch/render";

describe("repository config", () => {
  const yml = `
version: 1
require: [checks]
projects:
  - name: network
    dir: ./infra/network/
    state: network
    when_modified: ["*.tf", "../modules/**", "!README.md"]
  - dir: infra/app
    state: app
    workspace: prod
    autoplan: false
    var_files: [prod.tfvars]
`;

  it("parses projects and adds central requirements", () => {
    const c = parseRepoConfig(yml, DEFAULT_CENTRAL);
    expect(c.require).toEqual(["approved", "mergeable", "checks"]);
    expect(c.apply).toBe("before_merge");
    expect(c.projects[0]).toMatchObject({ name: "network", dir: "infra/network", workspace: "default", autoplan: true });
    expect(c.projects[1]).toMatchObject({ name: "infra/app", workspace: "prod", autoplan: false, var_files: ["prod.tfvars"] });
  });

  it("matches changed files relative to the project's dir", () => {
    const [net, app] = parseRepoConfig(yml, DEFAULT_CENTRAL).projects;
    expect(projectMatches(net!, ["infra/network/main.tf"])).toBe(true);
    expect(projectMatches(net!, ["infra/network/sub/main.tf"])).toBe(false);
    expect(projectMatches(net!, ["infra/modules/vpc/main.tf"])).toBe(true);
    expect(projectMatches(net!, ["infra/network/README.md"])).toBe(false);
    expect(projectMatches(app!, ["infra/app/envs/prod.tfvars"])).toBe(true);
    expect(projectMatches(app!, ["infra/application/main.tf"])).toBe(false);
  });

  it("refuses what the tenant does not allow", () => {
    expect(parseRepoConfig("projects: [{dir: a, state: s}]\nrunner: agent", DEFAULT_CENTRAL).runner).toBe("agent");
    const actionsOnly = parseCentral({ runners: ["actions"] });
    expect(() => parseRepoConfig("projects: [{dir: a, state: s}]\nrunner: agent", actionsOnly)).toThrow(/not allowed/);
    expect(() => parseCentral({ runners: ["agent"], runner: "actions" })).toThrow(/runner must be one of runners/);
    expect(() => parseRepoConfig("projects: [{dir: ../a, state: s}]", DEFAULT_CENTRAL)).toThrow(/inside the repository/);
    expect(() => parseRepoConfig("projects: [{dir: a, state: s}, {dir: a, state: t}]", DEFAULT_CENTRAL)).toThrow(/two projects/);
    expect(() => parseRepoConfig("projects: [{dir: a, state: 'x y'}]", DEFAULT_CENTRAL)).toThrow(/state/);
    expect(() => parseRepoConfig("projects: [{dir: a, state: s, colour: red}]", DEFAULT_CENTRAL)).toThrow(/unknown key colour/);
    expect(() => parseRepoConfig(": : :", DEFAULT_CENTRAL)).toThrow(/YAML/);
  });

  it("validates central config", () => {
    expect(parseCentral({ require: ["checks"], apply: "on_merge" })).toMatchObject({ require: ["checks"], apply: "on_merge", workflow: "tofugraph.yml" });
    expect(() => parseCentral({ require: ["nothing"] })).toThrow(/unknown requirement/);
  });

  it("reads saved settings whose globs predate the size limits", () => {
    const many = Array.from({ length: 150 }, (_, i) => `org/repo-${i}`);
    const long = "a".repeat(300) + "*";
    const wild = "*a".repeat(20);
    const v = { repos: many, states: [long], repo_states: { [wild]: [long] } };
    expect(() => parseCentral(v)).toThrow(/at most 100 globs/);
    expect(() => parseCentral({ states: [long] })).toThrow(/longer than/);
    expect(() => parseCentral({ repo_states: { [wild]: ["s"] } })).toThrow(/wildcards/);
    expect(parseCentral(v, true)).toMatchObject({ repos: many, states: [long], repo_states: { [wild]: [long] } });
    // Saved settings still have to make sense.
    expect(() => parseCentral({ repos: "org/*" }, true)).toThrow(/list of strings/);
    expect(() => parseCentral({ workflow: "../x.yml" })).toThrow(/workflow/);
    expect(() => parseCentral({ colour: 1 })).toThrow(/unknown setting/);
  });

  it("limits apply modes and maps repositories to states", () => {
    const onMerge = parseCentral({ apply_modes: ["on_merge"] });
    expect(onMerge.apply).toBe("on_merge");
    expect(() => parseRepoConfig("projects: [{dir: a, state: s}]\napply: before_merge", onMerge)).toThrow(/apply before_merge is not allowed in this tenant/);
    expect(() => parseCentral({ apply_modes: [] })).toThrow(/apply_modes/);
    expect(() => parseCentral({ apply_modes: ["later"] })).toThrow(/apply_modes/);
    expect(() => parseCentral({ apply: "on_merge", apply_modes: ["before_merge"] })).toThrow(/apply must be one of apply_modes/);

    const c = parseCentral({ repo_states: { "acme/net": ["network-*"], "acme/*": ["shared"], "Other/App": ["app"] } });
    expect(repoStateGlobs(c, "acme/net")).toEqual(["network-*", "shared"]);
    expect(repoStateGlobs(c, "acme/web")).toEqual(["shared"]);
    expect(repoStateGlobs(c, "other/app")).toEqual(["app"]);
    expect(repoStateGlobs(c, "else/where")).toBeNull();
    expect(repoStateGlobs(DEFAULT_CENTRAL, "acme/net")).toBeNull();
    expect(() => parseCentral({ repo_states: ["acme/*"] })).toThrow(/repo_states must map/);
    expect(() => parseCentral({ repo_states: { "acme/*": [] } })).toThrow(/at least one state glob/);
    expect(() => parseCentral({ repo_states: { "acme/*": "app" } })).toThrow(/list of strings/);
  });

  it("refuses globs that are too long or have too many wildcards", () => {
    const many = "*a".repeat(17);
    expect(() => parseRepoConfig(`version: 1\nprojects:\n  - dir: x\n    state: s\n    when_modified: ["${many}"]\n`, DEFAULT_CENTRAL)).toThrow(/more than 16 wildcards/);
    expect(() => parseCentral({ states: ["a".repeat(257)] })).toThrow(/longer than 256/);
    expect(() => parseCentral({ repo_states: { [many]: ["x"] } })).toThrow(/wildcards/);
    expect(() => parseCentral({ repos: Array.from({ length: 101 }, (_, i) => `acme/r${i}`) })).toThrow(/at most 100 globs/);
  });
});

describe("comment commands", () => {
  it("parses commands", () => {
    expect(parseCommand("tofugraph plan")).toEqual({ command: { name: "plan", projects: [] } });
    expect(parseCommand("\n  Tofugraph apply -p a --project b --project=c\nthanks")).toEqual({ command: { name: "apply", projects: ["a", "b", "c"] } });
    expect(parseCommand("tofugraph")).toEqual({ command: { name: "help", projects: [] } });
    expect(parseCommand("looks good, tofugraph apply")).toBeNull();
    expect(parseCommand("tofugraph destroy")).toEqual({ error: "unknown command `destroy`" });
    expect(parseCommand("tofugraph apply -p")).toEqual({ error: "`-p` needs a project name" });
    expect(parseCommand("tofugraph plan @someone`x`")).toEqual({ error: "unexpected argument `@someonex`" });
    expect(parseCommand("tofugraph unlock -p a")).toEqual({ error: "unlock takes no projects" });
  });
});

const PR = { repo: "acme/infra", number: 7 };

describe("rendering", () => {
  const view = (plan: Partial<ProjectView["plan"]> | null, apply: Partial<ProjectView["apply"]> | null = null): ProjectView => ({
    name: "app",
    dir: "infra/app",
    state: "app",
    workspace: "default",
    plan: plan && { id: "r1", command: "plan", status: "succeeded", sha: "abc", summary: null, output: null, error: null, log_url: null, tx_id: "t1", ...plan },
    apply: apply && { id: "r2", command: "apply", status: "succeeded", sha: "abc", summary: null, output: null, error: null, log_url: null, tx_id: "t1", ...apply },
  });

  it("summarises plans and statuses", () => {
    const projects = [view({ summary: { add: 1, change: 2, destroy: 0, instances: 3 }, output: "Plan: 1 to add" })];
    const input = { pull: PR, sha: "abcdef0123", apply: "before_merge" as const, projects, note: null, configError: null };
    const body = renderComment(input);
    expect(body).toContain("| app | app/default | +1 ~2 -0 | waiting for `tofugraph apply` |");
    expect(body).toContain("Plan: 1 to add");
    expect(statuses(input)).toEqual({
      "tofugraph/plan": { state: "success", description: "1 planned, 1 with changes" },
      "tofugraph/apply": { state: "pending", description: "1 waiting for tofugraph apply" },
    });
    const applied = { ...input, projects: [view({ summary: { add: 1, change: 0, destroy: 0, instances: 1 } }, {})] };
    expect(statuses(applied)["tofugraph/apply"]).toEqual({ state: "success", description: "1 applied" });
    const failed = { ...input, projects: [view({ status: "failed", error: "boom" })] };
    expect(statuses(failed)["tofugraph/plan"].state).toBe("failure");
    expect(renderComment(failed)).toContain("Error: boom");
    const running = view({ status: "running" });
    expect(statuses({ ...input, projects: [running] })["tofugraph/plan"]).toEqual({ state: "pending", description: "planning 1 project" });
    expect(statuses({ ...input, projects: [running, { ...running, name: "db" }] })["tofugraph/plan"]).toEqual({ state: "pending", description: "planning 2 projects" });
  });

  it("links only to https addresses, and never lets one end its link", () => {
    expect(safeLink("https://github.com/acme/infra/actions/runs/1")).toBe("https://github.com/acme/infra/actions/runs/1");
    for (const bad of ["javascript:alert(1)", "http://example.com/x", "https://user:pw@example.com/", "not a url", "", null, undefined]) expect(safeLink(bad)).toBeNull();
    const evil = safeLink("https://example.com/a) @acme/admins [b](https://x.example/c `d`")!;
    expect(evil).not.toMatch(/[()\[\]\s`<>]/);
    const projects = [view({ summary: { add: 1, change: 0, destroy: 0, instances: 1 }, log_url: "https://example.com/x) **@acme/admins** [y](javascript:alert(1)" })];
    const body = renderComment({ pull: PR, sha: "abcdef0", apply: "before_merge", projects, note: null, configError: null });
    expect(body).toContain("| [+1 ~0 -0](https://example.com/x%29%20**@acme/admins**%20%5By%5D%28javascript:alert%281%29) |");
    const plain = renderComment({ pull: PR, sha: "abcdef0", apply: "before_merge", projects: [view({ summary: { add: 1, change: 0, destroy: 0, instances: 1 }, log_url: "javascript:alert(1)" })], note: null, configError: null });
    expect(plain).toContain("| +1 ~0 -0 |");
    expect(plain).not.toContain("javascript");
  });

  it("says a merge into another branch than the default one applies nothing", () => {
    const projects = [view({ summary: { add: 1, change: 0, destroy: 0, instances: 1 } })];
    const input = { pull: PR, sha: "abcdef0", apply: "on_merge" as const, projects, note: null, configError: null, offBase: { base: "release`x", default: "main" } };
    const body = renderComment(input);
    expect(body).toContain("| not applied on merge |");
    expect(body).toContain("This pull request merges into `release'x`. Only a merge into the default branch, `main`, applies; merging it here applies nothing.");
    expect(statuses(input)["tofugraph/apply"]).toEqual({ state: "success", description: "merges into release`x; only merges into main apply" });
    expect(statuses({ ...input, offBase: null })["tofugraph/apply"]).toEqual({ state: "success", description: "1 apply on merge" });
  });

  it("keeps comments under GitHub's limit", () => {
    const big = "x".repeat(200) + "\n";
    const projects = Array.from({ length: 5 }, (_, i) => ({ ...view({ output: big.repeat(2000) }), name: `p${i}` }));
    const body = renderComment({ pull: PR, sha: "abc", apply: "before_merge", projects, note: null, configError: null });
    expect(body.length).toBeLessThan(65_536);
    expect(tail("one\ntwo\nthree", 8)).toBe("... (8 characters cut)\nthree");
  });

  it("stays under GitHub's limit with many outputs, leaving out the ones that do not fit", () => {
    const projects = Array.from({ length: 200 }, (_, i) => ({ ...view({ output: "y".repeat(5_000) }), name: `project-${i}` }));
    const body = renderComment({ pull: PR, sha: "abc", apply: "before_merge", projects, note: null, configError: null });
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(body).toMatch(/\d+ more outputs were left out to fit GitHub's comment limit/);
    expect(body).toContain("| project-199 |");
    // Every output that is shown is complete markdown.
    expect(body.split("<details>").length).toBe(body.split("</details>").length);
    const huge = Array.from({ length: 2_000 }, (_, i) => ({ ...view(null), name: `p${"x".repeat(40)}${i}` }));
    expect(renderComment({ pull: PR, sha: "abc", apply: "before_merge", projects: huge, note: null, configError: null }).length).toBeLessThanOrEqual(65_536);
  });

  it("stays under the limit on every branch, keeping the closing notes whole", () => {
    const base = { pull: PR, sha: "abc", apply: "before_merge" as const, projects: [] as ProjectView[], note: null, configError: null };
    const configError = renderComment({ ...base, configError: "unknown key @org/team [x](https://example.com) " + "k".repeat(100_000) });
    expect(configError.length).toBeLessThanOrEqual(65_536);
    expect(configError).toContain("The configuration could not be read: ` unknown key @org/team [x](https://example.com) kkk");
    const held = Array.from({ length: 500 }, (_, i) => ({ tx_id: `tx${i}`, project: `p${i}`, tenant: "acme", state: "s".repeat(60), workspace: "default", why: "w".repeat(1_000) }));
    const many = renderComment({ ...base, held, note: "n".repeat(70_000) });
    expect(many.length).toBeLessThanOrEqual(65_536);
    expect(many).toContain("- and 490 more transactions;");
    expect(many).toContain("(note cut to fit)");
    expect(many).toContain("No project changed at abc.");
    // A table too long to fit is cut, but the notes after it are kept.
    const huge = Array.from({ length: 2_000 }, (_, i) => ({ ...view({ output: "y".repeat(5_000), summary: { add: 1, change: 0, destroy: 0, instances: 1 } }), name: `p${"x".repeat(100)}${i}` }));
    const cut = renderComment({ ...base, projects: huge });
    expect(cut.length).toBeLessThanOrEqual(65_536);
    expect(cut).toContain("(cut to fit GitHub's comment limit)");
    expect(cut).toMatch(/2000 more outputs were left out to fit GitHub's comment limit; see the runs' logs\.\n\nComment `tofugraph apply` to apply these plans, or `tofugraph help` for more\.$/);
  });

  it("budgets outputs after escaping their code fences", () => {
    // Escaping makes every run of three backticks one character longer; outputs made of them must still fit whole.
    const projects = Array.from({ length: 3 }, (_, i) => ({ ...view({ output: "```".repeat(40_000) }), name: `p${i}` }));
    const body = renderComment({ pull: PR, sha: "abc", apply: "before_merge", projects, note: null, configError: null });
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(body).not.toContain("(cut to fit GitHub's comment limit)");
    expect(body.split("<details>").length).toBe(4);
    expect(body.split("</details>").length).toBe(4);
    // No run of three backticks is left inside an output.
    for (const block of body.split("<details>").slice(1)) expect(block.slice(block.indexOf("```\n") + 4, block.lastIndexOf("\n```"))).not.toContain("```");
    // Longer runs too, which an escape that handled only runs of three left longer when escaped a second time.
    for (const run of ["````", "`````", "``````` x"]) {
      const long = Array.from({ length: 3 }, (_, i) => ({ ...view({ output: run.repeat(30_000) }), name: `p${i}` }));
      const b = renderComment({ pull: PR, sha: "abc", apply: "before_merge", projects: long, note: null, configError: null });
      expect(b.length).toBeLessThanOrEqual(65_536);
      expect(b).not.toContain("(cut to fit GitHub's comment limit)");
      expect(b.split("<details>").length).toBe(b.split("</details>").length);
      for (const block of b.split("<details>").slice(1)) expect(block.slice(block.indexOf("```\n") + 4, block.lastIndexOf("\n```"))).not.toContain("```");
    }
  });

  it("escapes code fences so that escaping again changes nothing", () => {
    for (let n = 0; n < 12; n++) {
      const text = `a${"`".repeat(n)}b${"`".repeat(n + 1)}`;
      const once = escapeFence(text);
      expect(once).not.toContain("```");
      expect(escapeFence(once)).toBe(once);
      expect(once.replace(/\u200b/g, "")).toBe(text);
    }
  });
});

describe("plans that change what other pull requests change", () => {
  const view = (name: string, plan: Partial<NonNullable<ProjectView["plan"]>>, more: Partial<ProjectView> = {}): ProjectView => ({
    name,
    dir: name,
    state: name,
    workspace: "default",
    plan: { id: "r1", command: "plan", status: "succeeded", sha: "abc", summary: { add: 1, change: 0, destroy: 0, instances: 1 }, output: null, error: null, log_url: null, tx_id: "t1", ...plan },
    apply: null,
    ...more,
  });
  const failed = { status: "failed" as const, summary: null, error: "it conflicts" };
  const wait = (n: number | null, more: Partial<PlanWait> = {}): PlanWait => ({ tx_id: `T${n}`, label: "x", address: "a.b", count: 1, pull: n === null ? null : { repo: PR.repo, number: n, project: "app" }, ...more });
  const input = (...projects: ProjectView[]): CommentInput => ({ pull: PR, sha: "abcdef0", apply: "before_merge", projects, note: null, configError: null });
  const row = (c: CommentInput, name = "app") => renderComment(c).split("\n").find((l) => l.startsWith(`| ${name} |`));

  it("name what a waiting plan waits for", () => {
    const one = input(view("app", failed, { waits: [wait(1, { count: 3 })] }));
    expect(row(one)).toBe("| app | app/default | waiting for #1 |  |");
    expect(renderComment(one)).toContain("\napp changes ` a.b ` and 2 more, which #1 reserved first. It is planned again by itself once that is applied or discarded.\n");
    expect(renderComment(one)).toContain("<summary>app: plan waiting</summary>");
    expect(statuses(one)).toEqual({
      "tofugraph/plan": { state: "pending", description: "waiting for #1; plans again by itself" },
      "tofugraph/apply": { state: "pending", description: "waiting for plans" },
    });
    const many = input(view("app", failed, { waits: [wait(1), wait(1, { tx_id: "T1b" }), wait(2, { pull: { repo: "acme/other", number: 2, project: "x" } }), wait(PR.number, { pull: { ...PR, project: "net" } }), wait(null, { tx_id: "T`9", label: "[x](http://y)" }), wait(5), wait(6)] }));
    expect(row(many)).toBe("| app | app/default | waiting for #1 and 5 more |  |");
    expect(renderComment(many)).toContain(
      "app changes ` a.b `, which #1 reserved first; ` a.b `, which #1 reserved first; ` a.b `, which acme/other#2 reserved first; ` a.b `, which net in this pull request reserved first; ` a.b `, which transaction ` T'9 ` (` [x](http://y) `) reserved first; what 2 more transactions reserved first. It is planned again by itself once those are applied or discarded.",
    );
  });

  it("show a plan that is made again now as queued, and one that does not wait as failed", () => {
    const now = input(view("app", failed, { waits: [] }));
    expect(row(now)).toBe("| app | app/default | queued |  |");
    expect(statuses(now)["tofugraph/plan"]).toEqual({ state: "pending", description: "planning 1 project" });
    const never = input(view("app", failed, { waits: null }));
    expect(row(never)).toBe("| app | app/default | **failed** |  |");
    expect(renderComment(never)).toContain("<summary>app: plan failed</summary>");
  });

  it("fail the status for a plan that failed beside one that waits", () => {
    expect(statuses(input(view("app", failed, { waits: [wait(1)] }), view("net", failed)))["tofugraph/plan"]).toEqual({ state: "failure", description: "1 of 2 plans failed" });
    expect(statuses(input(view("app", failed, { waits: [wait(1)] }), view("net", {})))["tofugraph/plan"].description).toBe("waiting for #1; plans again by itself");
  });

  it("warn about what other pull requests applied until the plan is applied", () => {
    const over = [{ repo: PR.repo, number: 3, address: "a.b", count: 2 }, { repo: PR.repo, number: 4, address: "c.d", count: 1, unknown: true }, { repo: "acme/other", number: 5, address: "e.f", count: 1 }];
    const body = renderComment(input(view("app", {}, { over })));
    expect(body).toContain("**Check first:** app changes ` a.b ` and 1 more, which #3 applied. This branch does not have #3's commits, so applying this plan may undo those changes.");
    expect(body).toContain("**Check first:** app changes ` c.d `, which #4 applied. Whether this branch has #4's commits could not be checked: if not, applying this plan may undo that change.");
    expect(body).toContain("which acme/other#5 applied. This branch does not have acme/other#5's commits");
    const apply = (status: RunView["status"]) => ({ over, apply: { ...view("app", {}).plan!, command: "apply" as const, status } });
    expect(renderComment(input(view("app", {}, apply("running"))))).not.toContain("Check first");
    expect(renderComment(input(view("app", {}, apply("succeeded"))))).not.toContain("Check first");
    expect(renderComment(input(view("app", {}, apply("failed"))))).toContain("Check first");
    const seven = Array.from({ length: 7 }, (_, i) => ({ repo: PR.repo, number: 10 + i, address: "a.b", count: 1 }));
    expect(renderComment(input(view("app", {}, { over: seven })))).toContain("app also changes what 2 more pull requests applied, whose commits this branch does not have.");
    // Those that could not be checked share a line.
    const unknown = renderComment(input(view("app", {}, { over: seven.map((o) => ({ ...o, unknown: true })) })));
    expect(unknown).toContain("**Check first:** app changes ` a.b ` and 6 more, which #10, #11, #12, #13, #14 and 2 more applied. Whether this branch has their commits could not be checked: if not, applying this plan may undo those changes.");
    expect(unknown.split("Check first").length).toBe(2);
    // Kept whole when the outputs fill the comment.
    expect(renderComment(input(view("app", { output: "x\n".repeat(60_000) }, { over })))).toContain("**Check first:** app changes ` a.b `");
  });
});

describe("passkey confirmations", () => {
  const project = (name: string): ProjectView => ({
    name,
    dir: name,
    state: name,
    workspace: "default",
    plan: { id: "r1", command: "plan", status: "succeeded", sha: "abc", summary: { add: 1, change: 0, destroy: 0, instances: 1 }, output: null, error: null, log_url: null, tx_id: "t1" },
    apply: null,
  });
  const url = "https://tofugraph.example/ui/confirm/acme/x";
  const WAITING = ["a", "b"].map((project) => ({ project, needs: [] }));
  const input = (apply: "before_merge" | "on_merge", confirm: Confirmations): CommentInput => ({ pull: PR, sha: "abcdef0", apply, projects: [project("a"), project("b")], note: null, configError: null, confirm });

  it("says which plans wait, and links to the page", () => {
    const some = input("before_merge", { url, waiting: [{ project: "a", needs: [] }], confirmed: [{ project: "b", by: [{ passkey: "laptop", github: null, at: Date.UTC(2026, 0, 2, 3, 4) }] }], passkeys: true });
    const body = renderComment(some);
    expect(body).toContain(`**[Review and confirm with a passkey](${url})**, then comment \`tofugraph apply\`. Not confirmed: a.`);
    expect(body).toContain("b: confirmed with passkey ` laptop ` on 2026-01-02 03:04 UTC.");
    expect(body).toMatch(/\| a \|.*waiting for a passkey confirmation \|/);
    expect(body).toMatch(/\| b \|.*waiting for `tofugraph apply` \|/);
    expect(statuses(some)["tofugraph/apply"]).toEqual({ state: "pending", description: "1 waiting for a passkey confirmation" });
  });

  it("names the GitHub account that a passkey belongs to", () => {
    const at = Date.UTC(2026, 0, 2, 3, 4);
    const body = renderComment(input("before_merge", { url: null, waiting: [], confirmed: [{ project: "a", by: [{ passkey: "laptop", github: "alice", at }] }, { project: "b", by: [{ passkey: "laptop", github: "alice", at }, { passkey: "phone", github: "bob", at }] }], passkeys: true }));
    expect(body).toContain("a: confirmed by @alice with passkey ` laptop ` on 2026-01-02 03:04 UTC.");
    expect(body).toContain("b: confirmed by @alice with passkey ` laptop ` on 2026-01-02 03:04 UTC, and by @bob with passkey ` phone ` on 2026-01-02 03:04 UTC.");
  });

  it("says what the rules still ask for", () => {
    const body = renderComment(input("before_merge", { url, waiting: [{ project: "a", needs: ["1 of 2 confirmed, by @alice. One more person must confirm."] }], confirmed: [], passkeys: true }));
    expect(body).toContain("Not confirmed: a.\n\na: 1 of 2 confirmed, by @alice. One more person must confirm.");
  });

  it("does not ask for an apply comment before they are confirmed", () => {
    expect(renderComment(input("before_merge", { url, waiting: WAITING, confirmed: [], passkeys: true }))).not.toContain("to apply these plans");
  });

  it("holds the merge back with apply on merge", () => {
    const waiting = input("on_merge", { url, waiting: WAITING, confirmed: [], passkeys: true });
    expect(renderComment(waiting)).toContain(`(${url})** before merging. Not confirmed: a, b.`);
    expect(statuses(waiting)["tofugraph/apply"].state).toBe("pending");
    expect(statuses(input("on_merge", { url: null, waiting: [], confirmed: [], passkeys: true }))["tofugraph/apply"].state).toBe("success");
  });

  it("says when there is no passkey to confirm with", () => {
    const body = renderComment(input("before_merge", { url: null, waiting: WAITING, confirmed: [], passkeys: false }));
    expect(body).toContain("no passkey is registered for this tenant");
    expect(body).not.toContain("/ui/confirm");
  });
});

describe("checks requirement", () => {
  const ok = { name: "ci", status: "completed", conclusion: "success" };
  const bot = "tofugraph-test[bot]";
  const bots = [bot];
  const by = (login: string) => ({ creator: { login } });
  it("needs at least one other check, and every one passed", () => {
    expect(checksProblem([], [], bots)).toMatch(/No checks have reported/);
    expect(checksProblem([{ context: "tofugraph/plan", state: "success", ...by(bot) }, { context: "tofugraph/apply", state: "pending", ...by(bot) }], [], bots)).toMatch(/No checks/);
    // Only Tofugraph's own two statuses are left out: names that merely look like them count.
    expect(checksProblem([{ context: "tofugraph/plan", state: "success", ...by(bot) }, { context: "tofugraph/planner", state: "failure", ...by(bot) }], [ok], bots)).toBe(
      "These checks have not passed: tofugraph/planner.",
    );
    expect(checksProblem([{ context: "tofugraph/apply", state: "pending", ...by(bot) }], [ok, { name: "tofugraph-lint", status: "completed", conclusion: "failure" }], bots)).toBe(
      "These checks have not passed: tofugraph-lint.",
    );
    expect(checksProblem([], [ok], bots)).toBeNull();
    expect(checksProblem([{ context: "lint", state: "success" }], [], bots)).toBeNull();
    expect(checksProblem([{ context: "lint", state: "pending" }], [ok, { name: "test", status: "in_progress", conclusion: null }], bots)).toBe("These checks have not passed: lint, test.");
    expect(checksProblem([], [{ name: "e2e", status: "completed", conclusion: "failure" }], bots)).toBe("These checks have not passed: e2e.");
  });

  it("counts a status named like Tofugraph's that someone else set", () => {
    expect(checksProblem([{ context: "tofugraph/plan", state: "pending", ...by("mallory") }], [ok], bots)).toBe("These checks have not passed: tofugraph/plan.");
  });

  it("goes by the newest status of each context", () => {
    expect(checksProblem([{ context: "lint", state: "success" }, { context: "lint", state: "failure" }], [], bots)).toBeNull();
    expect(checksProblem([{ context: "lint", state: "failure" }, { context: "lint", state: "success" }], [], bots)).toBe("These checks have not passed: lint.");
  });

  it("does not pass when there may be more checks than it reads", () => {
    expect(checksProblem([], Array.from({ length: 1000 }, () => ok), bots)).toMatch(/at least 1000 statuses or check runs, as many as Tofugraph reads/);
    expect(checksProblem(Array.from({ length: 1000 }, () => ({ context: "lint", state: "success" })), [ok], bots)).toMatch(/at least 1000 statuses or check runs, as many as Tofugraph reads/);
  });
});
