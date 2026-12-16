// Roles and what they allow.

export const ROLES = ["viewer", "planner", "applier", "admin"] as const;
export type Role = (typeof ROLES)[number];

/**
 * - read: read state, revisions, search, transactions
 * - plan: take the state lock and release its own, open transactions; record the intent, plan and state of a transaction it opened, and abort it
 * - apply: write live state; release any lock; commit, change and abort any transaction
 * - admin: delete states, manage keys and tenant settings
 */
export type Permission = "read" | "plan" | "apply" | "admin";

const RANK: Record<Role, number> = { viewer: 0, planner: 1, applier: 2, admin: 3 };
const NEEDS: Record<Permission, number> = { read: 0, plan: 1, apply: 2, admin: 3 };

export function allows(role: Role, p: Permission): boolean {
  return RANK[role] >= NEEDS[p];
}

export function isRole(s: unknown): s is Role {
  return typeof s === "string" && (ROLES as readonly string[]).includes(s);
}

/** Who is making a request, as resolved by the Worker. */
export interface Principal {
  /** Key id, or "root" for the deploy-time admin key. */
  id: string;
  name: string;
  /** A tenant name, or "*" for keys that can reach every tenant. */
  tenant: string;
  role: Role;
  /** Optional globs of state names the key is limited to. */
  states?: string[];
  /** For a pull request run's token: the one workspace and transaction it may use. */
  workspace?: string;
  tx?: string;
  /** For the token of a run that already reported: it may only send that report again. */
  reportOnly?: boolean;
  /** For the token of an apply run that stopped reporting: it may only finish an apply it already started. */
  recoveryOnly?: boolean;
  /** For the token of an apply run from before runners asked the server before applying. */
  legacyRun?: boolean;
}
