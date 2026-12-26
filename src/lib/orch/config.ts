// Pull request orchestration settings: a repository's .tofugraph.yml and
// the tenant's central config, which a repository can only make stricter.

import { parse } from "yaml";
import { globError, pathGlob } from "../glob";
import { DEFAULT_WORKSPACE, validName } from "../names";

export const CONFIG_FILE = ".tofugraph.yml";
export const REQUIREMENTS = ["approved", "mergeable", "checks", "confirmed"] as const;
export type Requirement = (typeof REQUIREMENTS)[number];
export const APPLY_MODES = ["before_merge", "on_merge"] as const;
export type ApplyMode = (typeof APPLY_MODES)[number];
export const RUNNERS = ["actions", "agent"] as const;
export type RunnerKind = (typeof RUNNERS)[number];

const DEFAULT_WHEN_MODIFIED = ["**/*.tf", "**/*.tfvars", "**/*.tofu"];
const MAX_PROJECTS = 200;

export interface Project {
  name: string;
  dir: string;
  state: string;
  workspace: string;
  when_modified: string[];
  autoplan: boolean;
  var_files: string[];
}

export interface RepoConfig {
  runner: RunnerKind;
  apply: ApplyMode;
  require: Requirement[];
  projects: Project[];
}

/** Who must confirm the plans of some states with a passkey, where `confirmed` is required. */
export interface ConfirmationRule {
  /** Globs of the states it is for. */
  states: string[];
  /** How many GitHub accounts must confirm. */
  people: number;
  /** The teams (org/team) and accounts that count; empty for every account with a passkey. */
  from: string[];
  /** Whether those who opened the pull request or pushed to its branch count. */
  author: boolean;
}

/** The tenant's central settings. */
export interface CentralConfig {
  require: Requirement[];
  apply: ApplyMode;
  apply_modes: ApplyMode[];
  runner: RunnerKind;
  runners: RunnerKind[];
  apply_teams: string[];
  repos: string[];
  states: string[];
  /** The states each repository may name, by repository glob. */
  repo_states: Record<string, string[]>;
  workflow: string;
  /** Not there when there are none, so that a server from before these rules can read the settings. */
  confirmations?: ConfirmationRule[];
}

export const DEFAULT_CENTRAL: CentralConfig = {
  require: ["approved", "mergeable"],
  apply: "before_merge",
  apply_modes: ["before_merge", "on_merge"],
  runner: "actions",
  runners: ["actions", "agent"],
  apply_teams: [],
  repos: [],
  states: [],
  repo_states: {},
  workflow: "tofugraph.yml",
};

export class ConfigError extends Error {}

function strList(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) throw new ConfigError(`${what} must be a list of strings`);
  return v as string[];
}

/** The most globs a list in a configuration may have. */
const MAX_GLOBS = 100;

/** A list of globs, each within the length and wildcard limits unless the list was stored before those limits. */
function globList(v: unknown, what: string, stored = false): string[] {
  const l = strList(v, what);
  if (stored) return l;
  if (l.length > MAX_GLOBS) throw new ConfigError(`${what}: at most ${MAX_GLOBS} globs`);
  for (const g of l) {
    const msg = globError(g);
    if (msg) throw new ConfigError(`${what}: ${msg}`);
  }
  return l;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], what: string, def: T): T {
  if (v === undefined || v === null) return def;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw new ConfigError(`${what} must be one of ${allowed.join(", ")}`);
  return v as T;
}

function requirements(v: unknown, what: string): Requirement[] {
  const l = strList(v, what);
  for (const r of l) if (!(REQUIREMENTS as readonly string[]).includes(r)) throw new ConfigError(`${what}: unknown requirement ${r}; use ${REQUIREMENTS.join(", ")}`);
  return [...new Set(l)] as Requirement[];
}

/** Normalises a repository-relative path: no leading "./" or "/", no "..", no empty segments. */
export function cleanPath(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

function repoStates(v: unknown, stored: boolean): Record<string, string[]> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError("repo_states must map repository globs to lists of state globs");
  const out: Record<string, string[]> = {};
  for (const [repo, l] of Object.entries(v as Record<string, unknown>)) {
    if (!repo) throw new ConfigError("repo_states: a repository glob is empty");
    const bad = stored ? null : globError(repo);
    if (bad) throw new ConfigError(`repo_states: ${bad}`);
    const states = globList(l, `repo_states.${repo}`, stored);
    if (!states.length) throw new ConfigError(`repo_states.${repo} must name at least one state glob`);
    out[repo] = states;
  }
  return out;
}

const MAX_RULES = 20;
const MAX_RULE_PEOPLE = 20;
const MAX_RULE_FROM = 10;

