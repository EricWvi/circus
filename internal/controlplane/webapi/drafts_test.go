package webapi_test

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/coldstorage"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/storetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

type draftTerminals struct {
	mu         sync.Mutex
	unreported string
	live       string
	ended      string
	reason     pb.TerminalClosed_Reason
}

func (r *draftTerminals) LockAdmission() func() { r.mu.Lock(); return r.mu.Unlock }
func (r *draftTerminals) CanExpireDraft(id, device string) bool {
	return device != "" && r.unreported != device && !r.Has(id)
}
func (r *draftTerminals) Has(id string) bool { return r.live == id }
func (r *draftTerminals) End(id string, reason pb.TerminalClosed_Reason) {
	release := r.LockAdmission()
	defer release()
	r.EndLocked(id, reason)
}
func (r *draftTerminals) EndLocked(id string, reason pb.TerminalClosed_Reason) {
	if r.Has(id) {
		r.live = ""
		r.ended = id
		r.reason = reason
	}
}

func (c *client) draft(t *testing.T, p string, index uint32) *pb.Session {
	t.Helper()
	res, err := c.sessions.CreateDraftSession(t.Context(), connect.NewRequest(&pb.CreateDraftSessionRequest{ProjectId: p, Model: testModel, LocationIndex: &index}))
	if err != nil || res.Msg.Existing || !res.Msg.Session.GetDraft() {
		t.Fatalf("create draft: %v %v", res, err)
	}
	return res.Msg.Session
}

