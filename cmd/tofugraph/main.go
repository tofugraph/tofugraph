// Command tofugraph is a state server for OpenTofu and Terraform.
package main

import (
	"os"

	"github.com/tofugraph/tofugraph/internal/cli"
)

func main() {
	os.Exit(cli.Run(os.Args[1:], os.Stdout, os.Stderr))
}
