// The sticky pull request comment and commit statuses.

import type { ApplyMode } from "./config";
import { txCommand } from "../names";
import { asDiff } from "./plan-text";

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
  /**
   * What the plan, which failed since others had reserved what it changes, waits for before it is made again by
   * itself; empty when it is made again now. null when it does not wait.
   */
  waits?: PlanWait[] | null;
  /** What the plan changes that other pull requests applied and this commit does not have. */
  over?: Overwrite[];
}

/** A transaction that reserved instances that a plan changes. */
export interface PlanWait {
  tx_id: string;
  label: string | null;
  /** The first of those instances, and how many there are. */
  address: string;
  count: number;
  /** The pull request and the project whose plan it is; null for a transaction opened otherwise. */
  pull: { repo: string; number: number; project: string } | null;
}

/** Another pull request that applied instances that a plan changes, and whose commits the plan's commit does not have. */
export interface Overwrite {
  repo: string;
  number: number;
  /** The first of those instances, and how many there are. */
  address: string;
  count: number;
  /** GitHub could not say whether the plan's commit has them. */
  unknown?: boolean;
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
  /** Why its plan was discarded while it was held: the transaction is aborted once the hold is dropped with nothing applied. */
  discard?: string;
  /** Only waiting to be aborted, because an abort failed: not shown on the pull request. */
  aborting?: boolean;
}

export interface CommentInput {
  /** The pull request the comment is on. */
  pull: { repo: string; number: number };
  sha: string;
  apply: ApplyMode;
  projects: ProjectView[];
  note: string | null;
  configError: string | null;
  /**
   * The settings recorded were read at an earlier commit and not yet at this one, as when handling the push was cut
   * short: the projects this commit changes are not known.
   */
  unread?: boolean;
  held?: HeldTx[];
  /** Outputs that were not read for the comment, since it could not show them anyway. */
  leftOut?: number;
  /**
   * Projects with changes whose plan a merge would not apply, because how the pull request applies changed since
   * they were planned, or they were planned before plans were frozen: they must be planned again.
   */
  replan?: string[];
  /** With apply on merge, the branch the pull request merges into when that is not the default branch, which alone applies on merge. */
  offBase?: { base: string; default: string } | null;
  /** Set when plans need a passkey confirmation before they apply. */
  confirm?: Confirmations | null;
}

/** What passkeys confirmed of a pull request's plans, and what they still have to. */
export interface Confirmations {
  /** The page to confirm on; null when no plan waits, or while no passkey is registered. */
  url: string | null;
  /** The projects whose plan can be confirmed and is not, with what the tenant's rules still ask for, in words. */
  waiting: { project: string; needs: string[] }[];
  /** Each with everyone who confirmed it: the passkey's name, and the login of the account it belongs to, if any. */
  confirmed: { project: string; by: { passkey: string; github: string | null; at: number }[] }[];
  /** Whether the tenant has a passkey. */
  passkeys: boolean;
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

/** How many characters tail cut from the text it returned; 0 when it cut none. */
export function cutBy(text: string): number {
  return Number(/^\.\.\. \((\d+) characters cut\)\n/.exec(text)?.[1] ?? 0);
}

/**
 * Breaks up runs of three or more backticks, which would end a code block, with a zero-width space after every
 * second backtick of a run. The result has no such run left, so escaping it again changes nothing.
 */
export function escapeFence(text: string): string {
  return text.replace(/``(?=`)/g, "``\u200b");
}

/**
 * A code block that GitHub colors as a diff, for text from asDiff. Escape the text before cutting it to size:
 * escaping an escaped text does not make it longer.
 */
function fence(text: string): string {
  return "```diff\n" + escapeFence(text).replace(/\s+$/, "") + "\n```";
}

function summaryText(s: PlanSummary | null): string {
  if (!s) return "";
  if (!planHasChanges(s)) return "no changes";
  let t = `+${s.add} ~${s.change} -${s.destroy}`;
  if (s.import) t += `, ${s.import} to import`;
  if (s.outputs) t += `, ${s.outputs} ${s.outputs === 1 ? "output" : "outputs"} changed`;
  return t;
}

/** Whether a project's plan failed and is made again by itself. */
const waits = (p: ProjectView): boolean => p.plan?.status === "failed" && !!p.waits;

/** The names of what plans wait for, each once, as "#1 and 2 more". */
function waitedFor(ws: PlanWait[], on: CommentInput["pull"]): string {
  const names = [
    ...new Set(
      ws.map(({ pull: by }) => {
        if (!by) return "another transaction";
        if (by.repo !== on.repo) return `${by.repo}#${by.number}`;
        return by.number === on.number ? by.project : `#${by.number}`;
      }),
    ),
  ];
  return `${names[0]}${names.length > 1 ? ` and ${names.length - 1} more` : ""}`;
}

