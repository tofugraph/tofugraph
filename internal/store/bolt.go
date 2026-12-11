package store

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"

	"github.com/tofugraph/tofugraph/internal/tfstate"
)

// schemaVersion is the layout version of the bbolt file.
const schemaVersion = 1

var (
	bucketMeta      = []byte("meta")      // "schema" -> version
	bucketStates    = []byte("states")    // stateKey -> StateMeta
	bucketRevisions = []byte("revisions") // stateKey \0 rev -> sealed state JSON
	bucketRevMeta   = []byte("revmeta")   // stateKey \0 rev -> Revision
	bucketInstances = []byte("instances") // stateKey \0 instance key -> sealed Instance
	bucketOutputs   = []byte("outputs")   // stateKey \0 name -> sealed Output
	bucketEdges     = []byte("edges")     // stateKey \0 from \0 to -> ""
	bucketRevEdges  = []byte("revedges")  // stateKey \0 to \0 from -> ""
	bucketTxs       = []byte("txs")       // stateKey \0 tx id -> Tx
	bucketTxIndex   = []byte("txindex")   // tx id -> stateKey
	bucketTxState   = []byte("txstate")   // tx id -> sealed state written by an open transaction
	bucketLocks     = []byte("locks")     // stateKey -> Lock
	bucketKeys      = []byte("apikeys")   // sha256(secret) hex -> APIKey
	bucketAudit     = []byte("audit")     // unix nanos + random -> AuditEvent

	allBuckets = [][]byte{
		bucketMeta, bucketStates, bucketRevisions, bucketRevMeta, bucketInstances,
		bucketOutputs, bucketEdges, bucketRevEdges, bucketTxs, bucketTxIndex, bucketTxState, bucketLocks,
		bucketKeys, bucketAudit,
	}
)

// Options configure a bbolt store.
type Options struct {
	// EncryptionKey, if set, must be 32 bytes. Revisions, instances and
	// outputs are then encrypted with AES-256-GCM.
	EncryptionKey []byte
	// Timeout is how long Open waits for another process to release the
	// database file. Defaults to one second.
	Timeout time.Duration
	// Now returns the current time; used by tests.
	Now func() time.Time
}

// Bolt is a Store kept in a single bbolt file.
type Bolt struct {
	db   *bolt.DB
	seal *sealer
	now  func() time.Time
}

var _ Store = (*Bolt)(nil)

