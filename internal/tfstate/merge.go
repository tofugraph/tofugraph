package tfstate

import (
	"encoding/json"
	"strings"
)

// Clone returns a deep copy of the state. Raw JSON values are shared,
// which is safe because nothing in this package modifies them in place.
func (s *State) Clone() *State {
	if s == nil {
		return nil
	}
	c := *s
	c.Outputs = make(map[string]Output, len(s.Outputs))
	for k, v := range s.Outputs {
		c.Outputs[k] = v
	}
	c.Resources = make([]Resource, len(s.Resources))
	for i, r := range s.Resources {
		r.Instances = append([]Instance(nil), r.Instances...)
		c.Resources[i] = r
	}
	if s.Extra != nil {
		c.Extra = make(map[string]json.RawMessage, len(s.Extra))
		for k, v := range s.Extra {
			c.Extra[k] = v
		}
	}
	return &c
}

// KeyAddress returns the instance address part of an instance key,
// without the deposed suffix.
func KeyAddress(key string) string {
	if i := strings.Index(key, " (deposed "); i >= 0 {
		return key[:i]
	}
	return key
}

// ApplyInstances returns a copy of dst in which every instance named in
// keys is replaced by its version in src, added if dst lacks it, or
// removed if src lacks it. Resources left with no instances are dropped.
// dst may be nil, meaning an empty state with src's header.
func ApplyInstances(dst, src *State, keys []string) *State {
	var out *State
	if dst == nil {
		out = &State{
			Version: src.Version, TerraformVersion: src.TerraformVersion,
			Serial: src.Serial, Lineage: src.Lineage, Outputs: map[string]Output{},
		}
	} else {
		out = dst.Clone()
	}
	srcEntries := src.Instances()
	for _, key := range keys {
		removeInstance(out, key)
		e, ok := srcEntries[key]
		if !ok {
			continue
		}
		r := findResource(out, e.Resource)
		if r == nil {
			nr := *e.Resource
			nr.Instances = nil
			out.Resources = append(out.Resources, nr)
			r = &out.Resources[len(out.Resources)-1]
		} else {
			// Resource-level fields follow the newest written version.
			r.Provider = e.Resource.Provider
			r.Each = e.Resource.Each
		}
		r.Instances = append(r.Instances, e.Instance)
	}
	kept := out.Resources[:0]
	for _, r := range out.Resources {
		if len(r.Instances) > 0 {
			kept = append(kept, r)
		}
	}
	out.Resources = kept
	return out
}

func findResource(s *State, like *Resource) *Resource {
	for i := range s.Resources {
		r := &s.Resources[i]
		if r.Module == like.Module && r.Mode == like.Mode && r.Type == like.Type && r.Name == like.Name {
			return r
		}
	}
	return nil
}

func removeInstance(s *State, key string) {
	for i := range s.Resources {
		r := &s.Resources[i]
		for j, inst := range r.Instances {
			if InstanceKey(r, inst) == key {
				r.Instances = append(r.Instances[:j:j], r.Instances[j+1:]...)
				return
			}
		}
	}
}

// MergeOutputs returns the outputs of a three-way merge: outputs that
// changed between base and ours take our version (or are removed), and
// all others keep their version in theirs. base and theirs may be nil.
func MergeOutputs(base, ours, theirs *State) map[string]Output {
	get := func(s *State) map[string]Output {
		if s == nil {
			return nil
		}
		return s.Outputs
	}
	b, o, t := get(base), get(ours), get(theirs)
	out := make(map[string]Output)
	for k, v := range t {
		out[k] = v
	}
	names := make(map[string]bool)
	for k := range b {
		names[k] = true
	}
	for k := range o {
		names[k] = true
	}
	for k := range names {
		bv, inBase := b[k]
		ov, inOurs := o[k]
		if inBase == inOurs && (!inOurs || sameOutput(bv, ov)) {
			continue // unchanged by us
		}
		if inOurs {
			out[k] = ov
		} else {
			delete(out, k)
		}
	}
	return out
}

func sameOutput(a, b Output) bool {
	if len(a.Raw) != len(b.Raw) {
		return false
	}
	for k, v := range a.Raw {
		if !EqualJSON(v, b.Raw[k]) {
			return false
		}
	}
	return true
}
