package cli

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"github.com/tofugraph/tofugraph/internal/store"
)

// tfCommand returns the OpenTofu or Terraform binary to run: TF_CMD, or
// tofu, or terraform, whichever is found first.
func tfCommand() (string, error) {
	if c := os.Getenv("TF_CMD"); c != "" {
		return c, nil
	}
	for _, name := range []string{"tofu", "terraform"} {
		if p, err := exec.LookPath(name); err == nil {
			return p, nil
		}
	}
	return "", errors.New("neither tofu nor terraform was found on PATH; set TF_CMD")
}

// runner runs tofu/terraform inside a transaction.
type runner struct {
	conn   *connection
	bin    string
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
}

// env returns the environment for a run in transaction txID. The API key
// is sent as KEY#TXID, which makes the server route the stock binary's
// backend reads and writes to the transaction.
func (r *runner) env(txID string) []string {
	env := os.Environ()
	set := func(k, v string) {
		prefix := k + "="
		for i, e := range env {
			if strings.HasPrefix(e, prefix) {
				env[i] = prefix + v
				return
			}
		}
		env = append(env, prefix+v)
	}
	addr := r.conn.c.url + statePath(*r.conn.state)
	if os.Getenv("TF_HTTP_ADDRESS") == "" {
		set("TF_HTTP_ADDRESS", addr)
		set("TF_HTTP_LOCK_ADDRESS", addr+"/lock")
		set("TF_HTTP_UNLOCK_ADDRESS", addr+"/lock")
	}
	if os.Getenv("TF_HTTP_USERNAME") == "" {
		set("TF_HTTP_USERNAME", "tofugraph")
	}
	set("TF_HTTP_PASSWORD", r.conn.c.key+"#"+txID)
	set("TF_IN_AUTOMATION", "1")
	return env
}

func (r *runner) run(txID string, out io.Writer, args ...string) error {
	cmd := exec.Command(r.bin, args...)
	cmd.Env = r.env(txID)
	cmd.Stdin = r.stdin
	cmd.Stdout = out
	cmd.Stderr = r.stderr
	return cmd.Run()
}

// planFile records the transaction a saved plan belongs to, next to the
// plan file.
type planFile struct {
	TxID  string    `json:"tx_id"`
	State stateName `json:"state"`
	URL   string    `json:"url"`
}

func sidecar(plan string) string { return plan + ".tofugraph.json" }

