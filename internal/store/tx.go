package store

import (
	"encoding/json"
	"fmt"
	"sort"

	bolt "go.etcd.io/bbolt"

	"github.com/tofugraph/tofugraph/internal/tfstate"
)

// headRevision returns the live head revision number, or 0 if the state
// does not exist or is deleted.
func headRevision(meta StateMeta, exists bool) uint64 {
	if !exists || meta.Deleted {
		return 0
	}
	return meta.Revision
}

func (b *Bolt) logTx(rec *Tx, level, format string, args ...any) {
	rec.Log = append(rec.Log, TxLogEntry{Time: b.now(), Level: level, Message: fmt.Sprintf(format, args...)})
}

// BeginTx implements Store.
func (b *Bolt) BeginTx(ref StateRef, actor string) (Tx, error) {
	if err := ref.Validate(); err != nil {
		return Tx{}, err
	}
	var rec Tx
	err := b.db.Update(func(tx *bolt.Tx) error {
		meta, exists, err := getMeta(tx, ref)
		if err != nil {
			return err
		}
		now := b.now()
		rec = Tx{
			ID: newID(now), State: ref, Kind: TxKindNative, Status: TxOpen,
			BaseRevision: headRevision(meta, exists), Actor: actor, CreatedAt: now,
		}
		if rec.BaseRevision == 0 {
			b.logTx(&rec, "info", "opened on an empty state")
		} else {
			b.logTx(&rec, "info", "opened on revision %d", rec.BaseRevision)
		}
		if err := putTx(tx, rec); err != nil {
			return err
		}
		return b.audit(tx, AuditEvent{Time: now, Actor: actor, Action: "tx.begin", State: ref.String(), Detail: rec.ID})
	})
	return rec, err
}

func loadTx(tx *bolt.Tx, id string) (Tx, error) {
	sk := tx.Bucket(bucketTxIndex).Get([]byte(id))
	if sk == nil {
		return Tx{}, ErrNotFound
	}
	k := append(append(append([]byte(nil), sk...), 0), id...)
	v := tx.Bucket(bucketTxs).Get(k)
	if v == nil {
		return Tx{}, ErrNotFound
	}
	var rec Tx
	return rec, json.Unmarshal(v, &rec)
}

// GetTx implements Store.
func (b *Bolt) GetTx(id string) (Tx, error) {
	var rec Tx
	err := b.db.View(func(tx *bolt.Tx) error {
		var err error
		rec, err = loadTx(tx, id)
		return err
	})
	return rec, err
}

// committedSince maps the address of every instance changed by a
// transaction committed after revision base to that transaction's ID.
func committedSince(tx *bolt.Tx, ref StateRef, base uint64) (map[string]string, error) {
	out := make(map[string]string)
	err := forEachPrefix(tx.Bucket(bucketTxs), prefix(ref), func(_, v []byte) error {
		var t Tx
		if err := json.Unmarshal(v, &t); err != nil {
			return err
		}
		if t.Status != TxCommitted || t.Revision <= base {
			return nil
		}
		for _, c := range t.Changes {
			out[tfstate.KeyAddress(c.Key)] = t.ID
		}
		return nil
	})
	return out, err
}

// openIntents maps the address of every instance in the intent of an open
// transaction on ref, other than except, to that transaction's ID.
func openIntents(tx *bolt.Tx, ref StateRef, except string) (map[string]string, error) {
	out := make(map[string]string)
	err := forEachPrefix(tx.Bucket(bucketTxs), prefix(ref), func(_, v []byte) error {
		var t Tx
		if err := json.Unmarshal(v, &t); err != nil {
			return err
		}
		if t.Status != TxOpen || t.ID == except {
			return nil
		}
		for _, k := range t.Intent {
			out[tfstate.KeyAddress(k)] = t.ID
		}
		return nil
	})
	return out, err
}

