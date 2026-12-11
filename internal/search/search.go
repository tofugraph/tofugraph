// Package search answers questions about stored state: it lists and
// summarizes resource instances across states, filters them with CEL
// expressions, and computes blast radius from dependency edges.
package search

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/google/cel-go/cel"
	"github.com/google/cel-go/common/types"

	"github.com/tofugraph/tofugraph/internal/store"
	"github.com/tofugraph/tofugraph/internal/tfstate"
)

// Limits on filter expressions.
const (
	MaxExpressionLength = 4096
	// CostLimit caps the work one evaluation of a filter may do, in CEL
	// cost units. Simple comparisons cost a few units; the limit stops
	// expressions that loop over huge lists or build huge strings.
	CostLimit = 100_000
)

// Masked replaces sensitive values in search results.
const Masked = "(sensitive)"

// Item is one resource instance as returned by search and seen by filters.
type Item struct {
	Tenant       string   `json:"tenant"`
	State        string   `json:"state"`
	Workspace    string   `json:"workspace"`
	Address      string   `json:"address"`
	Resource     string   `json:"resource"`
	Module       string   `json:"module"`
	Mode         string   `json:"mode"`
	Type         string   `json:"type"`
	Name         string   `json:"name"`
	Provider     string   `json:"provider"`
	Index        any      `json:"index,omitempty"`
	Deposed      string   `json:"deposed,omitempty"`
	Status       string   `json:"status,omitempty"`
	Attrs        any      `json:"attrs"`
	Dependencies []string `json:"dependencies"`
}

func (it *Item) vars() map[string]any {
	idx := it.Index
	if idx == nil {
		idx = types.NullValue
	}
	attrs := it.Attrs
	if attrs == nil {
		attrs = map[string]any{}
	}
	return map[string]any{
		"tenant": it.Tenant, "state": it.State, "workspace": it.Workspace,
		"address": it.Address, "resource": it.Resource, "module": it.Module,
		"mode": it.Mode, "type": it.Type, "name": it.Name, "provider": it.Provider,
		"index": idx, "deposed": it.Deposed, "status": it.Status,
		"attrs": attrs, "dependencies": it.Dependencies,
	}
}

var env = func() *cel.Env {
	var opts []cel.EnvOption
	for _, v := range []string{"tenant", "state", "workspace", "address", "resource", "module", "mode", "type", "name", "provider", "deposed", "status"} {
		opts = append(opts, cel.Variable(v, cel.StringType))
	}
	opts = append(opts,
		cel.Variable("index", cel.DynType),
		cel.Variable("attrs", cel.DynType),
		cel.Variable("dependencies", cel.ListType(cel.StringType)),
	)
	e, err := cel.NewEnv(opts...)
	if err != nil {
		panic(err)
	}
	return e
}()

// Filter is a compiled CEL expression that selects items.
type Filter struct {
	prg cel.Program
}

// ErrInvalidFilter wraps errors in filter expressions.
var ErrInvalidFilter = errors.New("invalid filter")

// Compile compiles a CEL filter. The expression must evaluate to a bool.
// An empty expression matches everything.
func Compile(expr string) (*Filter, error) {
	if strings.TrimSpace(expr) == "" {
		return nil, nil
	}
	if len(expr) > MaxExpressionLength {
		return nil, fmt.Errorf("%w: longer than %d characters", ErrInvalidFilter, MaxExpressionLength)
	}
	ast, iss := env.Compile(expr)
	if iss.Err() != nil {
		return nil, fmt.Errorf("%w: %s", ErrInvalidFilter, iss.Err())
	}
	if t := ast.OutputType(); t != cel.BoolType && t != cel.DynType {
		return nil, fmt.Errorf("%w: expression must be a bool, not %s", ErrInvalidFilter, t)
	}
	prg, err := env.Program(ast, cel.CostLimit(CostLimit))
	if err != nil {
		return nil, fmt.Errorf("%w: %s", ErrInvalidFilter, err)
	}
	return &Filter{prg: prg}, nil
}

// Match reports whether the item matches. Evaluation errors, such as a
// missing attribute, count as no match.
func (f *Filter) Match(it *Item) bool {
	if f == nil {
		return true
	}
	out, _, err := f.prg.Eval(it.vars())
	if err != nil {
		return false
	}
	b, ok := out.Value().(bool)
	return ok && b
}

// Index serves searches over a store. It keeps the decoded instances of
// each state in memory and reloads a state only when its head revision
// changes.
type Index struct {
	st    store.Store
	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	revision uint64
	raw      []Item // with sensitive values
	masked   []Item // with sensitive values replaced
}

// NewIndex returns an Index over st.
func NewIndex(st store.Store) *Index {
	return &Index{st: st, cache: make(map[string]cached)}
}