func TestDraftSession(t *testing.T) {
	ctx := t.Context()
	r := &draftTerminals{}
	h, c := newHarness(t, withWorkers, withSnapshots, func(cfg *webapi.Config) { cfg.Terminals = r; memoryRepository(t, cfg) })
	h.addSessionCatalog(t, "other-model")
	h.device(t, "d1", "box", "linux")
	h.device(t, "d2", "spare", "linux")
	p := c.mustCreate(t, "Drafts", loc("box", "/work"), loc("box", ""), loc("spare", ""))
	setProjectLedger(t, c, p.ProjectId, true)
	get := func() *pb.Session {
		t.Helper()
		resp, err := c.sessions.GetDraftSession(ctx, connect.NewRequest(&pb.GetDraftSessionRequest{ProjectId: p.ProjectId}))
		if err != nil {
			t.Fatal(err)
		}
		return resp.Msg.Session
	}
	if get() != nil {
		t.Fatal("unexpected draft")
	}
	d := c.draft(t, p.ProjectId, 1)
	id := d.SessionId
	if d.LastActivityAtUnixMs != h.clock.Load() || d.Workspace == nil || d.Ledger != nil || d.Name == "" || d.Unread || !proto.Equal(d, get()) || !proto.Equal(d, c.getSession(t, id)) {
		t.Fatalf("initial draft %v", d)
	}
	if events := h.events(t, id); len(events) != 1 || events[0].Kind != store.EventKindWorkspace {
		t.Fatalf("initial draft workspace events: %v", events)
	}
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		if _, err := h.st.GetSessionLedger(ctx, id, kind); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("draft snapshot: %v", err)
		}
	}
	existing, err := c.sessions.CreateDraftSession(ctx, connect.NewRequest(&pb.CreateDraftSessionRequest{ProjectId: p.ProjectId, Model: "other-model"}))
	if err != nil || !existing.Msg.Existing || !proto.Equal(existing.Msg.Session, d) {
		t.Fatalf("existing: %v, %v", existing, err)
	}
	for _, archived := range []bool{false, true} {
		list, err := c.sessions.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{ProjectId: p.ProjectId, Archived: archived}))
		if err != nil || len(list.Msg.Sessions) != 0 {
			t.Fatalf("listed draft: %v, %v", list, err)
		}
	}
	_, err = c.send(t, id, "message", "hello")
	wantCode(t, err, connect.CodeFailedPrecondition)
	_, err = c.sessions.UpdateSession(ctx, connect.NewRequest(&pb.UpdateSessionRequest{SessionId: id, Title: new("title"), Keepalive: new(true)}))
	wantCode(t, err, connect.CodeFailedPrecondition)
	_, err = c.sessions.SetSessionsArchived(ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{SessionIds: []string{id}, Archived: true}))
	wantCode(t, err, connect.CodeFailedPrecondition)
	_, err = c.sessions.SetSessionsRead(ctx, connect.NewRequest(&pb.SetSessionsReadRequest{SessionIds: []string{id}}))
	wantCode(t, err, connect.CodeFailedPrecondition)

	r.live = id
	movedAt := h.clock.Add(1000)
	_, err = c.sessions.MoveDraftSession(ctx, connect.NewRequest(&pb.MoveDraftSessionRequest{SessionId: id}))
	wantField(t, err, connect.CodeInvalidArgument, "location_index")
	if !r.Has(id) || !proto.Equal(get(), d) {
		t.Fatal("missing location moved the draft")
	}
	move := func(index uint32) (*connect.Response[pb.MoveDraftSessionResponse], error) {
		return c.sessions.MoveDraftSession(ctx, connect.NewRequest(&pb.MoveDraftSessionRequest{SessionId: id, LocationIndex: &index}))
	}
	if res, err := move(1); err != nil || !proto.Equal(res.Msg.Session, d) || !r.Has(id) {
		t.Fatalf("same location: %v, %v", res, err)
	}
	_, err = move(3)
	wantField(t, err, connect.CodeInvalidArgument, "location_index")
	if !r.Has(id) {
		t.Fatal("validation ended the terminal")
	}
	moved, err := move(2)
	if err != nil || moved.Msg.Session.LastActivityAtUnixMs != movedAt || moved.Msg.Session.Config.Device != "spare" || moved.Msg.Session.Workspace == nil || r.Has(id) || r.ended != id || r.reason != pb.TerminalClosed_REASON_SESSION_MOVED {
		t.Fatalf("move: %v %v %v", moved, err, r)
	}
	w, err := h.st.GetWorkspace(ctx, p.ProjectId, "d2")
	if err != nil || w.State != store.WorkspacePending || w.DeviceID != "d2" || w.ID == "" {
		t.Fatalf("destination workspace: %+v %v", w, err)
	}
	location := func() int {
		t.Helper()
		project, err := h.st.GetProject(ctx, h.owner.ID, p.ProjectId)
		if err != nil {
			t.Fatal(err)
		}
		return project.LastUsedLocation
	}
	if location() != 0 {
		t.Fatal("draft changed last used location")
	}
	r.live = id
	req := &pb.CreateSessionRequest{ClientRequestId: "first", ProjectId: p.ProjectId, DraftSessionId: &id, Config: &pb.SessionConfig{Model: "other-model", PermissionMode: "acceptEdits"}, Orchestrator: true}
	_, err = c.createSession(t, req)
	wantField(t, err, connect.CodeFailedPrecondition, "location_index")
	if !proto.Equal(get(), moved.Msg.Session) {
		t.Fatal("failed promotion changed the draft")
	}
	req.LocationIndex = new(uint32(2))
	now := h.clock.Add(1000)
	real, err := c.createSession(t, req)
	if err != nil || real.Draft || real.SessionId != id || real.Name != d.Name || real.Config.Model != "other-model" || !real.Orchestrator || real.Ledger == nil || real.CreatedAtUnixMs != now || real.LastActivityAtUnixMs != now || !r.Has(id) || get() != nil {
		t.Fatalf("promoted: %v %v", real, err)
	}
	if location() != 2 {
		t.Fatal("promotion did not update last used location")
	}
	_, err = c.sessions.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: id, DraftOnly: true}))
	wantCode(t, err, connect.CodeFailedPrecondition)
	if !r.Has(id) || !proto.Equal(real, c.getSession(t, id)) {
		t.Fatal("draft-only delete affected the promoted session")
	}
	if _, err := h.st.GetSessionLedger(ctx, id, store.MemoryKind); err != nil {
		t.Fatal(err)
	}
	again, err := c.createSession(t, req)
	if err != nil || !proto.Equal(real, again) {
		t.Fatalf("retry: %v %v", again, err)
	}
	// A stale maintenance page must never delete a promoted session.
	r.live = ""
	if err := h.service.DeleteExpiredDraft(ctx, id, now+1); err != nil {
		t.Fatal(err)
	}
	if got := c.getSession(t, id); got.Draft {
		t.Fatal("promotion lost")
	}
	req.ClientRequestId = "different"
	_, err = c.createSession(t, req)
	wantCode(t, err, connect.CodeNotFound)
	_, err = move(1)
	wantCode(t, err, connect.CodeFailedPrecondition)
	list, err := c.sessions.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{}))
	if err != nil || len(list.Msg.Sessions) != 1 || list.Msg.Sessions[0].SessionId != id {
		t.Fatalf("session without messages: %v, %v", list, err)
	}
}

