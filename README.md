# Tofugraph

A free, MIT-licensed, self-hosted state server for OpenTofu and Terraform,
written in Go. Tofugraph stores state as a graph of resources, so you can search
and filter it, see the blast radius of a change, and run several applies on the
same state at once. It works as a drop-in `backend "http"` for stock `tofu` and
`terraform`.

Status: early development. See [docs/spec.md](docs/spec.md) and
[docs/architecture.md](docs/architecture.md).

## Install

```sh
go install github.com/tofugraph/tofugraph/cmd/tofugraph@latest
```

or build the container image with `docker build -t tofugraph .`.
Tofugraph is a single static binary with no C code and no external services:
all data lives in one database file.

## Run

```sh
# Create the first admin key (the server must not be running yet).
tofugraph keys create --admin --db tofugraph.db

# Start the server.
tofugraph serve --db tofugraph.db --addr :8080
```

Create a key for each tenant with the admin key:

```sh
export TOFUGRAPH_URL=http://localhost:8080
export TOFUGRAPH_API_KEY=tfg_...   # the admin key
tofugraph keys create --tenant acme --name ci
```

`tofugraph serve -h` lists every flag. The main settings:

| Flag | Environment | Default |
|---|---|---|
| `--addr` | `TOFUGRAPH_ADDR` | `:8080` |
| `--db` | `TOFUGRAPH_DB` | `tofugraph.db` |
| `--encryption-key-file` | `TOFUGRAPH_ENCRYPTION_KEY_FILE` or `TOFUGRAPH_ENCRYPTION_KEY` | off |
| `--tls-cert`, `--tls-key` | `TOFUGRAPH_TLS_CERT`, `TOFUGRAPH_TLS_KEY` | off |

With an encryption key (32 bytes as 64 hex digits or base64, for example from
`openssl rand -hex 32`), every stored state revision, resource instance and
output is encrypted with AES-256-GCM.

## Use it from OpenTofu or Terraform

```hcl
terraform {
  backend "http" {
    address        = "https://tofugraph.example.com/acme/networking"
    lock_address   = "https://tofugraph.example.com/acme/networking/lock"
    unlock_address = "https://tofugraph.example.com/acme/networking/lock"
    username       = "tofugraph"
  }
}
```

Pass the API key as the password through `TF_HTTP_PASSWORD`. The username can
be anything, but must not be empty. See [docs/http-backend.md](docs/http-backend.md)
for workspaces, locking and state history.

## Parallel applies with the CLI

With the HTTP backend alone, the whole state is locked during an apply. The
`tofugraph` CLI wraps `tofu` (or `terraform`, or `TF_CMD`) so that applies on
the same state run in parallel and only conflict when they change the same
resource instances:

```sh
export TOFUGRAPH_URL=https://tofugraph.example.com
export TOFUGRAPH_API_KEY=tfg_...

tofugraph plan --out plan.tfplan -- -var env=prod
tofugraph apply plan.tfplan
```

`plan` reserves the instances the plan will change. If another open plan or a
newer commit already touches one of them, it fails with a list of the
conflicting addresses before anything is applied. `apply` runs the saved plan
and commits it, merging with whatever else was committed in the meantime.
`tofugraph apply` without a plan file plans and applies in one step. The state
is taken from the backend address saved by `tofu init`, or from `--state
TENANT/STATE[/WORKSPACE]`. Leave `password` out of the backend block so the CLI
can set it.

## Search state

```sh
tofugraph resources --where 'type == "aws_instance" && attrs.instance_type == "t3.micro"'
tofugraph resources summary --by provider
tofugraph blast-radius module.vpc.aws_vpc.main
tofugraph states revisions acme/networking
tofugraph states export acme/networking > terraform.tfstate
```

Filters are [CEL](https://cel.dev) expressions. Add `-o json` to any command
for JSON output. The REST API behind these commands is described in
[docs/openapi.yaml](docs/openapi.yaml).

## Develop

```sh
go test ./...
# End-to-end tests against real binaries:
TOFU_BIN=$(which tofu) TERRAFORM_BIN=$(which terraform) go test -tags e2e ./e2e/
```

## License

MIT
