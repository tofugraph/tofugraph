package store

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/tfstate"
)

// stateWith builds a state with terraform_data instances name=value and
// one output.
func stateWith(serial int, out string, kv ...string) []byte {
	var res []string
	for _, in := range kv {
		name, val, _ := strings.Cut(in, "=")
		res = append(res, fmt.Sprintf(`{"mode":"managed","type":"terraform_data","name":%q,"provider":"p","instances":[{"schema_version":0,"attributes":{"id":%q,"v":%q}}]}`, name, name, val))
	}
	return []byte(fmt.Sprintf(`{"version":4,"terraform_version":"1.13.11","serial":%d,"lineage":"lin-1","outputs":{"o":{"value":%q,"type":"string"}},"resources":[%s]}`, serial, out, strings.Join(res, ",")))
}

func attrsOf(t *testing.T, s *Bolt) map[string]string {
	t.Helper()
	data, err := s.ReadRevision(ref, 0)
	if err != nil {
		t.Fatal(err)
	}
	st, err := tfstate.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for k, e := range st.Instances() {
		c, _ := tfstate.Canonical(e.Instance.Attributes())
		out[k] = string(c)
	}
	c, _ := tfstate.Canonical(st.Outputs["o"].Value())
	out["output o"] = string(c)
	out["serial"] = fmt.Sprint(st.Serial)
	return out
}

