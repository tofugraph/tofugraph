package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/tfstate"
)

func openTest(t *testing.T, key []byte) (*Bolt, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "tofugraph.db")
	s, err := Open(path, Options{EncryptionKey: key})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, path
}

var ref = StateRef{Tenant: "acme", State: "networking", Workspace: DefaultWorkspace}

func stateJSON(serial int, instances ...string) []byte {
	var res []string
	for _, in := range instances {
		name, val, _ := strings.Cut(in, "=")
		res = append(res, fmt.Sprintf(`{"mode":"managed","type":"terraform_data","name":%q,"provider":"provider[\"terraform.io/builtin/terraform\"]","instances":[{"schema_version":0,"attributes":{"id":%q,"input":%q},"sensitive_attributes":[],"dependencies":["terraform_data.base"]}]}`, name, name, val))
	}
	return []byte(fmt.Sprintf(`{"version":4,"terraform_version":"1.13.11","serial":%d,"lineage":"lin-1","outputs":{"out":{"value":"v%d","type":"string"}},"resources":[%s]}`, serial, serial, strings.Join(res, ",")))
}

func TestCommitAndRead(t *testing.T) {
	s, _ := openTest(t, nil)

	if _, err := s.ReadRevision(ref, 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing state: %v", err)
	}

	v1 := stateJSON(1, "a=1", "b=1")
	tx1, err := s.Commit(ref, v1, CommitOptions{Actor: "alice"})
	if err != nil {
		t.Fatal(err)
	}
	if tx1.Revision != 1 || tx1.BaseRevision != 0 || len(tx1.Changes) != 2 {
		t.Fatalf("tx1: %+v", tx1)
	}

	v2 := stateJSON(2, "a=1", "b=2", "c=1")
	tx2, err := s.Commit(ref, v2, CommitOptions{Actor: "bob"})
	if err != nil {
		t.Fatal(err)
	}
	want := []tfstate.Change{
		{Key: "terraform_data.b", Action: tfstate.Update},
		{Key: "terraform_data.c", Action: tfstate.Create},
	}
	if fmt.Sprint(tx2.Changes) != fmt.Sprint(want) || tx2.BaseRevision != 1 || tx2.Revision != 2 {
		t.Fatalf("tx2: %+v", tx2)
	}

	head, err := s.ReadRevision(ref, 0)
	if err != nil || !bytes.Equal(head, v2) {
		t.Fatalf("head: %v %s", err, head)
	}
	old, err := s.ReadRevision(ref, 1)
	if err != nil || !bytes.Equal(old, v1) {
		t.Fatalf("revision 1: %v %s", err, old)
	}

	meta, err := s.GetState(ref)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Revision != 2 || meta.Serial != 2 || meta.Lineage != "lin-1" || meta.Instances != 3 {
		t.Fatalf("meta: %+v", meta)
	}

	insts, err := s.ListInstances(ref)
	if err != nil || len(insts) != 3 {
		t.Fatalf("instances: %v %+v", err, insts)
	}
	if insts[1].Address != "terraform_data.b" || !tfstate.EqualJSON(insts[1].Attributes, []byte(`{"id":"b","input":"2"}`)) {
		t.Fatalf("instance b: %+v", insts[1])
	}
	outs, err := s.ListOutputs(ref)
	if err != nil || len(outs) != 1 || string(outs[0].Value) != `"v2"` {
		t.Fatalf("outputs: %v %+v", err, outs)
	}
	edges, err := s.ListEdges(ref)
	if err != nil || len(edges) != 3 || edges[0].To != "terraform_data.base" {
		t.Fatalf("edges: %v %+v", err, edges)
	}

	revs, err := s.ListRevisions(ref)
	if err != nil || len(revs) != 2 || revs[1].Actor != "bob" || revs[1].Size != len(v2) {
		t.Fatalf("revisions: %v %+v", err, revs)
	}
	txs, err := s.ListTransactions(ref)
	if err != nil || len(txs) != 2 || txs[0].ID != tx1.ID || txs[1].ID != tx2.ID {
		t.Fatalf("transactions: %v %+v", err, txs)
	}

	// Removing an instance deletes it from the graph.
	if _, err := s.Commit(ref, stateJSON(3, "a=1"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	insts, _ = s.ListInstances(ref)
	if len(insts) != 1 {
		t.Fatalf("after delete: %+v", insts)
	}
}

func TestCommitRejectsInvalidState(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Commit(ref, []byte(`{"version":3}`), CommitOptions{}); err == nil {
		t.Fatal("expected error")
	}
	bad := ref
	bad.State = "../x"
	if _, err := s.Commit(bad, stateJSON(1), CommitOptions{}); !errors.Is(err, ErrInvalidName) {
		t.Fatalf("invalid name: %v", err)
	}
}

func TestLocking(t *testing.T) {
	s, _ := openTest(t, nil)
	info := json.RawMessage(`{"ID":"l1","Who":"alice"}`)
	if _, err := s.Lock(ref, "l1", info, "alice"); err != nil {
		t.Fatal(err)
	}
	// Same ID again is fine.
	if _, err := s.Lock(ref, "l1", info, "alice"); err != nil {
		t.Fatal(err)
	}
	var le *LockedError
	if _, err := s.Lock(ref, "l2", nil, "bob"); !errors.As(err, &le) || le.Lock.ID != "l1" || string(le.Lock.Info) != string(info) {
		t.Fatalf("second lock: %v", err)
	}
	// Writes need the lock ID.
	if _, err := s.Commit(ref, stateJSON(1), CommitOptions{}); !errors.As(err, &le) {
		t.Fatalf("commit without lock ID: %v", err)
	}
	if _, err := s.Commit(ref, stateJSON(1), CommitOptions{LockID: "l2"}); !errors.As(err, &le) {
		t.Fatalf("commit with wrong lock ID: %v", err)
	}
	if _, err := s.Commit(ref, stateJSON(1), CommitOptions{LockID: "l1"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Unlock(ref, "l2", "bob"); !errors.As(err, &le) {
		t.Fatalf("unlock with wrong ID: %v", err)
	}
	if err := s.Unlock(ref, "l1", "alice"); err != nil {
		t.Fatal(err)
	}
	if l, _ := s.GetLock(ref); l != nil {
		t.Fatalf("still locked: %+v", l)
	}
	if err := s.Unlock(ref, "anything", "alice"); err != nil {
		t.Fatalf("unlock when unlocked: %v", err)
	}
	// An empty ID releases any lock.
	if _, err := s.Lock(ref, "l3", nil, "carol"); err != nil {
		t.Fatal(err)
	}
	if err := s.Unlock(ref, "", "dave"); err != nil {
		t.Fatal(err)
	}
	if l, _ := s.GetLock(ref); l != nil {
		t.Fatalf("force unlock left %+v", l)
	}
	// Locks are per workspace.
	other := ref
	other.Workspace = "staging"
	if _, err := s.Lock(ref, "a", nil, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Lock(other, "b", nil, ""); err != nil {
		t.Fatal(err)
	}
}

func TestDeleteKeepsHistory(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Commit(ref, stateJSON(1, "a=1"), CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteState(ref, CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetState(ref); !errors.Is(err, ErrNotFound) {
		t.Fatalf("get after delete: %v", err)
	}
	if _, err := s.ReadRevision(ref, 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("read head after delete: %v", err)
	}
	if _, err := s.ReadRevision(ref, 1); err != nil {
		t.Fatalf("old revision lost: %v", err)
	}
	if insts, _ := s.ListInstances(ref); len(insts) != 0 {
		t.Fatalf("instances after delete: %+v", insts)
	}
	if states, _ := s.ListStates("acme"); len(states) != 0 {
		t.Fatalf("listed after delete: %+v", states)
	}
	tx, err := s.Commit(ref, stateJSON(1, "a=1"), CommitOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tx.Revision != 2 || tx.BaseRevision != 0 || len(tx.Changes) != 1 {
		t.Fatalf("recreate: %+v", tx)
	}
}

func TestListStatesByTenant(t *testing.T) {
	s, _ := openTest(t, nil)
	for _, r := range []StateRef{
		{"acme", "net", "default"}, {"acme", "net", "staging"}, {"acme2", "net", "default"},
	} {
		if _, err := s.Commit(r, stateJSON(1), CommitOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	acme, _ := s.ListStates("acme")
	all, _ := s.ListStates(AllTenants)
	if len(acme) != 2 || len(all) != 3 {
		t.Fatalf("acme=%d all=%d", len(acme), len(all))
	}
}

func TestEncryptionAtRest(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	s, path := openTest(t, key)
	secret := "very-secret-attribute-value"
	data := stateJSON(1, "a="+secret)
	if _, err := s.Commit(ref, data, CommitOptions{}); err != nil {
		t.Fatal(err)
	}
	got, err := s.ReadRevision(ref, 0)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("read: %v", err)
	}
	s.Close()

	// The secret must not appear anywhere in the file.
	raw := readFile(t, path)
	if bytes.Contains(raw, []byte(secret)) {
		t.Fatal("secret stored in plain text")
	}

	// Without the key the data cannot be read.
	s2, err := Open(path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s2.ReadRevision(ref, 0); !errors.Is(err, ErrNoEncryptionKey) {
		t.Fatalf("read without key: %v", err)
	}
	s2.Close()

	// With the wrong key it fails too.
	s3, err := Open(path, Options{EncryptionKey: bytes.Repeat([]byte{8}, 32)})
	if err != nil {
		t.Fatal(err)
	}
	defer s3.Close()
	if _, err := s3.ReadRevision(ref, 0); err == nil {
		t.Fatal("read with wrong key succeeded")
	}
}

func TestAPIKeys(t *testing.T) {
	s, _ := openTest(t, nil)
	secret, key, err := s.CreateAPIKey("acme", "ci")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(secret, "tfg_") || key.Tenant != "acme" {
		t.Fatalf("key: %s %+v", secret, key)
	}
	got, err := s.LookupAPIKey(secret)
	if err != nil || got.ID != key.ID || !got.CanAccess("acme") || got.CanAccess("other") || got.Admin() {
		t.Fatalf("lookup: %v %+v", err, got)
	}
	if _, err := s.LookupAPIKey(secret + "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wrong secret: %v", err)
	}
	admin, _, err := s.CreateAPIKey(AllTenants, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if k, _ := s.LookupAPIKey(admin); !k.Admin() || !k.CanAccess("anything") {
		t.Fatalf("admin: %+v", k)
	}
	if _, _, err := s.CreateAPIKey("api", ""); err == nil {
		t.Fatal("expected reserved tenant")
	}
	if _, _, err := s.CreateAPIKey("bad/name", ""); err == nil {
		t.Fatal("expected invalid tenant")
	}
	keys, _ := s.ListAPIKeys()
	if len(keys) != 2 {
		t.Fatalf("list: %+v", keys)
	}
	if err := s.DeleteAPIKey(key.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.LookupAPIKey(secret); !errors.Is(err, ErrNotFound) {
		t.Fatalf("after delete: %v", err)
	}
	if err := s.DeleteAPIKey(key.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete twice: %v", err)
	}
}

func TestAuditLog(t *testing.T) {
	s, _ := openTest(t, nil)
	if _, err := s.Lock(ref, "l1", nil, "alice"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Commit(ref, stateJSON(1), CommitOptions{LockID: "l1", Actor: "alice"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Unlock(ref, "l1", "alice"); err != nil {
		t.Fatal(err)
	}
	evs, err := s.ListAudit(10)
	if err != nil {
		t.Fatal(err)
	}
	var actions []string
	for _, e := range evs {
		actions = append(actions, e.Action)
	}
	if strings.Join(actions, ",") != "state.unlock,state.write,state.lock" {
		t.Fatalf("audit: %v", actions)
	}
}

func TestOpenTwiceFails(t *testing.T) {
	_, path := openTest(t, nil)
	if _, err := Open(path, Options{Timeout: 50e6}); err == nil || !strings.Contains(err.Error(), "in use") {
		t.Fatalf("second open: %v", err)
	}
}

func TestValidName(t *testing.T) {
	for _, n := range []string{"a", "acme", "net-work_1.prod", strings.Repeat("a", 128)} {
		if !ValidName(n) {
			t.Errorf("%q should be valid", n)
		}
	}
	for _, n := range []string{"", "-a", ".a", "a/b", "a b", "lock", strings.Repeat("a", 129), "ä"} {
		if ValidName(n) {
			t.Errorf("%q should be invalid", n)
		}
	}
}

func TestNewIDSortsByTime(t *testing.T) {
	s, _ := openTest(t, nil)
	a := newID(s.now())
	b := newID(s.now().Add(1e6))
	if !(a < b) || len(a) != 26 {
		t.Fatalf("%s %s", a, b)
	}
}

func readFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
