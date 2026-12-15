// Pull request orchestration settings: a repository's .tofugraph.yml and
// the tenant's central config, which a repository can only make stricter.

import { parse } from "yaml";
import { DEFAULT_WORKSPACE, validName } from "../names";

export const CONFIG_FILE = ".tofugraph.yml";
export const REQUIREMENTS = ["approved", "mergeable", "checks"] as const;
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

/** The tenant's central settings. */
export interface CentralConfig {
  require: Requirement[];
  apply: ApplyMode;
  runner: RunnerKind;
  runners: RunnerKind[];
  apply_teams: string[];
  repos: string[];
  states: string[];
  workflow: string;
}

export const DEFAULT_CENTRAL: CentralConfig = {
  require: ["approved", "mergeable"],
  apply: "before_merge",
  runner: "actions",
  runners: ["actions", "agent"],
  apply_teams: [],
  repos: [],
  states: [],
  workflow: "tofugraph.yml",
};

export class ConfigError extends Error {}

function strList(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) throw new ConfigError(`${what} must be a list of strings`);
  return v as string[];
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

/** Validates and normalises central config, filling defaults. */
export function parseCentral(v: unknown): CentralConfig {
  if (v === null || v === undefined) return { ...DEFAULT_CENTRAL };
  if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError("config must be an object");
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(k in DEFAULT_CENTRAL)) throw new ConfigError(`unknown setting ${k}`);
  const runners = o.runners === undefined ? [...DEFAULT_CENTRAL.runners] : strList(o.runners, "runners").map((r) => oneOf(r, RUNNERS, "runners", "actions"));
  if (!runners.length) throw new ConfigError("runners must name at least one runner");
  const runner = oneOf(o.runner, RUNNERS, "runner", runners[0]!);
  if (!runners.includes(runner)) throw new ConfigError("runner must be one of runners");
  const workflow = o.workflow === undefined ? DEFAULT_CENTRAL.workflow : o.workflow;
  if (typeof workflow !== "string" || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflow)) throw new ConfigError("workflow must be a file name in .github/workflows, such as tofugraph.yml");
  return {
    require: o.require === undefined ? [...DEFAULT_CENTRAL.require] : requirements(o.require, "require"),
    apply: oneOf(o.apply, APPLY_MODES, "apply", DEFAULT_CENTRAL.apply),
    runner,
    runners: [...new Set(runners)],
    apply_teams: strList(o.apply_teams, "apply_teams"),
    repos: strList(o.repos, "repos"),
    states: strList(o.states, "states"),
    workflow,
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
    const when = q.when_modified === undefined ? DEFAULT_WHEN_MODIFIED : strList(q.when_modified, `${where}.when_modified`);
    return { name, dir, state: q.state, workspace, when_modified: when, autoplan: q.autoplan !== false, var_files: varFiles };
  });
  return { runner, apply, require, projects };
}

// ---- matching changed files ---------------------------------------------------

/** Compiles a glob with **, * and ? into a regular expression over "/"-separated paths. */
export function globRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Whether a project's when_modified globs, relative to its dir, match any changed file. */
export function projectMatches(p: Project, files: string[]): boolean {
  const res = p.when_modified.map((g) => {
    const neg = g.startsWith("!");
    const full = cleanPath((p.dir ? p.dir + "/" : "") + (neg ? g.slice(1) : g));
    return { neg, re: full === null ? null : globRegex(full) };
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
  return central.repos.some((g) => globRegex(g.toLowerCase()).test(repo.toLowerCase()));
}

export function stateAllowed(central: CentralConfig, state: string): boolean {
  if (!central.states.length) return true;
  return central.states.some((g) => globRegex(g).test(state));
}
