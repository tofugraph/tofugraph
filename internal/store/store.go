// Package store keeps Tofugraph's data: state revisions, the instances,
// outputs and dependency edges decoded from them, transactions, locks,
// API keys and the audit log.
package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/tofugraph/tofugraph/internal/tfstate"
)

// DefaultWorkspace is the workspace used when none is given.
const DefaultWorkspace = "default"

// AllTenants is the tenant value of an admin API key: it can reach every
// tenant and manage API keys.
const AllTenants = "*"

var (
	// ErrNotFound is returned when a state, revision or key does not exist.
	ErrNotFound = errors.New("not found")
	// ErrInvalidName is returned for tenant, state or workspace names that
	// are not allowed.
	ErrInvalidName = errors.New("invalid name")
)

// LockedError is returned when a state is locked by someone else. Lock is
// the lock currently held.
type LockedError struct {
	Lock Lock
}

func (e *LockedError) Error() string {
	return fmt.Sprintf("state is locked (lock ID %s)", e.Lock.ID)
}

var namePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// reservedNames cannot be used as state or workspace names because they
// have a meaning in HTTP backend URLs.
var reservedNames = map[string]bool{"lock": true}

// reservedTenants cannot be used as tenant names because they are the
// first path segment of other server endpoints.
var reservedTenants = map[string]bool{"api": true, "healthz": true}

// ValidTenant reports whether s can be used as a tenant name: a valid
// name that is not reserved for other server endpoints.
func ValidTenant(s string) bool {
	return ValidName(s) && !reservedTenants[s]
}

// ValidName reports whether s can be used as a tenant, state or workspace
// name: 1 to 128 letters, digits, dots, dashes and underscores, starting
// with a letter or digit, and not a reserved word.
func ValidName(s string) bool {
	return namePattern.MatchString(s) && !reservedNames[s]
}

// StateRef names one workspace of one state of one tenant.
type StateRef struct {
	Tenant    string `json:"tenant"`
	State     string `json:"state"`
	Workspace string `json:"workspace"`
}

// Validate checks every part of the reference.
func (r StateRef) Validate() error {
	if !ValidTenant(r.Tenant) {
		return fmt.Errorf("%w: tenant %q", ErrInvalidName, r.Tenant)
	}
	for _, n := range []string{r.State, r.Workspace} {
		if !ValidName(n) {
			return fmt.Errorf("%w: %q", ErrInvalidName, n)
		}
	}
	return nil
}

func (r StateRef) String() string { return r.Tenant + "/" + r.State + "/" + r.Workspace }

