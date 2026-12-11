package tfstate

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestParseFull(t *testing.T) {
	s, err := Parse(readFixture(t, "full.tfstate"))
	if err != nil {
		t.Fatal(err)
	}
	if s.Serial != 7 || s.Lineage != "6c1f8a5e-2b7d-4c3e-9a10-6f0b1f2d3e4a" || s.TerraformVersion != "1.13.11" {
		t.Fatalf("header: %+v", s)
	}
	if !s.Outputs["db_password"].Sensitive() || s.Outputs["vpc_id"].Sensitive() {
		t.Fatal("output sensitivity")
	}
	if _, ok := s.Extra["check_results"]; !ok {
		t.Fatal("check_results not kept")
	}

	var keys []string
	for k := range s.Instances() {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	want := []string{
		"aws_vpc.main",
		"data.aws_ami.ubuntu",
		`module.app["web"].aws_instance.server[0]`,
		`module.app["web"].aws_instance.server[1]`,
		`module.app["web"].aws_instance.server[1] (deposed 00000001)`,
		`random_password.db["primary \"a\""]`,
	}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("instance keys:\n got %q\nwant %q", keys, want)
	}

	inst := s.Instances()[`module.app["web"].aws_instance.server[1]`].Instance
	if inst.Status() != "tainted" || inst.SchemaVersion() != 1 {
		t.Fatalf("instance fields: %q %d", inst.Status(), inst.SchemaVersion())
	}
}

func TestRoundTripIsSemanticallyIdentical(t *testing.T) {
	in := readFixture(t, "full.tfstate")
	s, err := Parse(in)
	if err != nil {
		t.Fatal(err)
	}
	out, err := Encode(s)
	if err != nil {
		t.Fatal(err)
	}
	if !EqualJSON(in, out) {
		t.Fatalf("round trip changed the state:\n%s", out)
	}
	if !strings.Contains(string(out), "12345678901234567890") {
		t.Fatal("large integer lost precision")
	}
	if !strings.HasSuffix(string(out), "}\n") {
		t.Fatal("missing trailing newline")
	}
}

func TestParseErrors(t *testing.T) {
	cases := map[string]string{
		"not json":      `{`,
		"no version":    `{"lineage":"x"}`,
		"v3":            `{"version":3,"lineage":"x"}`,
		"no lineage":    `{"version":4}`,
		"bad mode":      `{"version":4,"lineage":"x","resources":[{"mode":"weird","type":"a","name":"b","instances":[]}]}`,
		"duplicate key": `{"version":4,"lineage":"x","resources":[{"mode":"managed","type":"a","name":"b","instances":[{},{}]}]}`,
	}
	for name, in := range cases {
		if _, err := Parse([]byte(in)); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
	if _, err := Parse([]byte(`{"version":3,"lineage":"x"}`)); !errors.Is(err, ErrUnsupportedVersion) {
		t.Errorf("v3: got %v", err)
	}
}

func TestEmptyStateEncodesEmptyCollections(t *testing.T) {
	s, err := Parse([]byte(`{"version":4,"serial":1,"lineage":"l"}`))
	if err != nil {
		t.Fatal(err)
	}
	out, err := Encode(s)
	if err != nil {
		t.Fatal(err)
	}
	if !EqualJSON(out, []byte(`{"version":4,"terraform_version":"","serial":1,"lineage":"l","outputs":{},"resources":[]}`)) {
		t.Fatalf("got %s", out)
	}
}

func TestDiff(t *testing.T) {
	base, err := Parse(readFixture(t, "full.tfstate"))
	if err != nil {
		t.Fatal(err)
	}
	next, _ := Parse(readFixture(t, "full.tfstate"))

	// Reordered keys and whitespace are not a change.
	if d := Diff(base, next); len(d) != 0 {
		t.Fatalf("expected no changes, got %v", d)
	}

	// Update the VPC tags, drop the deposed object, add a new instance.
	vpc := &next.Resources[1]
	vpc.Instances[0].Raw["attributes"] = []byte(`{"tags":{"Name":"renamed"},"id":"vpc-0123","cidr_block":"10.0.0.0/16"}`)
	app := &next.Resources[2]
	app.Instances = app.Instances[:2]
	app.Instances = append(app.Instances, Instance{Raw: map[string]json.RawMessage{"index_key": json.RawMessage("2"), "schema_version": json.RawMessage("1")}})

	got := Diff(base, next)
	want := []Change{
		{Key: "aws_vpc.main", Action: Update},
		{Key: `module.app["web"].aws_instance.server[1] (deposed 00000001)`, Action: Delete},
		{Key: `module.app["web"].aws_instance.server[2]`, Action: Create},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("diff:\n got %v\nwant %v", got, want)
	}

	// A provider change is an update.
	next2, _ := Parse(readFixture(t, "full.tfstate"))
	next2.Resources[0].Provider = "provider[\"registry.opentofu.org/hashicorp/aws\"].west"
	if d := Diff(base, next2); len(d) != 1 || d[0].Key != "data.aws_ami.ubuntu" {
		t.Fatalf("provider change: %v", d)
	}

	// Diff from nothing creates everything.
	if d := Diff(nil, base); len(d) != 6 {
		t.Fatalf("from nil: %v", d)
	}
}

func TestEdges(t *testing.T) {
	s, err := Parse(readFixture(t, "full.tfstate"))
	if err != nil {
		t.Fatal(err)
	}
	got := s.Edges()
	want := []Edge{
		{From: `module.app["web"].aws_instance.server`, To: "aws_vpc.main"},
		{From: `module.app["web"].aws_instance.server`, To: "data.aws_ami.ubuntu"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("edges:\n got %v\nwant %v", got, want)
	}
}

func TestEqualJSON(t *testing.T) {
	if !EqualJSON([]byte(`{"a":1,"b":[1,2]}`), []byte(`{ "b": [1, 2], "a": 1 }`)) {
		t.Fatal("expected equal")
	}
	if EqualJSON([]byte(`{"a":1}`), []byte(`{"a":2}`)) {
		t.Fatal("expected different")
	}
	if EqualJSON([]byte(`12345678901234567890`), []byte(`12345678901234567891`)) {
		t.Fatal("large integers compared as floats")
	}
}
