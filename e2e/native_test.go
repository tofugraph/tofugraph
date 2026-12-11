//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/server"
	"github.com/tofugraph/tofugraph/internal/store"
	"github.com/tofugraph/tofugraph/internal/tfstate"
)

const nativeConfig = `
terraform {
  backend "http" {}
}

variable "a" {
  default = "1"
}

variable "b" {
  default = "1"
}

resource "terraform_data" "a" {
  input = var.a
}

resource "terraform_data" "b" {
  input = var.b
}

resource "terraform_data" "after_a" {
  input = terraform_data.a.output
}
`

var tofugraphBin string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "tofugraph-e2e-")
	if err != nil {
		panic(err)
	}
	tofugraphBin = filepath.Join(dir, "tofugraph")
	build := exec.Command("go", "build", "-o", tofugraphBin, "../cmd/tofugraph")
	build.Stdout, build.Stderr = os.Stdout, os.Stderr
	if err := build.Run(); err != nil {
		panic(err)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

func TestNativeOpenTofu(t *testing.T)  { runNative(t, binary(t, "TOFU_BIN", "tofu")) }
func TestNativeTerraform(t *testing.T) { runNative(t, binary(t, "TERRAFORM_BIN", "terraform")) }

// cli runs the tofugraph binary in the harness's directory.
func (h *harness) cli(args ...string) (string, error) {
	cmd := exec.Command(tofugraphBin, args...)
	cmd.Dir = h.dir
	cmd.Env = append(append([]string{}, h.env...),
		"TOFUGRAPH_URL="+h.url,
		"TOFUGRAPH_API_KEY="+h.key,
		"TF_CMD="+h.bin,
	)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (h *harness) cliOK(args ...string) string {
	h.t.Helper()
	out, err := h.cli(args...)
	if err != nil {
		h.t.Fatalf("tofugraph %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func (h *harness) cliFail(args ...string) string {
	h.t.Helper()
	out, err := h.cli(args...)
	if err == nil {
		h.t.Fatalf("tofugraph %s succeeded, expected failure\n%s", strings.Join(args, " "), out)
	}
	return out
}

func runNative(t *testing.T, bin string) {
	st, err := store.Open(filepath.Join(t.TempDir(), "tofugraph.db"), store.Options{})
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
	ref := store.StateRef{Tenant: "acme", State: "native", Workspace: store.DefaultWorkspace}

	// Two working directories on the same state, like two CI jobs.
	newDir := func() *harness {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "main.tf"), []byte(nativeConfig), 0o644); err != nil {
			t.Fatal(err)
		}
		h := &harness{t: t, bin: bin, dir: dir, url: srv.URL, key: key, store: st, stateName: "native"}
		h.useWorkspace("")
		h.run("init", "-input=false")
		return h
	}
	one, two := newDir(), newDir()

	inputs := func() map[string]string {
		data, err := st.ReadRevision(ref, 0)
		if err != nil {
			t.Fatal(err)
		}
		s, err := tfstate.Parse(data)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]string{}
		for k, e := range s.Instances() {
			var attrs struct {
				Input json.RawMessage `json:"input"`
			}
			json.Unmarshal(e.Instance.Attributes(), &attrs)
			var str string
			if json.Unmarshal(attrs.Input, &str) != nil {
				var typed struct {
					Value string `json:"value"`
				}
				json.Unmarshal(attrs.Input, &typed)
				str = typed.Value
			}
			out[k] = str
		}
		return out
	}

	// Create the state with a one-shot apply.
	one.cliOK("apply", "-auto-approve")
	if got := inputs(); got["terraform_data.a"] != "1" || got["terraform_data.b"] != "1" {
		t.Fatalf("initial: %v", got)
	}

	// Disjoint changes planned in parallel both apply.
	one.cliOK("plan", "-out", "a.tfplan", "--", "-var", "a=2")
	two.cliOK("plan", "-out", "b.tfplan", "--", "-var", "b=2")
	two.cliOK("apply", "b.tfplan")
	one.cliOK("apply", "a.tfplan")
	got := inputs()
	if got["terraform_data.a"] != "2" || got["terraform_data.b"] != "2" || got["terraform_data.after_a"] != "2" {
		t.Fatalf("after parallel applies: %v", got)
	}
	if _, err := os.Stat(filepath.Join(one.dir, "a.tfplan.tofugraph.json")); !os.IsNotExist(err) {
		t.Fatal("plan sidecar not removed after apply")
	}

	// Overlapping changes: the second plan is refused before anything is applied.
	one.cliOK("plan", "-out", "a.tfplan", "--", "-var", "a=3", "-var", "b=2")
	out := two.cliFail("plan", "-out", "b.tfplan", "--", "-var", "a=4", "-var", "b=2")
	if !strings.Contains(out, "terraform_data.a") || !strings.Contains(out, "conflict") {
		t.Fatalf("expected a conflict on terraform_data.a:\n%s", out)
	}
	one.cliOK("apply", "a.tfplan")
	if got := inputs(); got["terraform_data.a"] != "3" {
		t.Fatalf("after first apply: %v", got)
	}
	// Re-planning on the new head works.
	two.cliOK("apply", "-auto-approve", "--", "-var", "a=4", "-var", "b=2")
	if got := inputs(); got["terraform_data.a"] != "4" || got["terraform_data.after_a"] != "4" {
		t.Fatalf("after re-plan: %v", got)
	}

	// A stock binary still sees a consistent state.
	one.run("plan", "-input=false", "-detailed-exitcode", "-var", "a=4", "-var", "b=2")
	one.checkExport(ref)

	// No open transactions are left behind.
	txs, _ := st.ListTransactions(ref)
	for _, tx := range txs {
		if tx.Status == store.TxOpen {
			t.Fatalf("open transaction left: %+v", tx)
		}
	}

	// Search and history commands.
	if out := one.cliOK("resources", "--where", `attrs.input.value == "4"`); !strings.Contains(out, "terraform_data.a") || strings.Contains(out, "terraform_data.b ") {
		t.Fatalf("resources --where:\n%s", out)
	}
	if out := one.cliOK("resources", "summary", "--by", "type"); !strings.Contains(out, "terraform_data") {
		t.Fatalf("summary:\n%s", out)
	}
	if out := one.cliOK("blast-radius", "terraform_data.a"); !strings.Contains(out, "terraform_data.after_a") {
		t.Fatalf("blast-radius:\n%s", out)
	}
	if out := one.cliOK("tx", "list", "--status", "committed"); strings.Count(out, "native") < 4 {
		t.Fatalf("tx list:\n%s", out)
	}
	exported := one.cliOK("states", "export", "acme/native")
	head, _ := st.ReadRevision(ref, 0)
	if !bytes.Equal([]byte(exported), head) {
		t.Fatal("states export differs from the stored head")
	}
	imp := filepath.Join(one.dir, "copy.tfstate")
	os.WriteFile(imp, head, 0o644)
	one.cliOK("states", "import", "acme/copy", imp)
	one.cliFail("states", "import", "acme/copy", imp)
	if _, err := st.GetState(store.StateRef{Tenant: "acme", State: "copy", Workspace: "default"}); err != nil {
		t.Fatalf("import: %v", err)
	}
}
