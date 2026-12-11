// Package cli implements the tofugraph command.
package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/tofugraph/tofugraph/internal/server"
	"github.com/tofugraph/tofugraph/internal/store"
)

// Version is set at build time with -ldflags "-X ...cli.Version=v1.2.3".
var Version = "dev"

const usage = `tofugraph is a state server for OpenTofu and Terraform.

Server:
  tofugraph serve [flags]                     run the server
  tofugraph keys create --tenant NAME         create an API key
  tofugraph keys create --admin               create an admin API key
  tofugraph keys list | keys delete ID        list or delete API keys

Runs (wrap tofu or terraform in a transaction):
  tofugraph plan [--out FILE] [-- ARGS]       plan and reserve the planned changes
  tofugraph apply [FILE] [-- ARGS]            apply a saved plan (or plan and apply),
                                              then commit with a per-resource check

State:
  tofugraph resources [--where EXPR] [...]    search resource instances
  tofugraph resources summary --by type       count instances by type, module, ...
  tofugraph blast-radius ADDRESS              list what depends on a resource
  tofugraph states list | show | revisions    list states and their history
  tofugraph states import NAME FILE           import a .tfstate file
  tofugraph states export NAME                write a state to stdout
  tofugraph tx list | logs ID | abort ID      inspect and abort transactions

  tofugraph version                           print the version

Run "tofugraph COMMAND -h" for the flags of a command.

Client commands read TOFUGRAPH_URL and TOFUGRAPH_API_KEY. The state is
taken from --state TENANT/STATE[/WORKSPACE], TOFUGRAPH_STATE, or the
working directory's http backend address. The keys commands can also
work directly on a stopped server's database with --db.
`

// Run runs the command line args (without the program name) and returns
// the exit code.
func Run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	var err error
	switch args[0] {
	case "serve":
		err = runServe(args[1:], stderr)
	case "keys":
		err = runKeys(args[1:], stdout, stderr)
	case "plan":
		err = runPlan(args[1:], stdout, stderr)
	case "apply":
		err = runApply(args[1:], stdout, stderr)
	case "resources":
		err = runResources(args[1:], stdout, stderr)
	case "blast-radius":
		err = runBlastRadius(args[1:], stdout, stderr)
	case "states":
		err = runStates(args[1:], stdout, stderr)
	case "tx":
		err = runTx(args[1:], stdout, stderr)
	case "version", "--version":
		fmt.Fprintln(stdout, "tofugraph", Version)
	case "help", "-h", "--help":
		fmt.Fprint(stdout, usage)
	default:
		fmt.Fprintf(stderr, "tofugraph: unknown command %q\n\n%s", args[0], usage)
		return 2
	}
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if errors.Is(err, errUsage) {
		return 2
	}
	if err != nil {
		fmt.Fprintln(stderr, "tofugraph:", err)
		return 1
	}
	return 0
}

var errUsage = errors.New("usage")

