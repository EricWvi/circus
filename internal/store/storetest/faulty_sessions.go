package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

// Session operations. CheckFence, AdmitSessionCall, LoadTranscript,
// HasTranscriptUUID, GetSessionCwd and ReadEvents are reads, like Get* and List*; every
// other method is a write point. DeleteSession is one write point however
// many transactions it runs.

func (o *faultyOps) CreateSession(ctx context.Context, s store.Session, maxSessions int) (v store.SessionCreated, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.CreateSession(ctx, s, maxSessions); return err })
	return v, err
}

func (o *faultyOps) GetSessionByClientRequestID(ctx context.Context, projectID, clientRequestID string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		v, err = x.GetSessionByClientRequestID(ctx, projectID, clientRequestID, now)
		return err
	})
	return v, err
}

func (o *faultyOps) GetSession(ctx context.Context, sessionID string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetSession(ctx, sessionID, now); return err })
	return v, err
}

func (o *faultyOps) GetSessions(ctx context.Context, sessionIDs []string, now int64) (v []store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetSessions(ctx, sessionIDs, now); return err })
	return v, err
}

func (o *faultyOps) ListSessions(ctx context.Context, f store.SessionFilter) (v []store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListSessions(ctx, f); return err })
	return v, err
}

func (o *faultyOps) GetSessionCwd(ctx context.Context, sessionID string) (v store.SessionCwd, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetSessionCwd(ctx, sessionID); return err })
	return v, err
}

func (o *faultyOps) SetInputEventSeq(ctx context.Context, sessionID, inputID string, seq int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.SetInputEventSeq(ctx, sessionID, inputID, seq) })
}

func (o *faultyOps) MarkSessionDeleting(ctx context.Context, sessionID string, at int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.MarkSessionDeleting(ctx, sessionID, at) })
}

func (o *faultyOps) ListDeletingSessions(ctx context.Context, after string, now int64, limit int) (v []store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListDeletingSessions(ctx, after, now, limit); return err })
	return
}

func (o *faultyOps) GetSessionIncludingDeleting(ctx context.Context, sessionID string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetSessionIncludingDeleting(ctx, sessionID, now); return err })
	return
}

func (o *faultyOps) DeletedSessionOwner(ctx context.Context, id string) (owner string, err error) {
	err = o.read(ctx, func(x store.Ops) error { owner, err = x.DeletedSessionOwner(ctx, id); return err })
	return owner, err
}

func (o *faultyOps) PruneDeletedSessions(ctx context.Context, before int64, limit int) (n int, err error) {
	err = o.write(ctx, func(x store.Ops) error { n, err = x.PruneDeletedSessions(ctx, before, limit); return err })
	return n, err
}

func (o *faultyOps) UserTranscriptBytes(ctx context.Context, userID string) (v int64, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.UserTranscriptBytes(ctx, userID); return err })
	return
}

func (o *faultyOps) InterruptSession(ctx context.Context, sessionID string, at int64) (s store.Session, l store.Lease, changed bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { s, l, changed, err = x.InterruptSession(ctx, sessionID, at); return err })
	return s, l, changed, err
}

func (o *faultyOps) RequestBgTaskStop(ctx context.Context, sessionID, taskID string, at int64) (changed bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { changed, err = x.RequestBgTaskStop(ctx, sessionID, taskID, at); return err })
	return changed, err
}

func (o *faultyOps) SettleSession(ctx context.Context, sessionID string, now int64) (v store.SessionSettled, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.SettleSession(ctx, sessionID, now); return err })
	return v, err
}

func (o *faultyOps) AcquireLease(ctx context.Context, r store.LeaseRequest) (v store.LeaseAcquired, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.AcquireLease(ctx, r); return err })
	return v, err
}

func (o *faultyOps) GetRecovery(ctx context.Context, f store.Fence) (v store.Recovery, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetRecovery(ctx, f); return err })
	return v, err
}

func (o *faultyOps) HasLiveLease(ctx context.Context, workerID, bootID string, now int64) (v bool, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.HasLiveLease(ctx, workerID, bootID, now); return err })
	return v, err
}