// planChanges reads the instance keys a saved plan will change, using
// "show -json". Data source reads are not counted: they are refreshes.
func (r *runner) planChanges(txID, plan string) ([]string, error) {
	var buf bytes.Buffer
	if err := r.run(txID, &buf, "show", "-json", plan); err != nil {
		return nil, fmt.Errorf("reading the plan: %w", err)
	}
	var p struct {
		ResourceChanges []struct {
			Address         string `json:"address"`
			PreviousAddress string `json:"previous_address"`
			Deposed         string `json:"deposed"`
			Change          struct {
				Actions []string `json:"actions"`
			} `json:"change"`
		} `json:"resource_changes"`
	}
	if err := json.Unmarshal(buf.Bytes(), &p); err != nil {
		return nil, fmt.Errorf("reading the plan: %w", err)
	}
	seen := make(map[string]bool)
	for _, rc := range p.ResourceChanges {
		a := rc.Change.Actions
		moved := rc.PreviousAddress != "" && rc.PreviousAddress != rc.Address
		if !moved && (len(a) == 0 || (len(a) == 1 && (a[0] == "no-op" || a[0] == "read"))) {
			continue
		}
		key := rc.Address
		if rc.Deposed != "" {
			key += " (deposed " + rc.Deposed + ")"
		}
		seen[key] = true
		if moved {
			seen[rc.PreviousAddress] = true
		}
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys, nil
}

// plan opens a transaction, runs plan into planPath, and records the
// planned changes on the transaction. It returns the transaction.
func (r *runner) plan(planPath string, extra []string) (store.Tx, error) {
	if _, hasPassword := backendAddress("."); hasPassword {
		return store.Tx{}, errors.New("the backend configuration sets a password; remove it and pass the API key in TOFUGRAPH_API_KEY or TF_HTTP_PASSWORD, so that tofugraph can route the run to its transaction")
	}
	c := r.conn.c
	var tx store.Tx
	if err := c.do("POST", apiStatePath(*r.conn.state)+"/transactions", nil, &tx); err != nil {
		return tx, fmt.Errorf("opening a transaction: %w", err)
	}
	abort := func() { _ = c.do("POST", "/api/v1/transactions/"+tx.ID+"/abort", nil, nil) }

	args := append([]string{"plan", "-input=false", "-out=" + planPath}, extra...)
	if err := r.run(tx.ID, r.stdout, args...); err != nil {
		abort()
		return tx, fmt.Errorf("plan failed: %w", err)
	}
	keys, err := r.planChanges(tx.ID, planPath)
	if err != nil {
		abort()
		return tx, err
	}
	if err := c.do("PUT", "/api/v1/transactions/"+tx.ID+"/intent", map[string]any{"addresses": keys}, &tx); err != nil {
		abort()
		if isStatus(err, 409) {
			return tx, fmt.Errorf("the plan conflicts with other changes to this state; nothing was applied:\n%w", err)
		}
		return tx, err
	}
	pf, _ := json.MarshalIndent(planFile{TxID: tx.ID, State: *r.conn.state, URL: c.url}, "", "  ")
	if err := os.WriteFile(sidecar(planPath), pf, 0o600); err != nil {
		abort()
		return tx, err
	}
	fmt.Fprintf(r.stderr, "\ntofugraph: transaction %s reserves %d planned changes on %s.\n", tx.ID, len(keys), r.conn.state)
	return tx, nil
}

// apply applies a saved plan inside its transaction and commits it.
func (r *runner) apply(planPath string, txID string, extra []string) error {
	c := r.conn.c
	args := append(append([]string{"apply", "-input=false"}, extra...), planPath)
	applyErr := r.run(txID, r.stdout, args...)
	// Commit even if apply failed part way: the state it wrote describes
	// what now exists.
	var tx store.Tx
	if err := c.do("POST", "/api/v1/transactions/"+txID+"/commit", nil, &tx); err != nil {
		if isStatus(err, 409) {
			return fmt.Errorf("could not commit transaction %s:\n%w\nThe applied state is kept in the transaction; download it with: tofugraph tx state %s", txID, err, txID)
		}
		return fmt.Errorf("committing transaction %s: %w", txID, err)
	}
	for _, l := range tx.Log {
		if l.Level == "warn" {
			fmt.Fprintln(r.stderr, "tofugraph: warning:", l.Message)
		}
	}
	if tx.Revision > 0 {
		fmt.Fprintf(r.stderr, "tofugraph: committed transaction %s as revision %d (%d instances changed).\n", txID, tx.Revision, len(tx.Changes))
	} else {
		fmt.Fprintf(r.stderr, "tofugraph: committed transaction %s with no state changes.\n", txID)
	}
	_ = os.Remove(sidecar(planPath))
	if applyErr != nil {
		return fmt.Errorf("apply failed: %w", applyErr)
	}
	return nil
}

func newRunner(stateFlag string, stdout, stderr io.Writer) (*runner, error) {
	conn, err := connect(stateFlag, true)
	if err != nil {
		return nil, err
	}
	bin, err := tfCommand()
	if err != nil {
		return nil, err
	}
	return &runner{conn: conn, bin: bin, stdin: os.Stdin, stdout: stdout, stderr: stderr}, nil
}

func runPlan(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("plan", flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateFlag := fs.String("state", "", "state as TENANT/STATE[/WORKSPACE] (TOFUGRAPH_STATE)")
	out := fs.String("out", "tofugraph.tfplan", "where to save the plan")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: tofugraph plan [flags] [-- tofu plan arguments]")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	r, err := newRunner(*stateFlag, stdout, stderr)
	if err != nil {
		return err
	}
	if _, err := r.plan(*out, fs.Args()); err != nil {
		return err
	}
	fmt.Fprintf(stderr, "tofugraph: apply it with: tofugraph apply %s\n", *out)
	return nil
}

func runApply(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("apply", flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateFlag := fs.String("state", "", "state as TENANT/STATE[/WORKSPACE] (TOFUGRAPH_STATE)")
	auto := fs.Bool("auto-approve", false, "apply without asking for confirmation")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: tofugraph apply [flags] [PLANFILE] [-- tofu arguments]")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	rest := fs.Args()

	// Apply a saved plan.
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		planPath := rest[0]
		b, err := os.ReadFile(sidecar(planPath))
		if err != nil {
			return fmt.Errorf("%s was not made by tofugraph plan (%v)", planPath, err)
		}
		var pf planFile
		if err := json.Unmarshal(b, &pf); err != nil {
			return fmt.Errorf("reading %s: %w", sidecar(planPath), err)
		}
		name := pf.State.Tenant + "/" + pf.State.State + "/" + pf.State.Workspace
		r, err := newRunner(name, stdout, stderr)
		if err != nil {
			return err
		}
		return r.apply(planPath, pf.TxID, rest[1:])
	}

	// Plan and apply in one go.
	r, err := newRunner(*stateFlag, stdout, stderr)
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "tofugraph-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	planPath := filepath.Join(dir, "plan.tfplan")
	tx, err := r.plan(planPath, rest)
	if err != nil {
		return err
	}
	if len(tx.Intent) == 0 {
		_ = r.conn.c.do("POST", "/api/v1/transactions/"+tx.ID+"/commit", nil, nil)
		fmt.Fprintln(stderr, "tofugraph: no changes to apply.")
		return nil
	}
	if !*auto {
		fmt.Fprint(stderr, "\nDo you want to apply this plan? Only 'yes' will be accepted: ")
		line, _ := bufio.NewReader(r.stdin).ReadString('\n')
		if strings.TrimSpace(line) != "yes" {
			_ = r.conn.c.do("POST", "/api/v1/transactions/"+tx.ID+"/abort", nil, nil)
			return errors.New("apply cancelled")
		}
	}
	return r.apply(planPath, tx.ID, nil)
}