// Open opens or creates the bbolt store at path.
func Open(path string, opts Options) (*Bolt, error) {
	s, err := newSealer(opts.EncryptionKey)
	if err != nil {
		return nil, err
	}
	timeout := opts.Timeout
	if timeout == 0 {
		timeout = time.Second
	}
	db, err := bolt.Open(path, 0o600, &bolt.Options{Timeout: timeout})
	if err != nil {
		if errors.Is(err, bolt.ErrTimeout) {
			return nil, fmt.Errorf("open %s: the database is in use by another process", path)
		}
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	now := opts.Now
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	b := &Bolt{db: db, seal: s, now: now}
	if err := b.init(); err != nil {
		db.Close()
		return nil, err
	}
	return b, nil
}

func (b *Bolt) init() error {
	return b.db.Update(func(tx *bolt.Tx) error {
		for _, name := range allBuckets {
			if _, err := tx.CreateBucketIfNotExists(name); err != nil {
				return err
			}
		}
		meta := tx.Bucket(bucketMeta)
		v := meta.Get([]byte("schema"))
		if v == nil {
			return meta.Put([]byte("schema"), []byte(fmt.Sprint(schemaVersion)))
		}
		if string(v) != fmt.Sprint(schemaVersion) {
			return fmt.Errorf("database schema version %s is not supported by this build (want %d)", v, schemaVersion)
		}
		return nil
	})
}

// Close closes the database file.
func (b *Bolt) Close() error { return b.db.Close() }

// Keys.

func stateKey(ref StateRef) []byte { return []byte(ref.String()) }

func subKey(ref StateRef, parts ...string) []byte {
	k := stateKey(ref)
	for _, p := range parts {
		k = append(k, 0)
		k = append(k, p...)
	}
	return k
}

func revKey(ref StateRef, n uint64) []byte {
	k := append(stateKey(ref), 0)
	return binary.BigEndian.AppendUint64(k, n)
}

// prefix returns the key prefix shared by every sub-key of ref.
func prefix(ref StateRef) []byte { return append(stateKey(ref), 0) }

func forEachPrefix(bk *bolt.Bucket, p []byte, fn func(k, v []byte) error) error {
	c := bk.Cursor()
	for k, v := c.Seek(p); k != nil && bytes.HasPrefix(k, p); k, v = c.Next() {
		if err := fn(k, v); err != nil {
			return err
		}
	}
	return nil
}

func deletePrefix(bk *bolt.Bucket, p []byte) error {
	c := bk.Cursor()
	for k, _ := c.Seek(p); k != nil && bytes.HasPrefix(k, p); k, _ = c.Seek(p) {
		if err := c.Delete(); err != nil {
			return err
		}
	}
	return nil
}

func putJSON(bk *bolt.Bucket, k []byte, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return bk.Put(k, b)
}

func (b *Bolt) putSealed(bk *bolt.Bucket, k []byte, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	sealed, err := b.seal.seal(raw, false)
	if err != nil {
		return err
	}
	return bk.Put(k, sealed)
}

func (b *Bolt) getSealed(raw []byte, v any) error {
	plain, err := b.seal.open(raw)
	if err != nil {
		return err
	}
	return json.Unmarshal(plain, v)
}

// States.

func getMeta(tx *bolt.Tx, ref StateRef) (StateMeta, bool, error) {
	v := tx.Bucket(bucketStates).Get(stateKey(ref))
	if v == nil {
		return StateMeta{}, false, nil
	}
	var m StateMeta
	if err := json.Unmarshal(v, &m); err != nil {
		return StateMeta{}, false, err
	}
	return m, true, nil
}

// GetState implements Store.
func (b *Bolt) GetState(ref StateRef) (StateMeta, error) {
	var m StateMeta
	err := b.db.View(func(tx *bolt.Tx) error {
		var ok bool
		var err error
		m, ok, err = getMeta(tx, ref)
		if err != nil {
			return err
		}
		if !ok || m.Deleted {
			return ErrNotFound
		}
		return nil
	})
	return m, err
}

// ListStates implements Store.
func (b *Bolt) ListStates(tenant string) ([]StateMeta, error) {
	var out []StateMeta
	err := b.db.View(func(tx *bolt.Tx) error {
		var p []byte
		if tenant != AllTenants {
			p = []byte(tenant + "/")
		}
		return forEachPrefix(tx.Bucket(bucketStates), p, func(_, v []byte) error {
			var m StateMeta
			if err := json.Unmarshal(v, &m); err != nil {
				return err
			}
			if !m.Deleted {
				out = append(out, m)
			}
			return nil
		})
	})
	return out, err
}

// ReadRevision implements Store.
func (b *Bolt) ReadRevision(ref StateRef, n uint64) ([]byte, error) {
	var data []byte
	err := b.db.View(func(tx *bolt.Tx) error {
		if n == 0 {
			m, ok, err := getMeta(tx, ref)
			if err != nil {
				return err
			}
			if !ok || m.Deleted {
				return ErrNotFound
			}
			n = m.Revision
		}
		v := tx.Bucket(bucketRevisions).Get(revKey(ref, n))
		if v == nil {
			return ErrNotFound
		}
		var err error
		data, err = b.seal.open(v)
		return err
	})
	return data, err
}

// ListRevisions implements Store.
func (b *Bolt) ListRevisions(ref StateRef) ([]Revision, error) {
	var out []Revision
	err := b.db.View(func(tx *bolt.Tx) error {
		return forEachPrefix(tx.Bucket(bucketRevMeta), prefix(ref), func(_, v []byte) error {
			var r Revision
			if err := json.Unmarshal(v, &r); err != nil {
				return err
			}
			out = append(out, r)
			return nil
		})
	})
	return out, err
}

func checkLock(tx *bolt.Tx, ref StateRef, lockID string) error {
	v := tx.Bucket(bucketLocks).Get(stateKey(ref))
	if v == nil {
		return nil
	}
	var l Lock
	if err := json.Unmarshal(v, &l); err != nil {
		return err
	}
	if l.ID != lockID {
		return &LockedError{Lock: l}
	}
	return nil
}

// headState decodes the head revision of a state, or returns nil if the
// state has no live head.
func (b *Bolt) headState(tx *bolt.Tx, ref StateRef, m StateMeta, exists bool) (*tfstate.State, error) {
	if !exists || m.Deleted || m.Revision == 0 {
		return nil, nil
	}
	v := tx.Bucket(bucketRevisions).Get(revKey(ref, m.Revision))
	if v == nil {
		return nil, fmt.Errorf("state %s: head revision %d is missing", ref, m.Revision)
	}
	data, err := b.seal.open(v)
	if err != nil {
		return nil, err
	}
	return tfstate.Parse(data)
}

// Commit implements Store.
func (b *Bolt) Commit(ref StateRef, data []byte, opts CommitOptions) (Tx, error) {
	if err := ref.Validate(); err != nil {
		return Tx{}, err
	}
	next, err := tfstate.Parse(data)
	if err != nil {
		return Tx{}, err
	}
	kind := opts.Kind
	if kind == "" {
		kind = TxKindHTTP
	}
	var result Tx
	err = b.db.Update(func(tx *bolt.Tx) error {
		if err := checkLock(tx, ref, opts.LockID); err != nil {
			return err
		}
		meta, exists, err := getMeta(tx, ref)
		if err != nil {
			return err
		}
		prev, err := b.headState(tx, ref, meta, exists)
		if err != nil {
			return err
		}
		now := b.now()
		rec := Tx{ID: newID(now), State: ref, Kind: kind, Actor: opts.Actor, CreatedAt: now}
		if prev != nil {
			rec.BaseRevision = meta.Revision
		}
		result, err = b.writeRevision(tx, ref, meta, exists, prev, next, data, rec)
		return err
	})
	return result, err
}

// writeRevision stores data (already decoded as next) as the new head of
// ref, updates the graph and the state record, and saves rec as a
// committed transaction.
func (b *Bolt) writeRevision(tx *bolt.Tx, ref StateRef, meta StateMeta, exists bool, prev, next *tfstate.State, data []byte, rec Tx) (Tx, error) {
	now := b.now()
	changes := tfstate.Diff(prev, next)
	if changes == nil {
		changes = []tfstate.Change{}
	}

	// Revision numbers keep increasing across deletes, because a deleted
	// state keeps its head revision number.
	var lastRev uint64
	if exists {
		lastRev = meta.Revision
	}
	rev := lastRev + 1
	sealed, err := b.seal.seal(data, true)
	if err != nil {
		return Tx{}, err
	}
	if err := tx.Bucket(bucketRevisions).Put(revKey(ref, rev), sealed); err != nil {
		return Tx{}, err
	}
	sum := sha256.Sum256(data)
	if err := putJSON(tx.Bucket(bucketRevMeta), revKey(ref, rev), Revision{
		Number: rev, Serial: next.Serial, Lineage: next.Lineage, Size: len(data),
		SHA256: hex.EncodeToString(sum[:]), TxID: rec.ID, Actor: rec.Actor, CreatedAt: now,
	}); err != nil {
		return Tx{}, err
	}

	// Graph: instances (incremental), outputs and edges (rebuilt).
	if err := b.writeGraph(tx, ref, prev, next, changes); err != nil {
		return Tx{}, err
	}

	created := now
	if exists {
		created = meta.CreatedAt
	}
	instances := 0
	for _, r := range next.Resources {
		instances += len(r.Instances)
	}
	meta = StateMeta{
		StateRef: ref, Revision: rev, Serial: next.Serial, Lineage: next.Lineage,
		TerraformVersion: next.TerraformVersion, Resources: len(next.Resources), Instances: instances,
		CreatedAt: created, UpdatedAt: now,
	}
	if err := putJSON(tx.Bucket(bucketStates), stateKey(ref), meta); err != nil {
		return Tx{}, err
	}

	rec.Status = TxCommitted
	rec.Revision = rev
	rec.Changes = changes
	rec.CommittedAt = &now
	if err := putTx(tx, rec); err != nil {
		return Tx{}, err
	}
	return rec, b.audit(tx, AuditEvent{
		Time: now, Actor: rec.Actor, Action: "state.write", State: ref.String(),
		Detail: fmt.Sprintf("revision %d, serial %d, %d changes, transaction %s (%s)", rev, next.Serial, len(changes), rec.ID, rec.Kind),
	})
}

func putTx(tx *bolt.Tx, rec Tx) error {
	if rec.Changes == nil {
		rec.Changes = []tfstate.Change{}
	}
	if err := putJSON(tx.Bucket(bucketTxs), subKey(rec.State, rec.ID), rec); err != nil {
		return err
	}
	return tx.Bucket(bucketTxIndex).Put([]byte(rec.ID), stateKey(rec.State))
}

func (b *Bolt) writeGraph(tx *bolt.Tx, ref StateRef, prev, next *tfstate.State, changes []tfstate.Change) error {
	ib := tx.Bucket(bucketInstances)
	if prev == nil {
		// Start clean in case a deleted head left anything behind.
		if err := deletePrefix(ib, prefix(ref)); err != nil {
			return err
		}
	}
	entries := next.Instances()
	for _, c := range changes {
		k := subKey(ref, c.Key)
		if c.Action == tfstate.Delete {
			if err := ib.Delete(k); err != nil {
				return err
			}
			continue
		}
		e := entries[c.Key]
		if err := b.putSealed(ib, k, instanceRecord(c.Key, e)); err != nil {
			return err
		}
	}

	ob := tx.Bucket(bucketOutputs)
	if err := deletePrefix(ob, prefix(ref)); err != nil {
		return err
	}
	for name, o := range next.Outputs {
		rec := Output{Name: name, Value: o.Value(), Type: o.Raw["type"], Sensitive: o.Sensitive()}
		if err := b.putSealed(ob, subKey(ref, name), rec); err != nil {
			return err
		}
	}

	eb, rb := tx.Bucket(bucketEdges), tx.Bucket(bucketRevEdges)
	if err := deletePrefix(eb, prefix(ref)); err != nil {
		return err
	}
	if err := deletePrefix(rb, prefix(ref)); err != nil {
		return err
	}
	for _, e := range next.Edges() {
		if err := eb.Put(subKey(ref, e.From, e.To), nil); err != nil {
			return err
		}
		if err := rb.Put(subKey(ref, e.To, e.From), nil); err != nil {
			return err
		}
	}
	return nil
}

func instanceRecord(key string, e tfstate.Entry) Instance {
	r, inst := e.Resource, e.Instance
	return Instance{
		Key:           key,
		Address:       tfstate.InstanceAddress(r, inst),
		Resource:      r.Address(),
		Module:        r.Module,
		Mode:          r.Mode,
		Type:          r.Type,
		Name:          r.Name,
		Provider:      r.Provider,
		Index:         inst.IndexKey(),
		Deposed:       inst.Deposed(),
		Status:        inst.Status(),
		SchemaVersion: inst.SchemaVersion(),
		Attributes:    inst.Attributes(),
		Sensitive:     inst.SensitiveAttributes(),
		Dependencies:  inst.Dependencies(),
	}
}

// DeleteState implements Store.
func (b *Bolt) DeleteState(ref StateRef, opts CommitOptions) error {
	return b.db.Update(func(tx *bolt.Tx) error {
		if err := checkLock(tx, ref, opts.LockID); err != nil {
			return err
		}
		meta, ok, err := getMeta(tx, ref)
		if err != nil {
			return err
		}
		if !ok || meta.Deleted {
			return ErrNotFound
		}
		for _, bk := range [][]byte{bucketInstances, bucketOutputs, bucketEdges, bucketRevEdges} {
			if err := deletePrefix(tx.Bucket(bk), prefix(ref)); err != nil {
				return err
			}
		}
		now := b.now()
		meta.Deleted = true
		meta.Resources, meta.Instances = 0, 0
		meta.UpdatedAt = now
		if err := putJSON(tx.Bucket(bucketStates), stateKey(ref), meta); err != nil {
			return err
		}
		if err := putTx(tx, Tx{
			ID: newID(now), State: ref, Kind: TxKindDelete, Status: TxCommitted, BaseRevision: meta.Revision,
			Actor: opts.Actor, CreatedAt: now, CommittedAt: &now,
		}); err != nil {
			return err
		}
		return b.audit(tx, AuditEvent{Time: now, Actor: opts.Actor, Action: "state.delete", State: ref.String()})
	})
}

// ListInstances implements Store.
func (b *Bolt) ListInstances(ref StateRef) ([]Instance, error) {
	var out []Instance
	err := b.db.View(func(tx *bolt.Tx) error {
		return forEachPrefix(tx.Bucket(bucketInstances), prefix(ref), func(_, v []byte) error {
			var in Instance
			if err := b.getSealed(v, &in); err != nil {
				return err
			}
			out = append(out, in)
			return nil
		})
	})
	return out, err
}

// ListOutputs implements Store.
func (b *Bolt) ListOutputs(ref StateRef) ([]Output, error) {
	var out []Output
	err := b.db.View(func(tx *bolt.Tx) error {
		return forEachPrefix(tx.Bucket(bucketOutputs), prefix(ref), func(_, v []byte) error {
			var o Output
			if err := b.getSealed(v, &o); err != nil {
				return err
			}
			out = append(out, o)
			return nil
		})
	})
	return out, err
}

// ListEdges implements Store.
func (b *Bolt) ListEdges(ref StateRef) ([]tfstate.Edge, error) {
	var out []tfstate.Edge
	p := prefix(ref)
	err := b.db.View(func(tx *bolt.Tx) error {
		return forEachPrefix(tx.Bucket(bucketEdges), p, func(k, _ []byte) error {
			from, to, ok := strings.Cut(string(k[len(p):]), "\x00")
			if !ok {
				return fmt.Errorf("malformed edge key %q", k)
			}
			out = append(out, tfstate.Edge{From: from, To: to})
			return nil
		})
	})
	return out, err
}

// ListTransactions implements Store.
func (b *Bolt) ListTransactions(ref StateRef) ([]Tx, error) {
	var out []Tx
	err := b.db.View(func(tx *bolt.Tx) error {
		return forEachPrefix(tx.Bucket(bucketTxs), prefix(ref), func(_, v []byte) error {
			var t Tx
			if err := json.Unmarshal(v, &t); err != nil {
				return err
			}
			out = append(out, t)
			return nil
		})
	})
	return out, err
}

// Locks.

// Lock implements Store.
func (b *Bolt) Lock(ref StateRef, id string, info json.RawMessage, actor string) (Lock, error) {
	if err := ref.Validate(); err != nil {
		return Lock{}, err
	}
	if id == "" {
		return Lock{}, errors.New("lock ID is required")
	}
	var l Lock
	err := b.db.Update(func(tx *bolt.Tx) error {
		bk := tx.Bucket(bucketLocks)
		if v := bk.Get(stateKey(ref)); v != nil {
			if err := json.Unmarshal(v, &l); err != nil {
				return err
			}
			if l.ID == id {
				return nil
			}
			return &LockedError{Lock: l}
		}
		now := b.now()
		l = Lock{ID: id, Info: info, Actor: actor, CreatedAt: now}
		if err := putJSON(bk, stateKey(ref), l); err != nil {
			return err
		}
		return b.audit(tx, AuditEvent{Time: now, Actor: actor, Action: "state.lock", State: ref.String(), Detail: id})
	})
	return l, err
}

// Unlock implements Store.
func (b *Bolt) Unlock(ref StateRef, id string, actor string) error {
	return b.db.Update(func(tx *bolt.Tx) error {
		bk := tx.Bucket(bucketLocks)
		v := bk.Get(stateKey(ref))
		if v == nil {
			return nil
		}
		var l Lock
		if err := json.Unmarshal(v, &l); err != nil {
			return err
		}
		action := "state.unlock"
		if id == "" {
			action = "state.force-unlock"
		} else if l.ID != id {
			return &LockedError{Lock: l}
		}
		if err := bk.Delete(stateKey(ref)); err != nil {
			return err
		}
		return b.audit(tx, AuditEvent{Time: b.now(), Actor: actor, Action: action, State: ref.String(), Detail: l.ID})
	})
}

// GetLock implements Store.
func (b *Bolt) GetLock(ref StateRef) (*Lock, error) {
	var l *Lock
	err := b.db.View(func(tx *bolt.Tx) error {
		v := tx.Bucket(bucketLocks).Get(stateKey(ref))
		if v == nil {
			return nil
		}
		l = new(Lock)
		return json.Unmarshal(v, l)
	})
	return l, err
}

// API keys.

// keyPrefix starts every API key secret, so that leaked keys are easy to
// find with secret scanners.
const keyPrefix = "tfg_"

func hashSecret(secret string) []byte {
	sum := sha256.Sum256([]byte(secret))
	return []byte(hex.EncodeToString(sum[:]))
}

// CreateAPIKey implements Store.
func (b *Bolt) CreateAPIKey(tenant, name string) (string, APIKey, error) {
	if tenant != AllTenants && !ValidTenant(tenant) {
		return "", APIKey{}, fmt.Errorf("%w: %q", ErrInvalidName, tenant)
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", APIKey{}, err
	}
	secret := keyPrefix + base64.RawURLEncoding.EncodeToString(raw[:])
	now := b.now()
	key := APIKey{ID: "key_" + newID(now), Name: name, Tenant: tenant, CreatedAt: now}
	err := b.db.Update(func(tx *bolt.Tx) error {
		if err := putJSON(tx.Bucket(bucketKeys), hashSecret(secret), key); err != nil {
			return err
		}
		return b.audit(tx, AuditEvent{Time: now, Action: "key.create", Detail: fmt.Sprintf("%s tenant=%s name=%q", key.ID, tenant, name)})
	})
	if err != nil {
		return "", APIKey{}, err
	}
	return secret, key, nil
}

// LookupAPIKey implements Store.
func (b *Bolt) LookupAPIKey(secret string) (APIKey, error) {
	var key APIKey
	if !strings.HasPrefix(secret, keyPrefix) {
		return key, ErrNotFound
	}
	err := b.db.View(func(tx *bolt.Tx) error {
		v := tx.Bucket(bucketKeys).Get(hashSecret(secret))
		if v == nil {
			return ErrNotFound
		}
		return json.Unmarshal(v, &key)
	})
	return key, err
}

// ListAPIKeys implements Store.
func (b *Bolt) ListAPIKeys() ([]APIKey, error) {
	var out []APIKey
	err := b.db.View(func(tx *bolt.Tx) error {
		return tx.Bucket(bucketKeys).ForEach(func(_, v []byte) error {
			var k APIKey
			if err := json.Unmarshal(v, &k); err != nil {
				return err
			}
			out = append(out, k)
			return nil
		})
	})
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, err
}

// DeleteAPIKey implements Store.
func (b *Bolt) DeleteAPIKey(id string) error {
	return b.db.Update(func(tx *bolt.Tx) error {
		bk := tx.Bucket(bucketKeys)
		c := bk.Cursor()
		for k, v := c.First(); k != nil; k, v = c.Next() {
			var key APIKey
			if err := json.Unmarshal(v, &key); err != nil {
				return err
			}
			if key.ID == id {
				if err := c.Delete(); err != nil {
					return err
				}
				return b.audit(tx, AuditEvent{Time: b.now(), Action: "key.delete", Detail: id})
			}
		}
		return ErrNotFound
	})
}

// Audit log.

func (b *Bolt) audit(tx *bolt.Tx, ev AuditEvent) error {
	k := binary.BigEndian.AppendUint64(nil, uint64(ev.Time.UnixNano()))
	var r [4]byte
	_, _ = rand.Read(r[:])
	k = append(k, r[:]...)
	return putJSON(tx.Bucket(bucketAudit), k, ev)
}

// ListAudit implements Store.
func (b *Bolt) ListAudit(limit int) ([]AuditEvent, error) {
	var out []AuditEvent
	err := b.db.View(func(tx *bolt.Tx) error {
		c := tx.Bucket(bucketAudit).Cursor()
		for k, v := c.Last(); k != nil && (limit <= 0 || len(out) < limit); k, v = c.Prev() {
			var ev AuditEvent
			if err := json.Unmarshal(v, &ev); err != nil {
				return err
			}
			out = append(out, ev)
		}
		return nil
	})
	return out, err
}
