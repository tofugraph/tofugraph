package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/tofugraph/tofugraph/internal/store"
)

// client talks to a Tofugraph server.
type client struct {
	url  string // base URL without a trailing slash
	key  string // API key
	http *http.Client
}

// apiError is an error response from the server.
type apiError struct {
	Status    int
	Message   string
	Conflicts []store.Conflict
}

func (e *apiError) Error() string {
	if len(e.Conflicts) == 0 {
		return e.Message
	}
	var b strings.Builder
	b.WriteString(e.Message)
	for _, c := range e.Conflicts {
		fmt.Fprintf(&b, "\n  %s: changed by transaction %s (%s)", c.Address, c.TxID, c.Reason)
	}
	return b.String()
}

func isStatus(err error, code int) bool {
	var ae *apiError
	return errors.As(err, &ae) && ae.Status == code
}

func (c *client) request(method, path string, body io.Reader, secret string) (*http.Response, error) {
	req, err := http.NewRequest(method, c.url+path, body)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth("tofugraph", secret)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		defer resp.Body.Close()
		var e struct {
			Error     string           `json:"error"`
			Conflicts []store.Conflict `json:"conflicts"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&e)
		if e.Error == "" {
			e.Error = resp.Status
		}
		return nil, &apiError{Status: resp.StatusCode, Message: e.Error, Conflicts: e.Conflicts}
	}
	return resp, nil
}

// do sends a JSON request and decodes a JSON response into out (if not nil).
func (c *client) do(method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	resp, err := c.request(method, path, body, c.key)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if out == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	if raw, ok := out.(*json.RawMessage); ok {
		b, err := io.ReadAll(resp.Body)
		*raw = b
		return err
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// raw sends a request and returns the response body.
func (c *client) raw(method, path string, body []byte) ([]byte, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	resp, err := c.request(method, path, rd, c.key)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(resp.Body)
}

// stateName is a tenant/state/workspace triple, as given on the command line.
type stateName = store.StateRef

func statePath(r stateName) string {
	return "/" + url.PathEscape(r.Tenant) + "/" + url.PathEscape(r.State) + "/" + url.PathEscape(r.Workspace)
}

func apiStatePath(r stateName) string { return "/api/v1/states" + statePath(r) }

// parseStateName parses TENANT/STATE[/WORKSPACE], or STATE alone when a
// default tenant is set with TOFUGRAPH_TENANT.
func parseStateName(s string) (stateName, error) {
	parts := strings.Split(strings.Trim(s, "/"), "/")
	var r stateName
	switch len(parts) {
	case 1:
		r = stateName{Tenant: os.Getenv("TOFUGRAPH_TENANT"), State: parts[0], Workspace: store.DefaultWorkspace}
		if r.Tenant == "" {
			return r, fmt.Errorf("state %q: give TENANT/STATE[/WORKSPACE], or set TOFUGRAPH_TENANT", s)
		}
	case 2:
		r = stateName{Tenant: parts[0], State: parts[1], Workspace: store.DefaultWorkspace}
	case 3:
		r = stateName{Tenant: parts[0], State: parts[1], Workspace: parts[2]}
	default:
		return r, fmt.Errorf("state %q: give TENANT/STATE[/WORKSPACE]", s)
	}
	if err := r.Validate(); err != nil {
		return r, fmt.Errorf("state %q: %w", s, err)
	}
	return r, nil
}

// backendAddress returns the HTTP backend address configured for the
// working directory: TF_HTTP_ADDRESS, or the address recorded by init.
func backendAddress(dir string) (address string, hasPassword bool) {
	var cfg struct {
		Backend struct {
			Type   string `json:"type"`
			Config struct {
				Address  *string `json:"address"`
				Password *string `json:"password"`
			} `json:"config"`
		} `json:"backend"`
	}
	dataDir := os.Getenv("TF_DATA_DIR")
	if dataDir == "" {
		dataDir = ".terraform"
	}
	if !filepath.IsAbs(dataDir) {
		dataDir = filepath.Join(dir, dataDir)
	}
	if b, err := os.ReadFile(filepath.Join(dataDir, "terraform.tfstate")); err == nil && json.Unmarshal(b, &cfg) == nil && cfg.Backend.Type == "http" {
		if cfg.Backend.Config.Address != nil {
			address = *cfg.Backend.Config.Address
		}
		hasPassword = cfg.Backend.Config.Password != nil && *cfg.Backend.Config.Password != ""
	}
	if address == "" {
		address = os.Getenv("TF_HTTP_ADDRESS")
	}
	return address, hasPassword
}

// connection holds what the client commands need: a client and,
// optionally, the state to work on.
type connection struct {
	c     *client
	state *stateName
}

// connect builds a client from the environment. stateFlag is the value
// of --state; when empty, TOFUGRAPH_STATE and then the working
// directory's backend address are used. needState makes a missing state
// an error.
func connect(stateFlag string, needState bool) (*connection, error) {
	base := strings.TrimSuffix(os.Getenv("TOFUGRAPH_URL"), "/")
	key := os.Getenv("TOFUGRAPH_API_KEY")
	if key == "" {
		key, _, _ = strings.Cut(os.Getenv("TF_HTTP_PASSWORD"), "#")
	}

	var ref *stateName
	name := stateFlag
	if name == "" {
		name = os.Getenv("TOFUGRAPH_STATE")
	}
	if name != "" {
		r, err := parseStateName(name)
		if err != nil {
			return nil, err
		}
		ref = &r
	} else if addr, _ := backendAddress("."); addr != "" {
		if r, b, ok := stateFromAddress(addr, base); ok {
			ref = &r
			if base == "" {
				base = b
			}
		}
	}
	if base == "" {
		return nil, errors.New("set TOFUGRAPH_URL to the server's URL")
	}
	if key == "" {
		return nil, errors.New("set TOFUGRAPH_API_KEY to an API key")
	}
	if needState && ref == nil {
		return nil, errors.New("no state selected: use --state TENANT/STATE[/WORKSPACE], set TOFUGRAPH_STATE, or run in a directory whose http backend points at Tofugraph")
	}
	return &connection{c: &client{url: base, key: key, http: &http.Client{Timeout: 5 * time.Minute}}, state: ref}, nil
}

// stateFromAddress parses a backend address of the form
// BASE/TENANT/STATE[/WORKSPACE]. If base is empty, the address's scheme
// and host are used as the base.
func stateFromAddress(addr, base string) (stateName, string, bool) {
	u, err := url.Parse(addr)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return stateName{}, "", false
	}
	if base == "" {
		base = u.Scheme + "://" + u.Host
	}
	rest, ok := strings.CutPrefix(strings.TrimSuffix(addr, "/"), base+"/")
	if !ok {
		return stateName{}, "", false
	}
	rest, _, _ = strings.Cut(rest, "?")
	parts := strings.Split(rest, "/")
	if len(parts) < 2 || len(parts) > 3 {
		return stateName{}, "", false
	}
	r := stateName{Tenant: parts[0], State: parts[1], Workspace: store.DefaultWorkspace}
	if len(parts) == 3 {
		r.Workspace = parts[2]
	}
	if r.Validate() != nil {
		return stateName{}, "", false
	}
	return r, base, true
}
