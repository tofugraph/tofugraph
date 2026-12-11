// Package tfstate reads and writes OpenTofu and Terraform state files
// (format version 4) and breaks them down into resources, instances,
// outputs and dependency edges.
//
// Decoding is lossless: fields this package does not know about are kept
// and written back unchanged, so a state that goes through Parse and
// Encode keeps every attribute, private blob and check result.
package tfstate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
)

// SupportedVersion is the only state format version this package reads.
// Every OpenTofu release and every Terraform release since 0.12 writes it.
const SupportedVersion = 4

// ErrUnsupportedVersion is returned by Parse for state formats other than 4.
var ErrUnsupportedVersion = errors.New("tfstate: unsupported state format version")

// State is a decoded state file.
type State struct {
	Version          int
	TerraformVersion string
	Serial           uint64
	Lineage          string
	Outputs          map[string]Output
	Resources        []Resource

	// Extra holds top-level fields that are not decoded above, such as
	// check_results, exactly as they appeared in the input.
	Extra map[string]json.RawMessage
}

// Output is a root module output value. Raw holds every field of the
// output object as it appeared in the state.
type Output struct {
	Raw map[string]json.RawMessage
}

// Sensitive reports whether the output is marked sensitive.
func (o Output) Sensitive() bool {
	var b bool
	_ = json.Unmarshal(o.Raw["sensitive"], &b)
	return b
}

// Value returns the output value as raw JSON.
func (o Output) Value() json.RawMessage { return o.Raw["value"] }

// Resource is one resource block (or data source) in one module instance.
type Resource struct {
	Module    string // "" for the root module, else e.g. module.vpc or module.app["a"]
	Mode      string // "managed" or "data"
	Type      string
	Name      string
	Each      string // "", "list" or "map"
	Provider  string
	Instances []Instance

	Extra map[string]json.RawMessage
}

// Address returns the resource address, such as module.vpc.aws_subnet.a or
// data.aws_ami.ubuntu.
func (r *Resource) Address() string {
	var b strings.Builder
	if r.Module != "" {
		b.WriteString(r.Module)
		b.WriteByte('.')
	}
	if r.Mode == "data" {
		b.WriteString("data.")
	}
	b.WriteString(r.Type)
	b.WriteByte('.')
	b.WriteString(r.Name)
	return b.String()
}

// Instance is one instance of a resource. Raw holds every field of the
// instance object as it appeared in the state; the methods below read the
// fields Tofugraph needs.
type Instance struct {
	Raw map[string]json.RawMessage
}

// IndexKey returns the instance key as raw JSON: a number for count, a
// string for for_each, or nil for a single instance.
func (i Instance) IndexKey() json.RawMessage {
	k := i.Raw["index_key"]
	if len(k) == 0 || string(k) == "null" {
		return nil
	}
	return k
}

// Deposed returns the deposed object key, or "" for the current object.
func (i Instance) Deposed() string {
	var s string
	_ = json.Unmarshal(i.Raw["deposed"], &s)
	return s
}

// Status returns the instance status, such as "tainted", or "".
func (i Instance) Status() string {
	var s string
	_ = json.Unmarshal(i.Raw["status"], &s)
	return s
}

// SchemaVersion returns the provider schema version of the attributes.
func (i Instance) SchemaVersion() uint64 {
	var v uint64
	_ = json.Unmarshal(i.Raw["schema_version"], &v)
	return v
}

// Attributes returns the instance attributes as raw JSON.
func (i Instance) Attributes() json.RawMessage { return i.Raw["attributes"] }

// SensitiveAttributes returns the sensitive attribute paths as raw JSON.
func (i Instance) SensitiveAttributes() json.RawMessage { return i.Raw["sensitive_attributes"] }

// Dependencies returns the addresses of the resources this instance
// depends on.
func (i Instance) Dependencies() []string {
	var d []string
	_ = json.Unmarshal(i.Raw["dependencies"], &d)
	return d
}

