# Tofugraph specification

Status: draft.

Tofugraph is a free, MIT-licensed, self-hosted state server for OpenTofu and
Terraform, written in Go. It stores state as a graph of resources instead of one
opaque file, so that state can be searched and filtered, locked per resource, and
changed by several applies at once.

## Goals

- **Drop-in.** Point any stock `tofu` or `terraform` at Tofugraph with a
  standard `backend "http"` block and it works, with no wrapper required.
- **More when you want it.** The `tofugraph` CLI wraps `tofu`/`terraform` to add
  per-resource conflict detection, so that several applies can run on one state
  at the same time.
- **Lightweight.** One static Go binary with no C code. State lives in one
  embedded bbolt file, so a single machine with a disk is a complete install.
  High availability comes later through built-in Raft replication.
- **No limits.** No user caps, run caps or licence keys. Every
  feature in this spec ships in the open-source build.

## Non-goals (for now)

- Running plans or applies on the server. Execution happens on the user's
  machine or CI runner; the server stores state and coordinates.
- Pulumi and Terragrunt support. Terragrunt works through the HTTP backend
  anyway; dedicated support comes later.

## Features and milestones

### State server

| Feature | Milestone |
|---|---|
| Store state as resources, instances, outputs and dependency edges | v1 |
| Stock `backend "http"` with state locking | v1 |
| Full revision history; download any past revision | v1 |
| Import an existing `.tfstate`; export back to `.tfstate` | v1 |
| Tenants, states, workspaces | v1 |
| API keys (hashed), per-tenant access | v1 |
| Transactions: create, preview, commit, abort, logs | v1 |
| Per-resource conflict detection at commit (HTTP 409) | v1 |
| Parallel applies on the same state (via `tofugraph` CLI) | v1 |
| Search and filter across every state (CEL `where` filters) | v1 |
| Blast radius: list everything that depends on an address | v1 |
| State summaries (counts by type, module, provider) | v1 |
| Encryption of stored state at rest | v1 |
| Audit log with unlimited retention | v1 |
| Plan only the changed subgraph (faster plans on big states) | v2 |
| Multi-state transactions across `terraform_remote_state` | v2 |
| Refactor sessions (address rewrites) | v2 |
| Web UI: timeline and graph explorer | v2 |
| Unmanaged resource detection (live cloud vs state) | later |
| Cost estimation and attribution | later |
| Security scanning of state | later |

### Pull request automation

| Feature | Milestone |
|---|---|
| Plan/apply from pull request comments (GitHub, GitLab) | v2 |
| Policy checks (OPA, Conftest, Checkov) | v2 |
| Drift detection on schedules | v2 |
| RBAC, CODEOWNERS approval, approval gates | v2 |
| Centralized config across repositories | v2 |
| SSO (OIDC) | v2 |

## User-facing behaviour (v1)

### Drop-in mode (stock binary)

```hcl
terraform {
  backend "http" {
    address        = "https://tofugraph.example.com/acme/networking"
    lock_address   = "https://tofugraph.example.com/acme/networking/lock"
    unlock_address = "https://tofugraph.example.com/acme/networking/lock"
    username       = "tofugraph"          # ignored
    # password = API key, via TF_HTTP_PASSWORD
  }
}
```

- `GET` returns the current state, rebuilt from the graph.
- `POST` stores a new state. The server diffs it against the previous revision,
  updates the graph, and records a transaction with the changed addresses.
- `LOCK`/`UNLOCK` lock the whole state. This is a limit of the HTTP backend
  protocol: stock binaries always lock the whole state.
- Workspaces have their own URLs: `.../acme/networking/staging`, with
  `.../acme/networking` meaning the `default` workspace. The HTTP backend
  protocol has no workspace support, so stock binaries switch workspaces by
  changing the address (`TF_HTTP_ADDRESS` or `-backend-config`) and running
  `init -reconfigure`.

### Native mode (`tofugraph` CLI)

```sh
export TOFUGRAPH_URL=https://tofugraph.example.com
export TOFUGRAPH_API_KEY=...
tofugraph plan  --out plan.tfplan    # creates a transaction, runs tofu plan
tofugraph apply plan.tfplan          # runs tofu apply, commits per resource
tofugraph apply -auto-approve        # plan and apply in one go
tofugraph resources --where 'type == "aws_instance" && !has(attrs.tags)'
tofugraph resources summary --by type      # counts per type, module, provider
tofugraph blast-radius module.vpc.aws_vpc.main
tofugraph states import acme/networking terraform.tfstate
tofugraph states export acme/networking > terraform.tfstate
tofugraph tx list | tx logs <id> | tx abort <id>
```

The CLI picks `tofu`, then `terraform`, unless `TF_CMD` is set. It finds the
state from `--state`, `TOFUGRAPH_STATE` or the backend address saved by
`init`. Arguments after `--` go to `tofu plan`, for example
`tofugraph plan -- -var env=prod`.

### Search and filters

Searching state is a set of typed API endpoints and CLI
commands for the questions people actually ask, with JSON output (`-o json`)
that pipes into `jq` for anything else:

- **Resources:** list across all states the caller can see, by state, type,
  module, provider or address glob.
- **Summaries:** counts by type, module, provider and state.
- **Blast radius:** everything that depends on an address, with distance.
- **History:** revisions, transactions and logs; diff between two revisions.

Every list endpoint takes an optional `where` filter written in
[CEL](https://cel.dev), evaluated against each item, for example
`type == "aws_instance" && attrs.instance_type == "t3.micro"`. Results are
limited to the caller's tenants and paginated.

## Acceptance for v1

1. A real `tofu` and a real `terraform` (latest releases) can `init`, `plan`,
   `apply`, `destroy`, `force-unlock` and use per-workspace URLs against the
   HTTP backend, using only local providers (`terraform_data`), in CI.
2. Two `tofugraph apply` runs that change disjoint resources in the same state
   both succeed; two that change the same resource give one success and one 409.
3. Every state written can be exported, and the export is semantically
   identical to what `tofu state pull` returned (same resources, attributes,
   outputs and lineage; only the serial may differ).
4. `go install` and a single Docker image are the whole install. No external
   services are needed beyond the disk.
