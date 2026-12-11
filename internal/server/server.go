// Package server serves the OpenTofu/Terraform HTTP backend protocol and
// the Tofugraph REST API.
package server

import (
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/tofugraph/tofugraph/internal/search"
	"github.com/tofugraph/tofugraph/internal/store"
	"github.com/tofugraph/tofugraph/internal/tfstate"
)

// DefaultMaxStateSize is the default limit on the size of a state upload.
const DefaultMaxStateSize = 256 << 20

// Config configures a Server.
type Config struct {
	Store store.Store
	// NoAuth turns off authentication. Every request is then treated as
	// coming from an admin key. Only for local testing.
	NoAuth bool
	// MaxStateSize limits state uploads, in bytes.
	MaxStateSize int64
	// Logger receives request logs. Defaults to slog.Default().
	Logger *slog.Logger
}

// Server handles HTTP requests.
type Server struct {
	store   store.Store
	index   *search.Index
	noAuth  bool
	maxSize int64
	log     *slog.Logger
	mux     *http.ServeMux
}

// New returns a Server.
func New(cfg Config) *Server {
	s := &Server{
		store:   cfg.Store,
		index:   search.NewIndex(cfg.Store),
		noAuth:  cfg.NoAuth,
		maxSize: cfg.MaxStateSize,
		log:     cfg.Logger,
		mux:     http.NewServeMux(),
	}
	if s.maxSize <= 0 {
		s.maxSize = DefaultMaxStateSize
	}
	if s.log == nil {
		s.log = slog.Default()
	}
	s.mux.HandleFunc("/", s.handleBackend)
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	s.routes()
	s.mux.HandleFunc("GET /api/v1/keys", s.admin(s.listKeys))
	s.mux.HandleFunc("POST /api/v1/keys", s.admin(s.createKey))
	s.mux.HandleFunc("DELETE /api/v1/keys/{id}", s.admin(s.deleteKey))
	return s
}

// ServeHTTP implements http.Handler.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
	s.mux.ServeHTTP(rec, r)
	s.log.LogAttrs(r.Context(), slog.LevelInfo, "request",
		slog.String("method", r.Method),
		slog.String("path", r.URL.Path),
		slog.Int("status", rec.status),
		slog.Duration("duration", time.Since(start)),
	)
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

// Authentication.

// credentials returns the secret the request carries, from the basic-auth
// password (what the HTTP backend sends) or an "Authorization: Bearer"
// header. A secret of the form KEY#TXID also names a transaction: the
// tofugraph CLI sends that so that a stock binary's backend reads and
// writes go to the transaction instead of the live state.
func credentials(r *http.Request) (secret, txID string) {
	if _, pw, ok := r.BasicAuth(); ok {
		secret = pw
	} else if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		secret = strings.TrimPrefix(h, "Bearer ")
	}
	secret, txID, _ = strings.Cut(secret, "#")
	return secret, txID
}

// authenticate returns the API key of the request.
func (s *Server) authenticate(r *http.Request) (store.APIKey, int, error) {
	if s.noAuth {
		return store.APIKey{ID: "no-auth", Name: "no-auth", Tenant: store.AllTenants}, 0, nil
	}
	secret, _ := credentials(r)
	if secret == "" {
		return store.APIKey{}, http.StatusUnauthorized, errors.New("an API key is required")
	}
	key, err := s.store.LookupAPIKey(secret)
	if errors.Is(err, store.ErrNotFound) {
		return store.APIKey{}, http.StatusUnauthorized, errors.New("invalid API key")
	}
	if err != nil {
		return store.APIKey{}, http.StatusInternalServerError, err
	}
	return key, 0, nil
}

func (s *Server) admin(h func(http.ResponseWriter, *http.Request, store.APIKey)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key, code, err := s.authenticate(r)
		if err != nil {
			s.authError(w, code, err)
			return
		}
		if !key.Admin() {
			writeError(w, http.StatusForbidden, "this endpoint needs an admin API key")
			return
		}
		h(w, r, key)
	}
}