func TestDraftRollback(t *testing.T) {
	r := &draftTerminals{}
	var faulty *storetest.Faulty
	h, c := newHarness(t, func(cfg *webapi.Config) {
		faulty = storetest.NewFaulty(cfg.Store)
		cfg.Store = faulty
		cfg.Terminals = r
	})
	p, _ := sessionSetup(t, h, c)
	d := c.draft(t, p.ProjectId, 0)
	r.live = d.SessionId
	faulty.FailWrite(2, nil)
	_, err := c.sessions.MoveDraftSession(t.Context(), connect.NewRequest(&pb.MoveDraftSessionRequest{SessionId: d.SessionId, LocationIndex: new(uint32(1))}))
	wantCode(t, err, connect.CodeInternal)
	if r.Has(d.SessionId) || !proto.Equal(c.getSession(t, d.SessionId), d) {
		t.Fatal("failed move did not leave the old location with its terminal ended")
	}
	r.live = d.SessionId
	faulty.FailWrite(2, nil)
	req := &pb.CreateSessionRequest{ProjectId: p.ProjectId, DraftSessionId: &d.SessionId, ClientRequestId: "promote"}
	_, err = c.createSession(t, req)
	wantCode(t, err, connect.CodeInternal)
	if !r.Has(d.SessionId) || !proto.Equal(c.getSession(t, d.SessionId), d) {
		t.Fatal("failed promotion changed draft or terminal")
	}
	if _, err := c.createSession(t, req); err != nil {
		t.Fatal(err)
	}
}

func TestDraftDeletion(t *testing.T) {
	ctx := t.Context()
	r := &draftTerminals{}
	h, c := newHarness(t, func(cfg *webapi.Config) { cfg.Terminals = r })
	h.addSessionCatalog(t)
	h.device(t, "d1", "box", "linux")
	create := func(name string) *pb.Session {
		return c.draft(t, c.mustCreate(t, name, loc("box", "/work")).ProjectId, 0)
	}
	old, live := create("Old"), create("Live")
	r.live = live.SessionId
	obj := store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{UserID: h.owner.ID, SHA256: strings.Repeat("a", 64)}, Size: 1, StoredSize: 1, Encoding: store.LibraryRaw}
	if _, err := h.st.StageLibraryObject(ctx, obj, h.clock.Load()); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.CreateAttachmentFile(ctx, old.SessionId, store.LibraryItem{ID: "att_one", UserID: h.owner.ID, Kind: store.LibraryFile, Name: "one", SHA256: obj.SHA256, FileCount: 1, Size: 1, CreatedAt: h.clock.Load()}, 10); err != nil {
		t.Fatal(err)
	}
	h.clock.Add(1)
	edge := create("Boundary")
	job := coldstorage.New(h.st, nil, coldstorage.Config{}, func() time.Time { return h.sched.now().Add(7 * 24 * time.Hour) }, slog.Default(), nil, nil)
	job.SetDraftDeletion(func(ctx context.Context, id string, before int64) error {
		if id == edge.SessionId {
			t.Fatal("daily scan included a draft exactly seven days old")
		}
		return h.service.DeleteExpiredDraft(ctx, id, before)
	})
	if _, err := job.RunDaily(ctx, func(string) bool { return false }); err != nil {
		t.Fatal(err)
	}
	if _, err := c.sessions.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: old.SessionId})); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("expired draft: %v", err)
	}
	if err := h.st.DeleteSession(ctx, old.SessionId, h.clock.Load()); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.GetAttachment(ctx, h.owner.ID, old.SessionId, "att_one", 1); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("attachment after cleanup: %v", err)
	}
	c.getSession(t, live.SessionId)
	// Exercise the write-side cutoff independently of the daily scan.
	if err := h.service.DeleteExpiredDraft(ctx, edge.SessionId, edge.LastActivityAtUnixMs); err != nil {
		t.Fatal(err)
	}
	c.getSession(t, edge.SessionId)
	if _, err := c.sessions.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: edge.SessionId, DraftOnly: true})); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.GetSessionIncludingDraft(ctx, edge.SessionId, h.clock.Load()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("draft-only deletion failed: %v", err)
	}
	if _, err := c.projects.DeleteProject(ctx, connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: live.ProjectId})); err != nil {
		t.Fatal(err)
	}
	if r.Has(live.SessionId) || r.reason != pb.TerminalClosed_REASON_SESSION_DELETED {
		t.Fatal("project deletion left draft terminal alive")
	}
	if _, err := h.st.GetSessionIncludingDraft(ctx, live.SessionId, h.clock.Load()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("draft survived project deletion: %v", err)
	}
}

