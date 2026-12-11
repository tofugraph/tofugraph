package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"

	"github.com/tofugraph/tofugraph/internal/search"
	"github.com/tofugraph/tofugraph/internal/store"
	"github.com/tofugraph/tofugraph/internal/tfstate"
)

const (
	defaultPageSize = 100
	maxPageSize     = 1000
)

func (s *Server) routes() {
	const st = "/api/v1/states/{tenant}/{state}/{workspace}"
	s.mux.HandleFunc("GET /api/v1/states", s.authed(s.listStates))
	s.mux.HandleFunc("GET "+st, s.stateAPI(s.getStateMeta))
	s.mux.HandleFunc("GET "+st+"/revisions", s.stateAPI(s.listRevisions))
	s.mux.HandleFunc("GET "+st+"/revisions/{n}", s.stateAPI(s.getRevision))
	s.mux.HandleFunc("GET "+st+"/outputs", s.stateAPI(s.listOutputs))
	s.mux.HandleFunc("GET "+st+"/diff", s.stateAPI(s.diffRevisions))
	s.mux.HandleFunc("GET "+st+"/blast-radius", s.stateAPI(s.blastRadius))
	s.mux.HandleFunc("GET "+st+"/transactions", s.stateAPI(s.listTransactions))
	s.mux.HandleFunc("POST "+st+"/transactions", s.stateAPI(s.beginTx))

	s.mux.HandleFunc("GET /api/v1/transactions/{id}", s.txAPI(s.getTx))
	s.mux.HandleFunc("PUT /api/v1/transactions/{id}/intent", s.txAPI(s.setIntent))
	s.mux.HandleFunc("POST /api/v1/transactions/{id}/commit", s.txAPI(s.commitTx))
	s.mux.HandleFunc("POST /api/v1/transactions/{id}/abort", s.txAPI(s.abortTx))
	s.mux.HandleFunc("GET /api/v1/transactions/{id}/state", s.txAPI(s.getTxState))

	s.mux.HandleFunc("GET /api/v1/resources", s.authed(s.listResources))
	s.mux.HandleFunc("GET /api/v1/resources/summary", s.authed(s.summarize))
	s.mux.HandleFunc("GET /api/v1/audit", s.admin(s.listAudit))
}

// authed wraps handlers that need any valid API key.
func (s *Server) authed(h func(http.ResponseWriter, *http.Request, store.APIKey)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key, code, err := s.authenticate(r)
		if err != nil {
			s.authError(w, code, err)
			return
		}
		h(w, r, key)
	}
}

// stateAPI wraps handlers for one state, checking the key's tenant.
func (s *Server) stateAPI(h func(http.ResponseWriter, *http.Request, store.APIKey, store.StateRef)) http.HandlerFunc {
	return s.authed(func(w http.ResponseWriter, r *http.Request, key store.APIKey) {
		ref := store.StateRef{Tenant: r.PathValue("tenant"), State: r.PathValue("state"), Workspace: r.PathValue("workspace")}
		if err := ref.Validate(); err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		if !key.CanAccess(ref.Tenant) {
			writeError(w, http.StatusForbidden, fmt.Sprintf("this API key cannot access tenant %q", ref.Tenant))
			return
		}
		h(w, r, key, ref)
	})
}

// txAPI wraps handlers for one transaction, checking the key's tenant.
func (s *Server) txAPI(h func(http.ResponseWriter, *http.Request, store.APIKey, store.Tx)) http.HandlerFunc {
	return s.authed(func(w http.ResponseWriter, r *http.Request, key store.APIKey) {
		tx, err := s.store.GetTx(r.PathValue("id"))
		if errors.Is(err, store.ErrNotFound) || (err == nil && !key.CanAccess(tx.State.Tenant)) {
			writeError(w, http.StatusNotFound, "no such transaction")
			return
		}
		if err != nil {
			s.internalError(w, "reading transaction", err)
			return
		}
		h(w, r, key, tx)
	})
}

