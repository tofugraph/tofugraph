package tfstate

import (
	"encoding/json"
	"reflect"
	"sort"
	"testing"
)

func keysOf(s *State) []string {
	var k []string
	for key := range s.Instances() {
		k = append(k, key)
	}
	sort.Strings(k)
	return k
}

func TestApplyInstances(t *testing.T) {
	head, _ := Parse(readFixture(t, "full.tfstate"))
	src := head.Clone()

	// src: change the VPC, delete the data source, add a new resource.
	src.Resources[1].Instances[0] = Instance{Raw: map[string]json.RawMessage{"schema_version": json.RawMessage("1"), "attributes": json.RawMessage(`{"id":"vpc-new"}`)}}
	src.Resources = append(src.Resources[1:], Resource{Mode: "managed", Type: "null_resource", Name: "n", Provider: "p", Instances: []Instance{{Raw: map[string]json.RawMessage{"schema_version": json.RawMessage("0")}}}})

	// Only take the VPC and the new resource; the data source deletion is ignored.
	out := ApplyInstances(head, src, []string{"aws_vpc.main", "null_resource.n"})
	want := append(keysOf(head), "null_resource.n")
	sort.Strings(want)
	if got := keysOf(out); !reflect.DeepEqual(got, want) {
		t.Fatalf("keys:\n got %v\nwant %v", got, want)
	}
	if !EqualJSON(out.Instances()["aws_vpc.main"].Instance.Attributes(), []byte(`{"id":"vpc-new"}`)) {
		t.Fatal("vpc not replaced")
	}
	if _, ok := out.Instances()["data.aws_ami.ubuntu"]; !ok {
		t.Fatal("data source should be kept")
	}
	// head is unchanged.
	if !EqualJSON(head.Instances()["aws_vpc.main"].Instance.Attributes(), []byte(`{"cidr_block":"10.0.0.0/16","id":"vpc-0123","tags":{"Name":"main"}}`)) {
		t.Fatal("head modified")
	}

	// Taking the deletion removes the data source and its resource.
	out = ApplyInstances(head, src, []string{"data.aws_ami.ubuntu"})
	if _, ok := out.Instances()["data.aws_ami.ubuntu"]; ok {
		t.Fatal("data source not removed")
	}
	for _, r := range out.Resources {
		if r.Mode == "data" {
			t.Fatal("empty resource kept")
		}
	}

	// From nothing.
	out = ApplyInstances(nil, head, keysOf(head))
	if !reflect.DeepEqual(keysOf(out), keysOf(head)) || out.Lineage != head.Lineage {
		t.Fatalf("from nil: %v", keysOf(out))
	}
}

func TestMergeOutputs(t *testing.T) {
	mk := func(kv ...string) *State {
		s := &State{Outputs: map[string]Output{}}
		for i := 0; i < len(kv); i += 2 {
			s.Outputs[kv[i]] = Output{Raw: map[string]json.RawMessage{"value": json.RawMessage(kv[i+1])}}
		}
		return s
	}
	base := mk("a", "1", "b", "1", "c", "1")
	ours := mk("a", "2", "b", "1", "d", "1")             // change a, delete c, add d
	theirs := mk("a", "1", "b", "3", "c", "1", "e", "1") // change b, add e
	out := MergeOutputs(base, ours, theirs)
	got := map[string]string{}
	for k, v := range out {
		got[k] = string(v.Value())
	}
	want := map[string]string{"a": "2", "b": "3", "d": "1", "e": "1"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestKeyAddress(t *testing.T) {
	if KeyAddress(`a.b["x"] (deposed 0001)`) != `a.b["x"]` || KeyAddress("a.b") != "a.b" {
		t.Fatal("KeyAddress")
	}
}