/** How many transactions a waiting project's line names. */
const MAX_WAITS_SHOWN = 5;

/** What the projects that wait wait for, a line each. */
function waitLines(c: CommentInput): string[] {
  return c.projects.flatMap((p) => {
    if (!waits(p) || !p.waits!.length) return [];
    const parts = p.waits!.slice(0, MAX_WAITS_SHOWN).map((w) => {
      const by = w.pull
        ? w.pull.repo === c.pull.repo && w.pull.number === c.pull.number
          ? `${w.pull.project} in this pull request`
          : waitedFor([w], c.pull)
        : `transaction ${inlineCode(w.tx_id, 100)}${w.label ? ` (${inlineCode(w.label, 100)})` : ""}`;
      return `${resources(w)}, which ${by} reserved first`;
    });
    const more = p.waits!.length - parts.length;
    if (more > 0) parts.push(`what ${more} more ${more === 1 ? "transaction" : "transactions"} reserved first`);
    return ["", `${p.name} changes ${parts.join("; ")}. It is planned again by itself once ${p.waits!.length === 1 ? "that is" : "those are"} applied or discarded.`];
  });
}

/** An address, with how many more there are. */
const resources = (x: { address: string; count: number }): string => `${inlineCode(x.address, 300)}${x.count > 1 ? ` and ${x.count - 1} more` : ""}`;

/** How many pull requests a project's warning names. */
export const MAX_OVER_SHOWN = 5;

/**
 * The plans that may undo what other pull requests applied: a line for each of those, and one for all that GitHub could
 * not say it of.
 */
function overLines(c: CommentInput): string[] {
  return c.projects.flatMap((p) => {
    if (!p.over?.length || !hasChanges(p) || (p.apply && p.apply.status !== "failed" && p.apply.status !== "cancelled")) return [];
    const missing = p.over.filter((o) => !o.unknown);
    const lines = missing.slice(0, MAX_OVER_SHOWN).map((o) => {
      const by = overName(o, c.pull.repo);
      return `**Check first:** ${p.name} changes ${resources(o)}, which ${by} applied. This branch does not have ${by}'s commits, so ${mayUndo(o.count)}`;
    });
    const more = missing.length - MAX_OVER_SHOWN;
    if (more > 0) lines.push(`${p.name} also changes what ${more} more pull ${more === 1 ? "request" : "requests"} applied, whose commits this branch does not have.`);
    const u = unknownOver(p.over, c.pull.repo);
    if (u) lines.push(`**Check first:** ${p.name} changes ${resources(u)}, which ${u.by} applied. Whether this branch has ${u.whose} commits could not be checked: if not, ${mayUndo(u.count)}`);
    return lines.flatMap((l) => ["", l]);
  });
}

/** How another pull request is named on one of repo. */
export const overName = (o: Overwrite, repo: string): string => `${o.repo === repo ? "" : o.repo}#${o.number}`;

export const mayUndo = (count: number): string => `applying this plan may undo ${count > 1 ? "those changes" : "that change"}.`;

/** The pull requests that GitHub could not say it of, as one: their names, and how much they applied together. */
export function unknownOver(over: Overwrite[], repo: string): { by: string; whose: string; address: string; count: number } | null {
  const all = over.filter((o) => o.unknown);
  if (!all.length) return null;
  const names = all.slice(0, MAX_OVER_SHOWN).map((o) => overName(o, repo));
  if (all.length > MAX_OVER_SHOWN) names.push(`${all.length - MAX_OVER_SHOWN} more`);
  const last = names.pop()!;
  return {
    by: names.length ? `${names.join(", ")} and ${last}` : last,
    whose: names.length ? "their" : `${last}'s`,
    address: all[0]!.address,
    count: all.reduce((n, o) => n + o.count, 0),
  };
}