type page struct {
	offset, limit int
}

func readPage(r *http.Request) (page, error) {
	p := page{limit: defaultPageSize}
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxPageSize {
			return p, fmt.Errorf("limit must be between 1 and %d", maxPageSize)
		}
		p.limit = n
	}
	if v := r.URL.Query().Get("cursor"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return p, errors.New("invalid cursor")
		}
		p.offset = n
	}
	return p, nil
}

// writePage writes items[offset:offset+limit] with a cursor for the next page.
func writePage[T any](w http.ResponseWriter, p page, items []T) {
	total := len(items)
	start := min(p.offset, total)
	end := min(start+p.limit, total)
	resp := map[string]any{"items": items[start:end], "total": total}
	if end < total {
		resp["next_cursor"] = strconv.Itoa(end)
	}
	writeJSON(w, http.StatusOK, resp)
}

// States.

func (s *Server) listStates(w http.ResponseWriter, r *http.Request, key store.APIKey) {
	tenant := key.Tenant
	if t := r.URL.Query().Get("tenant"); t != "" {
		if !key.CanAccess(t) {
			writeError(w, http.StatusForbidden, fmt.Sprintf("this API key cannot access tenant %q", t))
			return
		}
		tenant = t
	}
	p, err := readPage(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	states, err := s.store.ListStates(tenant)
	if err != nil {
		s.internalError(w, "listing states", err)
		return
	}
	if states == nil {
		states = []store.StateMeta{}
	}
	writePage(w, p, states)
}

type stateResponse struct {
	store.StateMeta
	Lock *store.Lock `json:"lock,omitempty"`
}

func (s *Server) getStateMeta(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	meta, err := s.store.GetState(ref)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "no such state")
		return
	}
	if err != nil {
		s.internalError(w, "reading state", err)
		return
	}
	l, err := s.store.GetLock(ref)
	if err != nil {
		s.internalError(w, "reading lock", err)
		return
	}
	writeJSON(w, http.StatusOK, stateResponse{StateMeta: meta, Lock: l})
}

func (s *Server) listRevisions(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	p, err := readPage(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	revs, err := s.store.ListRevisions(ref)
	if err != nil {
		s.internalError(w, "listing revisions", err)
		return
	}
	if revs == nil {
		revs = []store.Revision{}
	}
	writePage(w, p, revs)
}

func (s *Server) getRevision(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	n, err := strconv.ParseUint(r.PathValue("n"), 10, 64)
	if err != nil || n == 0 {
		writeError(w, http.StatusBadRequest, "revision must be a positive integer")
		return
	}
	data, err := s.store.ReadRevision(ref, n)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "no such revision")
		return
	}
	if err != nil {
		s.internalError(w, "reading revision", err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(data)
}

func (s *Server) listOutputs(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	outs, err := s.store.ListOutputs(ref)
	if err != nil {
		s.internalError(w, "listing outputs", err)
		return
	}
	show := r.URL.Query().Get("show_sensitive") == "true"
	for i := range outs {
		if outs[i].Sensitive && !show {
			outs[i].Value = json.RawMessage(strconv.Quote(search.Masked))
		}
	}
	if outs == nil {
		outs = []store.Output{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": outs})
}

func (s *Server) readParsed(ref store.StateRef, n uint64) (*tfstate.State, error) {
	data, err := s.store.ReadRevision(ref, n)
	if err != nil {
		return nil, err
	}
	return tfstate.Parse(data)
}

func (s *Server) diffRevisions(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	parse := func(name string) (uint64, bool) {
		n, err := strconv.ParseUint(r.URL.Query().Get(name), 10, 64)
		if err != nil {
			writeError(w, http.StatusBadRequest, name+" must be a revision number (0 for an empty state)")
			return 0, false
		}
		return n, true
	}
	from, ok := parse("from")
	if !ok {
		return
	}
	to, ok := parse("to")
	if !ok {
		return
	}
	var states [2]*tfstate.State
	for i, n := range []uint64{from, to} {
		if n == 0 {
			continue
		}
		st, err := s.readParsed(ref, n)
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, fmt.Sprintf("no revision %d", n))
			return
		}
		if err != nil {
			s.internalError(w, "reading revision", err)
			return
		}
		states[i] = st
	}
	changes := tfstate.Diff(states[0], states[1])
	if changes == nil {
		changes = []tfstate.Change{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"from": from, "to": to, "changes": changes})
}

func (s *Server) blastRadius(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	addr := r.URL.Query().Get("address")
	if addr == "" {
		writeError(w, http.StatusBadRequest, "address is required")
		return
	}
	if _, err := s.store.GetState(ref); errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "no such state")
		return
	}
	edges, err := s.store.ListEdges(ref)
	if err != nil {
		s.internalError(w, "listing edges", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"address": addr, "dependents": search.BlastRadius(edges, addr)})
}

