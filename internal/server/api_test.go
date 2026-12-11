package server

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/tfstate"
)

func decodeJSON(t *testing.T, s string, v any) {
	t.Helper()
	if err := json.Unmarshal([]byte(s), v); err != nil {
		t.Fatalf("decoding %s: %v", s, err)
	}
}

const twoResources = `{"version":4,"terraform_version":"1.13.11","serial":1,"lineage":"l1","outputs":{"pw":{"value":"hunter2","type":"string","sensitive":true},"id":{"value":"x","type":"string"}},"resources":[
{"mode":"managed","type":"terraform_data","name":"a","provider":"provider[\"terraform.io/builtin/terraform\"]","instances":[{"schema_version":0,"attributes":{"id":"a","input":"1"},"sensitive_attributes":[]}]},
{"mode":"managed","type":"terraform_data","name":"b","provider":"provider[\"terraform.io/builtin/terraform\"]","instances":[{"schema_version":0,"attributes":{"id":"b","input":"1"},"sensitive_attributes":[],"dependencies":["terraform_data.a"]}]}]}`

func TestStatesAPI(t *testing.T) {
	e := newEnv(t, false)
	e.expect("POST", "/acme/net", e.key, []byte(twoResources), 200)
	e.expect("POST", "/acme/net", e.key, []byte(strings.Replace(strings.Replace(twoResources, `"serial":1`, `"serial":2`, 1), `"input":"1"},"sensitive_attributes":[],"dependencies"`, `"input":"2"},"sensitive_attributes":[],"dependencies"`, 1)), 200)
	e.expect("POST", "/beta/other", e.admin, []byte(twoResources), 200)

	var list struct {
		Items []struct{ Tenant, State, Workspace string }
		Total int
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states", e.key, nil, 200), &list)
	if list.Total != 1 || list.Items[0].State != "net" {
		t.Fatalf("tenant states: %+v", list)
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states", e.admin, nil, 200), &list)
	if list.Total != 2 {
		t.Fatalf("admin states: %+v", list)
	}
	e.expect("GET", "/api/v1/states?tenant=beta", e.key, nil, 403)

	var meta struct {
		Revision, Instances int
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states/acme/net/default", e.key, nil, 200), &meta)
	if meta.Revision != 2 || meta.Instances != 2 {
		t.Fatalf("meta: %+v", meta)
	}
	e.expect("GET", "/api/v1/states/acme/nope/default", e.key, nil, 404)
	e.expect("GET", "/api/v1/states/beta/other/default", e.key, nil, 403)

	var revs struct{ Total int }
	decodeJSON(t, e.expect("GET", "/api/v1/states/acme/net/default/revisions", e.key, nil, 200), &revs)
	if revs.Total != 2 {
		t.Fatalf("revisions: %+v", revs)
	}
	if got := e.expect("GET", "/api/v1/states/acme/net/default/revisions/1", e.key, nil, 200); got != twoResources {
		t.Fatal("revision 1 content")
	}

	var diff struct {
		Changes []struct{ Key, Action string }
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states/acme/net/default/diff?from=1&to=2", e.key, nil, 200), &diff)
	if len(diff.Changes) != 1 || diff.Changes[0].Key != "terraform_data.b" || diff.Changes[0].Action != "update" {
		t.Fatalf("diff: %+v", diff)
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states/acme/net/default/diff?from=0&to=1", e.key, nil, 200), &diff)
	if len(diff.Changes) != 2 {
		t.Fatalf("diff from empty: %+v", diff)
	}

	outs := e.expect("GET", "/api/v1/states/acme/net/default/outputs", e.key, nil, 200)
	if strings.Contains(outs, "hunter2") || !strings.Contains(outs, "(sensitive)") {
		t.Fatalf("outputs not masked: %s", outs)
	}
	if !strings.Contains(e.expect("GET", "/api/v1/states/acme/net/default/outputs?show_sensitive=true", e.key, nil, 200), "hunter2") {
		t.Fatal("show_sensitive")
	}

	var br struct {
		Dependents []struct {
			Address  string
			Distance int
		}
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states/acme/net/default/blast-radius?address=terraform_data.a", e.key, nil, 200), &br)
	if len(br.Dependents) != 1 || br.Dependents[0].Address != "terraform_data.b" {
		t.Fatalf("blast radius: %+v", br)
	}
	e.expect("GET", "/api/v1/states/acme/net/default/blast-radius", e.key, nil, 400)
}

func TestResourcesAPI(t *testing.T) {
	e := newEnv(t, false)
	e.expect("POST", "/acme/net", e.key, []byte(twoResources), 200)
	e.expect("POST", "/beta/other", e.admin, []byte(twoResources), 200)

	var res struct {
		Items      []struct{ Tenant, Address string }
		Total      int
		NextCursor string `json:"next_cursor"`
	}
	decodeJSON(t, e.expect("GET", "/api/v1/resources", e.key, nil, 200), &res)
	if res.Total != 2 || res.Items[0].Tenant != "acme" {
		t.Fatalf("tenant scope: %+v", res)
	}
	decodeJSON(t, e.expect("GET", "/api/v1/resources?limit=3", e.admin, nil, 200), &res)
	if res.Total != 4 || len(res.Items) != 3 || res.NextCursor != "3" {
		t.Fatalf("page 1: %+v", res)
	}
	res.NextCursor = ""
	decodeJSON(t, e.expect("GET", "/api/v1/resources?limit=3&cursor=3", e.admin, nil, 200), &res)
	if len(res.Items) != 1 || res.NextCursor != "" {
		t.Fatalf("page 2: %+v", res)
	}

	where := `attrs.id%20%3D%3D%20%22b%22` // attrs.id == "b"
	decodeJSON(t, e.expect("GET", "/api/v1/resources?where="+where, e.key, nil, 200), &res)
	if res.Total != 1 || res.Items[0].Address != "terraform_data.b" {
		t.Fatalf("where: %+v", res)
	}
	e.expect("GET", "/api/v1/resources?where=type%20%3D%3D", e.key, nil, 400)
	e.expect("GET", "/api/v1/resources?limit=0", e.key, nil, 400)
	e.expect("GET", "/api/v1/resources?tenant=beta", e.key, nil, 403)

	var sum struct {
		Items []struct {
			Key       string
			Instances int
		}
	}
	decodeJSON(t, e.expect("GET", "/api/v1/resources/summary?by=type", e.admin, nil, 200), &sum)
	if len(sum.Items) != 1 || sum.Items[0].Key != "terraform_data" || sum.Items[0].Instances != 4 {
		t.Fatalf("summary: %+v", sum)
	}
	e.expect("GET", "/api/v1/resources/summary?by=color", e.key, nil, 400)

	e.expect("GET", "/api/v1/audit", e.key, nil, 403)
	if !strings.Contains(e.expect("GET", "/api/v1/audit?limit=5", e.admin, nil, 200), "state.write") {
		t.Fatal("audit")
	}
}

func TestTransactionsAPI(t *testing.T) {
	e := newEnv(t, false)
	e.expect("POST", "/acme/net", e.key, []byte(twoResources), 200)

	begin := func() string {
		var tx struct {
			ID           string
			Status       string
			BaseRevision int `json:"base_revision"`
		}
		decodeJSON(t, e.expect("POST", "/api/v1/states/acme/net/default/transactions", e.key, nil, 201), &tx)
		if tx.Status != "open" || tx.BaseRevision != 1 {
			t.Fatalf("begin: %+v", tx)
		}
		return tx.ID
	}
	t1, t2 := begin(), begin()

	e.expect("PUT", "/api/v1/transactions/"+t1+"/intent", e.key, []byte(`{"addresses":["terraform_data.a"]}`), 200)
	var conflict struct {
		Conflicts []struct{ Address, TxID, Reason string } `json:"conflicts"`
	}
	body := e.expect("PUT", "/api/v1/transactions/"+t2+"/intent", e.key, []byte(`{"addresses":["terraform_data.a"]}`), 409)
	decodeJSON(t, body, &conflict)
	if len(conflict.Conflicts) != 1 || conflict.Conflicts[0].Reason != "open" {
		t.Fatalf("conflict: %s", body)
	}
	e.expect("PUT", "/api/v1/transactions/"+t2+"/intent", e.key, []byte(`{"addresses":["terraform_data.b"]}`), 200)

	// The backend URL with KEY#TX reads and writes the transaction.
	txKey := func(id string) string { return e.key + "#" + id }
	if got := e.expect("GET", "/acme/net", txKey(t1), nil, 200); got != twoResources {
		t.Fatal("tx read should return the base revision")
	}
	e.expect("LOCK", "/acme/net/lock", txKey(t1), lockBody("x"), 200)
	e.expect("UNLOCK", "/acme/net/lock", txKey(t1), lockBody("x"), 200)
	e.expect("GET", "/acme/other", txKey(t1), nil, 404)

	a2 := strings.Replace(strings.Replace(twoResources, `"serial":1`, `"serial":2`, 1), `"id":"a","input":"1"`, `"id":"a","input":"2"`, 1)
	b2 := strings.Replace(strings.Replace(twoResources, `"serial":1`, `"serial":2`, 1), `"id":"b","input":"1"`, `"id":"b","input":"2"`, 1)
	e.expect("POST", "/acme/net", txKey(t1), []byte(a2), 200)
	e.expect("POST", "/acme/net", txKey(t2), []byte(b2), 200)
	if got := e.expect("GET", "/acme/net", e.key, nil, 200); got != twoResources {
		t.Fatal("live state changed before commit")
	}
	if got := e.expect("GET", "/api/v1/transactions/"+t1+"/state", e.key, nil, 200); got != a2 {
		t.Fatal("tx state endpoint")
	}

	e.expect("POST", "/api/v1/transactions/"+t1+"/commit", e.key, nil, 200)
	e.expect("POST", "/api/v1/transactions/"+t2+"/commit", e.key, nil, 200)
	e.expect("POST", "/api/v1/transactions/"+t2+"/commit", e.key, nil, 409)
	e.expect("POST", "/acme/net", txKey(t2), []byte(b2), 409)

	live, err := tfstate.Parse([]byte(e.expect("GET", "/acme/net", e.key, nil, 200)))
	if err != nil {
		t.Fatal(err)
	}
	for k, en := range live.Instances() {
		if c, _ := tfstate.Canonical(en.Instance.Attributes()); !strings.Contains(string(c), `"input":"2"`) {
			t.Fatalf("%s missing its change: %s", k, en.Instance.Attributes())
		}
	}

	var txs struct {
		Items []struct{ ID, Status string }
	}
	decodeJSON(t, e.expect("GET", "/api/v1/states/acme/net/default/transactions?status=committed", e.key, nil, 200), &txs)
	if len(txs.Items) != 3 || txs.Items[0].ID != t2 {
		t.Fatalf("transactions: %+v", txs)
	}

	// An open transaction can be aborted once.
	var tx3 struct{ ID string }
	decodeJSON(t, e.expect("POST", "/api/v1/states/acme/net/default/transactions", e.key, nil, 201), &tx3)
	e.expect("POST", "/api/v1/transactions/"+tx3.ID+"/abort", e.key, nil, 200)
	e.expect("POST", "/api/v1/transactions/"+tx3.ID+"/abort", e.key, nil, 409)

	// Other tenants cannot see transactions.
	other := e.expect("POST", "/api/v1/keys", e.admin, []byte(`{"tenant":"beta"}`), 201)
	var ok struct{ Secret string }
	decodeJSON(t, other, &ok)
	e.expect("GET", "/api/v1/transactions/"+t1, ok.Secret, nil, 404)
	e.expect("GET", "/api/v1/transactions/nope", e.key, nil, 404)
}
