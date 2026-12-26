// The tofugraph command.

import { createHash } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Command, Option } from "commander";
import { refString, txCommand } from "../lib/names";
import { ROLES } from "../lib/roles";
import { openRecovery } from "../lib/recovery";
import { ApiError, type Connection, UsageError, apiStatePath, connect, statePath, tenantOf } from "./client";
import { deploy } from "./deploy";
import { Runner, type Tx, exitCode, readPlanFile, tfCommand } from "./run";
import { Agent, lookupUser } from "./agent";
import { importState } from "./import";
import { executeRun, runRunner, type ClaimedRun } from "./runner";

declare const __VERSION__: string;
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "dev";

const out = (s: string): void => void process.stdout.write(s + "\n");
const err = (s: string): void => void process.stderr.write(s + "\n");
const printJson = (v: unknown): void => out(JSON.stringify(v, null, 2));

/**
 * Reads a file, or stdin for "-". Stdin is read as a stream: a synchronous read fails with EAGAIN when stdin is
 * non-blocking and its writer has not written everything yet.
 */
async function readInput(file: string): Promise<Buffer> {
  if (file !== "-") return readFileSync(file);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Prints rows as aligned columns. */
function table(rows: Record<string, unknown>[], cols: string[]) {
  const cell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  const grid = [cols.map((c) => c.toUpperCase()), ...rows.map((r) => cols.map((c) => cell(r[c])))];
  const widths = cols.map((_, i) => Math.max(...grid.map((g) => g[i]!.length)));
  for (const g of grid) out(g.map((v, i) => (i === g.length - 1 ? v : v.padEnd(widths[i]!))).join("  ").trimEnd());
}

const stateOption = () => new Option("--state <name>", "state as TENANT/STATE[/WORKSPACE] (default: TOFUGRAPH_STATE or the backend address)");
const tenantOption = () => new Option("--tenant <name>", "tenant (default: TOFUGRAPH_TENANT or the selected state's tenant)");
const jsonOption = () => new Option("--json", "print JSON");

function conn(opts: { state?: string }, needState = false): Connection {
  return connect(opts.state, needState);
}

function needState(c: Connection) {
  if (!c.state) throw new UsageError("no state selected: use --state TENANT/STATE[/WORKSPACE]");
  return c.state;
}

function int(name: string) {
  return (v: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new UsageError(`${name} must be a whole number`);
    return n;
  };
}

const program = new Command("tofugraph")
  .description("A state server for OpenTofu and Terraform, on Cloudflare Workers.")
  .version(VERSION, "-v, --version")
  // A command's options end at its subcommand's name, so `resources summary --tenant X` reaches summary, not resources.
  .enablePositionalOptions()
  // Ids made before ids stopped starting with "-" look like options: they go last, after "--".
  .configureOutput({
    outputError: (str, write) =>
      write(
        /unknown option '-[A-Za-z0-9_-]{15}'/.test(str)
          ? `${str}An id that starts with "-" goes last, after "--", for example: tofugraph tx commit --state TENANT/STATE/WORKSPACE -- ID\n`
          : str,
      ),
  })
  .showHelpAfterError()
  .addHelpText(
    "after",
    `
Client commands read TOFUGRAPH_URL and TOFUGRAPH_API_KEY. The state is taken
from --state TENANT/STATE[/WORKSPACE], TOFUGRAPH_STATE, or the working
directory's http backend address. Pass arguments for tofu after "--".`,
  );

// ---- deploy ------------------------------------------------------------------

program
  .command("deploy")
  .description("deploy or update the server in a Cloudflare account (needs CLOUDFLARE_API_TOKEN)")
  .option("--name <name>", "Worker name", "tofugraph")
  .option("--account-id <id>", "Cloudflare account ID (default: CLOUDFLARE_ACCOUNT_ID, or the only account the token can see)")
  .option("--rotate-root-key", "replace the root key; the old one stops working")
  .option("--no-encryption", "on the first deploy, do not create an encryption key for stored state")
  .option("--no-logs", "turn Workers Logs off (each deploy turns them on otherwise)")
  .action(async (o: { name: string; accountId?: string; rotateRootKey?: boolean; encryption: boolean; logs: boolean }) => {
    const r = await deploy({ name: o.name, accountId: o.accountId, rotateRootKey: !!o.rotateRootKey, encryption: o.encryption, logs: o.logs, log: err });
    if (r.migrations.length) err(`Applied Durable Object migrations: ${r.migrations.join(", ")}`);
    out(r.url ? `Deployed: ${r.url}` : "Deployed.");
    if (r.rootKey) {
      out(`\nRoot key (shown once; it can create tenants and admin keys):\n  ${r.rootKey}`);
      out(`\nNext:\n  export TOFUGRAPH_URL=${r.url ?? "<your Worker URL>"}\n  export TOFUGRAPH_API_KEY=${r.rootKey}\n  tofugraph tenants create NAME`);
    }
    if (r.encryptionKey) out(`\nState is encrypted with a key stored as the Worker secret TOFUGRAPH_ENCRYPTION_KEY. Keep a copy somewhere safe:\n  ${r.encryptionKey}`);
  });

// ---- runs ----------------------------------------------------------------------

program
  .command("plan")
  .description("plan in a transaction and reserve the planned changes")
  .addOption(stateOption())
  .option("--out <file>", "where to save the plan", "tofugraph.tfplan")
  .argument("[args...]", "arguments for tofu plan")
  .action(async (args: string[], o: { state?: string; out: string }) => {
    const r = new Runner(conn(o, true), tfCommand(), err);
    await r.plan(o.out, args);
    err(`tofugraph: apply it with: tofugraph apply ${o.out}`);
  });

program
  .command("apply")
  .description("apply a saved plan and commit it, or plan and apply in one go")
  .addOption(stateOption())
  .option("--auto-approve", "apply without asking for confirmation")
  .argument("[plan-and-args...]", "a plan file from tofugraph plan, then arguments for tofu")
  .action(async (rest: string[], o: { state?: string; autoApprove?: boolean }) => {
    if (rest.length && !rest[0]!.startsWith("-")) {
      const planPath = rest[0]!;
      const pf = readPlanFile(planPath);
      // The plan's transaction lives on the server it was planned against. The API key goes only to the server that
      // TOFUGRAPH_URL names, never to a URL read from a file next to the plan.
      const set = (process.env.TOFUGRAPH_URL ?? "").replace(/\/+$/, "");
      const planned = String(pf.url ?? "").replace(/\/+$/, "");
      if (!set) throw new UsageError(`set TOFUGRAPH_URL to the server ${planPath} was planned on (${planned || "unknown"})`);
      if (set !== planned) throw new UsageError(`${planPath} was planned on ${planned || "an unknown server"}, but TOFUGRAPH_URL is ${set}`);
      const c = connect(refString(pf.state), true, { ...process.env, TOFUGRAPH_URL: set });
      await new Runner(c, tfCommand(), err).apply(planPath, pf.tx_id, rest.slice(1), undefined, undefined, true);
      return;
    }
    await new Runner(conn(o, true), tfCommand(), err).planAndApply(rest, !!o.autoApprove);
  });

// ---- queries -------------------------------------------------------------------

const resources = program
  .command("resources")
  .description("search resource instances in one state or across a tenant")
  .addOption(stateOption())
  .addOption(tenantOption())
  .option("--where <expr>", "CEL filter, for example: type == \"aws_instance\" && attrs.instance_type == \"t3.micro\"")
  .option("--type <type>", "resource type")
  .option("--module <module>", "module address (empty string for the root module)")
  .option("--mode <mode>", "managed or data")
  .option("--address <glob>", "address glob (one state only)")
  .option("--states <glob>", "state name glob (tenant search only)")
  .option("--limit <n>", "page size", int("--limit"), 100)
  .option("--all", "fetch every page")
  .option("--show-sensitive", "show sensitive values (needs an applier key)")
  .addOption(jsonOption())
  .action(async (o: Record<string, string | number | boolean | undefined>) => {
    const c = connect(o.state as string | undefined, false);
    const q = new URLSearchParams();
    for (const [flag, param] of [
      ["where", "where"],
      ["type", "type"],
      ["module", "module"],
      ["mode", "mode"],
      ["address", "address"],
      ["states", "state"],
    ] as const) {
      if (o[flag] !== undefined) q.set(param, String(o[flag]));
    }
    q.set("limit", String(o.limit));
    if (o.showSensitive) q.set("show_sensitive", "true");
    const oneState = !!c.state && !o.tenant;
    const path = oneState ? `${apiStatePath(c.state!)}/resources` : `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant as string | undefined, c))}/resources`;
    const items: Record<string, unknown>[] = [];
    for (;;) {
      const page = await c.client.json<{ resources: Record<string, unknown>[]; next?: string }>("GET", `${path}?${q}`);
      items.push(...page.resources);
      if (!o.all || !page.next) {
        if (page.next && !o.json) err(`(more results: use --all)`);
        break;
      }
      q.set(oneState ? "after" : "cursor", page.next);
    }
    if (o.json) return printJson(items);
    table(
      items.map((i) => ({ ...i, state: `${i.state}/${i.workspace}` })),
      oneState ? ["key", "type", "provider"] : ["state", "key", "type"],
    );
  });

resources
  .command("summary")
  .description("count managed instances by type, module, provider and state")
  .addOption(stateOption())
  .addOption(tenantOption())
  .option("--states <glob>", "state name glob (tenant summary only)")
  .addOption(jsonOption())
  .action(async (o: { state?: string; tenant?: string; states?: string; json?: boolean }) => {
    const c = connect(o.state, false);
    const oneState = !!c.state && !o.tenant;
    let s: Record<string, unknown>;
    if (oneState) s = await c.client.json<Record<string, unknown>>("GET", `${apiStatePath(c.state!)}/summary`);
    else {
      // A large tenant answers in pages, each counting the states after the one the last page ended on.
      const base = `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/resources/summary`;
      s = {};
      for (let after: string | null = null; ; ) {
        const q = new URLSearchParams();
        if (o.states) q.set("state", o.states);
        if (after) q.set("after", after);
        const page = await c.client.json<Record<string, unknown>>("GET", `${base}${q.size ? `?${q}` : ""}`);
        s = addSummaryPages(s, page);
        if (typeof page.next !== "string" || page.next === after) break;
        after = page.next;
      }
    }
    if (o.json) return printJson(s);
    out(`${s.instances} managed instances`);
    // States the server could not count are left out of the sums; say so rather than show a partial total as whole.
    const incomplete = (s.incomplete as { state: string; workspace: string; error: string }[] | undefined) ?? [];
    const more = Number(s.incomplete_more ?? 0);
    if (incomplete.length || more) {
      err(`tofugraph: ${incomplete.length + more} states are not counted in these numbers:`);
      for (const i of incomplete) err(`  ${i.state}/${i.workspace}: ${i.error}`);
      if (more) err(`  and ${more} more`);
    }
    for (const k of ["by_state", "by_type", "by_module", "by_provider"]) {
      const m = s[k] as Record<string, number> | undefined;
      if (!m || !Object.keys(m).length) continue;
      out(`\n${k.slice(3)}:`);
      for (const [n, v] of Object.entries(m).sort((a, b) => b[1] - a[1])) out(`  ${String(v).padStart(6)}  ${n || "(root)"}`);
    }
  });

program
  .command("blast-radius")
  .description("list the resources that depend on a resource, directly or indirectly")
  .argument("<address>", "resource address, for example aws_vpc.main")
  .addOption(stateOption())
  .addOption(jsonOption())
  .action(async (address: string, o: { state?: string; json?: boolean }) => {
    const c = conn(o, true);
    const r = await c.client.json<{ address: string; dependents: Record<string, unknown>[] }>("GET", `${apiStatePath(c.state!)}/blast-radius?address=${encodeURIComponent(address)}`);
    if (o.json) return printJson(r);
    if (!r.dependents.length) return out(`Nothing depends on ${r.address}.`);
    table(r.dependents, Object.keys(r.dependents[0]!));
  });

// ---- states --------------------------------------------------------------------

const states = program.command("states").description("list, inspect, import, export and delete states");

states
  .command("list")
  .description("list the states of a tenant")
  .addOption(tenantOption())
  .option("--deleted", "include deleted states")
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; deleted?: boolean; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ states: Record<string, unknown>[] }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/states${o.deleted ? "?deleted=true" : ""}`);
    if (o.json) return printJson(r.states);
    table(r.states, ["state", "workspace", "revision", "serial", "instances", "updated_at"]);
  });

states
  .command("show")
  .description("show a state's metadata")
  .addOption(stateOption())
  .addOption(jsonOption())
  .action(async (o: { state?: string; json?: boolean }) => {
    const c = conn(o, true);
    const m = await c.client.json<Record<string, unknown>>("GET", `${apiStatePath(c.state!)}/meta`);
    if (o.json) return printJson(m);
    for (const [k, v] of Object.entries(m)) out(`${k.padEnd(18)} ${v === null ? "" : typeof v === "object" ? JSON.stringify(v) : v}`);
  });

states
  .command("revisions")
  .description("list a state's revisions, newest first")
  .addOption(stateOption())
  .option("--limit <n>", "how many", int("--limit"), 20)
  .option("--before <n>", "revisions before this one", int("--before"))
  .addOption(jsonOption())
  .action(async (o: { state?: string; limit: number; before?: number; json?: boolean }) => {
    const c = conn(o, true);
    const q = new URLSearchParams({ limit: String(o.limit) });
    if (o.before) q.set("before", String(o.before));
    const r = await c.client.json<{ revisions: Record<string, unknown>[] }>("GET", `${apiStatePath(c.state!)}/revisions?${q}`);
    if (o.json) return printJson(r.revisions);
    table(r.revisions, ["number", "serial", "size", "actor", "tx_id", "created_at"]);
  });

states
  .command("outputs")
  .description("show a state's outputs")
  .addOption(stateOption())
  .option("--show-sensitive", "show sensitive values (needs an applier key)")
  .action(async (o: { state?: string; showSensitive?: boolean }) => {
    const c = conn(o, true);
    printJson(await c.client.json("GET", `${apiStatePath(c.state!)}/outputs${o.showSensitive ? "?show_sensitive=true" : ""}`));
  });

states
  .command("diff")
  .description("list the instances that changed between two revisions")
  .addOption(stateOption())
  .option("--from <n>", "older revision (default: the one before --to)", int("--from"))
  .option("--to <n>", "newer revision (default: the latest)", int("--to"))
  .addOption(jsonOption())
  .action(async (o: { state?: string; from?: number; to?: number; json?: boolean }) => {
    const c = conn(o, true);
    const q = new URLSearchParams();
    if (o.from !== undefined) q.set("from", String(o.from));
    if (o.to !== undefined) q.set("to", String(o.to));
    const r = await c.client.json<{ from: number; to: number; changes: { key: string; action: string }[] }>("GET", `${apiStatePath(c.state!)}/diff?${q}`);
    if (o.json) return printJson(r);
    out(`revision ${r.from} -> ${r.to}: ${r.changes.length} changes`);
    for (const ch of r.changes) out(`  ${ch.action.padEnd(8)} ${ch.key}`);
  });

states
  .command("export")
  .description("write a state (or an older revision) to stdout")
  .addOption(stateOption())
  .option("--revision <n>", "revision number", int("--revision"))
  .action(async (o: { state?: string; revision?: number }) => {
    const c = conn(o, true);
    const body = o.revision ? await c.client.text("GET", `${apiStatePath(c.state!)}/revisions/${o.revision}`) : await c.client.text("GET", statePath(c.state!));
    process.stdout.write(body);
  });

states
  .command("import")
  .description("upload a .tfstate file as the state's next revision")
  .argument("<file>", "state file, or - for stdin")
  .addOption(stateOption())
  .option("--force", "replace the current state even with an older one, or one of another lineage")
  .action(async (file: string, o: { state?: string; force?: boolean }) => {
    const c = conn(o, true);
    const data = new Uint8Array(await readInput(file));
    const m = await importState(c, file === "-" ? "the input" : file, data, !!o.force, err);
    err(`Imported ${refString(c.state!)} as revision ${m.revision} (${m.instances} instances).`);
  });

states
  .command("delete")
  .description("delete a state (its revisions are kept until retention removes them)")
  .addOption(stateOption())
  .requiredOption("--yes", "confirm")
  .action(async (o: { state?: string }) => {
    const c = conn(o, true);
    await c.client.request("DELETE", statePath(c.state!));
    err(`Deleted ${refString(c.state!)}.`);
  });

states
  .command("lock")
  .description("show who holds a state's lock")
  .addOption(stateOption())
  .action(async (o: { state?: string }) => {
    const c = conn(o, true);
    try {
      printJson(await c.client.json("GET", `${apiStatePath(c.state!)}/lock`));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return out("not locked");
      throw e;
    }
  });

// ---- transactions --------------------------------------------------------------

const tx = program.command("tx").description("inspect and abort transactions");
const txPath = (c: Connection, id = "", rest = "") => `${apiStatePath(needState(c))}/transactions${id ? "/" + encodeURIComponent(id) : ""}${rest}`;

tx.command("list")
  .description("list a state's transactions")
  .addOption(stateOption())
  .option("--status <status>", "open, committed, aborted or expired")
  .addOption(jsonOption())
  .action(async (o: { state?: string; status?: string; json?: boolean }) => {
    const c = conn(o, true);
    const r = await c.client.json<{ transactions: Tx[] }>("GET", txPath(c) + (o.status ? `?status=${encodeURIComponent(o.status)}` : ""));
    if (o.json) return printJson(r.transactions);
    table(
      r.transactions.map((t) => ({ ...t, intent: t.intent?.length ?? "", changes: t.changes.length })),
      ["id", "status", "base_revision", "revision", "intent", "changes", "actor", "created_at", "attention"],
    );
  });

tx.command("show")
  .description("show a transaction, with its log")
  .argument("<id>")
  .addOption(stateOption())
  .action(async (id: string, o: { state?: string }) => {
    const c = conn(o, true);
    printJson(await c.client.json("GET", txPath(c, id)));
  });

tx.command("abort")
  .description("abort an open transaction and release its reservations")
  .argument("<id>")
  .addOption(stateOption())
  .option("--reason <text>", "why, for the transaction's log")
  .option("--discard-state", "also abort a transaction that an apply may have changed (needs an applier key); its state stays readable for 30 days")
  .action(async (id: string, o: { state?: string; reason?: string; discardState?: boolean }) => {
    const c = conn(o, true);
    await c.client.json("POST", txPath(c, id, "/abort"), { reason: o.reason ?? null, discard_state: !!o.discardState });
    err(`Aborted ${id}.`);
  });

tx.command("commit")
  .description("commit an open transaction, for example one whose apply job stopped reporting")
  .argument("<id>")
  .addOption(stateOption())
  .action(async (id: string, o: { state?: string }) => {
    const c = conn(o, true);
    const t = await c.client.json<Tx>("POST", txPath(c, id, "/commit"));
    err(t.revision ? `Committed ${id} as revision ${t.revision}.` : `Committed ${id} with no state changes.`);
  });

tx.command("state")
  .description("write the state a transaction holds to stdout")
  .argument("<id>")
  .addOption(stateOption())
  .option("--unsaved", "the state its apply wrote but the server did not take, which is kept with the transaction")
  .action(async (id: string, o: { state?: string; unsaved?: boolean }) => {
    const c = conn(o, true);
    const res = await c.client.request("GET", txPath(c, id, o.unsaved ? "/unsaved-state" : "/state"));
    if (!res.body) return;
    const want = res.headers.get("x-tofugraph-sha256");
    const hash = createHash("sha256");
    for await (const chunk of res.body) {
      hash.update(chunk);
      process.stdout.write(chunk);
    }
    // A download that was cut short, or that took parts of two states, must not pass for the state that was kept.
    const got = hash.digest("hex");
    if (want && got !== want) {
      throw new Error(`the downloaded state (sha256 ${got}) is not the one the server holds (sha256 ${want}); download it again`);
    }
  });

tx.command("recover")
  .description("decrypt the copy of a state that a workflow kept as an artifact because the server took none")
  .argument("<id>")
  .argument("<file>", "the encrypted copy, from the tofugraph-recovery artifact")
  .addOption(stateOption())
  .option("--out <path>", "where to write the state", "recovered.tfstate")
  .action(async (id: string, file: string, o: { state?: string; out: string }) => {
    const c = conn(o, true);
    const { recovery_key } = await c.client.json<{ recovery_key: string }>("GET", txPath(c, id, "/recovery-key"));
    const state = await openRecovery(Buffer.from(recovery_key, "base64"), id, readFileSync(file));
    // The state may hold secrets; it is never written over another file.
    writeFileSync(o.out, state, { mode: 0o600, flag: "wx" });
    err(
      `Wrote the state of transaction ${id} to ${o.out}. Write it to the transaction, for example with a backend address that uses the password KEY#${id}, then run ${txCommand("commit", id)}.`,
    );
  });