func (x *Index) items(meta store.StateMeta, sensitive bool) ([]Item, error) {
	key := meta.StateRef.String()
	x.mu.Lock()
	c, ok := x.cache[key]
	x.mu.Unlock()
	if !ok || c.revision != meta.Revision {
		insts, err := x.st.ListInstances(meta.StateRef)
		if err != nil {
			return nil, err
		}
		c = cached{revision: meta.Revision}
		for _, in := range insts {
			raw, masked := toItems(meta.StateRef, in)
			c.raw = append(c.raw, raw)
			c.masked = append(c.masked, masked)
		}
		x.mu.Lock()
		x.cache[key] = c
		x.mu.Unlock()
	}
	if sensitive {
		return c.raw, nil
	}
	return c.masked, nil
}

func toItems(ref store.StateRef, in store.Instance) (raw, masked Item) {
	deps := in.Dependencies
	if deps == nil {
		deps = []string{}
	}
	raw = Item{
		Tenant: ref.Tenant, State: ref.State, Workspace: ref.Workspace,
		Address: in.Address, Resource: in.Resource, Module: in.Module, Mode: in.Mode,
		Type: in.Type, Name: in.Name, Provider: in.Provider, Deposed: in.Deposed,
		Status: in.Status, Dependencies: deps,
	}
	if len(in.Index) > 0 {
		raw.Index = decode(in.Index)
	}
	raw.Attrs = decode(in.Attributes)
	masked = raw
	masked.Attrs = mask(decode(in.Attributes), in.Sensitive)
	return raw, masked
}

// decode parses JSON into Go values suitable for CEL: integers become
// int64 and other numbers float64.
func decode(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil
	}
	return convertNumbers(v)
}

func convertNumbers(v any) any {
	switch t := v.(type) {
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return i
		}
		f, _ := t.Float64()
		return f
	case map[string]any:
		for k, e := range t {
			t[k] = convertNumbers(e)
		}
	case []any:
		for i, e := range t {
			t[i] = convertNumbers(e)
		}
	}
	return v
}

// pathStep is one step of a sensitive attribute path as written in state.
type pathStep struct {
	Type  string          `json:"type"`
	Value json.RawMessage `json:"value"`
}

// mask replaces the values at the sensitive paths with Masked. If the
// paths cannot be read, every attribute is masked.
func mask(attrs any, sensitive []byte) any {
	if len(sensitive) == 0 || attrs == nil {
		return attrs
	}
	var paths [][]pathStep
	if err := json.Unmarshal(sensitive, &paths); err != nil {
		return Masked
	}
	for _, p := range paths {
		if len(p) == 0 {
			return Masked
		}
		var ok bool
		if attrs, ok = maskPath(attrs, p); !ok {
			return Masked
		}
	}
	return attrs
}

func maskPath(v any, p []pathStep) (any, bool) {
	if len(p) == 0 {
		return Masked, true
	}
	step := p[0]
	switch step.Type {
	case "get_attr":
		var name string
		if json.Unmarshal(step.Value, &name) != nil {
			return v, false
		}
		m, ok := v.(map[string]any)
		if !ok {
			return v, true // nothing there to mask
		}
		if e, ok := m[name]; ok {
			nv, ok := maskPath(e, p[1:])
			m[name] = nv
			return m, ok
		}
		return m, true
	case "index":
		var key struct {
			Value any    `json:"value"`
			Type  string `json:"type"`
		}
		if json.Unmarshal(step.Value, &key) != nil {
			return v, false
		}
		switch c := v.(type) {
		case map[string]any:
			k, ok := key.Value.(string)
			if !ok {
				return v, false
			}
			if e, ok := c[k]; ok {
				nv, ok := maskPath(e, p[1:])
				c[k] = nv
				return c, ok
			}
			return c, true
		case []any:
			f, ok := key.Value.(float64)
			if !ok {
				return v, false
			}
			i := int(f)
			if i >= 0 && i < len(c) {
				nv, ok := maskPath(c[i], p[1:])
				c[i] = nv
				return c, ok
			}
			return c, true
		}
		return v, true
	}
	return v, false
}

// Query selects instances.
type Query struct {
	Tenant    string // a tenant, or store.AllTenants
	State     string // "", or a state name
	Workspace string // "", or a workspace name
	Type      string
	Module    string
	Provider  string
	Address   string // glob where * matches any characters
	Filter    *Filter
	Sensitive bool // include sensitive values (they are masked otherwise)
}

