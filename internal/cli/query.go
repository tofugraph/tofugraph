package cli

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"strconv"
	"text/tabwriter"
	"time"

	"github.com/tofugraph/tofugraph/internal/search"
	"github.com/tofugraph/tofugraph/internal/store"
)

func newFlags(name string, stderr io.Writer, usage string) (*flag.FlagSet, *string) {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	output := fs.String("o", "text", "output format: text or json")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: tofugraph "+usage)
		fs.PrintDefaults()
	}
	return fs, output
}

func printJSON(w io.Writer, raw json.RawMessage) error {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		_, err = w.Write(raw)
		return err
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func table(w io.Writer) *tabwriter.Writer { return tabwriter.NewWriter(w, 0, 4, 2, ' ', 0) }

// fetchAll follows next_cursor and returns every item.
func fetchAll[T any](c *client, path string, q url.Values, max int) ([]T, int, error) {
	var all []T
	total := 0
	for {
		var page struct {
			Items      []T    `json:"items"`
			Total      int    `json:"total"`
			NextCursor string `json:"next_cursor"`
		}
		if err := c.do("GET", path+"?"+q.Encode(), nil, &page); err != nil {
			return nil, 0, err
		}
		all = append(all, page.Items...)
		total = page.Total
		if page.NextCursor == "" || (max > 0 && len(all) >= max) {
			break
		}
		q.Set("cursor", page.NextCursor)
	}
	if max > 0 && len(all) > max {
		all = all[:max]
	}
	return all, total, nil
}

func runResources(args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 && args[0] == "summary" {
		return runSummary(args[1:], stdout, stderr)
	}
	fs, output := newFlags("resources", stderr, "resources [flags]\n       tofugraph resources summary --by type|module|provider|mode|state|tenant [flags]")
	q := searchFlags(fs)
	limit := fs.Int("limit", 0, "show at most this many instances (0 for all)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	conn, err := connect("", false)
	if err != nil {
		return err
	}
	vals, err := q.values()
	if err != nil {
		return err
	}
	vals.Set("limit", "1000")
	items, total, err := fetchAll[search.Item](conn.c, "/api/v1/resources", vals, *limit)
	if err != nil {
		return err
	}
	if *output == "json" {
		b, _ := json.Marshal(items)
		return printJSON(stdout, b)
	}
	tw := table(stdout)
	fmt.Fprintln(tw, "STATE\tADDRESS\tPROVIDER")
	for _, it := range items {
		addr := it.Address
		if it.Deposed != "" {
			addr += " (deposed " + it.Deposed + ")"
		}
		if it.Status != "" {
			addr += " (" + it.Status + ")"
		}
		fmt.Fprintf(tw, "%s/%s/%s\t%s\t%s\n", it.Tenant, it.State, it.Workspace, addr, it.Provider)
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	if len(items) < total {
		fmt.Fprintf(stderr, "(%d of %d shown)\n", len(items), total)
	}
	return nil
}

type searchArgs struct {
	where, typ, module, provider, address, state, tenant *string
	sensitive                                            *bool
}

func searchFlags(fs *flag.FlagSet) *searchArgs {
	return &searchArgs{
		where:     fs.String("where", "", `CEL filter, e.g. 'type == "aws_instance" && !has(attrs.tags)'`),
		typ:       fs.String("type", "", "only this resource type"),
		module:    fs.String("module", "", "only this module, e.g. module.vpc"),
		provider:  fs.String("provider", "", "only this provider"),
		address:   fs.String("address", "", "only addresses matching this pattern (* matches anything)"),
		state:     fs.String("state", "", "only this state, as TENANT/STATE[/WORKSPACE]"),
		tenant:    fs.String("tenant", "", "only this tenant (admin keys)"),
		sensitive: fs.Bool("show-sensitive", false, "show sensitive values"),
	}
}

func (a *searchArgs) values() (url.Values, error) {
	v := url.Values{}
	set := func(k, val string) {
		if val != "" {
			v.Set(k, val)
		}
	}
	set("where", *a.where)
	set("type", *a.typ)
	set("module", *a.module)
	set("provider", *a.provider)
	set("address", *a.address)
	set("tenant", *a.tenant)
	if *a.state != "" {
		r, err := parseStateName(*a.state)
		if err != nil {
			return nil, err
		}
		v.Set("tenant", r.Tenant)
		v.Set("state", r.State)
		v.Set("workspace", r.Workspace)
	}
	if *a.sensitive {
		v.Set("show_sensitive", "true")
	}
	return v, nil
}

func runSummary(args []string, stdout, stderr io.Writer) error {
	fs, output := newFlags("resources summary", stderr, "resources summary [flags]")
	q := searchFlags(fs)
	by := fs.String("by", "type", "group by type, module, provider, mode, state or tenant")
	if err := fs.Parse(args); err != nil {
		return err
	}
	conn, err := connect("", false)
	if err != nil {
		return err
	}
	vals, err := q.values()
	if err != nil {
		return err
	}
	vals.Set("by", *by)
	var raw json.RawMessage
	if err := conn.c.do("GET", "/api/v1/resources/summary?"+vals.Encode(), nil, &raw); err != nil {
		return err
	}
	if *output == "json" {
		return printJSON(stdout, raw)
	}
	var resp struct {
		Items []search.SummaryRow `json:"items"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return err
	}
	tw := table(stdout)
	fmt.Fprintf(tw, "%s\tRESOURCES\tINSTANCES\n", stringsUpper(*by))
	for _, r := range resp.Items {
		k := r.Key
		if k == "" {
			k = "(root)"
		}
		fmt.Fprintf(tw, "%s\t%d\t%d\n", k, r.Resources, r.Instances)
	}
	return tw.Flush()
}

func stringsUpper(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - 32
		}
	}
	return string(b)
}

func runBlastRadius(args []string, stdout, stderr io.Writer) error {
	fs, output := newFlags("blast-radius", stderr, "blast-radius [flags] ADDRESS")
	stateFlag := fs.String("state", "", "state as TENANT/STATE[/WORKSPACE] (TOFUGRAPH_STATE)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return errUsage
	}
	conn, err := connect(*stateFlag, true)
	if err != nil {
		return err
	}
	var raw json.RawMessage
	if err := conn.c.do("GET", apiStatePath(*conn.state)+"/blast-radius?address="+url.QueryEscape(fs.Arg(0)), nil, &raw); err != nil {
		return err
	}
	if *output == "json" {
		return printJSON(stdout, raw)
	}
	var resp struct {
		Dependents []search.Dependent `json:"dependents"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return err
	}
	if len(resp.Dependents) == 0 {
		fmt.Fprintf(stderr, "Nothing in %s depends on %s.\n", conn.state, fs.Arg(0))
		return nil
	}
	tw := table(stdout)
	fmt.Fprintln(tw, "DISTANCE\tADDRESS")
	for _, d := range resp.Dependents {
		fmt.Fprintf(tw, "%d\t%s\n", d.Distance, d.Address)
	}
	return tw.Flush()
}

func runStates(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "Usage: tofugraph states list|show|import|export|revisions")
		return errUsage
	}
	sub, args := args[0], args[1:]
	switch sub {
	case "list":
		fs, output := newFlags("states list", stderr, "states list [flags]")
		tenant := fs.String("tenant", "", "only this tenant (admin keys)")
		if err := fs.Parse(args); err != nil {
			return err
		}
		conn, err := connect("", false)
		if err != nil {
			return err
		}
		q := url.Values{"limit": {"1000"}}
		if *tenant != "" {
			q.Set("tenant", *tenant)
		}
		states, _, err := fetchAll[store.StateMeta](conn.c, "/api/v1/states", q, 0)
		if err != nil {
			return err
		}
		if *output == "json" {
			b, _ := json.Marshal(states)
			return printJSON(stdout, b)
		}
		tw := table(stdout)
		fmt.Fprintln(tw, "STATE\tREVISION\tSERIAL\tRESOURCES\tINSTANCES\tUPDATED")
		for _, s := range states {
			fmt.Fprintf(tw, "%s\t%d\t%d\t%d\t%d\t%s\n", s.StateRef, s.Revision, s.Serial, s.Resources, s.Instances, s.UpdatedAt.Format(time.RFC3339))
		}
		return tw.Flush()

	case "show", "revisions":
		fs, output := newFlags("states "+sub, stderr, "states "+sub+" [flags] TENANT/STATE[/WORKSPACE]")
		if err := fs.Parse(args); err != nil {
			return err
		}
		conn, ref, err := connectNamed(fs)
		if err != nil {
			return err
		}
		path := apiStatePath(ref)
		if sub == "revisions" {
			path += "/revisions?limit=1000"
		}
		var raw json.RawMessage
		if err := conn.c.do("GET", path, nil, &raw); err != nil {
			return err
		}
		if *output == "json" || sub == "show" {
			return printJSON(stdout, raw)
		}
		var resp struct {
			Items []store.Revision `json:"items"`
		}
		if err := json.Unmarshal(raw, &resp); err != nil {
			return err
		}
		tw := table(stdout)
		fmt.Fprintln(tw, "REVISION\tSERIAL\tSIZE\tTRANSACTION\tCREATED")
		for _, r := range resp.Items {
			fmt.Fprintf(tw, "%d\t%d\t%d\t%s\t%s\n", r.Number, r.Serial, r.Size, r.TxID, r.CreatedAt.Format(time.RFC3339))
		}
		return tw.Flush()

	case "import":
		fs, _ := newFlags("states import", stderr, "states import [flags] TENANT/STATE[/WORKSPACE] FILE")
		name := fs.String("name", "", "the state to create, as TENANT/STATE[/WORKSPACE] (or give it as the first argument)")
		force := fs.Bool("force", false, "write a new revision even if the state already exists")
		if err := fs.Parse(args); err != nil {
			return err
		}
		rest := fs.Args()
		if *name == "" && len(rest) == 2 {
			*name, rest = rest[0], rest[1:]
		}
		if *name == "" || len(rest) != 1 {
			fs.Usage()
			return errUsage
		}
		ref, err := parseStateName(*name)
		if err != nil {
			return err
		}
		conn, err := connect("", false)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(rest[0])
		if err != nil {
			return err
		}
		if !*force {
			if err := conn.c.do("GET", apiStatePath(ref), nil, nil); err == nil {
				return fmt.Errorf("state %s already exists; use --force to write a new revision over it", ref)
			} else if !isStatus(err, 404) {
				return err
			}
		}
		if _, err := conn.c.raw("POST", statePath(ref), data); err != nil {
			return err
		}
		fmt.Fprintf(stderr, "Imported %s into %s.\n", rest[0], ref)
		return nil

	case "export":
		fs, _ := newFlags("states export", stderr, "states export [flags] TENANT/STATE[/WORKSPACE]")
		rev := fs.Uint64("revision", 0, "export this revision instead of the latest")
		if err := fs.Parse(args); err != nil {
			return err
		}
		conn, ref, err := connectNamed(fs)
		if err != nil {
			return err
		}
		path := statePath(ref)
		if *rev > 0 {
			path = apiStatePath(ref) + "/revisions/" + strconv.FormatUint(*rev, 10)
		}
		data, err := conn.c.raw("GET", path, nil)
		if err != nil {
			return err
		}
		_, err = stdout.Write(data)
		return err
	}
	return fmt.Errorf("states: unknown command %q", sub)
}

// connectNamed connects and parses the single state argument of fs.
func connectNamed(fs *flag.FlagSet) (*connection, stateName, error) {
	if fs.NArg() != 1 {
		fs.Usage()
		return nil, stateName{}, errUsage
	}
	ref, err := parseStateName(fs.Arg(0))
	if err != nil {
		return nil, ref, err
	}
	conn, err := connect("", false)
	return conn, ref, err
}

func runTx(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "Usage: tofugraph tx list|show|logs|abort|state")
		return errUsage
	}
	sub, args := args[0], args[1:]
	if sub == "list" {
		fs, output := newFlags("tx list", stderr, "tx list [flags]")
		stateFlag := fs.String("state", "", "state as TENANT/STATE[/WORKSPACE] (TOFUGRAPH_STATE)")
		status := fs.String("status", "", "only open, committed or aborted transactions")
		limit := fs.Int("limit", 50, "show at most this many (0 for all)")
		if err := fs.Parse(args); err != nil {
			return err
		}
		conn, err := connect(*stateFlag, true)
		if err != nil {
			return err
		}
		q := url.Values{"limit": {"1000"}}
		if *status != "" {
			q.Set("status", *status)
		}
		txs, _, err := fetchAll[store.Tx](conn.c, apiStatePath(*conn.state)+"/transactions", q, *limit)
		if err != nil {
			return err
		}
		if *output == "json" {
			b, _ := json.Marshal(txs)
			return printJSON(stdout, b)
		}
		tw := table(stdout)
		fmt.Fprintln(tw, "ID\tKIND\tSTATUS\tBASE\tREVISION\tCHANGES\tCREATED")
		for _, t := range txs {
			rev := "-"
			if t.Revision > 0 {
				rev = strconv.FormatUint(t.Revision, 10)
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s\t%d\t%s\n", t.ID, t.Kind, t.Status, t.BaseRevision, rev, len(t.Changes), t.CreatedAt.Format(time.RFC3339))
		}
		return tw.Flush()
	}

	fs, output := newFlags("tx "+sub, stderr, "tx "+sub+" [flags] ID")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return errUsage
	}
	id := url.PathEscape(fs.Arg(0))
	conn, err := connect("", false)
	if err != nil {
		return err
	}
	switch sub {
	case "show", "logs":
		var raw json.RawMessage
		if err := conn.c.do("GET", "/api/v1/transactions/"+id, nil, &raw); err != nil {
			return err
		}
		if *output == "json" || sub == "show" {
			return printJSON(stdout, raw)
		}
		var tx store.Tx
		if err := json.Unmarshal(raw, &tx); err != nil {
			return err
		}
		for _, l := range tx.Log {
			fmt.Fprintf(stdout, "%s  %-4s  %s\n", l.Time.Format(time.RFC3339), l.Level, l.Message)
		}
		for _, c := range tx.Changes {
			fmt.Fprintf(stdout, "  %s %s\n", c.Action, c.Key)
		}
		return nil
	case "abort":
		if err := conn.c.do("POST", "/api/v1/transactions/"+id+"/abort", nil, nil); err != nil {
			return err
		}
		fmt.Fprintf(stderr, "Aborted transaction %s.\n", fs.Arg(0))
		return nil
	case "state":
		data, err := conn.c.raw("GET", "/api/v1/transactions/"+id+"/state", nil)
		if err != nil {
			return err
		}
		_, err = stdout.Write(data)
		return err
	}
	return errors.New("tx: unknown command " + strconv.Quote(sub))
}