func (s *Server) authError(w http.ResponseWriter, code int, err error) {
	if code == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Basic realm="tofugraph"`)
	}
	if code == http.StatusInternalServerError {
		s.log.Error("authentication failed", "error", err)
		writeError(w, code, "internal error")
		return
	}
	writeError(w, code, err.Error())
}

// HTTP backend.

// parseBackendPath parses /{tenant}/{state}[/{workspace}][/lock].
func parseBackendPath(p string) (ref store.StateRef, lock bool, ok bool) {
	rest := strings.TrimPrefix(p, "/")
	segs := strings.Split(strings.TrimSuffix(rest, "/"), "/")
	if n := len(segs); n > 0 && segs[n-1] == "lock" {
		lock = true
		segs = segs[:n-1]
	}
	switch len(segs) {
	case 2:
		ref = store.StateRef{Tenant: segs[0], State: segs[1], Workspace: store.DefaultWorkspace}
	case 3:
		ref = store.StateRef{Tenant: segs[0], State: segs[1], Workspace: segs[2]}
	default:
		return ref, false, false
	}
	if ref.Validate() != nil {
		return ref, false, false
	}
	return ref, lock, true
}

func (s *Server) handleBackend(w http.ResponseWriter, r *http.Request) {
	ref, lock, ok := parseBackendPath(r.URL.Path)
	if !ok {
		writeError(w, http.StatusNotFound, "expected /{tenant}/{state}[/{workspace}][/lock] with names of letters, digits, '.', '-' and '_'")
		return
	}
	key, code, err := s.authenticate(r)
	if err != nil {
		s.authError(w, code, err)
		return
	}
	if !key.CanAccess(ref.Tenant) {
		writeError(w, http.StatusForbidden, fmt.Sprintf("this API key cannot access tenant %q", ref.Tenant))
		return
	}
	actor := key.ID
	if _, txID := credentials(r); txID != "" {
		s.handleTxBackend(w, r, ref, lock, txID)
		return
	}
	if lock {
		switch r.Method {
		case "LOCK", http.MethodPost, http.MethodPut:
			s.lock(w, r, ref, actor)
		case "UNLOCK", http.MethodDelete:
			s.unlock(w, r, ref, actor)
		case http.MethodGet:
			s.getLock(w, ref)
		default:
			w.Header().Set("Allow", "GET, LOCK, UNLOCK, POST, PUT, DELETE")
			writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		}
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		s.getState(w, r, ref)
	case http.MethodPost, http.MethodPut:
		s.putState(w, r, ref, actor)
	case http.MethodDelete:
		s.deleteState(w, r, ref, actor)
	default:
		w.Header().Set("Allow", "GET, HEAD, POST, PUT, DELETE")
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) getState(w http.ResponseWriter, r *http.Request, ref store.StateRef) {
	var rev uint64
	if v := r.URL.Query().Get("revision"); v != "" {
		n, err := strconv.ParseUint(v, 10, 64)
		if err != nil || n == 0 {
			writeError(w, http.StatusBadRequest, "revision must be a positive integer")
			return
		}
		rev = n
	}
	data, err := s.store.ReadRevision(ref, rev)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "no such state")
		return
	}
	if err != nil {
		s.internalError(w, "reading state", err)
		return
	}
	sum := md5.Sum(data)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-MD5", base64.StdEncoding.EncodeToString(sum[:]))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

// readStateBody reads and checks an uploaded state file.
func (s *Server) readStateBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, s.maxSize))
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("state is larger than %d bytes", s.maxSize))
			return nil, false
		}
		writeError(w, http.StatusBadRequest, "reading request body: "+err.Error())
		return nil, false
	}
	if want := r.Header.Get("Content-MD5"); want != "" {
		sum := md5.Sum(data)
		if base64.StdEncoding.EncodeToString(sum[:]) != want {
			writeError(w, http.StatusBadRequest, "Content-MD5 does not match the request body")
			return nil, false
		}
	}
	if _, err := tfstate.Parse(data); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return nil, false
	}
	return data, true
}

func (s *Server) putState(w http.ResponseWriter, r *http.Request, ref store.StateRef, actor string) {
	data, ok := s.readStateBody(w, r)
	if !ok {
		return
	}
	tx, err := s.store.Commit(ref, data, store.CommitOptions{LockID: r.URL.Query().Get("ID"), Actor: actor})
	var le *store.LockedError
	switch {
	case errors.As(err, &le):
		writeLock(w, http.StatusLocked, le.Lock)
		return
	case err != nil:
		s.internalError(w, "storing state", err)
		return
	}
	s.log.Info("state written", "state", ref.String(), "revision", tx.Revision, "changes", len(tx.Changes), "tx", tx.ID)
	w.WriteHeader(http.StatusOK)
}

func (s *Server) deleteState(w http.ResponseWriter, r *http.Request, ref store.StateRef, actor string) {
	err := s.store.DeleteState(ref, store.CommitOptions{LockID: r.URL.Query().Get("ID"), Actor: actor})
	var le *store.LockedError
	switch {
	case errors.As(err, &le):
		writeLock(w, http.StatusLocked, le.Lock)
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "no such state")
	case err != nil:
		s.internalError(w, "deleting state", err)
	default:
		w.WriteHeader(http.StatusOK)
	}
}

// lockRequest reads the lock information a client sends. Only the ID
// field is interpreted; the whole document is stored and returned to
// other clients that find the state locked.
// When allowEmpty is set, an empty or null body gives an empty ID.
func readLockRequest(w http.ResponseWriter, r *http.Request, allowEmpty bool) (string, json.RawMessage, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "reading request body: "+err.Error())
		return "", nil, false
	}
	if t := strings.TrimSpace(string(body)); allowEmpty && (t == "" || t == "null") {
		return "", nil, true
	}
	var info struct {
		ID string `json:"ID"`
	}
	if err := json.Unmarshal(body, &info); err != nil || info.ID == "" {
		writeError(w, http.StatusBadRequest, "the body must be a JSON lock info object with an ID")
		return "", nil, false
	}
	return info.ID, json.RawMessage(body), true
}

func (s *Server) lock(w http.ResponseWriter, r *http.Request, ref store.StateRef, actor string) {
	id, info, ok := readLockRequest(w, r, false)
	if !ok {
		return
	}
	l, err := s.store.Lock(ref, id, info, actor)
	var le *store.LockedError
	switch {
	case errors.As(err, &le):
		writeLock(w, http.StatusLocked, le.Lock)
	case err != nil:
		s.internalError(w, "locking state", err)
	default:
		writeLock(w, http.StatusOK, l)
	}
}

// unlock releases the lock named by the ID in the body. An empty or null
// body releases whatever lock is held: that is how "terraform force-unlock"
// calls the HTTP backend.
func (s *Server) unlock(w http.ResponseWriter, r *http.Request, ref store.StateRef, actor string) {
	id, _, ok := readLockRequest(w, r, true)
	if !ok {
		return
	}
	err := s.store.Unlock(ref, id, actor)
	var le *store.LockedError
	switch {
	case errors.As(err, &le):
		writeLock(w, http.StatusConflict, le.Lock)
	case err != nil:
		s.internalError(w, "unlocking state", err)
	default:
		w.WriteHeader(http.StatusOK)
	}
}

func (s *Server) getLock(w http.ResponseWriter, ref store.StateRef) {
	l, err := s.store.GetLock(ref)
	switch {
	case err != nil:
		s.internalError(w, "reading lock", err)
	case l == nil:
		writeError(w, http.StatusNotFound, "state is not locked")
	default:
		writeLock(w, http.StatusOK, *l)
	}
}

// writeLock writes the lock info document the client sent when it took
// the lock, which is what OpenTofu and Terraform expect to read back.
func writeLock(w http.ResponseWriter, code int, l store.Lock) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if len(l.Info) > 0 {
		_, _ = w.Write(l.Info)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]string{"ID": l.ID})
}

// API keys.

func (s *Server) listKeys(w http.ResponseWriter, r *http.Request, _ store.APIKey) {
	keys, err := s.store.ListAPIKeys()
	if err != nil {
		s.internalError(w, "listing keys", err)
		return
	}
	if keys == nil {
		keys = []store.APIKey{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"keys": keys})
}

type createKeyRequest struct {
	Tenant string `json:"tenant"`
	Name   string `json:"name"`
}

type createKeyResponse struct {
	store.APIKey
	Secret string `json:"secret"`
}

func (s *Server) createKey(w http.ResponseWriter, r *http.Request, _ store.APIKey) {
	var req createKeyRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	secret, key, err := s.store.CreateAPIKey(req.Tenant, req.Name)
	if errors.Is(err, store.ErrInvalidName) {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err != nil {
		s.internalError(w, "creating key", err)
		return
	}
	writeJSON(w, http.StatusCreated, createKeyResponse{APIKey: key, Secret: secret})
}

func (s *Server) deleteKey(w http.ResponseWriter, r *http.Request, _ store.APIKey) {
	err := s.store.DeleteAPIKey(r.PathValue("id"))
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "no such key")
	case err != nil:
		s.internalError(w, "deleting key", err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// Helpers.

func (s *Server) internalError(w http.ResponseWriter, what string, err error) {
	s.log.Error(what, "error", err)
	writeError(w, http.StatusInternalServerError, "internal error")
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}
