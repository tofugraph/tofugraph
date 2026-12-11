package tfstate

import (
	"bytes"
	"encoding/json"
	"sort"
)

// Action is the kind of change made to an instance between two states.
type Action string

// Change actions.
const (
	Create Action = "create"
	Update Action = "update"
	Delete Action = "delete"
)

// Change is one instance that differs between two states.
type Change struct {
	Key    string `json:"key"`    // instance key, see InstanceKey
	Action Action `json:"action"` // create, update or delete
}

// Entry is an instance together with the resource it belongs to.
type Entry struct {
	Resource *Resource
	Instance Instance
}

// Instances returns every instance in the state, keyed by InstanceKey.
func (s *State) Instances() map[string]Entry {
	m := make(map[string]Entry)
	if s == nil {
		return m
	}
	for i := range s.Resources {
		r := &s.Resources[i]
		for _, inst := range r.Instances {
			m[InstanceKey(r, inst)] = Entry{Resource: r, Instance: inst}
		}
	}
	return m
}

// Diff returns the instances created, updated or deleted between old and
// new, sorted by key. Either state may be nil, meaning empty. An instance
// counts as updated when any of its fields, or the provider or each mode
// of its resource, changed.
func Diff(old, new *State) []Change {
	a, b := old.Instances(), new.Instances()
	var out []Change
	for k, eb := range b {
		ea, ok := a[k]
		switch {
		case !ok:
			out = append(out, Change{Key: k, Action: Create})
		case !sameEntry(ea, eb):
			out = append(out, Change{Key: k, Action: Update})
		}
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			out = append(out, Change{Key: k, Action: Delete})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

func sameEntry(a, b Entry) bool {
	if a.Resource.Provider != b.Resource.Provider || a.Resource.Each != b.Resource.Each {
		return false
	}
	if len(a.Instance.Raw) != len(b.Instance.Raw) {
		return false
	}
	for k, va := range a.Instance.Raw {
		vb, ok := b.Instance.Raw[k]
		if !ok || !EqualJSON(va, vb) {
			return false
		}
	}
	return true
}

// EqualJSON reports whether two JSON documents are semantically equal:
// the same values, ignoring object key order and whitespace. Numbers are
// compared by their decimal text, so large integers keep full precision.
func EqualJSON(a, b []byte) bool {
	if bytes.Equal(a, b) {
		return true
	}
	ca, err1 := Canonical(a)
	cb, err2 := Canonical(b)
	if err1 != nil || err2 != nil {
		return false
	}
	return bytes.Equal(ca, cb)
}

// Canonical returns a canonical encoding of a JSON document: compact, with
// object keys sorted.
func Canonical(b []byte) ([]byte, error) {
	if len(b) == 0 {
		return []byte("null"), nil
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	return json.Marshal(v)
}

// Edge is a dependency between two resources: From depends on To.
// Both are resource addresses without instance keys.
type Edge struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// Edges returns the resource-level dependency edges recorded in the state,
// sorted and without duplicates.
func (s *State) Edges() []Edge {
	seen := make(map[Edge]bool)
	var out []Edge
	for i := range s.Resources {
		r := &s.Resources[i]
		from := r.Address()
		for _, inst := range r.Instances {
			for _, to := range inst.Dependencies() {
				e := Edge{From: from, To: to}
				if !seen[e] {
					seen[e] = true
					out = append(out, e)
				}
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].From != out[j].From {
			return out[i].From < out[j].From
		}
		return out[i].To < out[j].To
	})
	return out
}