function confirmationRules(v: unknown, stored: boolean): ConfirmationRule[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ConfigError("confirmations must be a list of rules");
  if (v.length > MAX_RULES) throw new ConfigError(`confirmations: at most ${MAX_RULES} rules`);
  return v.map((r: unknown, i) => {
    const where = `confirmations[${i}]`;
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new ConfigError(`${where} must be an object`);
    const o = r as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!["states", "people", "from", "author"].includes(k)) throw new ConfigError(`${where}: unknown key ${k}`);
    const states = globList(o.states, `${where}.states`, stored);
    if (!states.length) throw new ConfigError(`${where}.states must name at least one state glob`);
    const people = o.people === undefined ? 1 : o.people;
    if (!Number.isInteger(people) || (people as number) < 1 || (people as number) > MAX_RULE_PEOPLE) throw new ConfigError(`${where}.people must be a whole number from 1 to ${MAX_RULE_PEOPLE}`);
    // GitHub takes logins and team names in any case.
    const from = [...new Set(strList(o.from, `${where}.from`).map((f) => f.replace(/^@/, "").toLowerCase()))];
    if (from.length > MAX_RULE_FROM) throw new ConfigError(`${where}.from: at most ${MAX_RULE_FROM} teams and accounts`);
    for (const f of from) if (!/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9_][a-z0-9._-]*)?$/.test(f)) throw new ConfigError(`${where}.from: ${JSON.stringify(f)} is neither a team, such as acme/platform, nor a GitHub user name`);
    if (from.length && from.length < (people as number) && !from.some((f) => f.includes("/"))) throw new ConfigError(`${where} asks for ${people as number} people, and from names only ${from.length}`);
    if (o.author !== undefined && typeof o.author !== "boolean") throw new ConfigError(`${where}.author must be true or false`);
    return { states, people: people as number, from, author: o.author !== false };
  });
}

/**
 * Validates and normalises central config, filling defaults. stored reads settings saved earlier: their globs
 * were accepted then, so the size limits on new globs do not apply to them (matching stays linear in any case).
 */
export function parseCentral(v: unknown, stored = false): CentralConfig {
  if (v === null || v === undefined) return { ...DEFAULT_CENTRAL };
  if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError("config must be an object");
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(k in DEFAULT_CENTRAL) && k !== "confirmations") throw new ConfigError(`unknown setting ${k}`);
  const runners = o.runners === undefined ? [...DEFAULT_CENTRAL.runners] : strList(o.runners, "runners").map((r) => oneOf(r, RUNNERS, "runners", "actions"));
  if (!runners.length) throw new ConfigError("runners must name at least one runner");
  const runner = oneOf(o.runner, RUNNERS, "runner", runners[0]!);
  if (!runners.includes(runner)) throw new ConfigError("runner must be one of runners");
  const applyModes = o.apply_modes === undefined ? [...DEFAULT_CENTRAL.apply_modes] : strList(o.apply_modes, "apply_modes").map((m) => oneOf(m, APPLY_MODES, "apply_modes", "before_merge"));
  if (!applyModes.length) throw new ConfigError("apply_modes must name at least one mode");
  const apply = oneOf(o.apply, APPLY_MODES, "apply", applyModes.includes(DEFAULT_CENTRAL.apply) ? DEFAULT_CENTRAL.apply : applyModes[0]!);
  if (!applyModes.includes(apply)) throw new ConfigError("apply must be one of apply_modes");
  const workflow = o.workflow === undefined ? DEFAULT_CENTRAL.workflow : o.workflow;
  if (typeof workflow !== "string" || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflow)) throw new ConfigError("workflow must be a file name in .github/workflows, such as tofugraph.yml");
  const require = o.require === undefined ? [...DEFAULT_CENTRAL.require] : requirements(o.require, "require");
  const confirmations = confirmationRules(o.confirmations, stored);
  if (confirmations.length && !require.includes("confirmed")) throw new ConfigError("confirmations needs confirmed in require");
  return {
    require,
    apply,
    apply_modes: [...new Set(applyModes)],
    runner,
    runners: [...new Set(runners)],
    apply_teams: strList(o.apply_teams, "apply_teams"),
    repos: globList(o.repos, "repos", stored),
    states: globList(o.states, "states", stored),
    repo_states: repoStates(o.repo_states, stored),
    workflow,
    ...(confirmations.length ? { confirmations } : {}),
  };
}