func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func runServe(args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", envOr("TOFUGRAPH_ADDR", ":8080"), "listen address (TOFUGRAPH_ADDR)")
	dbPath := fs.String("db", envOr("TOFUGRAPH_DB", "tofugraph.db"), "database file (TOFUGRAPH_DB)")
	keyFile := fs.String("encryption-key-file", envOr("TOFUGRAPH_ENCRYPTION_KEY_FILE", ""), "file holding a 32-byte encryption key as hex or base64 (TOFUGRAPH_ENCRYPTION_KEY_FILE); the key can also be given in TOFUGRAPH_ENCRYPTION_KEY")
	tlsCert := fs.String("tls-cert", envOr("TOFUGRAPH_TLS_CERT", ""), "TLS certificate file (TOFUGRAPH_TLS_CERT)")
	tlsKey := fs.String("tls-key", envOr("TOFUGRAPH_TLS_KEY", ""), "TLS private key file (TOFUGRAPH_TLS_KEY)")
	maxSize := fs.Int64("max-state-size", server.DefaultMaxStateSize, "largest accepted state upload, in bytes")
	noAuth := fs.Bool("no-auth", false, "turn off authentication (local testing only)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("serve: unexpected argument %q", fs.Arg(0))
	}
	if (*tlsCert == "") != (*tlsKey == "") {
		return errors.New("serve: --tls-cert and --tls-key must be given together")
	}

	log := slog.New(slog.NewTextHandler(stderr, nil))
	key, err := encryptionKey(*keyFile)
	if err != nil {
		return err
	}
	st, err := store.Open(*dbPath, store.Options{EncryptionKey: key})
	if err != nil {
		return err
	}
	defer st.Close()

	if *noAuth {
		log.Warn("authentication is off: anyone who can reach this server can read and write every state")
	} else if keys, err := st.ListAPIKeys(); err == nil && len(keys) == 0 {
		log.Warn("no API keys exist yet; stop the server and run: tofugraph keys create --admin --db " + *dbPath)
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           server.New(server.Config{Store: st, NoAuth: *noAuth, MaxStateSize: *maxSize, Logger: log}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	log.Info("tofugraph listening", "addr", ln.Addr().String(), "db", *dbPath, "version", Version, "encryption", key != nil, "tls", *tlsCert != "")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() {
		if *tlsCert != "" {
			errc <- srv.ServeTLS(ln, *tlsCert, *tlsKey)
		} else {
			errc <- srv.Serve(ln)
		}
	}()
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}

func encryptionKey(file string) ([]byte, error) {
	if file != "" {
		k, err := store.LoadEncryptionKey(file)
		if err != nil {
			return nil, fmt.Errorf("encryption key file: %w", err)
		}
		return k, nil
	}
	if v := os.Getenv("TOFUGRAPH_ENCRYPTION_KEY"); v != "" {
		k, err := store.ParseEncryptionKey(v)
		if err != nil {
			return nil, fmt.Errorf("TOFUGRAPH_ENCRYPTION_KEY: %w", err)
		}
		return k, nil
	}
	return nil, nil
}

// keyManager is what the keys commands need: the store directly, or a
// running server through the REST API.
type keyManager interface {
	create(tenant, name string) (secret string, key store.APIKey, err error)
	list() ([]store.APIKey, error)
	delete(id string) error
}

func runKeys(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return errUsage
	}
	sub, args := args[0], args[1:]
	fs := flag.NewFlagSet("keys "+sub, flag.ContinueOnError)
	fs.SetOutput(stderr)
	dbPath := fs.String("db", "", "work on this database file directly (the server must be stopped)")
	var tenant, name *string
	var admin *bool
	if sub == "create" {
		tenant = fs.String("tenant", "", "tenant the key can access")
		admin = fs.Bool("admin", false, "create an admin key that can access every tenant and manage keys")
		name = fs.String("name", "", "a label for the key")
	}
	output := fs.String("o", "text", "output format: text or json")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var km keyManager
	if *dbPath != "" {
		st, err := store.Open(*dbPath, store.Options{})
		if err != nil {
			return err
		}
		defer st.Close()
		km = storeKeys{st}
	} else {
		url := strings.TrimSuffix(os.Getenv("TOFUGRAPH_URL"), "/")
		apiKey := os.Getenv("TOFUGRAPH_API_KEY")
		if url == "" || apiKey == "" {
			return errors.New("set TOFUGRAPH_URL and TOFUGRAPH_API_KEY (an admin key), or use --db")
		}
		km = &apiKeys{url: url, key: apiKey}
	}

	switch sub {
	case "create":
		t := *tenant
		if *admin {
			if t != "" {
				return errors.New("keys create: use either --tenant or --admin")
			}
			t = store.AllTenants
		}
		if t == "" {
			return errors.New("keys create: --tenant or --admin is required")
		}
		secret, key, err := km.create(t, *name)
		if err != nil {
			return err
		}
		if *output == "json" {
			return json.NewEncoder(stdout).Encode(map[string]any{"id": key.ID, "name": key.Name, "tenant": key.Tenant, "created_at": key.CreatedAt, "secret": secret})
		}
		fmt.Fprintf(stderr, "Created key %s for tenant %s. The secret is shown once:\n", key.ID, key.Tenant)
		fmt.Fprintln(stdout, secret)
		return nil
	case "list":
		keys, err := km.list()
		if err != nil {
			return err
		}
		if *output == "json" {
			if keys == nil {
				keys = []store.APIKey{}
			}
			return json.NewEncoder(stdout).Encode(keys)
		}
		tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "ID\tTENANT\tNAME\tCREATED")
		for _, k := range keys {
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", k.ID, k.Tenant, k.Name, k.CreatedAt.Format(time.RFC3339))
		}
		return tw.Flush()
	case "delete":
		if fs.NArg() != 1 {
			return errors.New("keys delete: give exactly one key ID")
		}
		return km.delete(fs.Arg(0))
	default:
		return fmt.Errorf("keys: unknown command %q", sub)
	}
}

type storeKeys struct{ st store.Store }

func (s storeKeys) create(tenant, name string) (string, store.APIKey, error) {
	return s.st.CreateAPIKey(tenant, name)
}
func (s storeKeys) list() ([]store.APIKey, error) { return s.st.ListAPIKeys() }
func (s storeKeys) delete(id string) error        { return s.st.DeleteAPIKey(id) }

type apiKeys struct {
	url, key string
}

func (a *apiKeys) do(method, path string, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, a.url+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+a.key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		var e struct{ Error string }
		_ = json.NewDecoder(resp.Body).Decode(&e)
		if e.Error == "" {
			e.Error = resp.Status
		}
		return fmt.Errorf("%s %s: %s", method, path, e.Error)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

func (a *apiKeys) create(tenant, name string) (string, store.APIKey, error) {
	var resp struct {
		store.APIKey
		Secret string `json:"secret"`
	}
	err := a.do(http.MethodPost, "/api/v1/keys", map[string]string{"tenant": tenant, "name": name}, &resp)
	return resp.Secret, resp.APIKey, err
}

func (a *apiKeys) list() ([]store.APIKey, error) {
	var resp struct {
		Keys []store.APIKey `json:"keys"`
	}
	err := a.do(http.MethodGet, "/api/v1/keys", nil, &resp)
	return resp.Keys, err
}

func (a *apiKeys) delete(id string) error {
	return a.do(http.MethodDelete, "/api/v1/keys/"+id, nil, nil)
}
