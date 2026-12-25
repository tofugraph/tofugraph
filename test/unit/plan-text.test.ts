import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "../../src/cli/client";
import { Runner, withoutColor } from "../../src/cli/run";
import { asDiff, planLines } from "../../src/lib/orch/plan-text";
import { renderComment, tail, type ProjectView } from "../../src/lib/orch/render";

// As OpenTofu 1.11 prints it, with fewer resources.
const PLAN = `Initializing provider plugins...
- Finding latest version of hashicorp/random...
- Installing hashicorp/random v3.7.2...

OpenTofu used the selected providers to generate the following execution
plan. Resource actions are indicated with the following symbols:
  + create
  ~ update in-place (current -> planned)
  - destroy
-/+ destroy and then create replacement
+/- create replacement and then destroy
 <= read (data resources)

OpenTofu will perform the following actions:

  # terraform_data.first will be replaced
+/- resource "terraform_data" "first" {
      ~ id               = "059d7574" -> (known after apply)
    }

  # terraform_data.gone will be destroyed
  - resource "terraform_data" "gone" {
      - input  = <<-EOT
            a:
              - one
            - top
        EOT -> null
    }

  # terraform_data.list will be updated in-place
  ~ resource "terraform_data" "list" {
        id     = "759b2486"
      ~ input  = {
          ~ n = [
              ~ <<-EOT
                    a:
                      - one
                  -   - two
                  +   - three
                    - top
                    
                  + 
                    + end
                EOT,
              - "b",
              + "c",
            ]
        }
    }

  # terraform_data.new will be created
  + resource "terraform_data" "new" {
      + eot = <<-EOT
            EOT
              - EOT
            x
        EOT
      + t   = "x"
    }

  # terraform_data.rep must be replaced
-/+ resource "terraform_data" "rep" {
      ~ triggers_replace = "1" -> "2" # forces replacement
        # (1 unchanged attribute hidden)
    }

Plan: 3 to add, 1 to change, 3 to destroy.

Changes to Outputs:
  + o = "- x"

Warning: Something is deprecated

Use one of these instead:
  - use the new one
- or none
`;

const marks = (output: string, cut = false) =>
  planLines(output, cut)
    .filter((l) => l.mark)
    .map((l) => `${l.mark} ${l.text.trim()}`);

const IN_PLAN = [
  "destroy +/- resource \"terraform_data\" \"first\" {",
  "change ~ id               = \"059d7574\" -> (known after apply)",
  "destroy - resource \"terraform_data\" \"gone\" {",
  "destroy - input  = <<-EOT",
  "change ~ resource \"terraform_data\" \"list\" {",
  "change ~ input  = {",
  "change ~ n = [",
  "change ~ <<-EOT",
  "destroy -   - two",
  "add +   - three",
  "add +",
  "destroy - \"b\",",
  "add + \"c\",",
  "add + resource \"terraform_data\" \"new\" {",
  "add + eot = <<-EOT",
  "add + t   = \"x\"",
  "destroy -/+ resource \"terraform_data\" \"rep\" {",
  "change ~ triggers_replace = \"1\" -> \"2\" # forces replacement",
  "add + o = \"- x\"",
];