// Resources returns the matching instances, sorted by state and address.
func (x *Index) Resources(q Query) ([]Item, error) {
	states, err := x.st.ListStates(q.Tenant)
	if err != nil {
		return nil, err
	}
	sort.Slice(states, func(i, j int) bool { return states[i].StateRef.String() < states[j].StateRef.String() })
	var glob *regexp.Regexp
	if q.Address != "" {
		glob = globRegexp(q.Address)
	}
	out := []Item{}
	for _, m := range states {
		if (q.State != "" && m.State != q.State) || (q.Workspace != "" && m.Workspace != q.Workspace) {
			continue
		}
		items, err := x.items(m, q.Sensitive)
		if err != nil {
			return nil, err
		}
		for i := range items {
			it := &items[i]
			if (q.Type != "" && it.Type != q.Type) || (q.Module != "" && it.Module != q.Module) || (q.Provider != "" && it.Provider != q.Provider) {
				continue
			}
			if glob != nil && !glob.MatchString(it.Address) {
				continue
			}
			if !q.Filter.Match(it) {
				continue
			}
			out = append(out, *it)
		}
	}
	return out, nil
}

func globRegexp(g string) *regexp.Regexp {
	parts := strings.Split(g, "*")
	for i, p := range parts {
		parts[i] = regexp.QuoteMeta(p)
	}
	return regexp.MustCompile("^" + strings.Join(parts, ".*") + "$")
}

// SummaryRow counts instances and resources for one group.
type SummaryRow struct {
	Key       string `json:"key"`
	Resources int    `json:"resources"`
	Instances int    `json:"instances"`
}

// SummaryKeys are the values accepted by Summary.
var SummaryKeys = []string{"type", "module", "provider", "mode", "state", "tenant"}

// Summary groups the instances selected by q by one of SummaryKeys and
// counts them, largest groups first.
func (x *Index) Summary(q Query, by string) ([]SummaryRow, error) {
	keyOf := map[string]func(*Item) string{
		"type":     func(it *Item) string { return it.Type },
		"module":   func(it *Item) string { return it.Module },
		"provider": func(it *Item) string { return it.Provider },
		"mode":     func(it *Item) string { return it.Mode },
		"state":    func(it *Item) string { return it.Tenant + "/" + it.State + "/" + it.Workspace },
		"tenant":   func(it *Item) string { return it.Tenant },
	}[by]
	if keyOf == nil {
		return nil, fmt.Errorf("summary: by must be one of %s", strings.Join(SummaryKeys, ", "))
	}
	items, err := x.Resources(q)
	if err != nil {
		return nil, err
	}
	rows := make(map[string]*SummaryRow)
	resources := make(map[string]map[string]bool)
	for i := range items {
		it := &items[i]
		k := keyOf(it)
		r := rows[k]
		if r == nil {
			r = &SummaryRow{Key: k}
			rows[k] = r
			resources[k] = make(map[string]bool)
		}
		r.Instances++
		res := it.Tenant + "/" + it.State + "/" + it.Workspace + "/" + it.Resource
		if !resources[k][res] {
			resources[k][res] = true
			r.Resources++
		}
	}
	out := make([]SummaryRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Instances != out[j].Instances {
			return out[i].Instances > out[j].Instances
		}
		return out[i].Key < out[j].Key
	})
	return out, nil
}

// Dependent is a resource found by BlastRadius.
type Dependent struct {
	Address  string `json:"address"`
	Distance int    `json:"distance"`
}

var moduleKey = regexp.MustCompile(`(module\.[^.\[]+)\[(?:"(?:[^"\\]|\\.)*"|[0-9]+)\]`)

// configAddress removes module instance keys, so that an address can be
// compared with the dependency addresses recorded in state.
func configAddress(addr string) string {
	return moduleKey.ReplaceAllString(addr, "$1")
}

var trailingIndex = regexp.MustCompile(`\[(?:"(?:[^"\\]|\\.)*"|[0-9]+)\]$`)

// BlastRadius returns every resource in the state that depends, directly
// or through other resources, on addr (a resource or instance address),
// with its distance: 1 for direct dependents.
func BlastRadius(edges []tfstate.Edge, addr string) []Dependent {
	target := configAddress(trailingIndex.ReplaceAllString(addr, ""))
	dependents := make(map[string][]string) // to -> froms
	for _, e := range edges {
		to := configAddress(e.To)
		dependents[to] = append(dependents[to], e.From)
	}
	dist := map[string]int{target: 0}
	queue := []string{target}
	seen := make(map[string]bool)
	var out []Dependent
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, from := range dependents[cur] {
			cfg := configAddress(from)
			if seen[from] || cfg == target {
				continue
			}
			seen[from] = true
			out = append(out, Dependent{Address: from, Distance: dist[cur] + 1})
			if _, ok := dist[cfg]; !ok {
				dist[cfg] = dist[cur] + 1
				queue = append(queue, cfg)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Distance != out[j].Distance {
			return out[i].Distance < out[j].Distance
		}
		return out[i].Address < out[j].Address
	})
	if out == nil {
		out = []Dependent{}
	}
	return out
}