func TestDraftCleanupRequiresReportAndRecentActivity(t *testing.T) {
	ctx := t.Context()
	r := &draftTerminals{unreported: "offline"}
	h, c := newHarness(t, func(cfg *webapi.Config) { cfg.Terminals = r })
	h.addSessionCatalog(t)
	h.device(t, "online", "box", "linux")
	h.device(t, "offline", "laptop", "linux")
	create := func(name, device string) *pb.Session {
		return c.draft(t, c.mustCreate(t, name, loc(device, "/work")).ProjectId, 0)
	}
	recent := create("Recent", "box")
	offline := create("Offline", "laptop")
	old := create("Old", "box")
	now := h.sched.now().Add(8 * 24 * time.Hour)
	yesterday := now.Add(-24 * time.Hour).UnixMilli()
	obj := store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{UserID: h.owner.ID, SHA256: strings.Repeat("b", 64)}, Size: 1, StoredSize: 1, Encoding: store.LibraryRaw}
	_, err := h.st.StageLibraryObject(ctx, obj, yesterday)
	workspaceCheck(t, err)
	_, err = h.st.CreateAttachmentFile(ctx, recent.SessionId, store.LibraryItem{ID: "att_recent", UserID: h.owner.ID, Kind: store.LibraryFile, Name: "recent", SHA256: obj.SHA256, FileCount: 1, Size: 1, CreatedAt: yesterday}, 10)
	workspaceCheck(t, err)
	job := coldstorage.New(h.st, nil, coldstorage.Config{}, func() time.Time { return now }, slog.Default(), nil, nil)
	job.SetDraftDeletion(h.service.DeleteExpiredDraft)
	run := func() {
		t.Helper()
		_, err := job.RunDaily(ctx, func(string) bool { return false })
		workspaceCheck(t, err)
	}
	run()
	if _, err := h.st.GetSessionIncludingDraft(ctx, old.SessionId, h.clock.Load()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("old online draft survived: %v", err)
	}
	if got := c.getSession(t, recent.SessionId); got.LastActivityAtUnixMs != yesterday {
		t.Fatalf("last attachment activity: %v", got)
	}
	if _, err := h.st.GetAttachment(ctx, h.owner.ID, recent.SessionId, "att_recent", 1); err != nil {
		t.Fatal(err)
	}
	c.getSession(t, offline.SessionId)
	r.unreported = ""
	run()
	if _, err := h.st.GetSessionIncludingDraft(ctx, offline.SessionId, h.clock.Load()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("draft survived after terminal report: %v", err)
	}
}

