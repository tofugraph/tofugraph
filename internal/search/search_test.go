package search

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/tofugraph/tofugraph/internal/store"
	"github.com/tofugraph/tofugraph/internal/tfstate"
)

func setup(t *testing.T) (*store.Bolt, *Index) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "db"), store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	full, err := os.ReadFile("../tfstate/testdata/full.tfstate")
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range []store.StateRef{{Tenant: "acme", State: "net", Workspace: "default"}, {Tenant: "beta", State: "app", Workspace: "prod"}} {
		if _, err := st.Commit(r, full, store.CommitOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	return st, NewIndex(st)
}

func addresses(items []Item) []string {
	var out []string
	for _, it := range items {
		out = append(out, it.Tenant+":"+it.Address)
	}
	return out
}

func mustCompile(t *testing.T, expr string) *Filter {
	t.Helper()
	f, err := Compile(expr)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestResources(t *testing.T) {
	_, x := setup(t)

	all, err := x.Resources(Query{Tenant: store.AllTenants})
	if err != nil || len(all) != 12 {
		t.Fatalf("all: %v %d", err, len(all))
	}
	acme, _ := x.Resources(Query{Tenant: "acme"})
	if len(acme) != 6 {
		t.Fatalf("tenant scope: %d", len(acme))
	}

	cases := []struct {
		q    Query
		want []string
	}{
		{Query{Tenant: "acme", Type: "aws_vpc"}, []string{"acme:aws_vpc.main"}},
		{Query{Tenant: "acme", Address: "module.app*server[0]"}, []string{`acme:module.app["web"].aws_instance.server[0]`}},
		{Query{Tenant: "acme", Filter: mustCompile(t, `type == "aws_instance" && attrs.id == "i-0"`)}, []string{`acme:module.app["web"].aws_instance.server[0]`}},
		{Query{Tenant: "acme", Filter: mustCompile(t, `has(attrs.tags) && attrs.tags.Name == "main"`)}, []string{"acme:aws_vpc.main"}},
		{Query{Tenant: "acme", Filter: mustCompile(t, `mode == "data"`)}, []string{"acme:data.aws_ami.ubuntu"}},
		{Query{Tenant: "acme", Filter: mustCompile(t, `"aws_vpc.main" in dependencies && index == 1`)}, []string{`acme:module.app["web"].aws_instance.server[1]`}},
		{Query{Tenant: "acme", Filter: mustCompile(t, `deposed != ""`)}, []string{`acme:module.app["web"].aws_instance.server[1]`}},
		{Query{Tenant: store.AllTenants, Filter: mustCompile(t, `status == "tainted" && workspace == "prod"`)}, []string{`beta:module.app["web"].aws_instance.server[1]`}},
		// Missing attributes are no match, not an error.
		{Query{Tenant: "acme", Filter: mustCompile(t, `attrs.nonexistent == "x"`)}, nil},
	}
	for i, c := range cases {
		got, err := x.Resources(c.q)
		if err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if !reflect.DeepEqual(addresses(got), c.want) {
			t.Errorf("case %d:\n got %q\nwant %q", i, addresses(got), c.want)
		}
	}
}

func TestSensitiveMasking(t *testing.T) {
	_, x := setup(t)
	f := mustCompile(t, `type == "random_password"`)
	items, _ := x.Resources(Query{Tenant: "acme", Filter: f})
	attrs := items[0].Attrs.(map[string]any)
	if attrs["result"] != Masked || attrs["id"] != "none" {
		t.Fatalf("masked: %v", attrs)
	}
	// Filters see masked values, so they cannot probe secrets.
	if got, _ := x.Resources(Query{Tenant: "acme", Filter: mustCompile(t, `attrs.result == "s3cret"`)}); len(got) != 0 {
		t.Fatal("filter matched a masked value")
	}
	items, _ = x.Resources(Query{Tenant: "acme", Filter: f, Sensitive: true})
	if items[0].Attrs.(map[string]any)["result"] != "s3cret" {
		t.Fatal("sensitive value not shown when asked")
	}
	// The cache must not leak masked values into raw ones or back.
	items, _ = x.Resources(Query{Tenant: "acme", Filter: f})
	if items[0].Attrs.(map[string]any)["result"] != Masked {
		t.Fatal("cache mixed masked and raw values")
	}
}

func TestMask(t *testing.T) {
	attrs := decode([]byte(`{"a":"x","list":[1,2],"m":{"k":"v","o":"p"},"n":{"deep":{"s":1}}}`))
	paths := `[[{"type":"get_attr","value":"a"}],[{"type":"get_attr","value":"list"},{"type":"index","value":{"value":1,"type":"number"}}],[{"type":"get_attr","value":"m"},{"type":"index","value":{"value":"k","type":"string"}}],[{"type":"get_attr","value":"n"}]]`
	got, _ := json.Marshal(mask(attrs, []byte(paths)))
	want := `{"a":"(sensitive)","list":[1,"(sensitive)"],"m":{"k":"(sensitive)","o":"p"},"n":"(sensitive)"}`
	if string(got) != want {
		t.Fatalf("got %s", got)
	}
	if mask(decode([]byte(`{"a":1}`)), []byte(`"weird"`)) != Masked {
		t.Fatal("unreadable paths must mask everything")
	}
}

func TestCompileErrors(t *testing.T) {
	for _, expr := range []string{`type ==`, `nosuchvar == 1`, `type`, `1 + 1`, strings.Repeat("a", MaxExpressionLength+1)} {
		if _, err := Compile(expr); !errors.Is(err, ErrInvalidFilter) {
			t.Errorf("%q: %v", expr, err)
		}
	}
	if f, err := Compile("  "); f != nil || err != nil {
		t.Fatal("empty filter")
	}
}

func TestCostLimit(t *testing.T) {
	f := mustCompile(t, `[1,2,3,4,5,6,7,8,9,10].all(a, [1,2,3,4,5,6,7,8,9,10].all(b, [1,2,3,4,5,6,7,8,9,10].all(c, [1,2,3,4,5,6,7,8,9,10].all(d, [1,2,3,4,5,6,7,8,9,10].all(e, a+b+c+d+e > 0)))))`)
	if f.Match(&Item{}) {
		t.Fatal("expression over the cost limit should not match")
	}
}

func TestSummary(t *testing.T) {
	_, x := setup(t)
	rows, err := x.Summary(Query{Tenant: "acme"}, "type")
	if err != nil {
		t.Fatal(err)
	}
	got := fmt.Sprint(rows)
	want := "[{aws_instance 1 3} {aws_ami 1 1} {aws_vpc 1 1} {random_password 1 1}]"
	if got != want {
		t.Fatalf("got %s want %s", got, want)
	}
	rows, _ = x.Summary(Query{Tenant: store.AllTenants}, "tenant")
	if fmt.Sprint(rows) != "[{acme 4 6} {beta 4 6}]" {
		t.Fatalf("by tenant: %v", rows)
	}
	if _, err := x.Summary(Query{Tenant: "acme"}, "color"); err == nil {
		t.Fatal("bad key")
	}
}

func TestBlastRadius(t *testing.T) {
	edges := []tfstate.Edge{
		{From: "aws_subnet.a", To: "aws_vpc.main"},
		{From: `module.app["x"].aws_instance.web`, To: "aws_subnet.a"},
		{From: `module.app["y"].aws_instance.web`, To: "aws_subnet.a"},
		{From: "aws_lb.front", To: "module.app.aws_instance.web"},
		{From: "aws_route.r", To: "aws_vpc.main"},
		{From: "aws_unrelated.u", To: "aws_other.o"},
	}
	got := BlastRadius(edges, "aws_vpc.main")
	want := []Dependent{
		{"aws_route.r", 1}, {"aws_subnet.a", 1},
		{`module.app["x"].aws_instance.web`, 2}, {`module.app["y"].aws_instance.web`, 2},
		{"aws_lb.front", 3},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
	// Instance addresses work too.
	if got := BlastRadius(edges, `aws_subnet.a[0]`); len(got) != 3 {
		t.Fatalf("instance address: %v", got)
	}
	if got := BlastRadius(edges, "aws_lb.front"); len(got) != 0 {
		t.Fatalf("leaf: %v", got)
	}
}