// Transactions.

func (s *Server) listTransactions(w http.ResponseWriter, r *http.Request, _ store.APIKey, ref store.StateRef) {
	p, err := readPage(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	txs, err := s.store.ListTransactions(ref)
	if err != nil {
		s.internalError(w, "listing transactions", err)
		return
	}
	status := r.URL.Query().Get("status")
	out := []store.Tx{}
	// Newest first.
	for i := len(txs) - 1; i >= 0; i-- {
		if status == "" || txs[i].Status == status {
			out = append(out, txs[i])
		}
	}
	writePage(w, p, out)
}

func (s *Server) beginTx(w http.ResponseWriter, r *http.Request, key store.APIKey, ref store.StateRef) {
	tx, err := s.store.BeginTx(ref, key.ID)
	if err != nil {
		s.internalError(w, "beginning transaction", err)
		return
	}
	writeJSON(w, http.StatusCreated, tx)
}

func (s *Server) getTx(w http.ResponseWriter, r *http.Request, _ store.APIKey, tx store.Tx) {
	writeJSON(w, http.StatusOK, tx)
}

type intentRequest struct {
	Addresses []string `json:"addresses"`
}

func (s *Server) setIntent(w http.ResponseWriter, r *http.Request, _ store.APIKey, tx store.Tx) {
	var req intentRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if req.Addresses == nil {
		req.Addresses = []string{}
	}
	tx, err := s.store.SetTxIntent(tx.ID, req.Addresses)
	if s.txError(w, err) {
		return
	}
	writeJSON(w, http.StatusOK, tx)
}

func (s *Server) commitTx(w http.ResponseWriter, r *http.Request, key store.APIKey, tx store.Tx) {
	tx, err := s.store.CommitTx(tx.ID, key.ID)
	if s.txError(w, err) {
		return
	}
	s.log.Info("transaction committed", "state", tx.State.String(), "tx", tx.ID, "revision", tx.Revision, "changes", len(tx.Changes))
	writeJSON(w, http.StatusOK, tx)
}

func (s *Server) abortTx(w http.ResponseWriter, r *http.Request, key store.APIKey, tx store.Tx) {
	tx, err := s.store.AbortTx(tx.ID, key.ID)
	if s.txError(w, err) {
		return
	}
	writeJSON(w, http.StatusOK, tx)
}

func (s *Server) getTxState(w http.ResponseWriter, r *http.Request, _ store.APIKey, tx store.Tx) {
	data, err := s.store.ReadTxState(tx.ID)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "the transaction has no state")
		return
	}
	if err != nil {
		s.internalError(w, "reading transaction state", err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(data)
}

type conflictResponse struct {
	Error     string           `json:"error"`
	Conflicts []store.Conflict `json:"conflicts"`
}

// txError writes the response for a transaction error and reports
// whether there was one.
func (s *Server) txError(w http.ResponseWriter, err error) bool {
	var ce *store.ConflictError
	var le *store.LockedError
	switch {
	case err == nil:
		return false
	case errors.As(err, &ce):
		c := ce.Conflicts
		if c == nil {
			c = []store.Conflict{}
		}
		writeJSON(w, http.StatusConflict, conflictResponse{Error: ce.Error(), Conflicts: c})
	case errors.As(err, &le):
		writeJSON(w, http.StatusLocked, map[string]any{"error": le.Error(), "lock": le.Lock})
	case errors.Is(err, store.ErrTxNotOpen):
		writeError(w, http.StatusConflict, err.Error())
	default:
		s.internalError(w, "transaction", err)
	}
	return true
}

// handleTxBackend serves HTTP backend requests made on behalf of a
// transaction: reads return the transaction's state, writes go to the
// transaction, and locking is a no-op because the transaction is checked
// for conflicts when it commits.
func (s *Server) handleTxBackend(w http.ResponseWriter, r *http.Request, ref store.StateRef, lock bool, txID string) {
	tx, err := s.store.GetTx(txID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && tx.State != ref) {
		writeError(w, http.StatusNotFound, "no such transaction for this state")
		return
	}
	if err != nil {
		s.internalError(w, "reading transaction", err)
		return
	}
	if lock {
		switch r.Method {
		case "LOCK", "UNLOCK", http.MethodPost, http.MethodPut, http.MethodDelete:
			w.WriteHeader(http.StatusOK)
		default:
			writeError(w, http.StatusNotFound, "state is not locked")
		}
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		data, err := s.store.ReadTxState(txID)
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "no such state")
			return
		}
		if err != nil {
			s.internalError(w, "reading transaction state", err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(data)
		}
	case http.MethodPost, http.MethodPut:
		data, ok := s.readStateBody(w, r)
		if !ok {
			return
		}
		if s.txError(w, s.store.WriteTxState(txID, data)) {
			return
		}
		w.WriteHeader(http.StatusOK)
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed in a transaction")
	}
}

