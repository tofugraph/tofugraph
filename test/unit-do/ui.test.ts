import { describe, expect, it } from "vitest";
import { countsText, outputHtml, settingChanges } from "../../src/ui";

describe("what a plan changes, in words", () => {
  it("names what is destroyed first, and leaves out what is not there", () => {
    expect(countsText([{ add: 2, change: 1, destroy: 1, instances: 3 }])).toEqual(["Destroys 1", "creates 2", "changes 1"]);
    expect(countsText([{ add: 0, change: 3, destroy: 0, instances: 3 }])).toEqual(["Changes 3"]);
    expect(countsText([{ add: 0, change: 0, destroy: 0, import: 2, outputs: 1, instances: 2 }])).toEqual(["Imports 2", "changes 1 output"]);
    expect(countsText([{ add: 0, change: 0, destroy: 0, instances: 1 }])).toEqual(["Changes no resources"]);
  });

  it("counts only whole numbers above zero", () => {
    expect(countsText([{ add: -1, change: 0.5, destroy: "1" as unknown as number, instances: 1 }, { add: 2, change: 0, destroy: 0, instances: 2 }])).toEqual(["Creates 2"]);
  });

  it("adds up several plans", () => {
    expect(countsText([{ add: 1, change: 0, destroy: 0, instances: 1 }, { add: 1, change: 0, destroy: 4, outputs: 2, instances: 5 }])).toEqual(["Destroys 4", "creates 2", "changes 2 outputs"]);
  });
});

describe("the settings that change", () => {
  it("are only those, with what they are now", () => {
    const now = { require: ["confirmed", "mergeable"], repos: ["acme/infra"], repo_states: { a: ["x"], b: ["y"] } };
    const next = { require: ["mergeable"], repos: ["acme/infra", "acme/other"], repo_states: { b: ["y"], a: ["x"] }, workflow: "tofugraph.yml" };
    expect(settingChanges(JSON.stringify(now), next)).toEqual([
      { name: "require", now: '[ "confirmed", "mergeable" ]', next: '[ "mergeable" ]' },
      { name: "repos", now: '[ "acme/infra" ]', next: '[ "acme/infra", "acme/other" ]' },
      { name: "workflow", now: null, next: '"tofugraph.yml"' },
    ]);
  });

  it("include one that goes away", () => {
    expect(settingChanges('{"old":1,"apply":"on_merge"}', { apply: "on_merge" })).toEqual([{ name: "old", now: "1", next: null }]);
  });

  it("show characters that would hide or reorder text as their codes", () => {
    expect(settingChanges("{}", { workflow: "a\u202eb\u200bc" })).toEqual([{ name: "workflow", now: null, next: '"a\\u202eb\\u200bc"' }]);
  });

  it("are not known when the stored ones cannot be read", () => {
    expect(settingChanges("{broken", {})).toBeNull();
    expect(settingChanges("[]", {})).toBeNull();
  });
});

describe("a plan's output on the confirmation page", () => {
  const output = `- Installing hashicorp/random...

OpenTofu will perform the following actions:

  # terraform_data.a will be updated in-place
  ~ resource "terraform_data" "a" {
      ~ input = <<-EOT
            - one
          + - <two>
        EOT
    }
+/- resource "terraform_data" "b" {
    }

Plan: 1 to add, 1 to change, 1 to destroy.
`;

  it("keeps its text and has the lines that change something in color", () => {
    const html = outputHtml(output);
    expect(html).toContain('\n<span class="change">  ~ resource &#34;terraform_data&#34; &#34;a&#34; {</span>\n');
    expect(html).toContain('\n            - one\n<span class="add">          + - &#60;two&#62;</span>\n');
    expect(html).toContain('\n<span class="destroy">+/- resource ');
    expect(html.match(/<span/g)).toHaveLength(4);
    const text = html.replace(/<\/?span[^>]*>/g, "").replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
    expect(text).toBe(output);
  });

  it("is read as cut when its start is missing", () => {
    expect(outputHtml('... (12 characters cut)\n      - id = "x"')).toBe('... (12 characters cut)\n<span class="destroy">      - id = &#34;x&#34;</span>');
    expect(outputHtml('      - id = "x"')).not.toContain("<span");
  });
});