/** applying says whether an apply of the pull request is under way, which plans wait for; waited, what a failed plan waits for. */
export function planCell(r: RunView | null, applying = false, waited: string | null = null): string {
  if (!r) return "not planned";
  switch (r.status) {
    case "waiting":
      return applying ? "waiting for the running apply" : "queued";
    case "dispatched":
      return "queued";
    case "running":
      return "planning";
    case "succeeded":
      return summaryText(r.summary);
    case "failed":
      return waited ?? "**failed**";
    case "cancelled":
      return "cancelled";
  }
}

export function hasChanges(p: ProjectView): boolean {
  return p.plan?.status === "succeeded" && planHasChanges(p.plan.summary);
}

export function applyCell(p: ProjectView, mode: ApplyMode, replan = false, offBase = false, unconfirmed = false): string {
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
  if (mode === "on_merge" && (offBase || replan)) return offBase ? "not applied on merge" : "**plan again**";
  if (unconfirmed) return "waiting for a passkey confirmation";
  if (mode === "on_merge") return "applies on merge";
  return "waiting for `tofugraph apply`";
}

/**
 * An https address that is safe to put in a Markdown link, or null. Addresses
 * come from GitHub, but are checked again where they are shown: one that is
 * not https, or that carries characters that would end the link, is left out.
 */