// SetTxIntent implements Store.
func (b *Bolt) SetTxIntent(id string, keys []string) (Tx, error) {
	var rec Tx
	err := b.db.Update(func(tx *bolt.Tx) error {
		var err error
		rec, err = loadTx(tx, id)
		if err != nil {
			return err
		}
		if rec.Status != TxOpen {
			return ErrTxNotOpen
		}
		committed, err := committedSince(tx, rec.State, rec.BaseRevision)
		if err != nil {
			return err
		}
		open, err := openIntents(tx, rec.State, rec.ID)
		if err != nil {
			return err
		}
		var conflicts []Conflict
		seen := make(map[string]bool)
		for _, k := range keys {
			addr := tfstate.KeyAddress(k)
			if seen[addr] {
				continue
			}
			seen[addr] = true
			if other, ok := committed[addr]; ok {
				conflicts = append(conflicts, Conflict{Address: addr, TxID: other, Reason: "committed"})
			} else if other, ok := open[addr]; ok {
				conflicts = append(conflicts, Conflict{Address: addr, TxID: other, Reason: "open"})
			}
		}
		if len(conflicts) > 0 {
			sortConflicts(conflicts)
			return &ConflictError{Conflicts: conflicts}
		}
		rec.Intent = append([]string{}, keys...)
		sort.Strings(rec.Intent)
		rec.HasIntent = true
		b.logTx(&rec, "info", "plan will change %d instances", len(keys))
		return putTx(tx, rec)
	})
	return rec, err
}

func sortConflicts(c []Conflict) {
	sort.Slice(c, func(i, j int) bool { return c[i].Address < c[j].Address })
}

// WriteTxState implements Store.
func (b *Bolt) WriteTxState(id string, data []byte) error {
	st, err := tfstate.Parse(data)
	if err != nil {
		return err
	}
	return b.db.Update(func(tx *bolt.Tx) error {
		rec, err := loadTx(tx, id)
		if err != nil {
			return err
		}
		if rec.Status != TxOpen {
			return ErrTxNotOpen
		}
		sealed, err := b.seal.seal(data, true)
		if err != nil {
			return err
		}
		if err := tx.Bucket(bucketTxState).Put([]byte(id), sealed); err != nil {
			return err
		}
		b.logTx(&rec, "info", "state written (serial %d)", st.Serial)
		return putTx(tx, rec)
	})
}

// ReadTxState implements Store.
func (b *Bolt) ReadTxState(id string) ([]byte, error) {
	var data []byte
	err := b.db.View(func(tx *bolt.Tx) error {
		rec, err := loadTx(tx, id)
		if err != nil {
			return err
		}
		if v := tx.Bucket(bucketTxState).Get([]byte(id)); v != nil {
			data, err = b.seal.open(v)
			return err
		}
		if rec.BaseRevision == 0 {
			return ErrNotFound
		}
		v := tx.Bucket(bucketRevisions).Get(revKey(rec.State, rec.BaseRevision))
		if v == nil {
			return ErrNotFound
		}
		data, err = b.seal.open(v)
		return err
	})
	return data, err
}

func (b *Bolt) readRevisionState(tx *bolt.Tx, ref StateRef, n uint64) (*tfstate.State, error) {
	if n == 0 {
		return nil, nil
	}
	v := tx.Bucket(bucketRevisions).Get(revKey(ref, n))
	if v == nil {
		return nil, fmt.Errorf("state %s: revision %d is missing", ref, n)
	}
	data, err := b.seal.open(v)
	if err != nil {
		return nil, err
	}
	return tfstate.Parse(data)
}