// Search.

func (s *Server) query(w http.ResponseWriter, r *http.Request, key store.APIKey) (search.Query, bool) {
	v := r.URL.Query()
	q := search.Query{
		Tenant: key.Tenant, State: v.Get("state"), Workspace: v.Get("workspace"),
		Type: v.Get("type"), Module: v.Get("module"), Provider: v.Get("provider"),
		Address: v.Get("address"), Sensitive: v.Get("show_sensitive") == "true",
	}
	if t := v.Get("tenant"); t != "" {
		if !key.CanAccess(t) {
			writeError(w, http.StatusForbidden, fmt.Sprintf("this API key cannot access tenant %q", t))
			return q, false
		}
		q.Tenant = t
	}
	f, err := search.Compile(v.Get("where"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return q, false
	}
	q.Filter = f
	return q, true
}

func (s *Server) listResources(w http.ResponseWriter, r *http.Request, key store.APIKey) {
	q, ok := s.query(w, r, key)
	if !ok {
		return
	}
	p, err := readPage(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	items, err := s.index.Resources(q)
	if err != nil {
		s.internalError(w, "searching", err)
		return
	}
	writePage(w, p, items)
}

func (s *Server) summarize(w http.ResponseWriter, r *http.Request, key store.APIKey) {
	q, ok := s.query(w, r, key)
	if !ok {
		return
	}
	by := r.URL.Query().Get("by")
	if by == "" {
		by = "type"
	}
	rows, err := s.index.Summary(q, by)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"by": by, "items": rows})
}

func (s *Server) listAudit(w http.ResponseWriter, r *http.Request, _ store.APIKey) {
	limit := 100
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 10000 {
			writeError(w, http.StatusBadRequest, "limit must be between 1 and 10000")
			return
		}
		limit = n
	}
	evs, err := s.store.ListAudit(limit)
	if err != nil {
		s.internalError(w, "listing audit log", err)
		return
	}
	if evs == nil {
		evs = []store.AuditEvent{}
	}
	sort.SliceStable(evs, func(i, j int) bool { return evs[i].Time.After(evs[j].Time) })
	writeJSON(w, http.StatusOK, map[string]any{"items": evs})
}