/** Parses .tofugraph.yml and applies the central config. */
export function parseRepoConfig(text: string, central: CentralConfig): RepoConfig {
  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: 50 });
  } catch (e) {
    throw new ConfigError(`${CONFIG_FILE} is not valid YAML: ${(e as Error).message.split("\n")[0]}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ConfigError(`${CONFIG_FILE} must be a mapping`);
  const o = doc as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["version", "runner", "apply", "require", "projects"].includes(k)) throw new ConfigError(`${CONFIG_FILE}: unknown key ${k}`);
  if (o.version !== undefined && o.version !== 1) throw new ConfigError(`${CONFIG_FILE}: version must be 1`);
  const runner = oneOf(o.runner, RUNNERS, "runner", central.runner);
  if (!central.runners.includes(runner)) throw new ConfigError(`runner ${runner} is not allowed in this tenant; allowed: ${central.runners.join(", ")}`);
  const apply = oneOf(o.apply, APPLY_MODES, "apply", central.apply);
  if (!central.apply_modes.includes(apply)) throw new ConfigError(`apply ${apply} is not allowed in this tenant; allowed: ${central.apply_modes.join(", ")}`);
  // A repository may add requirements, never remove the central ones.
  const require = [...new Set([...central.require, ...requirements(o.require, "require")])];
  if (!Array.isArray(o.projects) || !o.projects.length) throw new ConfigError(`${CONFIG_FILE}: projects must be a non-empty list`);
  if (o.projects.length > MAX_PROJECTS) throw new ConfigError(`${CONFIG_FILE}: at most ${MAX_PROJECTS} projects`);
  const names = new Set<string>();
  const projects = o.projects.map((p, i): Project => {
    const where = `projects[${i}]`;
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new ConfigError(`${where} must be a mapping`);
    const q = p as Record<string, unknown>;
    for (const k of Object.keys(q)) {
      if (!["name", "dir", "state", "workspace", "when_modified", "autoplan", "var_files"].includes(k)) throw new ConfigError(`${where}: unknown key ${k}`);
    }
    const dir = typeof q.dir === "string" ? cleanPath(q.dir) : null;
    if (dir === null) throw new ConfigError(`${where}: dir must be a path inside the repository`);
    const name = q.name === undefined ? dir || "root" : q.name;
    if (typeof name !== "string" || !/^[A-Za-z0-9._\/-]{1,128}$/.test(name)) throw new ConfigError(`${where}: name must be 1 to 128 letters, digits, '.', '-', '_' and '/'`);
    if (names.has(name)) throw new ConfigError(`${where}: two projects are named ${name}`);
    names.add(name);
    if (typeof q.state !== "string" || !validName(q.state)) throw new ConfigError(`${where}: state must be a state name in this tenant`);
    const workspace = q.workspace === undefined ? DEFAULT_WORKSPACE : q.workspace;
    if (typeof workspace !== "string" || !validName(workspace)) throw new ConfigError(`${where}: workspace is not a valid name`);
    if (q.autoplan !== undefined && typeof q.autoplan !== "boolean") throw new ConfigError(`${where}: autoplan must be true or false`);
    const varFiles = strList(q.var_files, `${where}.var_files`);
    for (const f of varFiles) if (f.startsWith("/") || f.split("/").includes("..")) throw new ConfigError(`${where}: var_files must be paths inside dir`);
    const when = q.when_modified === undefined ? DEFAULT_WHEN_MODIFIED : globList(q.when_modified, `${where}.when_modified`);
    return { name, dir, state: q.state, workspace, when_modified: when, autoplan: q.autoplan !== false, var_files: varFiles };
  });
  return { runner, apply, require, projects };
}

// ---- matching changed files ---------------------------------------------------

/** Whether a project's when_modified globs, relative to its dir, match any changed file. */
export function projectMatches(p: Project, files: string[]): boolean {
  const res = p.when_modified.map((g) => {
    const neg = g.startsWith("!");
    const full = cleanPath((p.dir ? p.dir + "/" : "") + (neg ? g.slice(1) : g));
    return { neg, re: full === null ? null : pathGlob(full) };
  });
  return files.some((f) => {
    let hit = false;
    for (const r of res) if (r.re?.test(f)) hit = !r.neg;
    return hit;
  });
}

/** Whether a repository (owner/name) is allowed by the central config. */
export function repoAllowed(central: CentralConfig, repo: string): boolean {
  if (!central.repos.length) return true;
  return central.repos.some((g) => pathGlob(g.toLowerCase()).test(repo.toLowerCase()));
}

export function stateAllowed(central: CentralConfig, state: string): boolean {
  if (!central.states.length) return true;
  return central.states.some((g) => pathGlob(g).test(state));
}

/** The state globs that the repo_states entries matching a repository (owner/name) allow, or null when none matches. */
export function repoStateGlobs(central: CentralConfig, repo: string): string[] | null {
  const hits = Object.entries(central.repo_states).filter(([g]) => pathGlob(g.toLowerCase()).test(repo.toLowerCase()));
  return hits.length ? hits.flatMap(([, states]) => states) : null;
}

/** Whether the repos setting names this one repository alone, without wildcards, which then may name any state the tenant allows. */
export const onlyRepo = (central: CentralConfig, repo: string): boolean =>
  central.repos.length === 1 && !/[*?]/.test(central.repos[0]!) && central.repos[0]!.toLowerCase() === repo.toLowerCase();

/** Whether pull requests of a repository may name any state of the tenant: without one, they plan and apply nothing. */
export const repoReachesStates = (central: CentralConfig, repo: string): boolean => repoAllowed(central, repo) && (repoStateGlobs(central, repo) !== null || (!Object.keys(central.repo_states).length && onlyRepo(central, repo)));