func (o *faultyOps) GetLease(ctx context.Context, sessionID string) (v store.Lease, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetLease(ctx, sessionID); return err })
	return v, err
}

func (o *faultyOps) ExtendLeases(ctx context.Context, keys []store.LeaseKey, now, expiresAt int64) (v []store.LeaseKey, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ExtendLeases(ctx, keys, now, expiresAt); return err })
	return v, err
}

func (o *faultyOps) ReleaseLease(ctx context.Context, f store.Fence) (v store.LeaseLoss, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ReleaseLease(ctx, f); return err })
	return v, err
}

func (o *faultyOps) ReleaseWorkerLeases(ctx context.Context, workerID, keepBootID string, now int64, limit int) (v []store.LeaseLoss, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.ReleaseWorkerLeases(ctx, workerID, keepBootID, now, limit)
		return err
	})
	return v, err
}

func (o *faultyOps) ResumeLeases(ctx context.Context, workerID, bootID, connID string, keys []store.SessionEpoch, now, expiresAt int64) (v []store.LeaseResumed, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.ResumeLeases(ctx, workerID, bootID, connID, keys, now, expiresAt)
		return err
	})
	return v, err
}

func (o *faultyOps) ExpireLeases(ctx context.Context, now int64, limit int) (v []store.LeaseLoss, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ExpireLeases(ctx, now, limit); return err })
	return v, err
}

func (o *faultyOps) ListIdleLeases(ctx context.Context, providerID string, now int64, after *store.SessionCursor, limit int) (v []store.IdleLease, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListIdleLeases(ctx, providerID, now, after, limit); return err })
	return v, err
}

func (o *faultyOps) ListUserIdleLeases(ctx context.Context, userID string, now int64, after *store.SessionCursor, limit int) (v []store.IdleLease, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListUserIdleLeases(ctx, userID, now, after, limit); return err })
	return v, err
}

func (o *faultyOps) BindLeaseSnapshotPaths(ctx context.Context, f store.Fence, ledgerPath *string, memoryPath string) error {
	return o.write(ctx, func(x store.Ops) error { return x.BindLeaseSnapshotPaths(ctx, f, ledgerPath, memoryPath) })
}

func (o *faultyOps) CheckFence(ctx context.Context, f store.Fence) (v store.Lease, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.CheckFence(ctx, f); return err })
	return v, err
}

func (o *faultyOps) AdmitSessionCall(ctx context.Context, f store.Fence, callID string, maxActive int, unmetered bool) error {
	return o.read(ctx, func(x store.Ops) error { return x.AdmitSessionCall(ctx, f, callID, maxActive, unmetered) })
}

func (o *faultyOps) AppendTranscript(ctx context.Context, f store.Fence, b store.TranscriptBatch, q store.TranscriptQuota) (v store.TranscriptAppended, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.AppendTranscript(ctx, f, b, q); return err })
	return v, err
}

func (o *faultyOps) LoadTranscript(ctx context.Context, f store.Fence, r store.TranscriptPageRequest) (v store.TranscriptPage, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.LoadTranscript(ctx, f, r); return err })
	return v, err
}

func (o *faultyOps) ListTranscriptSubpaths(ctx context.Context, f store.Fence) (v []store.TranscriptSubpath, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListTranscriptSubpaths(ctx, f); return err })
	return v, err
}

func (o *faultyOps) HasTranscriptUUID(ctx context.Context, f store.Fence, uuid string) (v bool, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.HasTranscriptUUID(ctx, f, uuid); return err })
	return v, err
}

func (o *faultyOps) SubmitInput(ctx context.Context, in store.Input) (v store.InputSubmitted, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.SubmitInput(ctx, in); return err })
	return v, err
}

func (o *faultyOps) FoldDeferredNotes(ctx context.Context, in store.Input) (v int, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.FoldDeferredNotes(ctx, in); return err })
	return v, err
}

func (o *faultyOps) TakeInputs(ctx context.Context, f store.Fence) (v []store.Input, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.TakeInputs(ctx, f); return err })
	return v, err
}

func (o *faultyOps) ReportTurn(ctx context.Context, f store.Fence, r store.TurnReport) (v store.TurnReported, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ReportTurn(ctx, f, r); return err })
	return v, err
}

