package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *faultyOps) ListAutoArchiveUsers(ctx context.Context, after string, limit int) (v []string, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListAutoArchiveUsers(ctx, after, limit); return err })
	return
}

func (o *faultyOps) ListAutoArchiveCandidates(ctx context.Context, userID string, now int64, after *store.SessionCursor) (v []store.SessionCursor, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListAutoArchiveCandidates(ctx, userID, now, after); return err })
	return
}

func (o *faultyOps) AutoArchiveSessions(ctx context.Context, userID string, now int64, ids []string) error {
	return o.write(ctx, func(x store.Ops) error { return x.AutoArchiveSessions(ctx, userID, now, ids) })
}

func (o *faultyOps) ListColdCandidates(ctx context.Context, stage store.StorageStage, before int64, after *store.SessionCursor, limit int) (v []store.ColdSession, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		v, err = x.ListColdCandidates(ctx, stage, before, after, limit)
		return err
	})
	return
}

func (o *faultyOps) ListColdPruning(ctx context.Context, limit int) (v []store.ColdSession, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListColdPruning(ctx, limit); return err })
	return
}

func (o *faultyOps) ListSessionRestores(ctx context.Context, now int64, limit int) (v []store.ColdSession, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListSessionRestores(ctx, now, limit); return err })
	return
}

func (o *faultyOps) ReadPackSubpaths(ctx context.Context, id string) (v []store.PackSubpath, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ReadPackSubpaths(ctx, id); return err })
	return
}

func (o *faultyOps) ReadPackEntries(ctx context.Context, id string, page store.TranscriptPageRequest) (v []store.PackEntry, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ReadPackEntries(ctx, id, page); return err })
	return
}

func (o *faultyOps) PackSession(ctx context.Context, s store.ColdSession, key store.LibraryObjectKey, size, now int64, later bool) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.PackSession(ctx, s, key, size, now, later); return err })
	return
}

func (o *faultyOps) PruneSessionPack(ctx context.Context, s store.ColdSession, discardRestore bool) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.PruneSessionPack(ctx, s, discardRestore); return err })
	return
}

func (o *faultyOps) RewriteColdView(ctx context.Context, s store.ColdSession, events []store.ColdEvent) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.RewriteColdView(ctx, s, events); return err })
	return
}

func (o *faultyOps) ClearSessionPack(ctx context.Context, s store.ColdSession, key store.LibraryObjectKey, size, now int64, paths []store.PackSubpath) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.ClearSessionPack(ctx, s, key, size, now, paths)
		return err
	})
	return
}

func (o *faultyOps) RestoreSessionPack(ctx context.Context, s store.ColdSession, entries []store.PackEntry, finalPaths []store.PackSubpath, now int64) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.RestoreSessionPack(ctx, s, entries, finalPaths, now); return err })
	return
}

func (o *faultyOps) BreakSessionPack(ctx context.Context, s store.ColdSession, now int64) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.BreakSessionPack(ctx, s, now); return err })
	return
}

func (o *faultyOps) DeferColdCandidate(ctx context.Context, s store.ColdSession, until int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.DeferColdCandidate(ctx, s, until) })
}

func (o *faultyOps) RetrySessionPack(ctx context.Context, s store.ColdSession, after, delay int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.RetrySessionPack(ctx, s, after, delay) })
}

func (o *faultyOps) ColdStorageJob(ctx context.Context) (v store.ColdStorageJob, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ColdStorageJob(ctx); return err })
	return
}

func (o *faultyOps) BeginColdStorage(ctx context.Context) error {
	return o.write(ctx, func(x store.Ops) error { return x.BeginColdStorage(ctx) })
}

func (o *faultyOps) FinishColdStorage(ctx context.Context, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.FinishColdStorage(ctx, now) })
}

func (o *faultyOps) ClearColdAttachmentBatch(ctx context.Context, before, now int64) (user string, err error) {
	err = o.write(ctx, func(x store.Ops) error { user, err = x.ClearColdAttachmentBatch(ctx, before, now); return err })
	return user, err
}
