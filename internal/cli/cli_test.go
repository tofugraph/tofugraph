package cli

import (
	"bytes"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/server"
	"github.com/tofugraph/tofugraph/internal/store"
)

func run(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := Run(args, &out, &errb)
	return code, out.String(), errb.String()
}

func TestKeysOffline(t *testing.T) {
	db := filepath.Join(t.TempDir(), "db")
	code, out, errOut := run(t, "keys", "create", "--admin", "--db", db)
	if code != 0 || !strings.HasPrefix(out, "tfg_") || !strings.Contains(errOut, "tenant *") {
		t.Fatalf("create admin: %d %q %q", code, out, errOut)
	}
	if code, _, _ := run(t, "keys", "create", "--tenant", "acme", "--name", "ci", "--db", db); code != 0 {
		t.Fatal("create tenant key")
	}
	code, out, _ = run(t, "keys", "list", "--db", db)
	if code != 0 || !strings.Contains(out, "acme") || !strings.Contains(out, "ci") {
		t.Fatalf("list: %q", out)
	}
	if code, _, _ := run(t, "keys", "create", "--db", db); code != 1 {
		t.Fatal("create without tenant should fail")
	}
	if code, _, _ := run(t, "keys", "create", "--tenant", "a", "--admin", "--db", db); code != 1 {
		t.Fatal("create with both should fail")
	}
}

func TestKeysThroughAPI(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "db"), store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	admin, _, err := st.CreateAPIKey(store.AllTenants, "admin")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(server.New(server.Config{Store: st}))
	defer srv.Close()
	t.Setenv("TOFUGRAPH_URL", srv.URL)
	t.Setenv("TOFUGRAPH_API_KEY", admin)

	code, out, errOut := run(t, "keys", "create", "--tenant", "acme")
	if code != 0 || !strings.HasPrefix(out, "tfg_") {
		t.Fatalf("create: %d %q %q", code, out, errOut)
	}
	tenantSecret := strings.TrimSpace(out)
	if k, err := st.LookupAPIKey(tenantSecret); err != nil || k.Tenant != "acme" {
		t.Fatalf("lookup: %v %+v", err, k)
	}
	code, out, _ = run(t, "keys", "list", "-o", "json")
	if code != 0 || strings.Count(out, `"id"`) != 2 {
		t.Fatalf("list: %q", out)
	}
	other, _, _ := st.CreateAPIKey("acme", "other")
	t.Setenv("TOFUGRAPH_API_KEY", other)
	if code, _, e := run(t, "keys", "list"); code != 1 || !strings.Contains(e, "admin") {
		t.Fatalf("non-admin key: %d %s", code, e)
	}
	t.Setenv("TOFUGRAPH_API_KEY", admin)

	keys, _ := st.ListAPIKeys()
	var id string
	for _, k := range keys {
		if k.Tenant == "acme" {
			id = k.ID
		}
	}
	if code, _, e := run(t, "keys", "delete", id); code != 0 {
		t.Fatalf("delete: %s", e)
	}
	if code, _, e := run(t, "keys", "delete", id); code != 1 || !strings.Contains(e, "no such key") {
		t.Fatalf("delete again: %d %s", code, e)
	}
}

func TestUsage(t *testing.T) {
	if code, _, _ := run(t); code != 2 {
		t.Fatal("no args")
	}
	if code, _, _ := run(t, "bogus"); code != 2 {
		t.Fatal("unknown command")
	}
	if code, out, _ := run(t, "version"); code != 0 || !strings.HasPrefix(out, "tofugraph ") {
		t.Fatal("version")
	}
	if code, _, _ := run(t, "serve", "-h"); code != 0 {
		t.Fatal("serve -h")
	}
	if code, _, _ := run(t, "serve", "--tls-cert", "x"); code != 1 {
		t.Fatal("tls cert without key")
	}
}
