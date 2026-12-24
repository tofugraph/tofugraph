# The HTTP backend

Tofugraph implements the protocol of the `http` backend that ships with
OpenTofu and Terraform, so no provider, plugin or wrapper is needed.

## Addresses

| Purpose | Address |
| --- | --- |
| State of the `default` workspace | `/{tenant}/{state}` |
| State of another workspace | `/{tenant}/{state}/{workspace}` |
| Lock | the state address plus `/lock` |

Tenant, state and workspace names are 1 to 128 letters, digits, `.`, `-` and
`_`, starting with a letter or digit. A state or workspace may not be named
`lock`, and the tenants `api`, `healthz`, `github`, `ui` and `assets` are
reserved.

The `http` backend does not support `tofu workspace`, so each workspace has
its own address. Give each one its own backend configuration, for example
with `-backend-config=address=...` or `TF_HTTP_ADDRESS`.

## Authentication

Send an API key as the password, with any user name:

```sh
export TF_HTTP_USERNAME=tofugraph
export TF_HTTP_PASSWORD=tgk_acme_...
```

`Authorization: Bearer <key>` works too. Reading a state needs the viewer
role, locking it the planner role, and writing it the applier role. Deleting
a state needs the admin role.

The key that took a lock can release it with the planner role, also with
`tofu force-unlock`. Releasing a lock that another key took needs the
applier role and is recorded in the tenant's audit log, as is deleting a
state. A lock taken before the server recorded who took it counts as
another key's.

## Requests

| Method | Path | Does |
| --- | --- | --- |
| `GET` | state | returns the current state, or 404 if there is none |
| `POST` | state | stores a new revision; `?ID=` must name the held lock, if any. A write that names a lock while none is held gets 409: its lock was removed, for example with `force-unlock`, and a newer state may have been written since |
| `DELETE` | state | deletes the state (admin); its revisions are kept until [retention](../README.md#retention) removes them |
| `LOCK` | lock | takes the lock; 423 with the holder's lock info if it is held |
| `UNLOCK` | lock | releases the lock; an empty body releases any lock (force-unlock) |

`PUT`/`POST` on the lock address work as `LOCK`, and `DELETE` as `UNLOCK`,
for clients that set `lock_method` and `unlock_method`.

`GET` on a state accepts `?revision=N` to read an older revision. Responses
carry `Content-MD5`; uploads that send `Content-MD5` are checked against it.

If the stored data of the current revision is missing, `GET` answers 500
rather than 404, which OpenTofu and Terraform would take for an empty state.
Restore the state from an older revision (`tofugraph states export
--revision N`) or a backup with `tofugraph states import --force`.

## What is checked on write

A new state must be a version 4 state file with a `lineage` and a `serial`,
and each resource instance may appear in it once. Lineage and serial checks
are left to the client, as with other backends, so `tofu state push -force`
works; `tofugraph states import` makes them too (see below). States larger
than `TOFUGRAPH_MAX_STATE_BYTES` (8 MiB unless set) are refused with 413. A
commit that merges holds several parsed copies of a state in a Durable
Object's 128 MB of memory, so raise the limit with care.

## Importing a state file

`tofugraph states import FILE --state TENANT/STATE[/WORKSPACE]` uploads a
state file as the state's next revision. It holds the state's lock while it
checks and writes, and refuses a file that would undo newer work:

- one of another lineage, which belongs to another state
- one with a lower serial than the current revision, which is older
- one with the same serial but different content

`--force` imports the file anyway, for example to go back to an older
revision or a backup. The revision it replaces is kept until retention
removes it, like any other. A state that does not exist yet, or was deleted,
takes any state file.

An import that is killed leaves its lock behind. The next one names that
lock; release it with `tofu force-unlock ID`.

## Storage

Each write becomes a numbered revision, stored gzip-compressed in 1 MiB
chunks. When the Worker has a `TOFUGRAPH_ENCRYPTION_KEY` secret (created by
`tofugraph deploy` unless `--no-encryption` is given), revisions, resource
attributes, outputs, saved plans and the output of pull request runs are
encrypted with AES-256-GCM before they are stored. Keep a copy of the key:
without it the stored states cannot be read. Run output stored before the
key was set is encrypted when its tenant next starts, a batch at a time,
and an alarm goes on with the rest. Until then it stays readable as stored,
and afterwards copies of it may survive in the database's free pages and in
Cloudflare's point-in-time recovery of Durable Objects (up to 30 days), as
with anything that is overwritten there.

An instance or output larger than 7.5 MiB does not fit in a row; a write
that holds one is refused with 413 and names it (`address` or `output` in
the error).
