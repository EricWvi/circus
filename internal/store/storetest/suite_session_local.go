package storetest

import (
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// testSessionLocal verifies that a replay preserves the original mode and
// compares explicit pins with the original request.
func testSessionLocal(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)

	local := newSession("local", f)
	local.Local = true
	created, err := s.CreateSession(ctx, local, nil, 8)
	must(t, err)
	stored := getSession(t, s, "local")
	mustEqual(t, "unpinned local", []any{created.Created, stored.Local, stored.PinnedWorkerID}, []any{true, true, ""})

	retry := local
	retry.ID, retry.ClaudeSessionID, retry.Local = "retry", "claude-retry", false
	got, err := s.CreateSession(ctx, retry, nil, 8)
	must(t, err)
	mustEqual(t, "replay preserves mode", got, store.SessionCreated{Session: stored})
	retry.PinnedWorkerID = "w1"
	mustIs(t, errOf(s.CreateSession(ctx, retry, nil, 8)), store.ErrExists)

	// A new holder of a local session must be local to its device, as the
	// caller's live view has it (LeaseRequest.Local).
	addWorker(t, s, "w2", f.user.ID)
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq(local.ID, "w2", "b2", "c2", t0))), store.ErrNotLocal)
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq(local.ID, f.worker.ID, "b1", "b1-c", t0))), store.ErrNotLocal)
	must(t, errOf(s.AcquireLease(ctx, localLeaseReq(local.ID, f.worker.ID, "b1", "b1-c", t0))))
	// Its holder re-attaches without the match.
	must(t, errOf(s.AcquireLease(ctx, leaseReq(local.ID, f.worker.ID, "b1", "b1-c2", t0+1))))

	requested := newSession("requested", f)
	requested.PinnedWorkerID, requested.Local = "w1", true
	must(t, errOf(s.CreateSession(ctx, requested, nil, 8)))
	stored = getSession(t, s, "requested")
	mustEqual(t, "explicit pin", []any{stored.Local, stored.PinnedWorkerID}, []any{true, "w1"})
	mustEqual(t, "matching pin", stored.MatchesCreate(nil, "w1", stored.Model, stored.Effort, stored.PermissionMode, stored.Fast), true)
	mustEqual(t, "missing pin", stored.MatchesCreate(nil, "", stored.Model, stored.Effort, stored.PermissionMode, stored.Fast), false)

	remote := newSession("remote", f)
	must(t, errOf(s.CreateSession(ctx, remote, nil, 8)))
	page, err := s.ListSessions(ctx, store.SessionFilter{Now: t0, UserID: f.user.ID, Limit: 8})
	must(t, err)
	modes := map[string]bool{}
	for _, p := range page {
		modes[p.ID] = p.Local
	}
	mustEqual(t, "listed local", modes, map[string]bool{"local": true, "requested": true, "remote": false})
}

// localLeaseReq is leaseReq from a worker local to the session's device.
func localLeaseReq(sessionID, worker, boot, conn string, now int64) store.LeaseRequest {
	r := leaseReq(sessionID, worker, boot, conn, now)
	r.Local = true
	return r
}