// ---- tenants and keys ----------------------------------------------------------

const tenants = program.command("tenants").description("list and create tenants (create needs the root key)");
tenants
  .command("list")
  .addOption(jsonOption())
  .action(async (o: { json?: boolean }) => {
    const r = await connect(undefined, false).client.json<{ tenants: Record<string, unknown>[] }>("GET", "/api/v1/tenants");
    if (o.json) return printJson(r.tenants);
    table(r.tenants, ["name", "created_at", "created_by"]);
  });
tenants
  .command("create")
  .argument("<name>")
  .action(async (name: string) => {
    await connect(undefined, false).client.json("POST", "/api/v1/tenants", { name });
    err(`Created tenant ${name}. Create a key for it with: tofugraph keys create --tenant ${name} --name NAME --role admin`);
  });

const keys = program.command("keys").description("manage a tenant's API keys");
keys
  .command("list")
  .addOption(tenantOption())
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ keys: Record<string, unknown>[] }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/keys`);
    if (o.json) return printJson(r.keys);
    table(r.keys, ["id", "name", "role", "states", "repos", "created_at", "created_by"]);
  });
keys
  .command("create")
  .addOption(tenantOption())
  .requiredOption("--name <name>", "what the key is for, for example ci or alice")
  .addOption(new Option("--role <role>", "what the key may do").choices([...ROLES]))
  .option("--states <globs...>", "limit the key to these state name globs")
  .option("--agent", "a key for tofugraph agent, which can only claim pull request runs")
  .option("--repos <globs...>", "with --agent: the repositories, as OWNER/REPO globs, whose runs the agent takes (default: all)")
  .action(async (o: { tenant?: string; name: string; role?: string; states?: string[]; agent?: boolean; repos?: string[] }) => {
    if (o.agent ? o.role || o.states : !o.role) throw new UsageError(o.agent ? "agent keys take --repos, not --role or --states" : "pass --role, or --agent for an agent key");
    if (o.repos && !o.agent) throw new UsageError("--repos is for agent keys; add --agent");
    const c = connect(undefined, false);
    const r = await c.client.json<{ key: { id: string }; secret: string }>("POST", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/keys`, {
      name: o.name,
      role: o.agent ? "agent" : o.role,
      states: o.states ?? null,
      repos: o.repos ?? null,
    });
    err(`Created key ${r.key.id}. The secret is shown once:`);
    out(r.secret);
  });
