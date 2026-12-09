package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *faultyOps) CreateSessionLedger(ctx context.Context, l store.SessionLedger) error {
	return o.write(ctx, func(s store.Ops) error { return s.CreateSessionLedger(ctx, l) })
}

func (o *faultyOps) GetSessionLedger(ctx context.Context, sessionID string, kind ...store.RepositoryKind) (v store.SessionLedger, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.GetSessionLedger(ctx, sessionID, kind...); return err })
	return v, err
}

func (o *faultyOps) UpdateSessionLedger(ctx context.Context, l store.SessionLedger, expect int64) (ok bool, err error) {
	err = o.write(ctx, func(s store.Ops) error { ok, err = s.UpdateSessionLedger(ctx, l, expect); return err })
	return ok, err
}

func (o *faultyOps) ListSessionLedgers(ctx context.Context, f store.SessionLedgerFilter) (v []store.SessionLedger, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListSessionLedgers(ctx, f); return err })
	return v, err
}

func (o *faultyOps) ListSessionLedgerStatuses(ctx context.Context, ids []string) (v map[string]store.SessionLedger, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListSessionLedgerStatuses(ctx, ids); return err })
	return v, err
}

func (o *faultyOps) GetOpenSessionChangeset(ctx context.Context, sessionID string, kind ...store.RepositoryKind) (v store.LedgerChangeset, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.GetOpenSessionChangeset(ctx, sessionID, kind...); return err })
	return v, err
}

func (o *faultyOps) ListLedgerSnapshotRemovals(ctx context.Context, deviceID, after string, limit int, kind ...store.RepositoryKind) (v []store.LedgerSnapshotRemoval, err error) {
	err = o.read(ctx, func(s store.Ops) error {
		v, err = s.ListLedgerSnapshotRemovals(ctx, deviceID, after, limit, kind...)
		return err
	})
	return v, err
}

func (o *faultyOps) DeleteLedgerSnapshotRemoval(ctx context.Context, sessionID string, kind ...store.RepositoryKind) error {
	return o.write(ctx, func(s store.Ops) error { return s.DeleteLedgerSnapshotRemoval(ctx, sessionID, kind...) })
}

func (o *faultyOps) PruneLedgerSnapshotRemovals(ctx context.Context, before int64, limit int) (n int, err error) {
	err = o.write(ctx, func(s store.Ops) error { n, err = s.PruneLedgerSnapshotRemovals(ctx, before, limit); return err })
	return n, err
}

func (o *faultyOps) PruneLedgerCalls(ctx context.Context, limit int) (n int, err error) {
	err = o.write(ctx, func(s store.Ops) error { n, err = s.PruneLedgerCalls(ctx, limit); return err })
	return n, err
}

func (o *faultyOps) GetLedgerSnapshotRemoval(ctx context.Context, sessionID string, kind ...store.RepositoryKind) (v store.LedgerSnapshotRemoval, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.GetLedgerSnapshotRemoval(ctx, sessionID, kind...); return err })
	return v, err
}

func (o *faultyOps) CountNotesSinceUserInput(ctx context.Context, sessionID string) (n int, err error) {
	err = o.read(ctx, func(s store.Ops) error { n, err = s.CountNotesSinceUserInput(ctx, sessionID); return err })
	return n, err
}

func (o *faultyOps) ListLedgerSessionRefRemovals(ctx context.Context, after string, limit int, kind ...store.RepositoryKind) (rows []store.LedgerSessionRefRemoval, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		rows, err = x.ListLedgerSessionRefRemovals(ctx, after, limit, kind...)
		return err
	})
	return rows, err
}

func (o *faultyOps) DeleteLedgerSessionRefRemoval(ctx context.Context, sessionID string, kind ...store.RepositoryKind) error {
	return o.write(ctx, func(x store.Ops) error { return x.DeleteLedgerSessionRefRemoval(ctx, sessionID, kind...) })
}

func (o *faultyOps) ListOrphanSessionChangesets(ctx context.Context, after string, limit int) (v []store.LedgerChangeset, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListOrphanSessionChangesets(ctx, after, limit); return err })
	return v, err
}

func (o *faultyOps) SnapshotTurnIdle(ctx context.Context, sessionID string) (v bool, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.SnapshotTurnIdle(ctx, sessionID); return err })
	return
}

func (o *faultyOps) ListPendingSnapshotNotes(ctx context.Context, id string, kind store.RepositoryKind) (v []store.SnapshotNote, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListPendingSnapshotNotes(ctx, id, kind); return err })
	return
}

func (o *faultyOps) RecordSnapshotNote(ctx context.Context, in store.Input, kind store.RepositoryKind, changes store.SnapshotChanges, replaces []string) (v bool, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.RecordSnapshotNote(ctx, in, kind, changes, replaces); return err })
	return
}

func (o *faultyOps) ReadSnapshotInstallation(ctx context.Context, id string, kind store.RepositoryKind) (v string, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ReadSnapshotInstallation(ctx, id, kind); return err })
	return
}

func (o *faultyOps) SaveSnapshotInstallation(ctx context.Context, id string, kind store.RepositoryKind, plan string) error {
	return o.write(ctx, func(s store.Ops) error { return s.SaveSnapshotInstallation(ctx, id, kind, plan) })
}

func (o *faultyOps) DeleteSnapshotInstallation(ctx context.Context, id string, kind store.RepositoryKind) error {
	return o.write(ctx, func(s store.Ops) error { return s.DeleteSnapshotInstallation(ctx, id, kind) })
}

func (o *faultyOps) SnapshotTurnInputPending(ctx context.Context, id string) (v bool, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.SnapshotTurnInputPending(ctx, id); return err })
	return
}

func (o *faultyOps) SnapshotTurnCandidate(ctx context.Context, id string, kind store.RepositoryKind) (v store.SessionLedger, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.SnapshotTurnCandidate(ctx, id, kind); return err })
	return
}

func (o *faultyOps) SetSnapshotInstallationDispatched(ctx context.Context, id string, kind store.RepositoryKind, dispatched bool) error {
	return o.write(ctx, func(s store.Ops) error { return s.SetSnapshotInstallationDispatched(ctx, id, kind, dispatched) })
}
