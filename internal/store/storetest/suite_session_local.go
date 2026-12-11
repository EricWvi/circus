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

	addWorker(t, s, "w2", f.user.ID)
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq(local.ID, "w2", "b2", "c2", t0))), store.ErrProviderUnavailable)
	acquire(t, s, local.ID, f.worker.ID, "b1", t0)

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

// testMachineWorkers: the user's live workers with an unrevoked credential on
// the machine, the most recently connected first, ties by id.
func testMachineWorkers(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	must(t, s.CreateUser(ctx, store.User{ID: "u1", Name: "one", CreatedAt: t0}))
	must(t, s.CreateUser(ctx, store.User{ID: "u2", Name: "two", CreatedAt: t0}))
	add := func(id, user, machine string, connectedAt int64, credential bool) {
		t.Helper()
		must(t, s.CreateIdentity(ctx, store.Identity{Kind: store.KindWorker, ID: id, UserID: user, Name: id, MachineID: machine, CreatedAt: t0}))
		if connectedAt != 0 {
			_, err := s.SetConnected(ctx, store.KindWorker, id, "boot-"+id, connectedAt)
			must(t, err)
		}
		if credential {
			must(t, s.CreateCredential(ctx, store.Credential{ID: "cred-" + id, Kind: store.KindWorker, PrincipalID: id,
				TokenHash: hash(id), CreatedAt: t0}))
		}
	}
	check := func(label, user, machine string, want ...string) {
		t.Helper()
		workers, err := s.ListMachineWorkers(ctx, user, machine)
		must(t, err)
		var ids []string
		for _, worker := range workers {
			ids = append(ids, worker.ID)
		}
		mustEqual(t, label, ids, want)
	}
	mustIs(t, errOf(s.ListMachineWorkers(ctx, "", "m1")), store.ErrInvalid)
	mustIs(t, errOf(s.ListMachineWorkers(ctx, "u1", "")), store.ErrInvalid)
	check("none", "u1", "m1")

	add("never", "u1", "m1", 0, true)
	check("a worker never connected", "u1", "m1", "never")
	add("b", "u1", "m1", t0+10, true)
	add("a", "u1", "m1", t0+10, true)
	add("old", "u1", "m1", t0+5, true)
	check("most recent, ties by id", "u1", "m1", "a", "b", "old", "never")
	add("newest-no-credential", "u1", "m1", t0+20, false)
	add("other-machine", "u1", "m2", t0+30, true)
	add("other-user", "u2", "m1", t0+30, true)
	check("credential, machine and user count", "u1", "m1", "a", "b", "old", "never")
	check("other user", "u2", "m1", "other-user")

	_, err := s.RevokeCredentials(ctx, store.KindWorker, "a", t0+40)
	must(t, err)
	check("revoked", "u1", "m1", "b", "old", "never")
	_, err = s.DeleteIdentity(ctx, store.KindWorker, "b", t0+40)
	must(t, err)
	check("deleted", "u1", "m1", "old", "never")
	// A worker with a revoked and a live credential still counts.
	must(t, s.CreateCredential(ctx, store.Credential{ID: "cred-a2", Kind: store.KindWorker, PrincipalID: "a", TokenHash: hash("a2"), CreatedAt: t0}))
	check("a live credential again", "u1", "m1", "a", "old", "never")
}