keys
  .command("delete")
  .argument("<id>")
  .addOption(tenantOption())
  .action(async (id: string, o: { tenant?: string }) => {
    const c = connect(undefined, false);
    await c.client.request("DELETE", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/keys/${encodeURIComponent(id)}`);
    err(`Deleted key ${id}.`);
  });

const adminKeys = program.command("admin-keys").description("manage admin keys, which can reach every tenant (needs the root key)");
adminKeys
  .command("list")
  .addOption(jsonOption())
  .action(async (o: { json?: boolean }) => {
    const r = await connect(undefined, false).client.json<{ keys: Record<string, unknown>[] }>("GET", "/api/v1/admin-keys");
    if (o.json) return printJson(r.keys);
    table(r.keys, ["id", "name", "created_at", "created_by"]);
  });
adminKeys
  .command("create")
  .requiredOption("--name <name>")
  .action(async (o: { name: string }) => {
    const r = await connect(undefined, false).client.json<{ key: { id: string }; secret: string }>("POST", "/api/v1/admin-keys", { name: o.name });
    err(`Created admin key ${r.key.id}. The secret is shown once:`);
    out(r.secret);
  });
adminKeys
  .command("delete")
  .argument("<id>")
  .action(async (id: string) => {
    await connect(undefined, false).client.request("DELETE", `/api/v1/admin-keys/${encodeURIComponent(id)}`);
    err(`Deleted admin key ${id}.`);
  });

// ---- retention and audit -------------------------------------------------------

const retention = program.command("retention").description("show or set how long revisions are kept, per tenant or per state");
retention
  .command("get")
  .addOption(stateOption())
  .addOption(tenantOption())
  .action(async (o: { state?: string; tenant?: string }) => {
    const c = connect(o.state, false);
    const path = o.state ? `${apiStatePath(c.state!)}/retention` : `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/retention`;
    printJson(await c.client.json("GET", path));
  });
retention
  .command("set")
  .description("set a policy: revisions older than --max-days, or older than --keep-days and beyond the newest --keep-versions, are deleted; a revision's age counts from when it was replaced or its state was deleted; for a tenant this replaces the policy, for a state the fields not given follow the tenant")
  .addOption(stateOption())
  .addOption(tenantOption())
  .option("--keep-days <n>", "keep every revision younger than this", int("--keep-days"))
  .option("--keep-versions <n>", "beyond --keep-days, keep this many of the newest revisions", int("--keep-versions"))
  .option("--max-days <n>", "delete every revision older than this", int("--max-days"))
  .option("--clear", "remove the policy (a state then follows its tenant; a tenant keeps everything)")
  .action(async (o: { state?: string; tenant?: string; keepDays?: number; keepVersions?: number; maxDays?: number; clear?: boolean }) => {
    const c = connect(o.state, false);
    const path = o.state ? `${apiStatePath(c.state!)}/retention` : `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/retention`;
    // Only the fields given: a state's override leaves the others to its tenant.
    const fields = { keep_days: o.keepDays, keep_versions: o.keepVersions, max_days: o.maxDays };
    const policy = o.clear ? null : Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (policy && Object.keys(policy).length === 0) throw new UsageError("give --keep-days, --keep-versions or --max-days, or --clear");
    printJson(await c.client.json("PUT", path, policy));
  });

program
  .command("audit")
  .description("show a tenant's audit log, newest first")
  .addOption(tenantOption())
  .option("--limit <n>", "how many", int("--limit"), 50)
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; limit: number; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ events: Record<string, unknown>[] }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/audit?limit=${o.limit}`);
    if (o.json) return printJson(r.events);
    table(r.events, ["time", "actor", "action", "target", "detail"]);
  });

