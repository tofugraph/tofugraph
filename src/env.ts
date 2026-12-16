import type { StateDO } from "./do/state";
import type { TenantDO } from "./do/tenant";
import type { RootDO } from "./do/root";

export interface Env {
  STATE: DurableObjectNamespace<StateDO>;
  TENANT: DurableObjectNamespace<TenantDO>;
  ROOT: DurableObjectNamespace<RootDO>;
  /** SHA-256 (hex) of the root admin key printed by `tofugraph deploy`. */
  TOFUGRAPH_ROOT_KEY_SHA256?: string;
  /** Optional AES-256 key, base64, for encrypting stored state. */
  TOFUGRAPH_ENCRYPTION_KEY?: string;
  /** Largest accepted state upload in bytes. Default 8 MiB. */
  TOFUGRAPH_MAX_STATE_BYTES?: string;
  /** Hours after which an open transaction is aborted. Default 24. */
  TOFUGRAPH_TX_TTL_HOURS?: string;
  /** Seconds a queued pull request run waits to be claimed before it fails. Default 900. */
  TOFUGRAPH_CLAIM_TIMEOUT_SECONDS?: string;
  /** Seconds before a webhook delivery or a workflow dispatch that failed is tried again; doubles with each attempt. Default 60. */
  TOFUGRAPH_EVENT_RETRY_SECONDS?: string;
  /** Seconds a running pull request run may go without a heartbeat before it fails. Default 600. */
  TOFUGRAPH_HEARTBEAT_TIMEOUT_SECONDS?: string;
  /** GitHub web URL, for GitHub Enterprise Server. Default https://github.com. */
  TOFUGRAPH_GITHUB_URL?: string;
  /** GitHub REST API URL. Default https://api.github.com. */
  TOFUGRAPH_GITHUB_API_URL?: string;
  /** Issuer of GitHub Actions OIDC tokens. Default https://token.actions.githubusercontent.com. */
  TOFUGRAPH_GITHUB_OIDC_ISSUER?: string;
}

/**
 * A commit that merges holds several parsed copies of a state at once, and a Durable Object has 128 MB of memory, so
 * states are kept well below what a single parse would allow.
 */
export const DEFAULT_MAX_STATE_BYTES = 8 * 1024 * 1024;

export function maxStateBytes(env: Env): number {
  const n = Number(env.TOFUGRAPH_MAX_STATE_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_STATE_BYTES;
}