describe("a plan's lines", () => {
  it("are marked where the plan puts its signs, and nowhere else", () => {
    expect(marks(PLAN)).toEqual([
      "add + create",
      "change ~ update in-place (current -> planned)",
      "destroy - destroy",
      "destroy -/+ destroy and then create replacement",
      "destroy +/- create replacement and then destroy",
      ...IN_PLAN,
    ]);
  });

  it("are the same when the start of the output was cut", () => {
    const from = (at: string) => {
      const text = tail(PLAN, PLAN.length - PLAN.indexOf(at));
      expect(text).toMatch(/^\.\.\. \(\d+ characters cut\)\n/);
      return marks(text, true);
    };
    expect(from("\n      ~ id ")).toEqual(IN_PLAN.slice(1));
    // Inside a value: its lines are told from the plan's by the EOT that ends it.
    expect(from("\n              - one\n            - top")).toEqual(IN_PLAN.slice(4));
    expect(from("\n                      - one\n                  -   - two")).toEqual(IN_PLAN.slice(8));
  });

  it("read a value that never ends only up to the next line left of it", () => {
    const text = `Changes to Outputs:\n  ~ a = <<-EOT\n        - x\n  - b = {\n      - c = {\n          - d = "e"\n`;
    expect(marks(text)).toEqual(["change ~ a = <<-EOT", "destroy - b = {", "destroy - c = {", 'destroy - d = "e"']);
  });

  it("go on after a resource that OpenTofu forgets, whose last line is at the left edge", () => {
    // From OpenTofu 1.11.0; it prints no signs in such a resource, and values as everywhere else.
    const text = `OpenTofu will perform the following actions:

  # terraform_data.cache will be removed from the OpenTofu state but will not be destroyed
  . resource "terraform_data" "cache" {
    id     = "d692fe82"
    input  = <<-EOT
        Plan: 1 to add
          - z
        }

        OpenTofu:
    EOT
    output = {
        n = [
            <<-EOT
                p:
                  - y
            EOT,
        ]
    }
}

  # terraform_data.prod_db will be destroyed
  # (because terraform_data.prod_db is not in configuration)
  - resource "terraform_data" "prod_db" {
      - id     = "91d01f10" -> null
    }

Plan: 0 to add, 0 to change, 1 to destroy, 1 to forget.
`;
    const destroyed = ['destroy - resource "terraform_data" "prod_db" {', 'destroy - id     = "91d01f10" -> null'];
    expect(marks(text)).toEqual(destroyed);
    expect(marks(tail(text, text.length - text.indexOf("\n          - z")), true)).toEqual(destroyed);
  });

  it("tell a value that forces a replacement from the plan", () => {
    const text = `Terraform will perform the following actions:

  # local_file.userdata must be replaced
-/+ resource "local_file" "userdata" {
      ~ content  = <<-EOT # forces replacement
            packages:
              - nginx
          -   - curl
          +   - jq
        EOT
      ~ triggers = { # forces replacement
          ~ "diff" = <<-EOT
                runcmd:
                  - nested
              + - added
            EOT
        }
    }
`;
    expect(marks(text)).toEqual([
      'destroy -/+ resource "local_file" "userdata" {',
      "change ~ content  = <<-EOT # forces replacement",
      "destroy -   - curl",
      "add +   - jq",
      "change ~ triggers = { # forces replacement",
      'change ~ "diff" = <<-EOT',
      "add + - added",
    ]);
    expect(asDiff(text)).toContain("\n              - nginx\n-             - curl\n+             - jq\n");
  });

  it("include what changed outside of the plan, and those of a plan that failed or is partial", () => {
    const text = `OpenTofu detected the following changes made outside of OpenTofu since the
last "tofu apply" which may have affected this plan:

  # local_file.f has been deleted
  - resource "local_file" "f" {
        id = "b3e4e15e"
    }


Unless you have made equivalent changes to your configuration, or ignored the
relevant attributes using ignore_changes, the following plan may include
actions to undo or respond to these changes.

  - not a change
`;
    expect(marks(text)).toEqual(['destroy - resource "local_file" "f" {']);
    for (const head of ["OpenTofu planned the following actions, but then encountered a problem:", "Note: This is a partial plan, parts can only be known in the next plan / apply cycle."]) {
      expect(marks(`${head}\n\n  + resource "a" "b" {\n`)).toEqual(['add + resource "a" "b" {']);
    }
  });

  it("are not taken from other text, nor hidden by it", () => {
    // A module's folder may be named like the start of a value, and a check's message like the start of a plan.
    const text = `Initializing modules...\n- child in m<<EOT\n- x = <<EOT\n\n${PLAN}\nError: Resource precondition failed\n\nMy actions:\n  - resource "a" "b"\nThis plan:\n  + added\nThese symbols:\n  ~ x\n`;
    expect(marks(text)).toEqual(marks(PLAN));
    // Signs count only in a plan's own columns.
    expect(marks(`Changes to Outputs:\n    - a\n   + b\n     ~ c\n -/+ d\n  + e\n\t - f\n`)).toEqual(["add + e"]);
  });

  it("of an apply's outputs are values, not changes", () => {
    const text = `Apply complete! Resources: 1 added, 0 changed, 0 destroyed.\n\nOutputs:\n\no = <<EOT\nsteps:\n  - one\n- two\nEOT\nl = [\n  "- a",\n]\n`;
    expect(marks(text)).toEqual([]);
    expect(asDiff(text)).toBe(text.replace("\n- two", "\n - two"));
  });
});