func TestTxFastPath(t *testing.T) {
	s, _ := openTest(t, nil)
	tx, err := s.BeginTx(ref, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if tx.Status != TxOpen || tx.BaseRevision != 0 {
		t.Fatalf("begin: %+v", tx)
	}
	if _, err := s.ReadTxState(tx.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("read empty: %v", err)
	}
	data := stateWith(1, "x", "a=1", "b=1")
	if err := s.WriteTxState(tx.ID, data); err != nil {
		t.Fatal(err)
	}
	// Not visible until commit.
	if _, err := s.ReadRevision(ref, 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("visible before commit: %v", err)
	}
	if got, _ := s.ReadTxState(tx.ID); string(got) != string(data) {
		t.Fatal("tx state not returned")
	}
	done, err := s.CommitTx(tx.ID, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if done.Status != TxCommitted || done.Revision != 1 || len(done.Changes) != 2 || done.CommittedAt == nil {
		t.Fatalf("commit: %+v", done)
	}
	if got, _ := s.ReadRevision(ref, 0); string(got) != string(data) {
		t.Fatal("fast path must store the state unchanged")
	}
	if _, err := s.CommitTx(tx.ID, "alice"); !errors.Is(err, ErrTxNotOpen) {
		t.Fatalf("commit twice: %v", err)
	}
	if err := s.WriteTxState(tx.ID, data); !errors.Is(err, ErrTxNotOpen) {
		t.Fatalf("write after commit: %v", err)
	}
	got, err := s.GetTx(tx.ID)
	if err != nil || got.Status != TxCommitted || len(got.Log) < 3 {
		t.Fatalf("get: %v %+v", err, got)
	}
}

func TestTxDisjointParallel(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Commit(ref, stateWith(1, "x", "a=1", "b=1"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	t1, _ := s.BeginTx(ref, "alice")
	t2, _ := s.BeginTx(ref, "bob")
	if t1.BaseRevision != 1 || t2.BaseRevision != 1 {
		t.Fatal("base revision")
	}
	if _, err := s.SetTxIntent(t1.ID, []string{"terraform_data.a"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetTxIntent(t2.ID, []string{"terraform_data.b", "terraform_data.c"}); err != nil {
		t.Fatal(err)
	}
	// t1 changes a and the output; t2 changes b and adds c.
	if err := s.WriteTxState(t1.ID, stateWith(2, "from-t1", "a=2", "b=1")); err != nil {
		t.Fatal(err)
	}
	if err := s.WriteTxState(t2.ID, stateWith(2, "x", "a=1", "b=2", "c=1")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommitTx(t1.ID, ""); err != nil {
		t.Fatal(err)
	}
	c2, err := s.CommitTx(t2.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if c2.Revision != 3 {
		t.Fatalf("t2 revision: %+v", c2)
	}
	got := attrsOf(t, s)
	want := map[string]string{
		"terraform_data.a": `{"id":"a","v":"2"}`,
		"terraform_data.b": `{"id":"b","v":"2"}`,
		"terraform_data.c": `{"id":"c","v":"1"}`,
		"output o":         `"from-t1"`,
		"serial":           "3",
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("merged state:\n got %v\nwant %v", got, want)
	}
	insts, _ := s.ListInstances(ref)
	if len(insts) != 3 {
		t.Fatalf("graph: %d instances", len(insts))
	}
}

func TestTxConflicts(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Commit(ref, stateWith(1, "x", "a=1", "b=1"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	t1, _ := s.BeginTx(ref, "alice")
	t2, _ := s.BeginTx(ref, "bob")
	if _, err := s.SetTxIntent(t1.ID, []string{"terraform_data.a"}); err != nil {
		t.Fatal(err)
	}

	// An overlapping intent with an open transaction is refused at plan time.
	var ce *ConflictError
	if _, err := s.SetTxIntent(t2.ID, []string{"terraform_data.a"}); !errors.As(err, &ce) || ce.Conflicts[0].Reason != "open" || ce.Conflicts[0].TxID != t1.ID {
		t.Fatalf("open overlap: %v", err)
	}

	// Once t1 commits, a stale plan on a is refused too.
	if err := s.WriteTxState(t1.ID, stateWith(2, "x", "a=2", "b=1")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommitTx(t1.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetTxIntent(t2.ID, []string{"terraform_data.a"}); !errors.As(err, &ce) || ce.Conflicts[0].Reason != "committed" {
		t.Fatalf("committed overlap: %v", err)
	}

	// Without an intent, every change counts, so committing a change to a
	// gives 409 and leaves the state alone.
	if err := s.WriteTxState(t2.ID, stateWith(2, "x", "a=3", "b=1")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommitTx(t2.ID, ""); !errors.As(err, &ce) || ce.Conflicts[0].Address != "terraform_data.a" {
		t.Fatalf("commit conflict: %v", err)
	}
	if got := attrsOf(t, s)["terraform_data.a"]; got != `{"id":"a","v":"2"}` {
		t.Fatalf("state changed by conflicting commit: %s", got)
	}
	// The transaction stays open and can be aborted.
	ab, err := s.AbortTx(t2.ID, "bob")
	if err != nil || ab.Status != TxAborted {
		t.Fatalf("abort: %v %+v", err, ab)
	}
	if _, err := s.ReadTxState(t2.ID); err != nil {
		t.Fatalf("aborted tx should still read its base: %v", err)
	}
}

func TestTxRefreshDrift(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Commit(ref, stateWith(1, "x", "a=1", "b=1", "c=1"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	t1, _ := s.BeginTx(ref, "alice")
	t2, _ := s.BeginTx(ref, "bob")
	s.SetTxIntent(t1.ID, []string{"terraform_data.a"})
	s.SetTxIntent(t2.ID, []string{"terraform_data.b"})
	s.WriteTxState(t1.ID, stateWith(2, "x", "a=2", "b=1", "c=1"))
	if _, err := s.CommitTx(t1.ID, ""); err != nil {
		t.Fatal(err)
	}
	// t2 plans b, but its refresh also saw new values for a (changed by
	// t1) and c (changed by nobody).
	s.WriteTxState(t2.ID, stateWith(2, "x", "a=refreshed", "b=2", "c=refreshed"))
	c2, err := s.CommitTx(t2.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	got := attrsOf(t, s)
	if got["terraform_data.a"] != `{"id":"a","v":"2"}` {
		t.Fatalf("a: committed value must win over drift, got %s", got["terraform_data.a"])
	}
	if got["terraform_data.b"] != `{"id":"b","v":"2"}` || got["terraform_data.c"] != `{"id":"c","v":"refreshed"}` {
		t.Fatalf("b/c: %v", got)
	}
	warned := false
	for _, l := range c2.Log {
		if l.Level == "warn" && strings.Contains(l.Message, "terraform_data.a") {
			warned = true
		}
	}
	if !warned {
		t.Fatalf("no drift warning in log: %+v", c2.Log)
	}
}

func TestTxRespectsHTTPLock(t *testing.T) {
	s, _ := openTest(t, nil)
	t1, _ := s.BeginTx(ref, "alice")
	s.WriteTxState(t1.ID, stateWith(1, "x", "a=1"))
	if _, err := s.Lock(ref, "held", nil, "bob"); err != nil {
		t.Fatal(err)
	}
	var le *LockedError
	if _, err := s.CommitTx(t1.ID, ""); !errors.As(err, &le) {
		t.Fatalf("commit while locked: %v", err)
	}
	s.Unlock(ref, "held", "bob")
	if _, err := s.CommitTx(t1.ID, ""); err != nil {
		t.Fatal(err)
	}
}

func TestTxHTTPWriteConflicts(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Commit(ref, stateWith(1, "x", "a=1"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	t1, _ := s.BeginTx(ref, "alice")
	s.SetTxIntent(t1.ID, []string{"terraform_data.a"})
	// A stock binary writes a through the HTTP backend meanwhile.
	if _, err := s.Commit(ref, stateWith(2, "x", "a=http"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	s.WriteTxState(t1.ID, stateWith(2, "x", "a=tx"))
	var ce *ConflictError
	if _, err := s.CommitTx(t1.ID, ""); !errors.As(err, &ce) {
		t.Fatalf("expected conflict with HTTP write: %v", err)
	}
}

func TestTxLineageAndDelete(t *testing.T) {
	s, _ := openTest(t, nil)
	s.Commit(ref, stateWith(1, "x", "a=1"), CommitOptions{})
	t1, _ := s.BeginTx(ref, "")
	s.WriteTxState(t1.ID, []byte(strings.Replace(string(stateWith(2, "x", "a=2")), "lin-1", "other", 1)))
	var ce *ConflictError
	if _, err := s.CommitTx(t1.ID, ""); !errors.As(err, &ce) || !strings.Contains(err.Error(), "lineage") {
		t.Fatalf("lineage: %v", err)
	}
	t2, _ := s.BeginTx(ref, "")
	s.WriteTxState(t2.ID, stateWith(2, "x", "a=2"))
	if err := s.DeleteState(ref, CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommitTx(t2.ID, ""); !errors.As(err, &ce) || !strings.Contains(err.Error(), "deleted") {
		t.Fatalf("deleted: %v", err)
	}
}

func TestTxCommitWithoutWrite(t *testing.T) {
	s, _ := openTest(t, nil)
	t1, _ := s.BeginTx(ref, "")
	c, err := s.CommitTx(t1.ID, "")
	if err != nil || c.Status != TxCommitted || c.Revision != 0 {
		t.Fatalf("%v %+v", err, c)
	}
	if _, err := s.GetTx("nope"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