func (o *faultyOps) ListTurns(ctx context.Context, f store.TurnFilter) (v []store.Turn, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListTurns(ctx, f); return err })
	return v, err
}

func (o *faultyOps) PatchSessionRecords(ctx context.Context, f store.Fence, p store.RecordsPatch) error {
	return o.write(ctx, func(x store.Ops) error { return x.PatchSessionRecords(ctx, f, p) })
}

func (o *faultyOps) RegisterSessionJob(ctx context.Context, j store.SessionJob) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.RegisterSessionJob(ctx, j); return err })
	return v, err
}

func (o *faultyOps) GetSessionRecords(ctx context.Context, f store.Fence, r store.RecordsRequest) (v store.SessionRecords, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetSessionRecords(ctx, f, r); return err })
	return v, err
}

func (o *faultyOps) PurgeSessionJobs(ctx context.Context, before int64, limit int) (n int, err error) {
	err = o.write(ctx, func(x store.Ops) error { n, err = x.PurgeSessionJobs(ctx, before, limit); return err })
	return n, err
}

func (o *faultyOps) AppendEvents(ctx context.Context, sessionID string, pub *store.EventPublish, events []store.EventInput, maxViewBytes int64) (v store.EventsAppended, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.AppendEvents(ctx, sessionID, pub, events, maxViewBytes)
		return err
	})
	return v, err
}

func (o *faultyOps) ReadEvents(ctx context.Context, f store.EventFilter) (v store.EventPage, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ReadEvents(ctx, f); return err })
	return v, err
}

func (o *faultyOps) RequestApproval(ctx context.Context, f store.Fence, a store.Approval) (v store.ApprovalRequested, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.RequestApproval(ctx, f, a); return err })
	return v, err
}

func (o *faultyOps) ResolveApproval(ctx context.Context, r store.ApprovalResolution) (v store.ApprovalResolved, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ResolveApproval(ctx, r); return err })
	return v, err
}

func (o *faultyOps) GetApproval(ctx context.Context, approvalID string) (v store.Approval, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetApproval(ctx, approvalID); return err })
	return v, err
}

func (o *faultyOps) ListApprovals(ctx context.Context, f store.ApprovalFilter) (v []store.Approval, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListApprovals(ctx, f); return err })
	return v, err
}

func (o *faultyOps) ConsumeGrant(ctx context.Context, f store.Fence, k store.GrantKey, toolUseID string, turnNo int64) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ConsumeGrant(ctx, f, k, toolUseID, turnNo); return err })
	return v, err
}

func (o *faultyOps) ExtendLeasesAfterRestart(ctx context.Context, now, expiresAt int64, after *store.RestartCursor, limit int) (n int, next *store.RestartCursor, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		n, next, err = x.ExtendLeasesAfterRestart(ctx, now, expiresAt, after, limit)
		return err
	})
	return n, next, err
}

func (o *faultyOps) RecoverSession(ctx context.Context, sessionID string, accept bool, at int64, maxViewBytes int64) (v store.SessionRecovered, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		v, err = x.RecoverSession(ctx, sessionID, accept, at, maxViewBytes)
		return err
	})
	return v, err
}

func (o *faultyOps) SetSessionTitle(ctx context.Context, sessionID, title string) error {
	return o.write(ctx, func(x store.Ops) error { return x.SetSessionTitle(ctx, sessionID, title) })
}

func (o *faultyOps) SetSessionsArchived(ctx context.Context, webUserID string, sessionIDs []string, archived bool, at int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.SetSessionsArchived(ctx, webUserID, sessionIDs, archived, at) })
}

func (o *faultyOps) DeleteSession(ctx context.Context, sessionID string, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.DeleteSession(ctx, sessionID, now) })
}

func (o *faultyOps) TranscriptRepaired(ctx context.Context, f store.Fence) (v store.Session, repaired bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, repaired, err = x.TranscriptRepaired(ctx, f); return err })
	return v, repaired, err
}

func (o *faultyOps) SetSessionsRead(ctx context.Context, webUserID string, sessionIDs []string, read bool) error {
	return o.write(ctx, func(x store.Ops) error { return x.SetSessionsRead(ctx, webUserID, sessionIDs, read) })
}