// ---- pull requests ---------------------------------------------------------------

program
  .command("runner")
  .description("run one pull request plan or apply inside a GitHub Actions job (used by the workflow and by tofugraph agent)")
  .option("--run <tenant/id>", "the run (default: TOFUGRAPH_RUN)")
  .addOption(new Option("--claimed <file>", "a run tofugraph agent claimed").hideHelp())
  .action(async (o: { run?: string; claimed?: string }) => {
    const url = process.env.TOFUGRAPH_URL;
    if (!url) throw new UsageError("set TOFUGRAPH_URL to the server's URL");
    if (o.claimed) {
      // tofugraph agent passes the claim on stdin and runs this in its own process group. Signals
      // that stop the agent must not stop a plan or apply halfway; the agent waits for it instead.
      const claimed = JSON.parse((await readInput(o.claimed)).toString("utf8")) as ClaimedRun;
      if (o.claimed !== "-") rmSync(o.claimed);
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => err(`tofugraph runner: ignoring ${sig}; the run continues`));
      return executeRun(claimed, { url, log: err, verifyCheckout: false });
    }
    const run = o.run ?? process.env.TOFUGRAPH_RUN;
    if (!run) throw new UsageError("set TOFUGRAPH_RUN or pass --run");
    await runRunner({ url, run, log: err });
  });

