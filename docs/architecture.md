# Tofugraph architecture

Status: draft. Decisions are numbered so they can be referenced and revisited.

## Overview

```
 tofu / terraform ──(backend "http")──┐
                                      ▼
 tofugraph CLI ──(REST /api/v1)──► tofugraph server ──► store (bbolt file)
   └─ wraps tofu/terraform            ├─ tfstate codec (v4 JSON <-> graph)
                                      ├─ transactions + conflict check
                                      └─ search API + CEL filters
```

One binary, `tofugraph`, with subcommands: `tofugraph serve` runs the server;
everything else is client CLI.

## Decisions

**D1. Go, one static binary, no C code.** Builds with `CGO_ENABLED=0` for
Linux, macOS and Windows on amd64 and arm64. The Go version is pinned in
`go.mod` at the current stable release.

**D2. The store is bbolt, a hand-written pure-Go key-value database.**
bbolt (`go.etcd.io/bbolt`, the store under etcd) is a single-file, ACID B+tree
with one writer and many concurrent readers. Tofugraph keeps its data in
buckets: revision blobs, one entry per instance keyed by `state/address`,
dependency edges in both directions (for blast radius), transactions, logs,
locks and API keys. All indexes are written
in the same bbolt transaction as the data they index.

**D3. Queries run in memory, not in the store.** On start, and after every
commit, the server keeps a decoded graph of each state in memory (states are
megabytes, not gigabytes). Search, summaries and blast radius run over that
graph, so the store only needs key lookups and prefix scans. See D12.

**D4. High availability comes later through Raft.** The bbolt store will be
replicated with `hashicorp/raft` (pure Go), the way Consul and Vault do it, so
a cluster needs no external services. The store sits behind a Go interface.

**D5. The raw state is kept as well as the graph.** Every commit stores the
full state JSON as a revision, compressed with Zstandard (the pure-Go
`klauspost/compress/zstd` package) and optionally encrypted. The graph entries
are derived from it. If decomposition ever has a bug, no user data is lost,
and history, export and rollback are trivial.

**D6. Data model.** States, resources, instances, outputs, providers,
transactions, transaction logs, revisions, edges, locks and API keys, each
kept as bbolt buckets. API responses and CEL filters use the same field names.

**D7. Two concurrency modes.**
- *HTTP backend:* whole-state lock, as the protocol requires. Each `POST` still
  becomes a transaction with a per-resource change log.
- *Native (CLI):* optimistic concurrency. A transaction records the base
  revision. On commit the server computes the write set (instances whose
  attributes changed, plus creates and deletes), checks it against
  transactions committed since the base, and returns 409 with the conflicting
  transaction ids on overlap. Otherwise it does a three-way merge at instance
  granularity into a new revision.

**D8. How the CLI runs a native transaction (v1).**
1. `POST /api/v1/states/{id}/tx` gets a transaction id and base revision.
2. The CLI points `tofu` at a transaction-scoped HTTP backend URL, so the stock
   binary reads the base revision and writes its result to the transaction,
   not to the live state. Locking on that URL is a no-op.
3. `tofu plan -out` and `tofu show -json` give the planned resource changes,
   which are recorded on the transaction as its intended write set.
4. `tofu apply` writes the new state to the transaction; the CLI then calls
   commit, which runs the D7 check and merge.

Refresh-only attribute drift on resources outside the write set is not treated
as a conflict; the newest committed value wins. Root outputs are recomputed
from the merged revision where possible, else taken from the latest commit.
This is the riskiest part of the design and gets the most tests.

**D9. Subgraph-only planning is v2.** Planning only what changed (using the HCL
graph and `-target`) is a performance feature for very large states, with real
correctness risk. v1 plans the whole root module.

**D10. Auth.** API keys (random 32 bytes, stored as SHA-256), scoped to tenants.
The HTTP backend takes the key as the basic-auth password, which stock
binaries support through `TF_HTTP_PASSWORD`. OIDC login comes with the UI.

**D11. Encryption at rest.** Optional AES-256-GCM on revision blobs and
instance values, with the key from `TOFUGRAPH_ENCRYPTION_KEY` or a file. Sensitive attributes stay masked in
search results unless the caller asks for them and has the right scope.

**D12. Search: typed endpoints with CEL filters.** State is searched
through typed endpoints (resources, summaries, blast radius, history, diff)
that return JSON. Each list endpoint takes an optional `where` expression in
CEL (`github.com/google/cel-go`, pure Go). CEL always terminates, and cel-go
can estimate and cap an expression's cost before running it, which matters
when any API client can send a filter. It is also what Kubernetes, Envoy and Google Cloud IAM use, and the same language
will serve pull request policies and approval rules later. Expressions are
compiled once per request, checked against a cost limit, and evaluated against
the in-memory graph, filtered to the caller's tenants.

**D13. API.** JSON REST under `/api/v1`, described in an OpenAPI file in the
repo.

**D14. Tests.** Unit tests for the state codec use real state files from
OpenTofu's and Terraform's own test fixtures plus generated ones. End-to-end
tests download pinned `tofu` and `terraform` releases in CI and run them
against a live server with only local providers.

## Repository layout

```
cmd/tofugraph/        main: serve + CLI subcommands
internal/tfstate/     parse/emit state v4 JSON, diff, three-way merge
internal/graph/       resources, instances, dependency edges, blast radius
internal/store/       store interface + bbolt implementation + migrations
internal/server/      HTTP backend handlers, REST API, auth
internal/search/      search endpoints and CEL filter evaluation
internal/cli/         client commands, tofu/terraform runner
e2e/                  tests that drive real tofu/terraform
docs/                 spec, architecture, user docs
```

**D15. HTTP backend URLs.** `/{tenant}/{state}[/{workspace}]`, with the
lock at `.../lock` and `default` as the workspace when none is given. Names
are 1 to 128 letters, digits, `.`, `-` and `_`; `lock` is reserved, and
`api` and `healthz` are not allowed as tenant names. The
protocol and its client behaviour are described in `docs/http-backend.md`.

## Open questions

1. How strict to be about refresh-only drift in D8 (warn versus ignore).
2. The exact CEL variables exposed to filters (`type`, `address`, `module`,
   `attrs`, `state`, ...), and the default cost limit.
