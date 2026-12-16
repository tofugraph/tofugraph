// Names of tenants, states and workspaces.

export const DEFAULT_WORKSPACE = "default";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Tenant names that other endpoints use. */
export const RESERVED_TENANTS = new Set(["api", "healthz", "github", "ui", "assets"]);

export interface StateRef {
  tenant: string;
  state: string;
  workspace: string;
}

export function validName(s: string): boolean {
  return NAME.test(s) && s !== "lock";
}

export function validTenant(s: string): boolean {
  return validName(s) && !RESERVED_TENANTS.has(s);
}

export function validRef(r: StateRef): boolean {
  return validTenant(r.tenant) && validName(r.state) && validName(r.workspace);
}

export function refString(r: StateRef): string {
  return `${r.tenant}/${r.state}/${r.workspace}`;
}

/**
 * The command line of a tofugraph tx subcommand for transaction id, with options after the id and positional
 * arguments that follow it in after. An id made before ids stopped starting with "-" would be read as an option:
 * it goes last, after "--", with the options before it.
 */
export function txCommand(sub: string, id: string, options = "", after = ""): string {
  const opts = options ? ` ${options}` : "";
  const rest = after ? ` ${after}` : "";
  return id.startsWith("-") ? `tofugraph tx ${sub}${opts} -- ${id}${rest}` : `tofugraph tx ${sub} ${id}${rest}${opts}`;
}

/** Parses tenant/state[/workspace]. */
export function parseRef(s: string): StateRef | null {
  const p = s.split("/");
  if (p.length < 2 || p.length > 3) return null;
  const ref = { tenant: p[0]!, state: p[1]!, workspace: p[2] ?? DEFAULT_WORKSPACE };
  return validRef(ref) ? ref : null;
}

export { globMatch } from "./glob";
