package server

import (
	"bytes"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/store"
)

type env struct {
	t     *testing.T
	srv   *httptest.Server
	store *store.Bolt
	key   string // tenant key for "acme"
	admin string
}

func newEnv(t *testing.T, noAuth bool) *env {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "db"), store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	key, _, err := st.CreateAPIKey("acme", "test")
	if err != nil {
		t.Fatal(err)
	}
	admin, _, err := st.CreateAPIKey(store.AllTenants, "admin")
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(New(Config{Store: st, NoAuth: noAuth, Logger: logger, MaxStateSize: 1 << 16}))
	t.Cleanup(srv.Close)
	return &env{t: t, srv: srv, store: st, key: key, admin: admin}
}

func (e *env) do(method, path, key string, body []byte, hdr ...string) (*http.Response, string) {
	e.t.Helper()
	req, err := http.NewRequest(method, e.srv.URL+path, bytes.NewReader(body))
	if err != nil {
		e.t.Fatal(err)
	}
	if key != "" {
		req.SetBasicAuth("tofugraph", key)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

func (e *env) expect(method, path, key string, body []byte, want int) string {
	e.t.Helper()
	resp, b := e.do(method, path, key, body)
	if resp.StatusCode != want {
		e.t.Fatalf("%s %s: got %d, want %d: %s", method, path, resp.StatusCode, want, b)
	}
	return b
}

const state1 = `{"version":4,"terraform_version":"1.13.11","serial":1,"lineage":"l1","outputs":{},"resources":[{"mode":"managed","type":"terraform_data","name":"a","provider":"provider[\"terraform.io/builtin/terraform\"]","instances":[{"schema_version":0,"attributes":{"id":"x"},"sensitive_attributes":[]}]}]}`

func TestBackendRoundTrip(t *testing.T) {
	e := newEnv(t, false)
	e.expect("GET", "/acme/net", e.key, nil, 404)
	e.expect("POST", "/acme/net", e.key, []byte(state1), 200)
	if got := e.expect("GET", "/acme/net", e.key, nil, 200); got != state1 {
		t.Fatalf("GET returned %s", got)
	}
	// The default workspace can be named explicitly.
	if got := e.expect("GET", "/acme/net/default", e.key, nil, 200); got != state1 {
		t.Fatalf("GET default returned %s", got)
	}
	// Other workspaces are separate states.
	e.expect("GET", "/acme/net/staging", e.key, nil, 404)

	state2 := strings.Replace(state1, `"serial":1`, `"serial":2`, 1)
	e.expect("POST", "/acme/net", e.key, []byte(state2), 200)
	if got := e.expect("GET", "/acme/net?revision=1", e.key, nil, 200); got != state1 {
		t.Fatalf("revision 1: %s", got)
	}
	e.expect("GET", "/acme/net?revision=9", e.key, nil, 404)
	e.expect("GET", "/acme/net?revision=x", e.key, nil, 400)

	e.expect("DELETE", "/acme/net", e.key, nil, 200)
	e.expect("GET", "/acme/net", e.key, nil, 404)
	e.expect("DELETE", "/acme/net", e.key, nil, 404)
}

func TestBackendRejectsBadInput(t *testing.T) {
	e := newEnv(t, false)
	e.expect("POST", "/acme/net", e.key, []byte(`{"version":3}`), 400)
	e.expect("POST", "/acme/net", e.key, []byte(`not json`), 400)
	e.expect("POST", "/acme/net", e.key, bytes.Repeat([]byte("x"), 1<<17), 413)

	resp, _ := e.do("POST", "/acme/net", e.key, []byte(state1), "Content-MD5", "AAAAAAAAAAAAAAAAAAAAAA==")
	if resp.StatusCode != 400 {
		t.Fatalf("bad MD5: %d", resp.StatusCode)
	}
	sum := md5.Sum([]byte(state1))
	resp, _ = e.do("POST", "/acme/net", e.key, []byte(state1), "Content-MD5", base64.StdEncoding.EncodeToString(sum[:]))
	if resp.StatusCode != 200 {
		t.Fatalf("good MD5: %d", resp.StatusCode)
	}

	for _, p := range []string{"/acme", "/acme/net/ws/extra", "/acme/../x", "/acme/lock", "/acme/net/lock/lock"} {
		e.expect("GET", p, e.key, nil, 404)
	}
	e.expect("PATCH", "/acme/net", e.key, nil, 405)

	// Tenant names used by other endpoints are reserved.
	e.expect("POST", "/api/net", e.admin, []byte(state1), 404)
	e.expect("GET", "/api/v1/unknown", e.admin, nil, 404)
}

func TestAuth(t *testing.T) {
	e := newEnv(t, false)
	resp, _ := e.do("GET", "/acme/net", "", nil)
	if resp.StatusCode != 401 || resp.Header.Get("WWW-Authenticate") == "" {
		t.Fatalf("no key: %d", resp.StatusCode)
	}
	e.expect("GET", "/acme/net", "tfg_wrong", nil, 401)
	e.expect("GET", "/other/net", e.key, nil, 403)
	e.expect("GET", "/other/net", e.admin, nil, 404)

	// Bearer tokens work too.
	resp, _ = e.do("GET", "/acme/net", "", nil, "Authorization", "Bearer "+e.key)
	if resp.StatusCode != 404 {
		t.Fatalf("bearer: %d", resp.StatusCode)
	}
}

func TestNoAuth(t *testing.T) {
	e := newEnv(t, true)
	e.expect("POST", "/anyone/net", "", []byte(state1), 200)
	e.expect("GET", "/api/v1/keys", "", nil, 200)
}

func lockBody(id string) []byte {
	return []byte(`{"ID":"` + id + `","Operation":"OperationTypeApply","Info":"","Who":"alice@host","Version":"1.13.11","Created":"2026-12-11T00:00:00Z","Path":""}`)
}

func TestLocking(t *testing.T) {
	e := newEnv(t, false)
	e.expect("GET", "/acme/net/lock", e.key, nil, 404)
	e.expect("LOCK", "/acme/net/lock", e.key, lockBody("one"), 200)
	got := e.expect("GET", "/acme/net/lock", e.key, nil, 200)
	if !strings.Contains(got, `"Who":"alice@host"`) {
		t.Fatalf("lock info: %s", got)
	}

	// A second lock gets 423 with the holder's info.
	got = e.expect("LOCK", "/acme/net/lock", e.key, lockBody("two"), 423)
	var info struct{ ID string }
	if err := json.Unmarshal([]byte(got), &info); err != nil || info.ID != "one" {
		t.Fatalf("locked body: %s", got)
	}

	// Writes need the lock ID.
	e.expect("POST", "/acme/net", e.key, []byte(state1), 423)
	e.expect("POST", "/acme/net?ID=two", e.key, []byte(state1), 423)
	e.expect("POST", "/acme/net?ID=one", e.key, []byte(state1), 200)

	// Unlock with the wrong ID is a conflict.
	e.expect("UNLOCK", "/acme/net/lock", e.key, lockBody("two"), 409)
	e.expect("UNLOCK", "/acme/net/lock", e.key, lockBody("one"), 200)
	e.expect("UNLOCK", "/acme/net/lock", e.key, lockBody("one"), 200)

	// POST/DELETE work as lock methods too.
	e.expect("POST", "/acme/net/lock", e.key, lockBody("three"), 200)
	e.expect("DELETE", "/acme/net/lock", e.key, lockBody("three"), 200)

	// Workspaces lock separately.
	e.expect("LOCK", "/acme/net/lock", e.key, lockBody("a"), 200)
	e.expect("LOCK", "/acme/net/staging/lock", e.key, lockBody("b"), 200)

	// An empty unlock body releases any lock (terraform force-unlock).
	e.expect("UNLOCK", "/acme/net/lock", e.key, nil, 200)
	e.expect("LOCK", "/acme/net/lock", e.key, lockBody("five"), 200)
	e.expect("UNLOCK", "/acme/net/lock", e.key, []byte("null"), 200)
	e.expect("POST", "/acme/net", e.key, []byte(state1), 200)

	e.expect("LOCK", "/acme/net/lock", e.key, []byte(`{}`), 400)
	e.expect("UNLOCK", "/acme/net/lock", e.key, []byte(`{}`), 400)
	e.expect("PATCH", "/acme/net/lock", e.key, nil, 405)
}

func TestKeysAPI(t *testing.T) {
	e := newEnv(t, false)
	e.expect("GET", "/api/v1/keys", e.key, nil, 403)
	e.expect("GET", "/api/v1/keys", "", nil, 401)

	body := e.expect("POST", "/api/v1/keys", e.admin, []byte(`{"tenant":"beta","name":"ci"}`), 201)
	var created struct {
		ID, Tenant, Secret string
	}
	if err := json.Unmarshal([]byte(body), &created); err != nil || created.Tenant != "beta" || !strings.HasPrefix(created.Secret, "tfg_") {
		t.Fatalf("create: %s", body)
	}
	e.expect("POST", "/beta/net", created.Secret, []byte(state1), 200)
	e.expect("POST", "/api/v1/keys", e.admin, []byte(`{"tenant":"bad/name"}`), 400)

	list := e.expect("GET", "/api/v1/keys", e.admin, nil, 200)
	if strings.Contains(list, "tfg_") || strings.Count(list, `"id"`) != 3 {
		t.Fatalf("list: %s", list)
	}
	e.expect("DELETE", "/api/v1/keys/"+created.ID, e.admin, nil, 204)
	e.expect("DELETE", "/api/v1/keys/"+created.ID, e.admin, nil, 404)
	e.expect("GET", "/beta/net", created.Secret, nil, 401)
}

func TestHealthz(t *testing.T) {
	e := newEnv(t, false)
	e.expect("GET", "/healthz", "", nil, 200)
}