program
  .command("agent")
  .description("run pull request plans and applies on this machine, for repositories with runner: agent")
  .option("--key-file <file>", "a file holding the agent key (default: TOFUGRAPH_AGENT_KEY_FILE)")
  .option("--concurrency <n>", "how many runs at once", int("--concurrency"), 2)
  .option("--work-dir <dir>", "where runs are checked out (default: the system's temporary directory)")
  .option("--run-as <user>", "start each run as this user, so pull request code cannot read the agent key; the agent must run as root")
  .action(async (o: { keyFile?: string; concurrency: number; workDir?: string; runAs?: string }) => {
    const url = process.env.TOFUGRAPH_URL;
    if (!url) throw new UsageError("set TOFUGRAPH_URL to the server's URL");
    // The key is read from a file, never from the command line or the environment, where
    // other processes could read it.
    const file = o.keyFile ?? process.env.TOFUGRAPH_AGENT_KEY_FILE;
    if (!file) throw new UsageError("pass --key-file or set TOFUGRAPH_AGENT_KEY_FILE to a file holding an agent key");
    if (process.platform !== "win32" && statSync(file).mode & 0o077) err(`tofugraph agent: warning: ${file} can be read by other users; chmod 600 it`);
    const key = readFileSync(file, "utf8").trim();
    const agent = new Agent({ url, key, concurrency: o.concurrency, workDir: o.workDir, runAs: o.runAs ? lookupUser(o.runAs) : undefined, log: err });
    await agent.start();
    let signals = 0;
    const stop = (sig: string) => {
      if (++signals > 1) {
        err("tofugraph agent: quitting; runs in progress continue on their own and report when they finish");
        process.exit(130);
      }
      err(`tofugraph agent: ${sig}: waiting for ${agent.running} run(s) in progress; send it again to quit now`);
      void agent.stop();
    };
    process.on("SIGINT", () => stop("SIGINT"));
    process.on("SIGTERM", () => stop("SIGTERM"));
    // Resolves after a signal and the runs in progress; rejects when the server refuses the key.
    await agent.done;
  });

