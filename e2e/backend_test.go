//go:build e2e

// Package e2e drives real OpenTofu and Terraform binaries against a live
// Tofugraph server. Run with:
//
//	TOFU_BIN=/path/to/tofu TERRAFORM_BIN=/path/to/terraform go test -tags e2e ./e2e/
//
// A binary that is not set and not on PATH is skipped.
package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tofugraph/tofugraph/internal/server"
	"github.com/tofugraph/tofugraph/internal/store"
	"github.com/tofugraph/tofugraph/internal/tfstate"
)

const config = `
terraform {
  backend "http" {}
}

variable "n" {
  default = 2
}

resource "terraform_data" "base" {
  input = "base"
}

resource "terraform_data" "item" {
  count = var.n
  input = "${terraform_data.base.output}-${count.index}"
}

resource "terraform_data" "each" {
  for_each   = toset(["a", "b"])
  input      = each.key
  depends_on = [terraform_data.base]
}

output "items" {
  value = terraform_data.item[*].output
}

output "secret" {
  value     = "s3cret"
  sensitive = true
}
`

func binary(t *testing.T, env, name string) string {
	if p := os.Getenv(env); p != "" {
		return p
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	t.Skipf("%s not set and %s not on PATH", env, name)
	return ""
}

func TestOpenTofu(t *testing.T)  { runSuite(t, binary(t, "TOFU_BIN", "tofu")) }
func TestTerraform(t *testing.T) { runSuite(t, binary(t, "TERRAFORM_BIN", "terraform")) }

type harness struct {
	t     *testing.T
	bin   string
	dir   string
	url   string
	key   string
	store *store.Bolt
	env   []string
	// stateName is the state the backend points at; "e2e" if empty.
	stateName string
}

func runSuite(t *testing.T, bin string) {
	st, err := store.Open(filepath.Join(t.TempDir(), "tofugraph.db"), store.Options{EncryptionKey: bytes.Repeat([]byte{1}, 32)})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	key, _, err := st.CreateAPIKey("acme", "e2e")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(server.New(server.Config{Store: st, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}))
	defer srv.Close()

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "main.tf"), []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, bin: bin, dir: dir, url: srv.URL, key: key, store: st}
	h.useWorkspace("")

	def := store.StateRef{Tenant: "acme", State: "e2e", Workspace: store.DefaultWorkspace}
	staging := store.StateRef{Tenant: "acme", State: "e2e", Workspace: "staging"}

	t.Log(h.run("version"))
	h.run("init", "-input=false")

	// First apply creates everything.
	h.run("apply", "-input=false", "-auto-approve")
	meta, err := st.GetState(def)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Instances != 5 || meta.Resources != 3 {
		t.Fatalf("after first apply: %+v", meta)
	}
	edges, _ := st.ListEdges(def)
	if len(edges) != 2 {
		t.Fatalf("edges: %+v", edges)
	}
	h.checkExport(def)

	// A plan with no changes exits 0 with -detailed-exitcode.
	h.run("plan", "-input=false", "-detailed-exitcode")

	// Changing count adds exactly one instance.
	h.run("apply", "-input=false", "-auto-approve", "-var", "n=3")
	txs, _ := st.ListTransactions(def)
	last := txs[len(txs)-1]
	if len(last.Changes) != 1 || last.Changes[0] != (tfstate.Change{Key: "terraform_data.item[2]", Action: tfstate.Create}) {
		t.Fatalf("expected only item[2] to be created, got %+v", last.Changes)
	}
	h.checkExport(def)

	list := h.run("state", "list")
	for _, addr := range []string{"terraform_data.base", "terraform_data.item[2]", `terraform_data.each["a"]`} {
		if !strings.Contains(list, addr) {
			t.Fatalf("state list missing %s:\n%s", addr, list)
		}
	}

	// A held lock blocks the run, and force-unlock releases it.
	h.lockAs("held-by-someone-else")
	out := h.fail("plan", "-input=false", "-lock-timeout=0s", "-var", "n=3")
	if !strings.Contains(out, "held-by-someone-else") {
		t.Fatalf("plan with held lock did not report the lock:\n%s", out)
	}
	h.run("force-unlock", "-force", "held-by-someone-else")
	if l, _ := st.GetLock(def); l != nil {
		t.Fatalf("lock still held after force-unlock: %+v", l)
	}
	h.run("plan", "-input=false", "-detailed-exitcode", "-var", "n=3")

	// Workspaces are separate URLs.
	h.useWorkspace("staging")
	h.run("init", "-input=false", "-reconfigure")
	h.run("apply", "-input=false", "-auto-approve", "-var", "n=1")
	sm, err := st.GetState(staging)
	if err != nil || sm.Instances != 4 {
		t.Fatalf("staging: %v %+v", err, sm)
	}
	if dm, _ := st.GetState(def); dm.Instances != 6 {
		t.Fatalf("default changed by staging apply: %+v", dm)
	}
	h.checkExport(staging)
	h.run("destroy", "-input=false", "-auto-approve", "-var", "n=1")
	if sm, _ := st.GetState(staging); sm.Instances != 0 {
		t.Fatalf("staging after destroy: %+v", sm)
	}

	// Back to default; destroy everything.
	h.useWorkspace("")
	h.run("init", "-input=false", "-reconfigure")
	h.run("destroy", "-input=false", "-auto-approve", "-var", "n=3")
	dm, _ := st.GetState(def)
	if dm.Instances != 0 {
		t.Fatalf("default after destroy: %+v", dm)
	}
	h.checkExport(def)

	// Every write left a revision, and no lock is left behind.
	revs, _ := st.ListRevisions(def)
	if len(revs) < 3 {
		t.Fatalf("revisions: %d", len(revs))
	}
	for _, r := range []store.StateRef{def, staging} {
		if l, _ := st.GetLock(r); l != nil {
			t.Fatalf("%s left locked: %+v", r, l)
		}
	}
}