// InstanceAddress returns the address of instance inst of resource r, such
// as aws_subnet.a[0] or aws_subnet.b["web"].
func InstanceAddress(r *Resource, inst Instance) string {
	addr := r.Address()
	if k := inst.IndexKey(); k != nil {
		addr += "[" + string(compact(k)) + "]"
	}
	return addr
}

// InstanceKey identifies an instance object within a state: its address,
// plus the deposed key for deposed objects.
func InstanceKey(r *Resource, inst Instance) string {
	k := InstanceAddress(r, inst)
	if d := inst.Deposed(); d != "" {
		k += " (deposed " + d + ")"
	}
	return k
}

// Parse decodes a version 4 state file.
func Parse(data []byte) (*State, error) {
	var probe struct {
		Version *int `json:"version"`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return nil, fmt.Errorf("tfstate: invalid JSON: %w", err)
	}
	if probe.Version == nil {
		return nil, errors.New("tfstate: missing version field")
	}
	if *probe.Version != SupportedVersion {
		return nil, fmt.Errorf("%w %d", ErrUnsupportedVersion, *probe.Version)
	}
	var s State
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("tfstate: %w", err)
	}
	if s.Lineage == "" {
		return nil, errors.New("tfstate: missing lineage")
	}
	seen := make(map[string]bool)
	for i := range s.Resources {
		r := &s.Resources[i]
		if r.Mode != "managed" && r.Mode != "data" {
			return nil, fmt.Errorf("tfstate: resource %s: invalid mode %q", r.Address(), r.Mode)
		}
		if r.Type == "" || r.Name == "" {
			return nil, fmt.Errorf("tfstate: resource %d: missing type or name", i)
		}
		for _, inst := range r.Instances {
			k := InstanceKey(r, inst)
			if seen[k] {
				return nil, fmt.Errorf("tfstate: duplicate instance %s", k)
			}
			seen[k] = true
		}
	}
	return &s, nil
}

// Encode writes the state in the same layout OpenTofu and Terraform use:
// indented with two spaces and ending in a newline.
func Encode(s *State) ([]byte, error) {
	out, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(out, '\n'), nil
}

var stateFields = []string{"version", "terraform_version", "serial", "lineage", "outputs", "resources"}

type stateJSON struct {
	Version          int               `json:"version"`
	TerraformVersion string            `json:"terraform_version"`
	Serial           uint64            `json:"serial"`
	Lineage          string            `json:"lineage"`
	Outputs          map[string]Output `json:"outputs"`
	Resources        []Resource        `json:"resources"`
}

// UnmarshalJSON implements json.Unmarshaler.
func (s *State) UnmarshalJSON(data []byte) error {
	var v stateJSON
	if err := json.Unmarshal(data, &v); err != nil {
		return err
	}
	extra, err := extraFields(data, stateFields)
	if err != nil {
		return err
	}
	*s = State{
		Version:          v.Version,
		TerraformVersion: v.TerraformVersion,
		Serial:           v.Serial,
		Lineage:          v.Lineage,
		Outputs:          v.Outputs,
		Resources:        v.Resources,
		Extra:            extra,
	}
	return nil
}

// MarshalJSON implements json.Marshaler.
func (s State) MarshalJSON() ([]byte, error) {
	outputs := s.Outputs
	if outputs == nil {
		outputs = map[string]Output{}
	}
	resources := s.Resources
	if resources == nil {
		resources = []Resource{}
	}
	return marshalWithExtra(stateJSON{
		Version:          s.Version,
		TerraformVersion: s.TerraformVersion,
		Serial:           s.Serial,
		Lineage:          s.Lineage,
		Outputs:          outputs,
		Resources:        resources,
	}, s.Extra, stateFields)
}

var resourceFields = []string{"module", "mode", "type", "name", "each", "provider", "instances"}

type resourceJSON struct {
	Module    string     `json:"module,omitempty"`
	Mode      string     `json:"mode"`
	Type      string     `json:"type"`
	Name      string     `json:"name"`
	Each      string     `json:"each,omitempty"`
	Provider  string     `json:"provider"`
	Instances []Instance `json:"instances"`
}

