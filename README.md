# Tofugraph

A free, MIT-licensed, self-hosted state server for OpenTofu and Terraform,
written in Go. Tofugraph stores state as a graph of resources, so you can search
and filter it, see the blast radius of a change, and run several applies on the
same state at once. It works as a drop-in `backend "http"` for stock `tofu` and
`terraform`.

Status: design stage. See [docs/spec.md](docs/spec.md) and
[docs/architecture.md](docs/architecture.md).
