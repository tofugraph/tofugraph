// The sticky pull request comment and commit statuses.

import type { ApplyMode } from "./config";

export const COMMENT_MARKER = "<!-- tofugraph -->";
/** GitHub's limit is 65,536 characters; leave room for the table and notes. */
const COMMENT_BUDGET = 60_000;
/** GitHub refuses comments longer than this. */
const COMMENT_MAX = 65_536;
/** An output that would get fewer characters than this is left out instead. */
const MIN_DETAIL = 500;

export type RunStatus = "waiting" | "dispatched" | "running" | "succeeded" | "failed" | "cancelled";

export interface PlanSummary {
  add: number;
  change: number;
  destroy: number;
  /** Instances the plan imports. */
  import?: number;
  /** Root outputs the plan changes. */
  outputs?: number;
  /** Instance addresses the plan reserved. */
  instances: number;
  /** Whether the plan changes anything. Runners that do not say are judged by instances. */
  changes?: boolean;
}

/** Whether a reported plan has anything to apply. */
export function planHasChanges(s: PlanSummary | null | undefined): boolean {
  if (!s) return false;
  return typeof s.changes === "boolean" ? s.changes : s.instances > 0;
}

export interface RunView {
  id: string;
  command: "plan" | "apply";
  status: RunStatus;
  sha: string;
  summary: PlanSummary | null;
  output: string | null;
  error: string | null;
  log_url: string | null;
  tx_id: string | null;
}

export interface ProjectView {
  name: string;
  dir: string;
  state: string;
  workspace: string;
  plan: RunView | null;
  apply: RunView | null;
}

/**
 * A transaction that an apply may have changed and that no one has
 * committed or discarded: the resources it changed may exist without being
 * in the state.
 */
export interface HeldTx {
  tx_id: string;
  project: string;
  tenant: string;
  state: string;
  workspace: string;
  why: string;
}

export interface CommentInput {
  sha: string;
  apply: ApplyMode;
  projects: ProjectView[];
  note: string | null;
  configError: string | null;
  held?: HeldTx[];
}

/** Cuts text to at most max characters, keeping the end and starting at a line boundary. */
export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  let t = text.slice(text.length - max);
  const nl = t.indexOf("\n");
  if (nl >= 0 && nl < t.length - 1) t = t.slice(nl + 1);
  // Never start in the middle of a surrogate pair.
  if (/^[\udc00-\udfff]/.test(t)) t = t.slice(1);
  return `... (${text.length - t.length} characters cut)\n${t}`;
}

function fence(text: string): string {
  return "```\n" + text.replace(/```/g, "`​``").replace(/\s+$/, "") + "\n```";
}

function summaryText(s: PlanSummary | null): string {
  if (!s) return "";
  if (!planHasChanges(s)) return "no changes";
  let t = `+${s.add} ~${s.change} -${s.destroy}`;
  if (s.import) t += `, ${s.import} to import`;
  if (s.outputs) t += `, ${s.outputs} ${s.outputs === 1 ? "output" : "outputs"} changed`;
  return t;
}

export function planCell(r: RunView | null): string {
  if (!r) return "not planned";
  switch (r.status) {
    case "waiting":
      return "waiting for the running apply";
    case "dispatched":
      return "queued";
    case "running":
      return "planning";
    case "succeeded":
      return summaryText(r.summary);
    case "failed":
      return "**failed**";
    case "cancelled":
      return "cancelled";
  }
}

export function hasChanges(p: ProjectView): boolean {
  return p.plan?.status === "succeeded" && planHasChanges(p.plan.summary);
}

export function applyCell(p: ProjectView, mode: ApplyMode): string {
  const r = p.apply;
  if (r) {
    switch (r.status) {
      case "waiting":
      case "dispatched":
        return "queued";
      case "running":
        return "applying";
      case "succeeded":
        return "applied";
      case "failed":
        return "**failed**";
      case "cancelled":
        return "cancelled";
    }
  }
  if (!hasChanges(p)) return "";
  return mode === "on_merge" ? "applies on merge" : "waiting for `tofugraph apply`";
}

function link(text: string, url: string | null): string {
  return url ? `[${text}](${url})` : text;
}

/**
 * Shows text that came from a run, such as an error, as inline code, so that
 * it cannot add links, mentions or formatting to the comment.
 */
function inlineCode(text: string, max: number): string {
  const t = text.replace(/`/g, "'").replace(/\s+/g, " ").trim().slice(0, max);
  return t ? `\` ${t} \`` : "(no reason given)";
}

function heldLines(held: HeldTx[]): string[] {
  if (!held.length) return [];
  const lines = [
    "**Needs attention:** an apply may have changed these transactions, so the resources they changed may exist without being in the state. Check the run, then commit the transaction, or discard it if the apply changed nothing:",
    "",
  ];
  for (const h of held) {
    const ref = `${h.tenant}/${h.state}/${h.workspace}`;
    lines.push(
      `- ${h.project} (${h.state}/${h.workspace}), transaction \`${h.tx_id}\`: ${inlineCode(h.why, 400)}. ` +
        `Commit: \`tofugraph tx commit ${h.tx_id} --state ${ref}\`. Discard: \`tofugraph tx abort ${h.tx_id} --state ${ref} --discard-state\`.`,
    );
  }
  lines.push("");
  return lines;
}