program
  .command("agents")
  .description("list a tenant's self-hosted agents")
  .addOption(tenantOption())
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ agents: Record<string, unknown>[] }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/agents`);
    if (o.json) return printJson(r.agents);
    table(r.agents, ["id", "name", "connections", "running", "last_seen"]);
  });

const github = program.command("github").description("connect GitHub for pull request plans and applies");
github
  .command("setup")
  .description("create the GitHub App for this server (needs the root key); prints a link to open in a browser")
  .requiredOption("--name <name>", "the App's name, unique on GitHub, for example tofugraph-acme")
  .option("--org <org>", "create the App in this organization instead of your user account")
  .option("--public", "let other accounts install the App, for tenants in other organizations")
  .option("--replace", "replace the App this server has; every installation must then be linked again")
  .action(async (o: { name: string; org?: string; public?: boolean; replace?: boolean }) => {
    const r = await connect(undefined, false).client.json<{ url: string }>("POST", "/api/v1/github/setup", { name: o.name, org: o.org, public: !!o.public, replace: !!o.replace });
    err("Open this link within 10 minutes to create the App on GitHub:");
    out(r.url);
  });
github
  .command("install")
  .description("install the GitHub App for a tenant (needs an admin key); prints a link to open in a browser")
  .addOption(tenantOption())
  .requiredOption("--account <name>", "the GitHub user or organization to install the App on")
  .action(async (o: { tenant?: string; account: string }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ url: string }>("POST", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/github/install`, { account: o.account });
    err("Open this link within 10 minutes and pick the repositories to connect:");
    out(r.url);
  });