// StateMeta describes the current head of a state.
type StateMeta struct {
	StateRef
	Revision         uint64    `json:"revision"` // head revision number, starting at 1
	Serial           uint64    `json:"serial"`
	Lineage          string    `json:"lineage"`
	TerraformVersion string    `json:"terraform_version"`
	Resources        int       `json:"resources"`
	Instances        int       `json:"instances"`
	Deleted          bool      `json:"deleted,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
	UpdatedAt        time.Time `json:"updated_at"`
}

// Revision describes one stored version of a state. The state itself is
// read with Store.ReadRevision.
type Revision struct {
	Number    uint64    `json:"number"`
	Serial    uint64    `json:"serial"`
	Lineage   string    `json:"lineage"`
	Size      int       `json:"size"`   // uncompressed size in bytes
	SHA256    string    `json:"sha256"` // of the uncompressed state
	TxID      string    `json:"tx_id"`
	Actor     string    `json:"actor"`
	CreatedAt time.Time `json:"created_at"`
}

// Instance is one resource instance object, as kept in the graph.
type Instance struct {
	Key           string          `json:"key"`
	Address       string          `json:"address"`
	Resource      string          `json:"resource"`
	Module        string          `json:"module"`
	Mode          string          `json:"mode"`
	Type          string          `json:"type"`
	Name          string          `json:"name"`
	Provider      string          `json:"provider"`
	Index         json.RawMessage `json:"index,omitempty"`
	Deposed       string          `json:"deposed,omitempty"`
	Status        string          `json:"status,omitempty"`
	SchemaVersion uint64          `json:"schema_version"`
	Attributes    json.RawMessage `json:"attributes,omitempty"`
	Sensitive     json.RawMessage `json:"sensitive_attributes,omitempty"`
	Dependencies  []string        `json:"dependencies,omitempty"`
}

// Output is a root module output, as kept in the graph.
type Output struct {
	Name      string          `json:"name"`
	Value     json.RawMessage `json:"value"`
	Type      json.RawMessage `json:"type,omitempty"`
	Sensitive bool            `json:"sensitive,omitempty"`
}

// Transaction kinds.
const (
	TxKindHTTP   = "http"   // a write through the HTTP backend
	TxKindNative = "native" // a transaction run by the tofugraph CLI
	TxKindDelete = "delete" // a state deletion
)

// Transaction statuses.
const (
	TxOpen      = "open"
	TxCommitted = "committed"
	TxAborted   = "aborted"
)

// Tx is a change to a state. HTTP backend writes are committed at once.
// Native transactions stay open while the CLI plans and applies, and are
// committed with a per-instance conflict check.
type Tx struct {
	ID           string           `json:"id"`
	State        StateRef         `json:"state"`
	Kind         string           `json:"kind"`
	Status       string           `json:"status"`
	BaseRevision uint64           `json:"base_revision"`
	Revision     uint64           `json:"revision,omitempty"` // revision written by the commit
	Changes      []tfstate.Change `json:"changes"`            // instances changed by the commit
	Intent       []string         `json:"intent,omitempty"`   // instance keys the plan will change
	HasIntent    bool             `json:"has_intent,omitempty"`
	Log          []TxLogEntry     `json:"log,omitempty"`
	Actor        string           `json:"actor"`
	CreatedAt    time.Time        `json:"created_at"`
	CommittedAt  *time.Time       `json:"committed_at,omitempty"`
	AbortedAt    *time.Time       `json:"aborted_at,omitempty"`
}

// TxLogEntry is one line of a transaction's log.
type TxLogEntry struct {
	Time    time.Time `json:"time"`
	Level   string    `json:"level"` // "info" or "warn"
	Message string    `json:"message"`
}

// Conflict is one instance that a transaction wants to change and that
// another transaction has changed or is about to change.
type Conflict struct {
	Address string `json:"address"`
	TxID    string `json:"tx_id"`
	Reason  string `json:"reason"` // "committed" or "open"
}

// ConflictError is returned when a transaction overlaps another one.
type ConflictError struct {
	Conflicts []Conflict
	Message   string
}

func (e *ConflictError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("%d conflicting instances, first %s (transaction %s, %s)",
		len(e.Conflicts), e.Conflicts[0].Address, e.Conflicts[0].TxID, e.Conflicts[0].Reason)
}

// ErrTxNotOpen is returned for changes to a transaction that is already
// committed or aborted.
var ErrTxNotOpen = errors.New("transaction is not open")

// Lock is a whole-state lock taken through the HTTP backend. Info is the
// lock information the client sent, returned unchanged to other clients.
type Lock struct {
	ID        string          `json:"id"`
	Info      json.RawMessage `json:"info"`
	Actor     string          `json:"actor"`
	CreatedAt time.Time       `json:"created_at"`
}

// APIKey is the stored record of an API key. The secret itself is never
// stored, only its SHA-256 hash.
type APIKey struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Tenant    string    `json:"tenant"` // a tenant name, or AllTenants
	CreatedAt time.Time `json:"created_at"`
}

// Admin reports whether the key can reach every tenant and manage keys.
func (k APIKey) Admin() bool { return k.Tenant == AllTenants }

// CanAccess reports whether the key can use the given tenant.
func (k APIKey) CanAccess(tenant string) bool { return k.Admin() || k.Tenant == tenant }

// AuditEvent is one entry in the audit log.
type AuditEvent struct {
	Time   time.Time `json:"time"`
	Actor  string    `json:"actor"`
	Action string    `json:"action"`
	State  string    `json:"state,omitempty"`
	Detail string    `json:"detail,omitempty"`
}

// CommitOptions are the options for Store.Commit.
type CommitOptions struct {
	// LockID must match the current lock, if the state is locked.
	LockID string
	// Actor is recorded on the transaction and the audit log.
	Actor string
	// Kind is recorded on the transaction; defaults to "http".
	Kind string
}

// Store is the interface the server uses to reach its data. All methods
// are safe for concurrent use.
type Store interface {
	// GetState returns the head of a state. Deleted states are reported
	// as ErrNotFound.
	GetState(ref StateRef) (StateMeta, error)
	// ListStates returns every live state of a tenant, or of every tenant
	// when tenant is AllTenants.
	ListStates(tenant string) ([]StateMeta, error)
	// ReadRevision returns the state JSON of revision n, or of the head
	// revision when n is 0.
	ReadRevision(ref StateRef, n uint64) ([]byte, error)
	// ListRevisions returns every revision of a state, oldest first.
	ListRevisions(ref StateRef) ([]Revision, error)
	// Commit stores data, a state file already checked by tfstate.Parse,
	// as the new head revision. It fails with *LockedError if the state is
	// locked under another lock ID.
	Commit(ref StateRef, data []byte, opts CommitOptions) (Tx, error)
	// DeleteState removes the head of a state. Its revisions are kept.
	DeleteState(ref StateRef, opts CommitOptions) error
	// ListInstances returns the instances of the head revision, sorted by key.
	ListInstances(ref StateRef) ([]Instance, error)
	// ListOutputs returns the outputs of the head revision, sorted by name.
	ListOutputs(ref StateRef) ([]Output, error)
	// ListEdges returns the dependency edges of the head revision.
	ListEdges(ref StateRef) ([]tfstate.Edge, error)
	// ListTransactions returns the transactions of a state, oldest first.
	ListTransactions(ref StateRef) ([]Tx, error)

	// BeginTx opens a native transaction on the current head of a state.
	BeginTx(ref StateRef, actor string) (Tx, error)
	// GetTx returns a transaction by ID.
	GetTx(id string) (Tx, error)
	// SetTxIntent records the instance keys the transaction's plan will
	// change. It fails with *ConflictError if any of them was changed
	// since the transaction's base revision, or is in the intent of
	// another open transaction on the same state.
	SetTxIntent(id string, keys []string) (Tx, error)
	// WriteTxState stores the state the transaction has produced so far.
	WriteTxState(id string, data []byte) error
	// ReadTxState returns the transaction's state: what it has written,
	// or else its base revision. ErrNotFound means the state is empty.
	ReadTxState(id string) ([]byte, error)
	// CommitTx merges the transaction into the head of its state. It
	// fails with *ConflictError if an instance in its intent was changed
	// since its base revision, and with *LockedError if the state is
	// locked through the HTTP backend.
	CommitTx(id string, actor string) (Tx, error)
	// AbortTx abandons an open transaction.
	AbortTx(id string, actor string) (Tx, error)

	// Lock takes the state lock. Taking a lock again with the same ID
	// succeeds. It fails with *LockedError if another lock is held.
	Lock(ref StateRef, id string, info json.RawMessage, actor string) (Lock, error)
	// Unlock releases the state lock if id matches it, or whatever lock
	// is held if id is empty. Unlocking a state that is not locked
	// succeeds. It fails with *LockedError if another lock is held.
	Unlock(ref StateRef, id string, actor string) error
	// GetLock returns the current lock, or nil.
	GetLock(ref StateRef) (*Lock, error)

	// CreateAPIKey creates a key for a tenant (or AllTenants) and returns
	// its secret, which is not stored and cannot be read again.
	CreateAPIKey(tenant, name string) (secret string, key APIKey, err error)
	// LookupAPIKey returns the key with the given secret.
	LookupAPIKey(secret string) (APIKey, error)
	// ListAPIKeys returns every key, sorted by creation time.
	ListAPIKeys() ([]APIKey, error)
	// DeleteAPIKey deletes a key by ID.
	DeleteAPIKey(id string) error

	// ListAudit returns up to limit audit events, newest first.
	ListAudit(limit int) ([]AuditEvent, error)

	// Close closes the store.
	Close() error
}
