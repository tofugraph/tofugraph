# HTTP backend

Tofugraph implements the `http` backend protocol that ships with OpenTofu and
Terraform, so stock binaries can use it with no wrapper.

## URLs

| URL | Meaning |
|---|---|
| `/{tenant}/{state}` | the `default` workspace of a state |
| `/{tenant}/{state}/{workspace}` | another workspace of the same state |
| `.../lock` | the lock of that workspace |

Tenant, state and workspace names are 1 to 128 letters, digits, `.`, `-` and
`_`, starting with a letter or digit. `lock` is reserved, and `api` and
`healthz` cannot be tenant names because other endpoints use them. A state is
created by its first write.

## Workspaces

The `http` backend does not support `tofu workspace` commands: both OpenTofu
and Terraform report that workspaces are not supported. Tofugraph gives each
workspace its own URL instead. Switch between them by changing the address at
init time:

```sh
export TF_HTTP_ADDRESS=https://tofugraph.example.com/acme/networking/staging
export TF_HTTP_LOCK_ADDRESS=$TF_HTTP_ADDRESS/lock
export TF_HTTP_UNLOCK_ADDRESS=$TF_HTTP_ADDRESS/lock
tofu init -reconfigure
```

or with `-backend-config=address=...` flags.

## Authentication

Send an API key as the basic-auth password (`TF_HTTP_PASSWORD`, or `password`
in the backend block). The username is ignored but must not be empty, because
the backend only sends credentials when a username is set. A key can reach only
its own tenant; an admin key can reach every tenant.

## Locking

Locks cover one workspace of one state. The lock endpoint accepts the default
`LOCK` and `UNLOCK` methods, and also `POST`/`PUT` to lock and `DELETE` to
unlock for clients configured with `lock_method` and `unlock_method`.

- A lock request for a state locked by someone else gets `423 Locked` with the
  holder's lock information, which `tofu` and `terraform` print.
- While a state is locked, writes must carry the lock ID (the backend sends it
  as `?ID=`); other writes get `423 Locked`.
- `tofu force-unlock ID` releases the lock with that ID.
  `terraform force-unlock` sends an empty unlock request, which releases
  whatever lock is held.
- `GET .../lock` returns the current lock, or `404` when there is none.

## Reading and writing state

- `GET` returns the latest state exactly as it was written, or `404` if there
  is none. `GET ...?revision=N` returns revision `N`.
- `POST` (or `PUT`) stores a new state. The server checks that it is a valid
  version 4 state file and the `Content-MD5` header if present, stores it as a
  new revision, and updates the resource graph. Uploads over `--max-state-size`
  get `413`.
- `DELETE` removes the current state. Its revisions are kept.

Every write is recorded as a transaction listing the resource instances it
created, updated or deleted, and in the audit log.

## Transactions

The `tofugraph` CLI runs stock binaries inside a transaction by appending the
transaction id to the password: `TF_HTTP_PASSWORD=KEY#TRANSACTION_ID`. Requests
with such a password read and write the transaction rather than the live
state, and lock requests succeed without taking the state lock, because the
transaction is checked for conflicts per resource when it is committed. For
this to work the backend block must not set `password` itself; leave it to
`TF_HTTP_PASSWORD`.