github
  .command("status")
  .description("show the GitHub App and a tenant's installations")
  .addOption(tenantOption())
  .action(async (o: { tenant?: string }) => {
    const c = connect(undefined, false);
    printJson(await c.client.json("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/github`));
  });
github
  .command("workflow")
  .description("print the workflow file that runs plans and applies, to commit to each repository")
  .addOption(tenantOption())
  .action(async (o: { tenant?: string }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ path: string; content: string }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/github/workflow`);
    err(`Save this as ${r.path} on the default branch:\n`);
    process.stdout.write(r.content);
  });

const runs = program.command("runs").description("show pull request runs");
runs
  .command("list")
  .addOption(tenantOption())
  .option("--repo <owner/name>", "only this repository")
  .option("--pr <number>", "only this pull request", int("--pr"))
  .option("--limit <n>", "how many", int("--limit"), 50)
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; repo?: string; pr?: number; limit: number; json?: boolean }) => {
    const c = connect(undefined, false);
    const q = new URLSearchParams({ limit: String(o.limit) });
    if (o.repo) q.set("repo", o.repo);
    if (o.pr !== undefined) q.set("pr", String(o.pr));
    const r = await c.client.json<{ runs: Record<string, unknown>[] }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/runs?${q}`);
    if (o.json) return printJson(r.runs);
    table(
      r.runs.map((x) => ({ ...x, pr: `${x.repo}#${x.number}`, sha: String(x.sha).slice(0, 7) })),
      ["id", "pr", "project", "command", "executor", "status", "sha", "actor", "created_at"],
    );
  });
