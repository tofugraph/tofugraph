# Tofugraph

Tofugraph is a state server for [OpenTofu](https://opentofu.org) and Terraform
that runs on [Cloudflare Workers](https://developers.cloudflare.com/workers/)
in your own Cloudflare account. It works on the Workers Free plan.

- **A standard `http` backend.** Point `tofu` or `terraform` at it with no
  plugins or wrappers. State locking, every revision kept, gzip and optional
  AES-256-GCM encryption at rest.
- **Resource-level transactions.** Runs started with `tofugraph plan` and
  `tofugraph apply` reserve only the resource instances their plan changes,
  so two runs that touch different resources of one state can plan and apply
  at the same time. Each commit merges the changed instances into the latest
  state and refuses with a clear conflict list when someone else changed the
  same instance.
- **Pull requests.** Plans and applies from GitHub pull requests, run by
  GitHub Actions in your repositories or by self-hosted agents on your own
  machines. Pull requests that change different resources plan and apply in
  parallel, with no directory locks. Applies can require a person's passkey,
  such as Touch ID, for exactly the plan they reviewed.
- **State queries.** Search resource instances across every state of a
  tenant with [CEL](https://cel.dev) filters, count them by type, module and
  provider, diff revisions, and list what depends on a resource. AI agents
  can do the same with a key that never sees a secret.
- **Teams.** Many tenants in one deployment, API keys with roles (querier,
  viewer, planner, applier, admin) that can be limited to some states, an
  audit log, and retention policies for old revisions.

## Quick start

You need Node.js 22.19 or later and a Cloudflare account.

1. Run the `tofugraph` command with `npx`, which fetches the
   `@tofugraph/cli` package from npm:

   ```sh
   npx @tofugraph/cli --help
   ```

   Or install it with `npm install -g @tofugraph/cli`, which adds the
   `tofugraph` command that the examples below use; with `npx`, write
   `npx @tofugraph/cli` in its place. Pull request jobs need no install:
   they download the runner from your server.

2. Create a Cloudflare API token with the **Workers Scripts: Edit**
   permission, and deploy:

   ```sh
   export CLOUDFLARE_API_TOKEN=...
   npx @tofugraph/cli deploy
   ```

   `deploy` uploads the Worker, creates its Durable Objects, turns on its
   `workers.dev` URL and Workers Logs (`--no-logs` leaves logs off), and
   prints a root key and, on the first deploy, the key that encrypts stored
   state, each only once.
   Set `CLOUDFLARE_ACCOUNT_ID` if the token can see more than one account.

   Tofugraph reads every secret from the environment: the Cloudflare token
   for `deploy`, and `TOFUGRAPH_API_KEY` for the other commands. Keep the
   token, the root key and the encryption key in a secret manager, and
   have it put them in the environment of the commands that need them, for
   example with its command line tool, rather than in your shell history.

   To upgrade, deploy the new release. The root key and encryption key are
   kept:

   ```sh
   npx @tofugraph/cli@latest deploy
   ```

   Then print the pull request workflow again for each repository that uses
   it, and upgrade any self-hosted agents (see
   [docs/pull-requests.md](docs/pull-requests.md)).

3. Create a tenant and an API key:

   ```sh
   export TOFUGRAPH_URL=https://tofugraph.<your-subdomain>.workers.dev
   export TOFUGRAPH_API_KEY=...   # the root key, from your secret manager
   tofugraph tenants create acme
   tofugraph keys create --tenant acme --name ci --role applier
   ```

4. Use it as the backend of a configuration:

   ```hcl
   terraform {
     backend "http" {
       address        = "https://tofugraph.<your-subdomain>.workers.dev/acme/network"
       lock_address   = "https://tofugraph.<your-subdomain>.workers.dev/acme/network/lock"
       unlock_address = "https://tofugraph.<your-subdomain>.workers.dev/acme/network/lock"
       username       = "tofugraph"
     }
   }
   ```

   ```sh
   export TF_HTTP_PASSWORD=<tenant key>
   tofu init
   tofu apply
   ```

   The address is `/{tenant}/{state}` for the `default` workspace, or
   `/{tenant}/{state}/{workspace}`. To move an existing state, run
   `tofu init -migrate-state` after changing the backend block.

## Parallel runs

Plain `tofu apply` takes the state lock as usual. To let runs that change
different resources proceed together, run them through the CLI:

```sh
export TOFUGRAPH_URL=... TOFUGRAPH_API_KEY=<applier key>
tofugraph plan --out plan.tfplan -- -var-file=prod.tfvars
tofugraph apply plan.tfplan
```

`plan` opens a transaction, runs `tofu plan`, and reserves the instances the
plan changes. A second plan that wants any of them is refused at once. `apply`
applies the saved plan and commits the transaction. `tofugraph apply
--auto-approve` does both in one step. The state is taken from `--state`,
`TOFUGRAPH_STATE`, or the backend address recorded by `tofu init`. The
binary is `TF_CMD`, or `tofu`, or `terraform`.

See [docs/transactions.md](docs/transactions.md) for how commits are
checked and merged.

## Pull requests

Connect GitHub once, then each repository describes its projects in
`.tofugraph.yml`:

```sh
tofugraph github setup --name tofugraph-acme            # root key: creates the GitHub App
tofugraph github install --tenant acme --account acme   # admin key: installs it for a tenant
tofugraph github workflow --tenant acme > .github/workflows/tofugraph.yml
```

Pull requests are planned when they change a project, and `tofugraph apply`
in a comment applies them once they meet the apply requirements. To run
them on your own machines instead of GitHub Actions, set `runner: agent` and
start `tofugraph agent` with an agent key. See
[docs/pull-requests.md](docs/pull-requests.md).

## Queries

```sh
tofugraph resources --tenant acme --where 'type == "aws_instance" && attrs.instance_type.startsWith("t3.")'
tofugraph resources summary --tenant acme
tofugraph blast-radius aws_vpc.main --state acme/network
tofugraph states diff --state acme/network --from 41 --to 42
```

Sensitive values recorded in the state are shown as `(sensitive)` unless an
applier passes `--show-sensitive`. This keeps them off screens and logs; it
does not keep them from a key that can read the state, since the state file
itself holds them. A key with the role `querier` can run these queries but
never read the state or a [secret in it](docs/api.md#keys-that-never-see-a-secret).

These commands take `--json`, and so do the others that print tables or
text. Commands that always print JSON, such as `tofugraph tx show`, have no
such option. The HTTP API behind them is described in
[docs/api.md](docs/api.md).

AI agents can ask the same questions over the
[Model Context Protocol](docs/api.md#ai-agents). For Claude Code:

```sh
AGENT_KEY=$(tofugraph keys create --tenant acme --name agents --role querier)
claude mcp add --transport http tofugraph "$TOFUGRAPH_URL/api/v1/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

## Retention

Every write is kept as a revision. A retention policy, set per tenant and
overridable per state, deletes old ones once a day:

```sh
tofugraph retention set --tenant acme --keep-days 90 --keep-versions 100 --max-days 360
```

A revision is deleted when it is older than `max_days`, or when it is older
than `keep_days` and not among the newest `keep_versions`. The current
revision is never deleted. With no policy, everything is kept.

A revision's age counts from when it stopped being current: when the next
write replaced it, or when the state was deleted. So the revision that a bad
apply replaced stays for the policy's full time, even if it had been current
for years.

A deleted state has no current revision, so its newest one is deleted by the
same rules. Without `max_days`, the newest `keep_versions` revisions, or all
of them if that is not set either, are kept for good, also those of a deleted
state. An open transaction keeps the revision it began on and the state it
holds at least until it is committed or discarded.

To bring back a state deleted by mistake, export its newest revision with
`tofugraph states export --revision` and import that file with
`tofugraph states import`. Do it before anything else writes to the state,
such as an apply, which would start from an empty state.

If something has, find the last revision from before the delete with
`tofugraph tx list --json`: the delete is the transaction whose `kind` is
`delete`, the newest one if there are several, and its `base_revision` is the
one to export. Import it with `--force`. That replaces what was written
since, so the state no longer has the resources that an apply created in
between: import them with `tofu import`, or remove them where they run.

`retention set --tenant` replaces the tenant's policy with the options
given. `retention set --state` overrides only the options given; the others
follow the tenant. The tenant's `keep_days` is a floor: a state's
`keep_days` or `max_days` cannot be lower. `keep_days` also wins over
`max_days`: when the state's `keep_days` is longer than the tenant's
`max_days`, its revisions are kept for `keep_days`.

## Documentation

- [docs/http-backend.md](docs/http-backend.md): the backend protocol, locking and limits
- [docs/transactions.md](docs/transactions.md): resource-level transactions
- [docs/pull-requests.md](docs/pull-requests.md): plans and applies from GitHub pull requests
- [docs/api.md](docs/api.md): the HTTP API, keys and roles
- [docs/architecture.md](docs/architecture.md): how it runs on Workers and Durable Objects
- [docs/development.md](docs/development.md): building and testing

## Who uses Tofugraph

- [Namegarage](https://namegarage.com): Premium domain names for sale

Do you use Tofugraph too? Add yourself to this list with a pull request. The
[website](https://tofugraph.dev/#users) shows the same list.

## License

[MIT](LICENSE)