func TestWatchDraftWorkspace(t *testing.T) {
	ctx := t.Context()
	clk := clock.New()
	var manager *workspaces.Manager
	var snapshots []string
	release := make(chan struct{})
	h, c := newHarness(t, func(cfg *webapi.Config) {
		manager = workspaces.New(workspaces.Config{Store: cfg.Store, Clock: clk, Bus: cfg.Bus, Waker: cfg.Waker,
			WorkspaceReady: func(id string) { snapshots = append(snapshots, id) },
			Supports:       func(device, feature string) (bool, bool) { return true, true },
			Submit: func(_ context.Context, _, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
				path := call.GetPrepareWorkspace().GetPath()
				if device != "box" || path == "" {
					t.Errorf("unexpected preparation: %q %v", device, call)
				}
				ready := &pb.PrepareWorkspaceResult{Outcome: pb.PrepareWorkspaceResult_OUTCOME_READY, Action: pb.PrepareWorkspaceResult_ACTION_CLONED, Path: "/home/user" + strings.TrimPrefix(path, "~")}
				return removalSubscription{release: release, update: &pb.CallUpdate{Update: &pb.CallUpdate_Result{Result: &pb.DeviceResult{Detail: &pb.DeviceResult_PrepareWorkspace{PrepareWorkspace: ready}}}}}, nil
			},
		})
		cfg.Workspaces = manager
	})
	h.addSessionCatalog(t)
	h.device(t, "d", "box", "linux")
	p := c.mustCreate(t, "Workspace", loc("box", ""), loc("box", "/work"))
	d := c.draft(t, p.ProjectId, 1)
	id := d.SessionId
	// Finish the startup scan before moving. Only the move can kick
	// preparation, since the fake clock never reaches the periodic scan.
	runCtx, stop := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Go(func() { manager.Run(runCtx) })
	defer func() { stop(); wg.Wait() }()
	wait.For(t, func() bool { return clk.Waiters() > 0 })
	stream, cancel := c.watch(t, id, 0)
	defer cancel()
	if !stream.Receive() || stream.Msg().GetKind() != pb.SessionEvent_KIND_UNSPECIFIED {
		t.Fatalf("opening draft watch: %v", stream.Err())
	}
	moved, err := c.sessions.MoveDraftSession(ctx, connect.NewRequest(&pb.MoveDraftSessionRequest{SessionId: id, LocationIndex: new(uint32(0))}))
	workspaceCheck(t, err)
	if moved.Msg.Session.GetWorkspace().GetState() != pb.WorkspaceStatus_STATE_PENDING {
		t.Fatal("missing pending workspace")
	}
	next := func(state store.WorkspaceState) {
		t.Helper()
		stream.progress()
		for stream.Receive() {
			ev := stream.Msg()
			if ev.Ephemeral {
				continue
			}
			if ev.Kind != pb.SessionEvent_KIND_WORKSPACE || !strings.Contains(ev.PayloadJson, `"state":"`+string(state)+`"`) {
				t.Fatalf("workspace %s: %v", state, ev)
			}
			return
		}
		t.Fatalf("workspace watch ended: %v", stream.Err())
	}
	next(store.WorkspacePending)
	next(store.WorkspacePreparing)
	close(release)
	next(store.WorkspaceReady)
	stop()
	wg.Wait()
	if wakes := h.waker.take(); len(wakes) != 0 || len(snapshots) != 0 {
		t.Fatalf("draft woke workers %v or snapshots %v", wakes, snapshots)
	}
	lease, err := h.st.GetLease(ctx, id)
	workspaceCheck(t, err)
	if got := c.getSession(t, id); lease.Epoch != 0 || lease.WorkerID != "" || got.Unread || got.State != pb.Session_STATE_IDLE || got.Config.Cwd != "/home/user/circus/projects/"+p.ProjectId {
		t.Fatalf("draft after ready: %v, %+v", got, lease)
	}
	before := h.events(t, id)
	real, err := c.createSession(t, &pb.CreateSessionRequest{ProjectId: p.ProjectId, ClientRequestId: "start", DraftSessionId: &id})
	workspaceCheck(t, err)
	after := h.events(t, real.SessionId)
	if len(before) != 3 || !reflect.DeepEqual(before, after) {
		t.Fatalf("workspace events changed on promotion: %v -> %v", before, after)
	}
	checkWorkspaceReplay(t, h, c, id, 3)
}