export function renderComment(c: CommentInput): string {
  const lines = [COMMENT_MARKER, "### Tofugraph", ""];
  lines.push(...heldLines(c.held ?? []));
  if (c.note) lines.push(c.note, "");
  if (c.configError) {
    lines.push(`The configuration could not be read: ${c.configError}`, "");
    return lines.join("\n");
  }
  if (!c.projects.length) {
    lines.push(`No project changed at ${c.sha.slice(0, 7)}. Comment \`tofugraph plan -p NAME\` to plan one anyway.`);
    return lines.join("\n");
  }
  lines.push(`Commit ${c.sha.slice(0, 7)}`, "", "| Project | State | Plan | Apply |", "| --- | --- | --- | --- |");
  for (const p of c.projects) {
    const plan = link(planCell(p.plan), p.plan?.log_url ?? null);
    const apply = link(applyCell(p, c.apply), p.apply?.log_url ?? null);
    lines.push(`| ${p.name} | ${p.state}/${p.workspace} | ${plan} | ${apply} |`);
  }
  const details: { title: string; body: string }[] = [];
  for (const p of c.projects) {
    for (const r of [p.plan, p.apply]) {
      if (!r || (r.status !== "succeeded" && r.status !== "failed")) continue;
      const text = [r.error ? `Error: ${r.error}` : "", r.output ?? ""].filter(Boolean).join("\n\n");
      if (text) details.push({ title: `${p.name}: ${r.command} ${r.status === "failed" ? "failed" : "output"}`, body: text });
    }
  }
  const footer: string[] = [];
  const pending = c.projects.filter((p) => hasChanges(p) && !p.apply);
  if (pending.length && c.apply === "before_merge") {
    footer.push("", "Comment `tofugraph apply` to apply these plans, or `tofugraph help` for more.");
  }
  // The outputs share what is left of the comment's budget; those that would get too little are left out.
  let room = Math.min(COMMENT_BUDGET, COMMENT_MAX - 1000 - lines.join("\n").length - footer.join("\n").length);
  let left = details.length;
  for (const d of details) {
    const wrap = `\n\n<details><summary>${d.title}</summary>\n\n\n\n</details>`.length + 20;
    const share = Math.floor(room / left) - wrap;
    if (share < MIN_DETAIL) break;
    const block = ["", `<details><summary>${d.title}</summary>`, "", fence(tail(d.body, share)), "", "</details>"];
    lines.push(...block);
    room -= block.join("\n").length + 1;
    left--;
  }
  if (left) lines.push("", `${left} more ${left === 1 ? "output was" : "outputs were"} left out to fit GitHub's comment limit; see the runs' logs.`);
  lines.push(...footer);
  const body = lines.join("\n");
  // Only a very long table can still be too long.
  return body.length <= COMMENT_MAX ? body : `${body.slice(0, COMMENT_MAX - 100)}\n\n(cut to fit GitHub's comment limit)`;
}

export interface CommitStatus {
  state: "pending" | "success" | "failure" | "error";
  description: string;
}

/** The tofugraph/plan and tofugraph/apply statuses for a pull request's head commit. */
export function statuses(c: CommentInput): Record<"tofugraph/plan" | "tofugraph/apply", CommitStatus> {
  const plans = c.projects.map((p) => p.plan);
  let plan: CommitStatus;
  if (c.configError) plan = { state: "error", description: "invalid configuration" };
  else if (!c.projects.length) plan = { state: "success", description: "no project changed" };
  else if (plans.some((r) => !r || r.status === "failed" || r.status === "cancelled")) {
    const n = plans.filter((r) => r?.status === "failed").length;
    plan = n ? { state: "failure", description: `${n} of ${plans.length} plans failed` } : { state: "pending", description: "some projects are not planned" };
  } else if (plans.some((r) => r!.status !== "succeeded")) plan = { state: "pending", description: `planning ${plans.length} projects` };
  else {
    const changed = c.projects.filter(hasChanges).length;
    plan = { state: "success", description: `${plans.length} planned, ${changed} with changes` };
  }
  let apply: CommitStatus;
  const changed = c.projects.filter(hasChanges);
  const held = c.held?.length ?? 0;
  if (held) apply = { state: "failure", description: `${held} transaction${held > 1 ? "s" : ""} from an apply need${held > 1 ? "" : "s"} attention` };
  else if (plan.state !== "success") apply = { state: "pending", description: "waiting for plans" };
  else if (!changed.length) apply = { state: "success", description: "nothing to apply" };
  else {
    const applied = changed.filter((p) => p.apply?.status === "succeeded").length;
    const failed = changed.filter((p) => p.apply?.status === "failed").length;
    const running = changed.filter((p) => p.apply && ["waiting", "dispatched", "running"].includes(p.apply.status)).length;
    if (failed) apply = { state: "failure", description: `${failed} of ${changed.length} applies failed` };
    else if (applied === changed.length) apply = { state: "success", description: `${applied} applied` };
    else if (running) apply = { state: "pending", description: `applying ${running} of ${changed.length}` };
    else if (c.apply === "on_merge") apply = { state: "success", description: `${changed.length - applied} apply on merge` };
    else apply = { state: "pending", description: `${changed.length - applied} waiting for tofugraph apply` };
  }
  return { "tofugraph/plan": plan, "tofugraph/apply": apply };
}