describe("a plan as a diff", () => {
  it("has its signs first, with every other line as it was", () => {
    const diff = asDiff(PLAN).split("\n");
    const lines = PLAN.split("\n");
    expect(diff).toHaveLength(lines.length);
    expect(diff).toContain('- +/- resource "terraform_data" "first" {');
    expect(diff).toContain('-/+ resource "terraform_data" "rep" {');
    expect(diff).toContain('!   resource "terraform_data" "list" {');
    expect(diff).toContain('-       input  = <<-EOT');
    expect(diff).toContain("-                     - two");
    expect(diff).toContain("+                     - three");
    // Init's and a warning's own lists would be red without the space.
    expect(diff).toContain(" - Finding latest version of hashicorp/random...");
    expect(diff).toContain(" - or none");
    planLines(PLAN).forEach(({ mark }, i) => {
      if (!mark) expect([lines[i], ` ${lines[i]}`]).toContain(diff[i]);
      expect(diff[i]![0] ?? "").toMatch(mark ? { add: /\+/, change: /!/, destroy: /-/ }[mark] : /^[^-+!<>]?$/);
    });
  });

  it("keeps other lines from being colored", () => {
    expect(asDiff("+ a\n- b\n! c\n< d\n> e\n--- f\ng\n  - h")).toBe(" + a\n - b\n ! c\n < d\n > e\n --- f\ng\n  - h");
  });

  it("is what the comment shows, errors included", () => {
    const run = { id: "r1", sha: "abc", summary: null, log_url: null, tx_id: null };
    const p: ProjectView = {
      name: "app",
      dir: "",
      state: "app",
      workspace: "default",
      plan: { ...run, command: "plan", status: "failed", error: "two things:\n  - this\n- that", output: `${PLAN}\n\`\`\`\n` },
      apply: null,
    };
    const body = renderComment({ pull: { repo: "acme/infra", number: 7 }, sha: "abc", apply: "before_merge", projects: [p], note: null, configError: null });
    expect(body).toContain("\n```diff\nError: two things:\n  - this\n - that\n\nInitializing");
    expect(body).toContain('\n!   resource "terraform_data" "list" {\n');
    expect(body.match(/```/g)).toHaveLength(2);
    // A cut output is read as one.
    const long = { ...p, plan: { ...p.plan!, error: null, output: tail(PLAN, PLAN.length - PLAN.indexOf("\n      ~ id ")) } };
    const cut = renderComment({ pull: { repo: "acme/infra", number: 7 }, sha: "abc", apply: "before_merge", projects: [long], note: null, configError: null });
    expect(cut).toMatch(/characters cut\)\n!       id  /);
  });
});

describe("a job's output", () => {
  it("is reported without its colors, wherever its pieces end", () => {
    const text = "\x1b[0m\x1b[1mPlan:\x1b[0m 1 to add\n  \x1b[32m+\x1b[0m\x1b[0m a [1m]\x1b[38;5;1mx\x1b[K\n";
    for (let size = 1; size <= text.length; size++) {
      const plain = withoutColor();
      let out = "";
      for (let i = 0; i < text.length; i += size) out += plain(text.slice(i, i + size));
      expect(out).toBe("Plan: 1 to add\n  + a [1m]x\n");
    }
  });

  it.skipIf(process.platform === "win32")("is told apart by stream, so that one cannot break the other's text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tofugraph-streams-"));
    try {
      const bin = join(dir, "tofu");
      writeFileSync(bin, `#!/bin/sh\nprintf 'a\\033['\nsleep 0.3\nprintf 'Error\\033[1m: x\\n' >&2\nsleep 0.3\nprintf '1mb\\n'\n`, { mode: 0o755 });
      const runner = new Runner({ client: new Client("http://127.0.0.1:1", "key"), state: { tenant: "acme", state: "s", workspace: "default" } }, bin);
      let out = "";
      await runner.run("tx", ["plan"], false, (t) => (out += t));
      expect(out).toBe("aError: x\nb\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