// CommitTx implements Store.
//
// If nothing was committed to the state since the transaction began, the
// state the transaction wrote becomes the new head unchanged. Otherwise
// the transaction is merged into the head instance by instance:
//
//   - An instance in the transaction's intent that another transaction
//     changed since the base revision is a conflict, and nothing is
//     committed.
//   - Other instances in the intent take the transaction's version.
//   - Instances the transaction changed outside its intent (refresh
//     drift) take the transaction's version unless another transaction
//     changed them since the base revision, in which case the newer
//     committed version is kept and a warning is logged.
//   - Root outputs changed by the transaction take its version; the rest
//     keep the head's.
func (b *Bolt) CommitTx(id string, actor string) (Tx, error) {
	var rec Tx
	err := b.db.Update(func(tx *bolt.Tx) error {
		var err error
		rec, err = loadTx(tx, id)
		if err != nil {
			return err
		}
		if rec.Status != TxOpen {
			return ErrTxNotOpen
		}
		ref := rec.State
		if err := checkLock(tx, ref, ""); err != nil {
			return err
		}
		now := b.now()
		if actor == "" {
			actor = rec.Actor
		}

		pendingRaw := tx.Bucket(bucketTxState).Get([]byte(id))
		if pendingRaw == nil {
			rec.Status = TxCommitted
			rec.CommittedAt = &now
			b.logTx(&rec, "info", "committed with no state written")
			return putTx(tx, rec)
		}
		data, err := b.seal.open(pendingRaw)
		if err != nil {
			return err
		}
		pending, err := tfstate.Parse(data)
		if err != nil {
			return err
		}

		meta, exists, err := getMeta(tx, ref)
		if err != nil {
			return err
		}
		headRev := headRevision(meta, exists)
		if headRev == 0 && rec.BaseRevision != 0 {
			return &ConflictError{Message: "the state was deleted after this transaction began"}
		}
		head, err := b.headState(tx, ref, meta, exists)
		if err != nil {
			return err
		}
		if head != nil && head.Lineage != pending.Lineage {
			return &ConflictError{Message: fmt.Sprintf("lineage %s does not match the state's lineage %s", pending.Lineage, head.Lineage)}
		}

		next := pending
		if headRev != rec.BaseRevision {
			base, err := b.readRevisionState(tx, ref, rec.BaseRevision)
			if err != nil {
				return err
			}
			committed, err := committedSince(tx, ref, rec.BaseRevision)
			if err != nil {
				return err
			}
			intent := make(map[string]bool)
			for _, k := range rec.Intent {
				intent[tfstate.KeyAddress(k)] = true
			}
			var take []string
			var conflicts []Conflict
			for _, c := range tfstate.Diff(base, pending) {
				addr := tfstate.KeyAddress(c.Key)
				other, changedSince := committed[addr]
				planned := !rec.HasIntent || intent[addr]
				switch {
				case planned && changedSince:
					conflicts = append(conflicts, Conflict{Address: addr, TxID: other, Reason: "committed"})
				case planned:
					take = append(take, c.Key)
				case changedSince:
					b.logTx(&rec, "warn", "%s changed outside the plan (refresh drift) and was also changed by transaction %s; keeping the committed version", c.Key, other)
				default:
					take = append(take, c.Key)
				}
			}
			if len(conflicts) > 0 {
				sortConflicts(conflicts)
				return &ConflictError{Conflicts: conflicts}
			}
			merged := tfstate.ApplyInstances(head, pending, take)
			merged.Version = tfstate.SupportedVersion
			merged.Lineage = pending.Lineage
			merged.TerraformVersion = pending.TerraformVersion
			merged.Outputs = tfstate.MergeOutputs(base, pending, head)
			merged.Extra = pending.Extra
			merged.Serial = pending.Serial
			if head != nil && head.Serial > merged.Serial {
				merged.Serial = head.Serial
			}
			merged.Serial++
			if data, err = tfstate.Encode(merged); err != nil {
				return err
			}
			next = merged
			b.logTx(&rec, "info", "merged with %d transactions committed since revision %d", countDistinct(committed), rec.BaseRevision)
		}

		rec.Actor = actor
		b.logTx(&rec, "info", "committed as revision %d", meta.Revision+1)
		rec, err = b.writeRevision(tx, ref, meta, exists, head, next, data, rec)
		if err != nil {
			return err
		}
		return tx.Bucket(bucketTxState).Delete([]byte(id))
	})
	return rec, err
}

func countDistinct(m map[string]string) int {
	s := make(map[string]bool)
	for _, v := range m {
		s[v] = true
	}
	return len(s)
}

// AbortTx implements Store.
func (b *Bolt) AbortTx(id string, actor string) (Tx, error) {
	var rec Tx
	err := b.db.Update(func(tx *bolt.Tx) error {
		var err error
		rec, err = loadTx(tx, id)
		if err != nil {
			return err
		}
		if rec.Status != TxOpen {
			return ErrTxNotOpen
		}
		now := b.now()
		rec.Status = TxAborted
		rec.AbortedAt = &now
		b.logTx(&rec, "info", "aborted")
		if err := tx.Bucket(bucketTxState).Delete([]byte(id)); err != nil {
			return err
		}
		if err := putTx(tx, rec); err != nil {
			return err
		}
		return b.audit(tx, AuditEvent{Time: now, Actor: actor, Action: "tx.abort", State: rec.State.String(), Detail: id})
	})
	return rec, err
}