// Replay the promoted session from the beginning. These fixtures have only
// workspace events, so the last durable event must describe GetSession.
func checkWorkspaceReplay(t *testing.T, h *harness, c *client, id string, count int) {
	t.Helper()
	session := c.getSession(t, id)
	if session.Draft {
		t.Fatal("session was not promoted")
	}
	rows := h.events(t, id)
	if len(rows) != count {
		t.Fatalf("got %d events, want %d: %+v", len(rows), count, rows)
	}
	stream, cancel := c.watch(t, id, 0)
	defer cancel()
	seqs, _ := collect(t, stream, rows[len(rows)-1].Seq)
	wantContiguous(t, seqs, 1, int64(count))
	last := stream.Msg()
	if last.Kind != pb.SessionEvent_KIND_WORKSPACE || last.Ephemeral {
		t.Fatalf("last event = %v", last)
	}
	if session.Workspace == nil {
		if last.PayloadJson != `{"state":"none"}` {
			t.Fatalf("path retained a workspace: %v", last)
		}
		return
	}
	stored, err := h.st.GetSession(t.Context(), id, h.clock.Load())
	workspaceCheck(t, err)
	w, err := h.st.GetWorkspace(t.Context(), stored.ProjectID, stored.DeviceID)
	workspaceCheck(t, err)
	if !proto.Equal(session.Workspace, w.Status()) || last.PayloadJson != string(w.EventPayload()) || last.TsUnixMs != session.Workspace.UpdatedAtUnixMs {
		t.Fatalf("replay ends with %v, GetSession has %v", last, session.Workspace)
	}
}

func TestMovedDraftWorkspaceReplay(t *testing.T) {
	for _, tc := range []struct {
		name   string
		index  uint32
		events int
	}{
		{"preparing to path", 1, 3},
		{"failed to ready on another device", 2, 4},
		{"preparing to failed workspace retries once", 3, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			h, c := newHarness(t)
			h.addSessionCatalog(t)
			h.device(t, "d1", "first", "linux")
			h.device(t, "d2", "second", "linux")
			h.device(t, "d3", "third", "linux")
			p := c.mustCreate(t, "Project", loc("first", ""), loc("first", "/path"), loc("second", ""), loc("third", ""))
			fail := func(w store.Workspace) {
				t.Helper()
				change, err := h.st.TransitionWorkspace(ctx, w.ID, w.Expect(), store.WorkspacePatch{State: store.WorkspaceFailed, Attempt: w.Attempt, ErrorCode: pb.WorkspaceError_WORKSPACE_ERROR_NOT_EMPTY, UpdatedAt: h.clock.Add(10)})
				workspaceCheck(t, err)
				if !change.Applied {
					t.Fatal("failed workspace transition was not applied")
				}
			}
			// The destination can have an older version than the source.
			if tc.index == 2 {
				h.markWorkspaceReady(t, h.prepareWorkspace(t, p.ProjectId, "d2"))
			}
			if tc.index == 3 {
				fail(h.prepareWorkspace(t, p.ProjectId, "d3"))
			}
			h.clock.Add(100)
			d := c.draft(t, p.ProjectId, 0)
			src := h.prepareWorkspace(t, p.ProjectId, "d1")
			if tc.index == 2 {
				fail(src)
			}
			moved, err := c.sessions.MoveDraftSession(ctx, connect.NewRequest(&pb.MoveDraftSessionRequest{SessionId: d.SessionId, LocationIndex: &tc.index}))
			workspaceCheck(t, err)
			dest := moved.Msg.Session
			switch tc.index {
			case 1:
				if dest.Workspace != nil || dest.Config.Cwd != "/path" {
					t.Fatal(dest)
				}
			case 2:
				if dest.GetWorkspace().GetState() != pb.WorkspaceStatus_STATE_READY || dest.Workspace.Device != "second" {
					t.Fatal(dest)
				}
			case 3:
				if dest.GetWorkspace().GetState() != pb.WorkspaceStatus_STATE_PENDING {
					t.Fatal(dest)
				}
			}
			if tc.index != 2 {
				// The old preparation finishes after the move. Its directory, event
				// and notifications must all stay with sessions at the old location.
				late, err := h.st.MarkWorkspaceReady(ctx, src.ID, src.Expect(), "/home/old", "cloned", h.clock.Add(10))
				workspaceCheck(t, err)
				if !late.Applied || len(late.Notices) != 0 {
					t.Fatalf("old workspace notices: %+v", late)
				}
				if got := c.getSession(t, d.SessionId); !proto.Equal(got, dest) {
					t.Fatalf("old workspace changed draft: %v", got)
				}
			}
			real, err := c.createSession(t, &pb.CreateSessionRequest{ProjectId: p.ProjectId, ClientRequestId: "send", LocationIndex: &tc.index, DraftSessionId: &d.SessionId})
			workspaceCheck(t, err)
			checkWorkspaceReplay(t, h, c, real.SessionId, tc.events)
		})
	}
}
