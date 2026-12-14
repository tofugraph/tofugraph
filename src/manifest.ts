// What the Worker needs from Cloudflare. Both `tofugraph deploy` and the
// local server read this, so they always agree.

export const COMPATIBILITY_DATE = "2026-12-01";
export const COMPATIBILITY_FLAGS: string[] = [];
export const MAIN_MODULE = "worker.js";

export const DURABLE_OBJECTS = [
  { binding: "STATE", className: "StateDO" },
  { binding: "TENANT", className: "TenantDO" },
  { binding: "ROOT", className: "RootDO" },
] as const;

/** Durable Object migrations, in order. Never edit a tag that has been released; add a new one. */
export const MIGRATIONS = [{ tag: "v1", new_sqlite_classes: ["StateDO", "TenantDO", "RootDO"] }];
