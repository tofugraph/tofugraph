// tofugraph deploy: uploads the Worker to a Cloudflare account with the
// Cloudflare API, applies Durable Object migrations, and enables its
// workers.dev URL.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Cloudflare from "cloudflare";
import { createHash, randomBytes } from "node:crypto";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, DURABLE_OBJECTS, MAIN_MODULE, MIGRATIONS } from "../manifest";
import { UsageError } from "./client";

export interface DeployOptions {
  name: string;
  accountId?: string;
  rotateRootKey: boolean;
  encryption: boolean;
  /** Turn on Workers Logs, so errors can be read later in the dashboard. Default true. */
  logs?: boolean;
  workerPath?: string;
  log: (s: string) => void;
}

export interface DeployResult {
  url: string | null;
  rootKey: string | null;
  encryptionKey: string | null;
  migrations: string[];
}

const ROOT_SECRET = "TOFUGRAPH_ROOT_KEY_SHA256";
const ENCRYPTION_SECRET = "TOFUGRAPH_ENCRYPTION_KEY";

export function newRootKey(): string {
  return "tga_" + randomBytes(32).toString("base64url");
}

/** Returns the migration steps to apply after the script's current migration tag. */
export function pendingMigrations(current: string | undefined | null): typeof MIGRATIONS {
  if (!current) return MIGRATIONS;
  const i = MIGRATIONS.findIndex((m) => m.tag === current);
  if (i < 0) throw new UsageError(`the deployed Worker has migration tag "${current}", which this version of tofugraph does not know; deploy a newer version`);
  return MIGRATIONS.slice(i + 1);
}

async function accountId(cf: Cloudflare, given?: string): Promise<string> {
  if (given) return given;
  const ids: { id: string; name: string }[] = [];
  for await (const a of cf.accounts.list()) ids.push({ id: a.id, name: a.name });
  if (ids.length === 1) return ids[0]!.id;
  if (!ids.length) throw new UsageError("the API token cannot see any account; set CLOUDFLARE_ACCOUNT_ID");
  throw new UsageError(`the API token can see ${ids.length} accounts; set CLOUDFLARE_ACCOUNT_ID to one of:\n${ids.map((a) => `  ${a.id}  ${a.name}`).join("\n")}`);
}

export async function deploy(opts: DeployOptions, env = process.env): Promise<DeployResult> {
  const apiToken = env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) throw new UsageError("set CLOUDFLARE_API_TOKEN to an API token with the Workers Scripts: Edit permission");
  const cf = new Cloudflare({ apiToken });
  const account_id = await accountId(cf, opts.accountId ?? env.CLOUDFLARE_ACCOUNT_ID);

  // Find the deployed script, if any.
  let existing: { migration_tag?: string } | undefined;
  for await (const s of cf.workers.scripts.list({ account_id })) {
    if (s.id === opts.name) existing = s;
  }
  let hasRootSecret = false;
  let hasEncryption = false;
  if (existing) {
    for await (const s of cf.workers.scripts.secrets.list(opts.name, { account_id })) {
      if (s.name === ROOT_SECRET) hasRootSecret = true;
      if (s.name === ENCRYPTION_SECRET) hasEncryption = true;
    }
  }

  const steps = pendingMigrations(existing?.migration_tag);
  const bindings: Cloudflare.Workers.Scripts.ScriptUpdateParams.Metadata["bindings"] = DURABLE_OBJECTS.map((d) => ({
    type: "durable_object_namespace" as const,
    name: d.binding,
    class_name: d.className,
  }));
  let rootKey: string | null = null;
  if (!hasRootSecret || opts.rotateRootKey) {
    rootKey = newRootKey();
    bindings.push({ type: "secret_text", name: ROOT_SECRET, text: createHash("sha256").update(rootKey).digest("hex") });
  }
  let encryptionKey: string | null = null;
  if (!existing && opts.encryption && !hasEncryption) {
    encryptionKey = randomBytes(32).toString("base64");
    bindings.push({ type: "secret_text", name: ENCRYPTION_SECRET, text: encryptionKey });
  }

  const workerPath = opts.workerPath ?? fileURLToPath(new URL("./worker.js", import.meta.url));
  const code = readFileSync(workerPath);
  opts.log(`Uploading ${opts.name} (${Math.round(code.length / 1024)} KiB) to account ${account_id}...`);
  await uploadScript(apiToken, account_id, opts.name, scriptMetadata(bindings, existing?.migration_tag, steps, opts.logs ?? true), code);

  // Serve it on workers.dev.
  let url: string | null = null;
  try {
    await cf.workers.scripts.subdomain.create(opts.name, { account_id, enabled: true });
    const sub = await cf.workers.subdomains.get({ account_id });
    url = `https://${opts.name}.${sub.subdomain}.workers.dev`;
  } catch (e) {
    opts.log(`Could not enable the workers.dev URL (${(e as Error).message}). Set up a workers.dev subdomain or a custom domain in the Cloudflare dashboard.`);
  }
  return { url, rootKey, encryptionKey, migrations: steps.map((m) => m.tag) };
}

/**
 * Binding types the upload keeps from the deployed Worker: its secrets, and the variables set in the dashboard, such
 * as TOFUGRAPH_GITHUB_URL or TOFUGRAPH_TX_TTL_HOURS.
 */
export const KEPT_BINDINGS = ["secret_text", "plain_text", "json"];

/** The metadata of a Worker upload. */
export function scriptMetadata(bindings: unknown[], migrationTag: string | undefined, steps: typeof MIGRATIONS, logs = true) {
  return {
    main_module: MAIN_MODULE,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: [...COMPATIBILITY_FLAGS],
    bindings,
    keep_bindings: [...KEPT_BINDINGS],
    // Workers Logs keeps what the Worker logs, server errors included, for the dashboard. Invocation logs, which
    // record every request's URL and headers, stay off: sign-in links and GitHub's callbacks carry one-time codes in
    // their query strings, which the logs' redaction does not recognise. Query strings are left out of URLs too.
    observability: { enabled: logs, head_sampling_rate: 1, redact_query_string: true, logs: { enabled: logs, invocation_logs: false, head_sampling_rate: 1 } },
    ...(steps.length
      ? {
          migrations: {
            old_tag: migrationTag ?? undefined,
            new_tag: steps[steps.length - 1]!.tag,
            steps: steps.map((m) => ({ new_sqlite_classes: [...m.new_sqlite_classes] })),
          },
        }
      : {}),
  };
}

const API_BASE = "https://api.cloudflare.com/client/v4";

/** The multipart body of a Worker upload: the metadata as JSON, then the module. */
export function scriptUploadBody(metadata: object, code: Uint8Array): FormData {
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append(MAIN_MODULE, new Blob([new Uint8Array(code)], { type: "application/javascript+module" }), MAIN_MODULE);
  return form;
}

/**
 * Uploads the Worker. This calls the API directly: the SDK's
 * workers.scripts.update sends a body the API rejects (error 10021).
 */
export async function uploadScript(apiToken: string, accountId: string, name: string, metadata: object, code: Uint8Array, apiBase = API_BASE): Promise<void> {
  const res = await fetch(`${apiBase}/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${apiToken}` },
    body: scriptUploadBody(metadata, code),
  });
  const body = (await res.json().catch(() => null)) as { success?: boolean; errors?: { code: number; message: string }[] } | null;
  if (!res.ok || !body?.success) {
    const errs = body?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") || `${res.status} ${res.statusText}`;
    throw new Error(`uploading the Worker failed: ${errs}`);
  }
}
