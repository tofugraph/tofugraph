import { describe, expect, it } from "vitest";
import { withoutColor } from "../../src/cli/runner";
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
    const text = `These actions:\n  ~ a = <<-EOT\n        - x\n  - resource "b" "c" {\n`;
    expect(marks(text)).toEqual(["change ~ a = <<-EOT", 'destroy - resource "b" "c" {']);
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
});