// useWorkspace points the backend at a workspace URL through the
// TF_HTTP_* environment variables both binaries read.
func (h *harness) useWorkspace(ws string) {
	name := h.stateName
	if name == "" {
		name = "e2e"
	}
	addr := h.url + "/acme/" + name
	if ws != "" {
		addr += "/" + ws
	}
	home := filepath.Join(h.dir, ".home")
	_ = os.MkdirAll(home, 0o755)
	h.env = append(os.Environ(),
		"HOME="+home,
		"CHECKPOINT_DISABLE=1",
		"TF_IN_AUTOMATION=1",
		"TF_HTTP_ADDRESS="+addr,
		"TF_HTTP_LOCK_ADDRESS="+addr+"/lock",
		"TF_HTTP_UNLOCK_ADDRESS="+addr+"/lock",
		"TF_HTTP_USERNAME=tofugraph",
		"TF_HTTP_PASSWORD="+h.key,
	)
}

func (h *harness) exec(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, h.bin, args...)
	cmd.Dir = h.dir
	cmd.Env = h.env
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (h *harness) run(args ...string) string {
	h.t.Helper()
	out, err := h.exec(args...)
	if err != nil {
		h.t.Fatalf("%s %s: %v\n%s", filepath.Base(h.bin), strings.Join(args, " "), err, out)
	}
	return out
}

func (h *harness) fail(args ...string) string {
	h.t.Helper()
	out, err := h.exec(args...)
	if err == nil {
		h.t.Fatalf("%s %s succeeded, expected failure\n%s", filepath.Base(h.bin), strings.Join(args, " "), out)
	}
	return out
}

func (h *harness) lockAs(id string) {
	h.t.Helper()
	body := `{"ID":"` + id + `","Operation":"OperationTypeApply","Who":"someone@elsewhere","Version":"0","Created":"2026-01-01T00:00:00Z","Path":"","Info":""}`
	req, _ := http.NewRequest("LOCK", h.url+"/acme/e2e/lock", strings.NewReader(body))
	req.SetBasicAuth("tofugraph", h.key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		h.t.Fatalf("lock: %d", resp.StatusCode)
	}
}

// checkExport checks that what the server returns is semantically the
// same state the binary sees with "state pull".
func (h *harness) checkExport(ref store.StateRef) {
	h.t.Helper()
	pulled := h.run("state", "pull")
	stored, err := h.store.ReadRevision(ref, 0)
	if err != nil {
		h.t.Fatal(err)
	}
	var a, b map[string]any
	if err := json.Unmarshal([]byte(pulled), &a); err != nil {
		h.t.Fatalf("state pull output is not JSON: %v\n%s", err, pulled)
	}
	if err := json.Unmarshal(stored, &b); err != nil {
		h.t.Fatal(err)
	}
	if !tfstate.EqualJSON([]byte(pulled), stored) {
		h.t.Fatalf("export differs from state pull\npull:   %s\nstored: %s", pulled, stored)
	}
	// The decomposed graph must match the stored revision too.
	s, _ := tfstate.Parse(stored)
	insts, _ := h.store.ListInstances(ref)
	if len(insts) != len(s.Instances()) {
		h.t.Fatalf("graph has %d instances, revision has %d", len(insts), len(s.Instances()))
	}
}