export function safeLink(url: string | null | undefined): string | null {
  if (typeof url !== "string" || url.length > 2000) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  return u.href.replace(/[()<>[\]`"'\\ ]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function link(text: string, url: string | null): string {
  const safe = safeLink(url);
  return safe ? `[${text}](${safe})` : text;
}

/**
 * Shows text that came from a run, such as an error, as inline code, so that
 * it cannot add links, mentions or formatting to the comment.
 */
function inlineCode(text: string, max: number): string {
  const t = text.replace(/`/g, "'").replace(/\s+/g, " ").trim().slice(0, max);
  return t ? `\` ${t} \`` : "(no reason given)";
}

/** Which plans wait for a passkey, with the page to confirm them on, and which one confirmed the others. */
function confirmLines(c: Confirmations | null | undefined, mode: ApplyMode): string[] {
  if (!c) return [];
  const lines: string[] = [];
  // Projects confirmed together are named together.
  const groups = new Map<string, { projects: string[]; by: Confirmations["confirmed"][number]["by"] }>();
  for (const { project, by } of c.confirmed) {
    const key = JSON.stringify(by);
    groups.set(key, { by, projects: [...(groups.get(key)?.projects ?? []), project] });
  }
  for (const g of groups.values()) {
    const by = g.by.map((x) => `${x.github === null ? "" : `by @${x.github} `}with passkey ${inlineCode(x.passkey, 64)} on ${new Date(x.at).toISOString().slice(0, 16).replace("T", " ")} UTC`);
    lines.push("", `${g.projects.join(", ")}: confirmed ${by.join(", and ")}.`);
  }
  if (!c.waiting.length) return lines;
  if (!c.passkeys) {
    lines.push("", "These plans apply only after a passkey confirmed them, and no passkey is registered for this tenant. Someone with the root key registers one with `tofugraph passkeys add`.");
  } else if (c.url) {
    const then = mode === "on_merge" ? "before merging" : "then comment `tofugraph apply`";
    lines.push("", `**[Review and confirm with a passkey](${c.url})**${mode === "on_merge" ? " " : ", "}${then}. Not confirmed: ${c.waiting.map((w) => w.project).join(", ")}.`);
  }
  for (const w of c.waiting) for (const n of w.needs) lines.push("", `${w.project}: ${n}`);
  return lines;
}

/** The most held transactions the comment lists; the rest are counted. */
const MAX_HELD_SHOWN = 10;
/** The longest note the comment shows. */
const MAX_NOTE = 8_000;

function heldLines(held: HeldTx[]): string[] {
  if (!held.length) return [];
  const lines = [
    "**Needs attention:** an apply may have changed these transactions, so the resources they changed may exist without being in the state. Check the run, then commit the transaction, or discard it if the apply changed nothing:",
    "",
  ];
  for (const h of held.slice(0, MAX_HELD_SHOWN)) {
    const ref = `${h.tenant}/${h.state}/${h.workspace}`;
    lines.push(
      `- ${h.project} (${h.state}/${h.workspace}), transaction \`${h.tx_id}\`: ${inlineCode(h.why, 400)}. ` +
        `Commit: \`${txCommand("commit", h.tx_id, `--state ${ref}`)}\`. Discard: \`${txCommand("abort", h.tx_id, `--state ${ref} --discard-state`)}\`.`,
    );
  }
  const more = held.length - MAX_HELD_SHOWN;
  if (more > 0) lines.push(`- and ${more} more ${more === 1 ? "transaction" : "transactions"}; list a state's open transactions with \`tofugraph tx list --status open --state TENANT/STATE/WORKSPACE\`.`);
  lines.push("");
  return lines;
}

/** Cuts a note at a line break so it stays under max characters. */
function shortNote(note: string, max: number): string {
  if (note.length <= max) return note;
  const cut = note.lastIndexOf("\n", max - 40);
  return `${note.slice(0, cut > 0 ? cut : max - 40)}\n\n(note cut to fit)`;
}

/**
 * Joins the comment, keeping it within GitHub's limit. If it is too long, the body is cut at a line break and
 * the closing lines, which say what was left out and what to do next, are kept whole.
 */
function fit(body: string[], closing: string[] = []): string {
  const all = [...body, ...closing].join("\n");
  if (all.length <= COMMENT_MAX) return all;
  const end = ["", "(cut to fit GitHub's comment limit)", ...closing].join("\n");
  const text = body.join("\n");
  const room = COMMENT_MAX - end.length - 1;
  const cut = text.lastIndexOf("\n", room);
  return `${text.slice(0, cut > 0 ? cut : room)}\n${end}`;
}

export function renderComment(c: CommentInput): string {
  const lines = [COMMENT_MARKER, "### Tofugraph", ""];
  lines.push(...heldLines(c.held ?? []));
  if (c.note) lines.push(shortNote(c.note, MAX_NOTE), "");
  if (c.configError) {
    // The error can quote the pull request's own configuration file, so it is shown as code.
    lines.push(`The configuration could not be read: ${inlineCode(c.configError, 2_000)}`, "");
    return fit(lines);
  }
  if (c.unread) {
    lines.push(`The configuration was not read at ${c.sha.slice(0, 7)} yet, so the projects it changes are not known. Comment \`tofugraph plan\` to read it and plan them.`);
    return fit(lines);
  }
  if (!c.projects.length) {
    lines.push(`No project changed at ${c.sha.slice(0, 7)}. Comment \`tofugraph plan -p NAME\` to plan one anyway.`);
    return fit(lines);
  }
  lines.push(`Commit ${c.sha.slice(0, 7)}`, "", "| Project | State | Plan | Apply |", "| --- | --- | --- | --- |");
  const applying = c.projects.some((p) => p.apply && ["waiting", "dispatched", "running"].includes(p.apply.status));
  for (const p of c.projects) {
    const plan = link(planCell(p.plan, applying, waits(p) ? (p.waits!.length ? `waiting for ${waitedFor(p.waits!, c.pull)}` : "queued") : null), p.plan?.log_url ?? null);
    const apply = link(applyCell(p, c.apply, !!c.replan?.includes(p.name), !!c.offBase, !!c.confirm?.waiting.some((w) => w.project === p.name)), p.apply?.log_url ?? null);
    lines.push(`| ${p.name} | ${p.state}/${p.workspace} | ${plan} | ${apply} |`);
  }
  lines.push(...waitLines(c));
  const details: { title: string; body: string }[] = [];
  for (const p of c.projects) {
    for (const r of [p.plan, p.apply]) {
      if (!r || (r.status !== "succeeded" && r.status !== "failed")) continue;
      const text = [r.error ? asDiff(`Error: ${r.error}`) : "", r.output ? asDiff(r.output, cutBy(r.output) > 0) : ""].filter(Boolean).join("\n\n");
      if (text) details.push({ title: `${p.name}: ${r.command} ${r.status !== "failed" ? "output" : r === p.plan && waits(p) ? "waiting" : "failed"}`, body: text });
    }
  }
  const footer: string[] = [...overLines(c), ...confirmLines(c.confirm, c.apply)];
  const pending = c.projects.filter((p) => hasChanges(p) && !p.apply && !c.confirm?.waiting.some((w) => w.project === p.name));
  if (pending.length && c.apply === "before_merge") {
    footer.push("", "Comment `tofugraph apply` to apply these plans, or `tofugraph help` for more.");
  }
  if (c.offBase && c.apply === "on_merge") {
    footer.push("", `This pull request merges into \`${c.offBase.base.replace(/`/g, "'")}\`. Only a merge into the default branch, \`${c.offBase.default.replace(/`/g, "'")}\`, applies; merging it here applies nothing.`);
  } else if (c.replan?.length && c.apply === "on_merge") {
    footer.push("", `How this pull request applies changed since ${c.replan.join(", ")} ${c.replan.length === 1 ? "was" : "were"} planned, so a merge would not apply ${c.replan.length === 1 ? "that plan" : "those plans"}. Comment \`tofugraph plan\` to plan again before merging.`);
  }
  // The outputs share what is left of the comment's budget; those that would get too little are left out.
  let room = Math.min(COMMENT_BUDGET, COMMENT_MAX - 1000 - lines.join("\n").length - footer.join("\n").length);
  let left = details.length;
  for (const d of details) {
    // Room for the block around the text, and for the note tail puts in front of a cut text.
    const wrap = `\n\n<details><summary>${d.title}</summary>\n\n\`\`\`diff\n\n\`\`\`\n\n</details>`.length + 64;
    const share = Math.floor(room / left) - wrap;
    if (share < MIN_DETAIL) break;
    const block = ["", `<details><summary>${d.title}</summary>`, "", fence(tail(escapeFence(d.body), share)), "", "</details>"];
    const size = block.join("\n").length + 1;
    // Never more than the room left: a block cut by fit would leave its details open.
    if (size > room) break;
    lines.push(...block);
    room -= size;
    left--;
  }
  left += c.leftOut ?? 0;
  const closing = left ? ["", `${left} more ${left === 1 ? "output was" : "outputs were"} left out to fit GitHub's comment limit; see the runs' logs.`] : [];
  closing.push(...footer);
  // Only a very long table can still be too long.
  return fit(lines, closing);
}