// UnmarshalJSON implements json.Unmarshaler.
func (r *Resource) UnmarshalJSON(data []byte) error {
	var v resourceJSON
	if err := json.Unmarshal(data, &v); err != nil {
		return err
	}
	extra, err := extraFields(data, resourceFields)
	if err != nil {
		return err
	}
	*r = Resource{
		Module:    v.Module,
		Mode:      v.Mode,
		Type:      v.Type,
		Name:      v.Name,
		Each:      v.Each,
		Provider:  v.Provider,
		Instances: v.Instances,
		Extra:     extra,
	}
	return nil
}

// MarshalJSON implements json.Marshaler.
func (r Resource) MarshalJSON() ([]byte, error) {
	instances := r.Instances
	if instances == nil {
		instances = []Instance{}
	}
	return marshalWithExtra(resourceJSON{
		Module:    r.Module,
		Mode:      r.Mode,
		Type:      r.Type,
		Name:      r.Name,
		Each:      r.Each,
		Provider:  r.Provider,
		Instances: instances,
	}, r.Extra, resourceFields)
}

// UnmarshalJSON implements json.Unmarshaler.
func (i *Instance) UnmarshalJSON(data []byte) error {
	return json.Unmarshal(data, &i.Raw)
}

// MarshalJSON implements json.Marshaler.
func (i Instance) MarshalJSON() ([]byte, error) {
	if i.Raw == nil {
		return []byte("{}"), nil
	}
	return marshalOrdered(i.Raw, instanceFieldOrder)
}

// UnmarshalJSON implements json.Unmarshaler.
func (o *Output) UnmarshalJSON(data []byte) error {
	return json.Unmarshal(data, &o.Raw)
}

// MarshalJSON implements json.Marshaler.
func (o Output) MarshalJSON() ([]byte, error) {
	if o.Raw == nil {
		return []byte("{}"), nil
	}
	return marshalOrdered(o.Raw, []string{"value", "type", "sensitive"})
}

// instanceFieldOrder is the order OpenTofu and Terraform write instance
// fields in. Unknown fields follow in sorted order.
var instanceFieldOrder = []string{
	"index_key", "status", "deposed", "schema_version", "attributes",
	"attributes_flat", "sensitive_attributes", "identity_schema_version",
	"identity", "private", "dependencies", "create_before_destroy",
}

// extraFields returns the fields of the JSON object data whose names are
// not in known.
func extraFields(data []byte, known []string) (map[string]json.RawMessage, error) {
	var all map[string]json.RawMessage
	if err := json.Unmarshal(data, &all); err != nil {
		return nil, err
	}
	for _, k := range known {
		delete(all, k)
	}
	if len(all) == 0 {
		return nil, nil
	}
	return all, nil
}

// marshalWithExtra marshals v, whose fields are listed in order, and then
// appends the extra fields in sorted order.
func marshalWithExtra(v any, extra map[string]json.RawMessage, order []string) ([]byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(b, &fields); err != nil {
		return nil, err
	}
	for k, val := range extra {
		if _, ok := fields[k]; !ok {
			fields[k] = val
		}
	}
	return marshalOrdered(fields, order)
}

// marshalOrdered writes a JSON object with the keys in order first and the
// remaining keys sorted.
func marshalOrdered(fields map[string]json.RawMessage, order []string) ([]byte, error) {
	keys := make([]string, 0, len(fields))
	inOrder := make(map[string]bool, len(order))
	for _, k := range order {
		if _, ok := fields[k]; ok {
			keys = append(keys, k)
			inOrder[k] = true
		}
	}
	var rest []string
	for k := range fields {
		if !inOrder[k] {
			rest = append(rest, k)
		}
	}
	sort.Strings(rest)
	keys = append(keys, rest...)

	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		buf.Write(kb)
		buf.WriteByte(':')
		v := fields[k]
		if len(v) == 0 {
			v = json.RawMessage("null")
		}
		buf.Write(compact(v))
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

func compact(b []byte) []byte {
	var buf bytes.Buffer
	if err := json.Compact(&buf, b); err != nil {
		return b
	}
	return buf.Bytes()
}