func (o *faultyOps) SaveSessionCache(ctx context.Context, id string, enabled bool, cache store.SessionCache) error {
	return o.write(ctx, func(x store.Ops) error { return x.SaveSessionCache(ctx, id, enabled, cache) })
}

func (o *faultyOps) ListDueKeepalives(ctx context.Context, now int64, after store.KeepaliveCursor, limit int) (v []store.KeepaliveCursor, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.ListDueKeepalives(ctx, now, after, limit); return err })
	return
}

func (o *faultyOps) KeepaliveHasInputs(ctx context.Context, id string) (v bool, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.KeepaliveHasInputs(ctx, id); return err })
	return
}

func (o *faultyOps) RecordAgentStartFailure(ctx context.Context, agent store.Session, epoch, now int64) (v bool, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.RecordAgentStartFailure(ctx, agent, epoch, now); return err })
	return v, err
}

func (o *faultyOps) PendingSessionInputs(ctx context.Context, id string) (v bool, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.PendingSessionInputs(ctx, id); return err })
	return v, err
}

func (o *faultyOps) PeerInputBacklog(ctx context.Context, id string, noteBytes int) (v bool, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.PeerInputBacklog(ctx, id, noteBytes); return err })
	return
}

func (o *faultyOps) ReleaseCodexThreadLost(ctx context.Context, f store.Fence) (v store.LeaseLoss, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.ReleaseCodexThreadLost(ctx, f); return err })
	return
}

func (o *faultyOps) CodexTunnelAuthority(ctx context.Context, user, device, worker, boot, conn, credential string, now int64) (v store.CodexTunnelAuthority, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		v, err = x.CodexTunnelAuthority(ctx, user, device, worker, boot, conn, credential, now)
		return err
	})
	return v, err
}

func (o *faultyOps) MarkCodexEnvironmentLost(ctx context.Context, device, worker, boot string) error {
	return o.write(ctx, func(x store.Ops) error { return x.MarkCodexEnvironmentLost(ctx, device, worker, boot) })
}

func (o *faultyOps) CodexTunnelAuthorities(ctx context.Context, scopes []store.CodexTunnelScope, now int64) (v []store.CodexTunnelAuthority, err error) {
	err = o.read(ctx, func(x store.Ops) error {
		v, err = x.CodexTunnelAuthorities(ctx, scopes, now)
		return err
	})
	return v, err
}

func (o *faultyOps) ApplySelectionReport(ctx context.Context, f store.Fence, setting, applied, effective string) (changed bool, err error) {
	err = o.write(ctx, func(x store.Ops) error {
		changed, err = x.ApplySelectionReport(ctx, f, setting, applied, effective)
		return err
	})
	return
}

func (o *faultyOps) SaveSettings(ctx context.Context, s store.Session) error {
	return o.write(ctx, func(x store.Ops) error { return x.SaveSettings(ctx, s) })
}

func (o *faultyOps) ApplyModelFallback(ctx context.Context, s store.Session, model store.OfferedModel) error {
	return o.write(ctx, func(x store.Ops) error { return x.ApplyModelFallback(ctx, s, model) })
}

func (o *faultyOps) GetDraftSession(ctx context.Context, userID, projectID string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetDraftSession(ctx, userID, projectID, now); return err })
	return v, err
}

func (o *faultyOps) GetSessionIncludingDraft(ctx context.Context, id string, now int64) (v store.Session, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetSessionIncludingDraft(ctx, id, now); return err })
	return v, err
}

func (o *faultyOps) TouchDraftSession(ctx context.Context, id string, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.TouchDraftSession(ctx, id, now) })
}

func (o *faultyOps) MoveDraftSession(ctx context.Context, s store.Session, now int64) (v store.Session, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.MoveDraftSession(ctx, s, now); return err })
	return v, err
}

func (o *faultyOps) PromoteDraftSession(ctx context.Context, s store.Session) (v store.SessionCreated, err error) {
	err = o.write(ctx, func(x store.Ops) error { v, err = x.PromoteDraftSession(ctx, s); return err })
	return v, err
}
