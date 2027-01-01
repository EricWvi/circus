package storetest

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/store"
)

func testDraftSessions(t *testing.T, b Backend) {
	st, dir := open(t, b)
	f := seedProjects(t, st)
	ctx := deadline(t)
	handles := []store.Store{st, reopen(t, b, dir)}
	const n = 8
	var results [n]store.SessionCreated
	var errs [n]error
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		wg.Go(func() {
			s := newSession(fmt.Sprintf("draft-%d", i), f.fixture)
			s.ClientRequestID, s.Draft, s.StartDirectory = "", true, "/first"
			s.Model, s.Agent, s.PermissionMode = "temporary", store.AgentCodex, "ask"
			<-start
			results[i], errs[i] = handles[i%len(handles)].CreateSession(ctx, s, 1)
		})
	}
	close(start)
	wg.Wait()
	d, err := st.GetDraftSession(ctx, f.user.ID, "session-project", t0)
	must(t, err)
	if !d.Draft || d.Name == "" || d.ParentSessionID != "" || d.Unread || d.State != store.SessionIdle {
		t.Fatalf("draft: %+v", d)
	}
	winners := 0
	for i, res := range results {
		must(t, errs[i])
		mustEqual(t, "same draft", res.Session, d)
		if res.Created {
			winners++
		}
	}
	mustEqual(t, "created once", winners, 1)
	mustEqual(t, "creation activity", d.LastActivityAt, t0)
	for _, other := range []struct{ project, user, device string }{{"second", d.UserID, d.DeviceID}, {"other", f.bob.ID, "d9"}} {
		must(t, errOf(st.CreateProject(ctx, newProject(other.project, other.user, other.project))))
		s := newSession(other.project, f.fixture)
		s.Draft, s.ClientRequestID, s.UserID, s.ProjectID, s.DeviceID = true, "", other.user, other.project, other.device
		res, err := st.CreateSession(ctx, s, 2)
		must(t, err)
		if !res.Created || res.Session.ID == d.ID {
			t.Fatal("draft shared across projects")
		}
		must(t, st.MarkSessionDeleting(ctx, s.ID, t0))
		must(t, st.DeleteSession(ctx, s.ID, t0))
	}
	mustIs(t, errOf(st.CreateSession(ctx, newSession("another", f.fixture), 1)), store.ErrLimit)
	mustIs(t, errOf(st.GetSession(ctx, d.ID, t0)), store.ErrNotFound)
	mustIs(t, errOf(st.GetSessionIncludingDeleting(ctx, d.ID, t0)), store.ErrNotFound)
	mustIs(t, errOf(st.GetProjectNamedSession(ctx, d.ProjectID, d.Name, t0)), store.ErrNotFound)
	mustIs(t, errOf(st.GetDraftSession(ctx, f.bob.ID, d.ProjectID, t0)), store.ErrNotFound)
	got, err := st.GetSessionIncludingDraft(ctx, d.ID, t0)
	must(t, err)
	mustEqual(t, "explicit read", got, d)
	for _, archived := range []*bool{nil, new(false), new(true)} {
		rows, err := st.ListSessions(ctx, store.SessionFilter{Archived: archived, Now: t0, Limit: 1})
		must(t, err)
		mustEqual(t, "session list", len(rows), 0)
	}
	rows, err := st.ListSessions(ctx, store.SessionFilter{IncludeDrafts: true, Now: t0, Limit: 1})
	must(t, err)
	mustEqual(t, "project removal", rows, []store.Session{d})
	batch, err := st.GetSessions(ctx, []string{d.ID}, t0)
	must(t, err)
	mustEqual(t, "batch read", len(batch), 0)
	library, err := st.ListLibrarySessions(ctx, d.UserID, nil, 10)
	must(t, err)
	mustEqual(t, "library", len(library), 0)
	team, total, err := st.ListTeamSessions(ctx, d.ProjectID, d.ID, true, 10)
	must(t, err)
	mustEqual(t, "team", len(team)+total, 0)
	now := t0 + (30 * 24 * time.Hour).Milliseconds()
	must(t, errOf(st.UpdateSettings(ctx, d.UserID, store.UserSettings{AutoArchiveDays: new(uint32(7))})))
	archive, err := st.ListAutoArchiveCandidates(ctx, d.UserID, now, nil)
	must(t, err)
	mustEqual(t, "archive", len(archive), 0)
	must(t, st.AutoArchiveSessions(ctx, d.UserID, now, []string{d.ID}))
	cold, err := st.ListColdCandidates(ctx, store.StorageActive, now, nil, 10)
	must(t, err)
	mustEqual(t, "cold", len(cold), 0)
	mustIs(t, errOf(st.SubmitInput(ctx, newInput(d.ID, 1))), store.ErrNotFound)
	must(t, st.SaveSessionCache(ctx, d.ID, true, store.SessionCache{CheckAt: t0}))
	due, err := st.ListDueKeepalives(ctx, now, store.KeepaliveCursor{}, 10)
	must(t, err)
	mustEqual(t, "no draft keepalive", len(due), 0)
	mustIs(t, errOf(st.AcquireLease(ctx, leaseReq(d.ID, f.worker.ID, "boot", "conn", now))), store.ErrNotFound)
	mustIs(t, st.SetSessionsRead(ctx, d.UserID, []string{d.ID}, false), store.ErrDraft)
	mustIs(t, st.SetSessionsArchived(ctx, d.UserID, []string{d.ID}, true, now), store.ErrDraft)
	device := f.device
	device.ID, device.Name, device.MachineID = "another-device", "another", "another"
	must(t, st.CreateIdentity(ctx, device))
	d.DeviceID, d.LocationIndex, d.StartDirectory, d.Workspace, d.Local, d.UpdatedAt = device.ID, 2, "/next", true, true, now
	d.LastActivityAt = now
	d.WorkspaceBlocked = true
	moved, err := st.MoveDraftSession(ctx, d, now)
	must(t, err)
	mustEqual(t, "moved", moved, d)
	cwd, err := st.GetSessionCwd(ctx, d.ID)
	must(t, err)
	mustEqual(t, "main cwd", cwd.Cwd, d.StartDirectory)

	req := newSession(d.ID, f.fixture)
	req.ClientRequestID, req.DeviceID, req.LocationIndex, req.Workspace, req.StartDirectory = "promote", device.ID, 2, true, d.StartDirectory
	req.Orchestrator, req.PinnedWorkerID, req.PermissionMode, req.Speed, req.Effort, req.CreatedAt = true, f.worker.ID, "acceptEdits", "fast", "high", now+1
	res, err := st.PromoteDraftSession(ctx, req)
	must(t, err)
	want := d
	want.Draft, want.Local, want.Orchestrator, want.PinnedWorkerID, want.ClientRequestID = false, false, true, f.worker.ID, "promote"
	want.Model, want.InitialModel, want.Agent = req.Model, req.Model, req.Agent
	want.Speed, want.InitialSpeed, want.EffectiveSpeed = req.Speed, req.Speed, &req.Speed
	want.PermissionMode, want.InitialPermissionMode, want.EffectivePermissionMode = req.PermissionMode, req.PermissionMode, &req.PermissionMode
	want.Effort, want.InitialEffort = req.Effort, req.Effort
	want.CreatedAt, want.UpdatedAt, want.LastActivityAt = req.CreatedAt, req.CreatedAt, req.CreatedAt
	mustEqual(t, "rewritten row", res, store.SessionCreated{Session: want, Created: true})
	replay, err := st.PromoteDraftSession(ctx, req)
	must(t, err)
	mustEqual(t, "retry", replay, store.SessionCreated{Session: want})
	mustIs(t, errOf(st.GetDraftSession(ctx, d.UserID, d.ProjectID, now)), store.ErrNotFound)
	mustIs(t, errOf(st.MoveDraftSession(ctx, d, now)), store.ErrNotFound)
	visible, err := st.GetProjectNamedSession(ctx, d.ProjectID, d.Name, now)
	must(t, err)
	mustEqual(t, "visible without a message", visible, want)
}