runs
  .command("show")
  .argument("<id>")
  .addOption(tenantOption())
  .action(async (id: string, o: { tenant?: string }) => {
    const c = connect(undefined, false);
    printJson(await c.client.json("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/runs/${encodeURIComponent(id)}`));
  });

const config = program.command("config").description("show or change a tenant's pull request settings");
config
  .command("get")
  .addOption(tenantOption())
  .action(async (o: { tenant?: string }) => {
    const c = connect(undefined, false);
    printJson((await c.client.json<{ config: unknown }>("GET", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/orchestration`)).config);
  });
config
  .command("set")
  .description("replace the settings with a JSON object, from a file or - for stdin")
  .addOption(tenantOption())
  .argument("<file>")
  .action(async (file: string, o: { tenant?: string }) => {
    const c = connect(undefined, false);
    const text = (await readInput(file)).toString("utf8");
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new UsageError(`${file} is not valid JSON`);
    }
    printJson((await c.client.json<{ config: unknown }>("PUT", `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/orchestration`, v)).config);
  });

// ---- passkeys ------------------------------------------------------------------

const passkeys = program.command("passkeys").description("manage the passkeys that confirm a tenant's applies");
const passkeysPath = (o: { tenant?: string }, c: Connection) => `/api/v1/tenants/${encodeURIComponent(tenantOf(o.tenant, c))}/passkeys`;
passkeys
  .command("list")
  .addOption(tenantOption())
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ passkeys: Record<string, unknown>[] }>("GET", passkeysPath(o, c));
    if (o.json) return printJson(r.passkeys);
    table(r.passkeys, ["id", "name", "github", "admin", "rp_id", "created_at", "last_used_at", "created_by"]);
  });
passkeys
  .command("add")
  .description("print a link that registers a passkey (the first one needs the root key)")
  .addOption(tenantOption())
  .option("--name <name>", "whose passkey it is, or on which device, for example alice-laptop (default: the GitHub user)")
  .option("--github <login>", "the GitHub user it belongs to, who signs in to GitHub to register it")
  .action(async (o: { tenant?: string; name?: string; github?: string }) => {
    if (o.name === undefined && o.github === undefined) throw new UsageError("give --name, --github or both");
    const c = connect(undefined, false);
    const r = await c.client.json<{ url: string }>("POST", passkeysPath(o, c), { name: o.name, github: o.github });
    err("Open this link within 10 minutes, in the browser that will use the passkey. It works once:");
    out(r.url);
  });
passkeys
  .command("link")
  .description("print a link that ties a registered passkey to its owner's GitHub account")
  .argument("<id>")
  .addOption(tenantOption())
  .action(async (id: string, o: { tenant?: string }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ url: string }>("POST", `${passkeysPath(o, c)}/${encodeURIComponent(id)}/link`);
    err("The passkey's owner opens this link within 10 minutes, signs in to GitHub and uses that passkey:");
    out(r.url);
  });
passkeys
  .command("admin")
  .description("make a passkey an administrator's, which invites and removes people on the page that lists who has access (root key)")
  .argument("<id>")
  .addOption(tenantOption())
  .option("--remove", "make it an administrator's no longer")
  .action(async (id: string, o: { tenant?: string; remove?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ passkey: { name: string }; url: string }>("PUT", `${passkeysPath(o, c)}/${encodeURIComponent(id)}/admin`, { admin: !o.remove });
    if (o.remove) return err(`Passkey ${r.passkey.name} is no longer an administrator's.`);
    err(`Passkey ${r.passkey.name} is an administrator's now. It invites and removes people here:`);
    out(r.url);
  });
passkeys
  .command("invite")
  .description("invite someone to make a passkey on their own device, which you then approve with yours")
  .addOption(tenantOption())
  .requiredOption("--github <login>", "the GitHub user to invite")
  .option("--name <name>", "a name for the passkey (default: the GitHub user)")
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; github: string; name?: string; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ id: string; url: string; approve_url: string; expires_at: string }>("POST", `${passkeysPath(o, c)}/invitations`, { github: o.github, name: o.name });
    if (o.json) return printJson(r);
    const who = `@${o.github.replace(/^@/, "")}`;
    out(`Send this link to ${who}. It works once, for 24 hours, and only for that GitHub account:\n${r.url}\n`);
    out(`Then open this link yourself, to approve the passkey with yours. ${who} tells you a code, and the page must show the same one:\n${r.approve_url}`);
  });
passkeys
  .command("invitations")
  .description("list the invitations that wait to be used or approved")
  .addOption(tenantOption())
  .addOption(jsonOption())
  .action(async (o: { tenant?: string; json?: boolean }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ invitations: Record<string, unknown>[] }>("GET", `${passkeysPath(o, c)}/invitations`);
    if (o.json) return printJson(r.invitations);
    table(r.invitations, ["id", "name", "github", "used", "expires_at", "created_by"]);
  });
passkeys
  .command("remove")
  .description("remove a passkey or an invitation; for a passkey, without the root key, print a link that removes it once a passkey is used")
  .argument("<id>")
  .addOption(tenantOption())
  .action(async (id: string, o: { tenant?: string }) => {
    const c = connect(undefined, false);
    const r = await c.client.json<{ url: string } | undefined>("DELETE", `${passkeysPath(o, c)}/${encodeURIComponent(id)}`);
    if (!r) return err(`Removed ${id}.`);
    err("Open this link within 10 minutes and use a registered passkey to remove it:");
    out(r.url);
  });

program
  .command("whoami")
  .description("show the API key in use")
  .action(async () => printJson(await connect(undefined, false).client.json("GET", "/api/v1/whoami")));

/** Adds a page of a tenant summary to the pages before it. */
function addSummaryPages(sum: Record<string, unknown>, page: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...sum };
  out.instances = Number(sum.instances ?? 0) + Number(page.instances ?? 0);
  for (const k of ["by_state", "by_type", "by_module", "by_provider"]) {
    const m: Record<string, number> = { ...((sum[k] as Record<string, number> | undefined) ?? {}) };
    for (const [n, c] of Object.entries((page[k] as Record<string, number> | undefined) ?? {})) m[n] = (m[n] ?? 0) + c;
    out[k] = m;
  }
  const incomplete = [...((sum.incomplete as unknown[] | undefined) ?? []), ...((page.incomplete as unknown[] | undefined) ?? [])];
  const more = Number(sum.incomplete_more ?? 0) + Number(page.incomplete_more ?? 0);
  if (incomplete.length) out.incomplete = incomplete;
  if (more) out.incomplete_more = more;
  delete out.next;
  return out;
}

try {
  await program.parseAsync(process.argv);
} catch (e) {
  err(`tofugraph: ${e instanceof Error ? e.message : String(e)}`);
  if (process.env.TOFUGRAPH_DEBUG && e instanceof Error && !(e instanceof UsageError) && !(e instanceof ApiError)) err(e.stack ?? "");
  process.exit(exitCode(e));
}