export interface CommitStatus {
  state: "pending" | "success" | "failure" | "error";
  description: string;
}

/** The tofugraph/plan and tofugraph/apply statuses for a pull request's head commit. */
export function statuses(c: CommentInput): Record<"tofugraph/plan" | "tofugraph/apply", CommitStatus> {
  const plans = c.projects.map((p) => p.plan);
  const waiting = c.projects.filter(waits);
  const settled = c.projects.filter((p) => !waits(p)).map((p) => p.plan);
  let plan: CommitStatus;
  if (c.configError) plan = { state: "error", description: "invalid configuration" };
  else if (c.unread) plan = { state: "pending", description: "configuration not read at this commit yet" };
  else if (!c.projects.length) plan = { state: "success", description: "no project changed" };
  else if (settled.some((r) => !r || r.status === "failed" || r.status === "cancelled")) {
    const n = settled.filter((r) => r?.status === "failed").length;
    plan = n ? { state: "failure", description: `${n} of ${plans.length} plans failed` } : { state: "pending", description: "some projects are not planned" };
  } else if (waiting.some((p) => p.waits!.length)) {
    plan = { state: "pending", description: `waiting for ${waitedFor(waiting.flatMap((p) => p.waits!), c.pull)}; plans again by itself` };
  } else if (plans.some((r) => r!.status !== "succeeded")) plan = { state: "pending", description: `planning ${plans.length} ${plans.length === 1 ? "project" : "projects"}` };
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
    else if (c.apply === "on_merge" && c.offBase) apply = { state: "success", description: `merges into ${c.offBase.base}; only merges into ${c.offBase.default} apply` };
    else if (c.apply === "on_merge" && c.replan?.length) apply = { state: "pending", description: `${c.replan.length} must be planned again before merging` };
    else if (c.confirm?.waiting.length) apply = { state: "pending", description: `${c.confirm.waiting.length} waiting for a passkey confirmation` };
    else if (c.apply === "on_merge") apply = { state: "success", description: `${changed.length - applied} apply on merge` };
    else apply = { state: "pending", description: `${changed.length - applied} waiting for tofugraph apply` };
  }
  return { "tofugraph/plan": plan, "tofugraph/apply": apply };
}
