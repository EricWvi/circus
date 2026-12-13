package webapi_test

import (
	"errors"
	"strings"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/ledgerslots"
	"github.com/EricWvi/circus/internal/controlplane/ledgersnaps"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/store"
)

// withSnapshots serves session ledgers with every device offline: forced
// collections use the last one.
func withSnapshots(cfg *webapi.Config) {
	slots := ledgerslots.New(ledgerslots.Writes, ledgerslots.WritesPerUser, ledgerslots.MaxWaiters)
	cfg.LedgerWrites = slots
	cfg.Snapshots = ledgersnaps.New(ledgersnaps.Config{Store: cfg.Store, Ledger: cfg.Ledger, Slots: slots, Bus: cfg.Bus, Waker: cfg.Waker,
		Online: func(string) bool { return false }})
}

// readySession creates a session whose snapshot is ready, with a
// collection that opened its changeset with a new decision.
func readySession(t *testing.T, h *harness, super *client) (*circusv1.Session, store.SessionLedger) {
	t.Helper()
	h.addSessionCatalog(t)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	p := super.mustCreate(t, "Project", loc("box", "/work"))
	setProjectLedger(t, super, p.ProjectId, true)
	sess := super.mustSession(t, p.ProjectId)
	if sess.GetLedger().GetState() != circusv1.SessionLedgerStatus_STATE_PENDING {
		t.Fatalf("new session's ledger = %v", sess.GetLedger())
	}
	l, err := h.st.GetSessionLedger(ctx, sess.SessionId)
	if err != nil {
		t.Fatal(err)
	}
	newDoc := []byte(decisionFile("D?a", "Backups", "Nightly.\n"))
	res, err := h.ledger.CheckSessionChangeset(ctx, ledger.SessionCheck{ProjectID: l.ProjectID, SessionID: l.SessionID, NewChangesetID: "scs-1",
		ViewBase: l.ViewCommit, SnapshotBase: l.BaseCommit, Changes: []ledger.SnapshotChange{{Path: "D?a-Backups.md", Content: newDoc}}})
	if err != nil {
		t.Fatal(err)
	}
	prev := l.UpdatedAt
	l.State, l.Path, l.Known, l.ChangeCount, l.CollectedAt, l.UpdatedAt = store.SessionLedgerReady, "/work/.circus/"+sess.Name+"/ledger",
		res.Known, uint32(len(res.Entries)), h.clock.Load(), prev+1
	if ok, err := h.st.UpdateSessionLedger(ctx, l, prev); err != nil || !ok {
		t.Fatalf("update: %v %v", ok, err)
	}
	l, err = h.st.GetSessionLedger(ctx, sess.SessionId)
	if err != nil {
		t.Fatal(err)
	}
	return sess, l
}

func preconditionType(t *testing.T, err error) string {
	t.Helper()
	subjects := preconditionSubjects(t, err)
	if len(subjects) == 0 {
		t.Fatalf("no precondition failure in %v", err)
	}
	typ, _, _ := strings.Cut(subjects[0], ":")
	return typ
}

// TestSessionLedgerService reads a session's snapshot and refuses its
// merge for each precondition.
func TestSessionLedgerService(t *testing.T) {
	h, super := newHarness(t, withWorkers, withSnapshots)
	ctx := t.Context()
	sess, l := readySession(t, h, super)
	setProjectLedger(t, super, sess.ProjectId, false)
	api := circusv1connect.NewLedgerServiceClient(super.http, h.server.URL)
	got, err := api.GetSessionLedger(ctx, connect.NewRequest(&circusv1.GetSessionLedgerRequest{SessionId: sess.SessionId}))
	if err != nil {
		t.Fatal(err)
	}
	m := got.Msg
	if m.GetStatus().GetState() != circusv1.SessionLedgerStatus_STATE_READY || m.GetStatus().GetChangesetId() != l.ChangesetID ||
		m.GetChangeset().GetSessionId() != sess.SessionId || !m.GetFastForward() || len(m.GetEntries()) != 1 ||
		m.GetEntries()[0].GetNumber() != "D?a" || !m.GetEntries()[0].GetAdded() {
		t.Fatalf("session ledger = %v", m)
	}
	session, err := super.sessions.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: sess.SessionId}))
	if err != nil {
		t.Fatal(err)
	}
	if session.Msg.GetLedger().GetChangesetId() != l.ChangesetID || session.Msg.GetLedger().GetUpdatedAtUnixMs() != l.UpdatedAt {
		t.Fatalf("Session.ledger = %v", session.Msg.GetLedger())
	}
	listed, err := super.sessions.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if len(listed.Msg.GetSessions()) != 1 || listed.Msg.GetSessions()[0].GetLedger().GetChangeCount() != 1 {
		t.Fatalf("listed = %v", listed.Msg.GetSessions())
	}
	diff, err := api.GetSessionLedgerDiff(ctx, connect.NewRequest(&circusv1.GetSessionLedgerDiffRequest{SessionId: sess.SessionId, Path: "D?a-Backups.md"}))
	if err != nil {
		t.Fatal(err)
	}
	if diff.Msg.GetBaseExists() || !diff.Msg.GetChangesetExists() || !strings.Contains(diff.Msg.GetChangeset(), "Nightly.") {
		t.Fatalf("diff = %v", diff.Msg)
	}
	_, err = api.GetSessionLedgerDiff(ctx, connect.NewRequest(&circusv1.GetSessionLedgerDiffRequest{SessionId: sess.SessionId, Path: "D0-x.md"}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = api.GetSessionLedgerDiff(ctx, connect.NewRequest(&circusv1.GetSessionLedgerDiffRequest{SessionId: sess.SessionId}))
	wantCode(t, err, connect.CodeInvalidArgument)

	// Another user's session does not exist for the caller.
	other := h.signIn(t, "u2", "u2@example.com")
	otherAPI := circusv1connect.NewLedgerServiceClient(other.http, h.server.URL)
	_, err = otherAPI.GetSessionLedger(ctx, connect.NewRequest(&circusv1.GetSessionLedgerRequest{SessionId: sess.SessionId}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = otherAPI.MergeSessionLedger(ctx, connect.NewRequest(&circusv1.MergeSessionLedgerRequest{SessionId: sess.SessionId, ExpectedChangesetId: l.ChangesetID}))
	wantCode(t, err, connect.CodeNotFound)

	// The merge refuses another changeset, and a due collection with the
	// device offline.
	_, err = api.MergeSessionLedger(ctx, connect.NewRequest(&circusv1.MergeSessionLedgerRequest{SessionId: sess.SessionId, ExpectedChangesetId: "other"}))
	if got := preconditionType(t, err); got != ledgersnaps.RefuseChangesetChanged {
		t.Fatalf("merge of another changeset refused with %s", got)
	}
	prev := l.UpdatedAt
	l.DueAt, l.UpdatedAt = h.clock.Load(), prev+1
	if ok, err := h.st.UpdateSessionLedger(ctx, l, prev); err != nil || !ok {
		t.Fatalf("update: %v %v", ok, err)
	}
	_, err = api.MergeSessionLedger(ctx, connect.NewRequest(&circusv1.MergeSessionLedgerRequest{SessionId: sess.SessionId, ExpectedChangesetId: l.ChangesetID}))
	if got := preconditionType(t, err); got != ledgersnaps.RefuseDeviceOffline {
		t.Fatalf("merge with a due collection refused with %s", got)
	}
	_, err = super.sessions.DeleteSession(ctx, connect.NewRequest(&circusv1.DeleteSessionRequest{SessionId: sess.SessionId}))
	if got := preconditionType(t, err); got != ledgersnaps.RefuseLedgerChanges {
		t.Fatalf("delete refused with %s", got)
	}
	if _, err := super.sessions.DeleteSession(ctx, connect.NewRequest(&circusv1.DeleteSessionRequest{SessionId: sess.SessionId, DiscardLedgerChanges: true})); err != nil {
		t.Fatal(err)
	}
	marked, err := h.st.GetSessionIncludingDeleting(ctx, sess.SessionId, h.clock.Load())
	if err != nil || !marked.Deleting {
		t.Fatalf("session after delete = %+v, %v", marked, err)
	}
}

func TestMergeSessionLedgerWhileOff(t *testing.T) {
	h, owner := newHarness(t, withWorkers, withSnapshots)
	ctx := t.Context()
	sess, l := readySession(t, h, owner)
	api := circusv1connect.NewLedgerServiceClient(owner.http, h.server.URL)
	setProjectLedger(t, owner, sess.ProjectId, false)

	integrator := h.worker(t, h.owner.ID, "integrator", true)
	_, err := integrator.GetChangeset(ctx, connect.NewRequest(&circusv1.GetChangesetRequest{ChangesetId: l.ChangesetID}))
	wantLedgerOff(t, err)
	merged, err := api.MergeSessionLedger(ctx, connect.NewRequest(&circusv1.MergeSessionLedgerRequest{
		SessionId: sess.SessionId, ExpectedChangesetId: l.ChangesetID,
	}))
	if err != nil || merged.Msg.GetChangeset().GetState() != circusv1.Changeset_STATE_MERGED {
		t.Fatalf("merge after disabling Ledger = %v, %v", merged, err)
	}
	_, err = api.GetLedger(ctx, connect.NewRequest(&circusv1.GetLedgerRequest{ProjectId: sess.ProjectId}))
	wantLedgerOff(t, err)
	setProjectLedger(t, owner, sess.ProjectId, true)
	got, err := api.GetDecision(ctx, connect.NewRequest(&circusv1.GetDecisionRequest{ProjectId: sess.ProjectId}))
	if err != nil || got.Msg.GetDecision().GetTitle() != "Backups" {
		t.Fatalf("decision merged while Ledger was off = %v, %v", got, err)
	}
}

// TestSessionChangesetService: a session's changeset is an integrator's,
// takes no changes, is checked with the session's last collection while
// the device is offline, and is listed by session.
func TestSessionChangesetService(t *testing.T) {
	h, super := newHarness(t, withWorkers, withSnapshots)
	ctx := t.Context()
	sess, l := readySession(t, h, super)
	agent := h.worker(t, h.owner.ID, "w1", false)
	integrator := h.worker(t, h.owner.ID, "w2", true)
	_, err := agent.CheckChangeset(ctx, connect.NewRequest(&circusv1.CheckChangesetRequest{ChangesetId: l.ChangesetID}))
	wantIntegratorRequired(t, err)
	_, err = agent.DiscardChangeset(ctx, connect.NewRequest(&circusv1.DiscardChangesetRequest{ChangesetId: l.ChangesetID, Reason: "no"}))
	wantIntegratorRequired(t, err)
	_, err = integrator.CheckChangeset(ctx, connect.NewRequest(&circusv1.CheckChangesetRequest{ChangesetId: l.ChangesetID,
		Changes: []*circusv1.FileChange{content("D?a-Backups.md", "x")}}))
	wantCode(t, err, connect.CodeInvalidArgument)
	checked, err := integrator.CheckChangeset(ctx, connect.NewRequest(&circusv1.CheckChangesetRequest{ChangesetId: l.ChangesetID}))
	if err != nil {
		t.Fatal(err)
	}
	m := checked.Msg
	if !m.GetFastForward() || len(m.GetProblems()) != 0 || len(m.GetWarnings()) != 1 || !strings.Contains(m.GetWarnings()[0].GetMessage(), "offline") {
		t.Fatalf("check = %v", m)
	}
	other := super.mustSession(t, sess.ProjectId)
	for _, c := range []struct {
		session string
		want    int
	}{{sess.SessionId, 1}, {other.SessionId, 0}} {
		listed, err := agent.ListChangesets(ctx, connect.NewRequest(&circusv1.ListChangesetsRequest{Kind: circusv1.RepositoryKind_REPOSITORY_KIND_LEDGER, Project: sess.ProjectId, SessionId: c.session}))
		if err != nil {
			t.Fatal(err)
		}
		if len(listed.Msg.GetChangesets()) != c.want {
			t.Fatalf("changesets of %s = %v", c.session, listed.Msg.GetChangesets())
		}
	}
	merged, err := integrator.MergeChangeset(ctx, connect.NewRequest(&circusv1.MergeChangesetRequest{ChangesetId: l.ChangesetID}))
	if err != nil {
		t.Fatal(err)
	}
	if merged.Msg.GetNumbers()["D?a"] != 0 || merged.Msg.GetChangeset().GetSessionId() != sess.SessionId {
		t.Fatalf("merge = %v", merged.Msg)
	}
	after, err := h.st.GetSessionLedger(ctx, sess.SessionId)
	if err != nil {
		t.Fatal(err)
	}
	if after.Pending != store.SessionLedgerRebase || after.ChangesetID != "" {
		t.Fatalf("after the merge = %+v", after)
	}
}

func TestDeleteSessionWithUncollectedLedgerWrites(t *testing.T) {
	for _, state := range []string{"idle holder", "running", "collection due"} {
		t.Run(state, func(t *testing.T) {
			h, owner := newHarness(t, withWorkers, withSnapshots)
			ctx := t.Context()
			h.device(t, "d1", "box", "linux")
			p := owner.mustCreate(t, "Project", loc("box", "/work"))
			setProjectLedger(t, owner, p.ProjectId, true)
			h.addSessionCatalog(t)
			sess := owner.mustSession(t, p.ProjectId)
			l, err := h.st.GetSessionLedger(ctx, sess.SessionId)
			if err != nil {
				t.Fatal(err)
			}
			prev := l.UpdatedAt
			l.State, l.Path, l.UpdatedAt = store.SessionLedgerReady, "/work/ledger", prev+1
			if state == "collection due" {
				l.DueAt = h.clock.Load()
			}
			if ok, err := h.st.UpdateSessionLedger(ctx, l, prev); err != nil || !ok {
				t.Fatalf("ready: %v %v", ok, err)
			}
			if state != "collection due" {
				fence := sessionWorker(t, h, sess.SessionId)
				if state == "running" {
					if _, err := h.st.ReportTurn(ctx, fence, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted, Origin: store.TurnFromCLI, At: fence.Now}); err != nil {
						t.Fatal(err)
					}
				}
			}
			request := &circusv1.DeleteSessionRequest{SessionId: sess.SessionId}
			_, err = owner.sessions.DeleteSession(ctx, connect.NewRequest(request))
			if got := preconditionType(t, err); got != ledgersnaps.RefuseLedgerChanges {
				t.Fatalf("delete refused with %s", got)
			}
			request.DiscardLedgerChanges = true
			if _, err := owner.sessions.DeleteSession(ctx, connect.NewRequest(request)); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// An idle holder whose lease has expired, before the sweep clears it, does not
// count as one that may still write the snapshot.
func TestDeleteSessionExpiredHolderLedgerClean(t *testing.T) {
	h, owner := newHarness(t, withWorkers, withSnapshots)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	p := owner.mustCreate(t, "Project", loc("box", "/work"))
	setProjectLedger(t, owner, p.ProjectId, true)
	h.addSessionCatalog(t)
	sess := owner.mustSession(t, p.ProjectId)
	l, err := h.st.GetSessionLedger(ctx, sess.SessionId)
	if err != nil {
		t.Fatal(err)
	}
	prev := l.UpdatedAt
	l.State, l.Path, l.UpdatedAt = store.SessionLedgerReady, "/work/ledger", prev+1
	if ok, err := h.st.UpdateSessionLedger(ctx, l, prev); err != nil || !ok {
		t.Fatalf("ready: %v %v", ok, err)
	}
	sessionWorker(t, h, sess.SessionId)
	h.clock.Add(sessions.LeaseLifetime.Milliseconds() + 1)
	request := &circusv1.DeleteSessionRequest{SessionId: sess.SessionId}
	if _, err := owner.sessions.DeleteSession(ctx, connect.NewRequest(request)); err != nil {
		t.Fatalf("delete with an expired idle lease: %v", err)
	}
}

func TestDeleteProjectDiscardsSessionLedger(t *testing.T) {
	h, owner := newHarness(t, withWorkers, withSnapshots)
	sess, l := readySession(t, h, owner)
	if l.ChangesetID == "" || l.ChangeCount == 0 {
		t.Fatalf("expected an open changeset with changes, got %+v", l)
	}
	ctx := t.Context()
	if _, err := owner.projects.DeleteProject(ctx, connect.NewRequest(&circusv1.DeleteProjectRequest{ProjectId: sess.ProjectId})); err != nil {
		t.Fatal(err)
	}
	marked, err := h.st.GetSessionIncludingDeleting(ctx, sess.SessionId, h.clock.Load())
	if err != nil || !marked.Deleting {
		t.Fatalf("project session was not marked: %+v, %v", marked, err)
	}
}

func TestSessionLedgerRPCsDoNotExposeAgentSnapshots(t *testing.T) {
	h, super := newHarness(t, withSnapshots)
	ctx := t.Context()
	parent, _ := readySession(t, h, super)
	main, err := h.st.GetSession(ctx, parent.GetSessionId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	agent := store.Session{ID: "child", Name: "helper", ParentSessionID: main.ID, ProjectID: main.ProjectID,
		UserID: main.UserID, DeviceID: main.DeviceID, ClaudeSessionID: "claude-child",
		Model: main.Model, CreatedAt: h.clock.Load(), AgentInfo: store.AgentInfo{Preparing: true}}
	if _, err := h.st.CreateSession(ctx, agent, store.DefaultMaxSessionsPerUser); err != nil {
		t.Fatal(err)
	}
	api := circusv1connect.NewLedgerServiceClient(super.http, h.server.URL)
	_, err = api.GetSessionLedger(ctx, connect.NewRequest(&circusv1.GetSessionLedgerRequest{SessionId: agent.ID}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = api.GetSessionLedgerDiff(ctx, connect.NewRequest(&circusv1.GetSessionLedgerDiffRequest{SessionId: agent.ID, Path: "D?a-Backups.md"}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = api.MergeSessionLedger(ctx, connect.NewRequest(&circusv1.MergeSessionLedgerRequest{SessionId: agent.ID, ExpectedChangesetId: "scs-1"}))
	wantCode(t, err, connect.CodeNotFound)
}

func TestMergeSessionLedgerRefusesMemoryIDBeforeCollection(t *testing.T) {
	var memory *ledger.Manager
	h, super := newHarness(t, withWorkers, withSnapshots, func(cfg *webapi.Config) { memory = memoryRepository(t, cfg) })
	ctx := t.Context()
	sess, row := readySession(t, h, super)
	prev := row.UpdatedAt
	row.DueAt, row.UpdatedAt = h.clock.Load(), prev+1
	ok, err := h.st.UpdateSessionLedger(ctx, row, prev)
	if err != nil || !ok {
		t.Fatalf("mark ledger due: %v %v", ok, err)
	}
	h.worker(t, h.owner.ID, "opener", false)
	other := super.mustCreate(t, "Another project")
	api := circusv1connect.NewLedgerServiceClient(super.http, h.server.URL)
	for _, projectID := range []string{sess.ProjectId, other.ProjectId} {
		cs, err := memory.OpenChangeset(ctx, projectID, "memory-"+projectID, "opener")
		if err != nil {
			t.Fatal(err)
		}
		// Any attempt to collect the due ledger would refuse DEVICE_OFFLINE.
		_, err = api.MergeSessionLedger(ctx, connect.NewRequest(&circusv1.MergeSessionLedgerRequest{
			SessionId: sess.SessionId, ExpectedChangesetId: cs.ID,
		}))
		if got := preconditionType(t, err); got != ledgersnaps.RefuseChangesetChanged {
			t.Fatalf("merge refused with %s: %v", got, err)
		}
	}
}

func TestCreateSessionCapturesOrchestratorAndIssues(t *testing.T) {
	h, owner := newHarness(t, withWorkers, withSnapshots)
	h.addSessionCatalog(t)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	p := owner.mustCreate(t, "Project", loc("box", "/work"))
	first := &circusv1.CreateSessionRequest{
		ProjectId: p.ProjectId, ClientRequestId: "first", Config: &circusv1.SessionConfig{Model: testModel}, Orchestrator: true,
	}
	create := func(req *circusv1.CreateSessionRequest, issues bool) *circusv1.Session {
		t.Helper()
		resp, err := owner.sessions.CreateSession(ctx, connect.NewRequest(req))
		if err != nil {
			t.Fatal(err)
		}
		s := resp.Msg.GetSession()
		got, err := h.st.GetSession(ctx, s.GetSessionId(), h.clock.Load())
		if err != nil {
			t.Fatal(err)
		}
		if got.Issues != issues || got.Orchestrator != req.Orchestrator || s.GetOrchestrator() != req.Orchestrator ||
			(s.GetLedger() != nil) != issues {
			t.Fatalf("stored session: issues=%t orchestrator=%t, Web session=%v, want issues=%t orchestrator=%t",
				got.Issues, got.Orchestrator, s, issues, req.Orchestrator)
		}
		return s
	}
	off := create(first, false)
	setProjectLedger(t, owner, p.ProjectId, true)
	onRequest := &circusv1.CreateSessionRequest{
		ProjectId: p.ProjectId, ClientRequestId: "second", Config: &circusv1.SessionConfig{Model: testModel},
	}
	on := create(onRequest, true)
	if got := create(first, false); got.GetSessionId() != off.GetSessionId() {
		t.Fatalf("first session replayed as %s, want %s", got.GetSessionId(), off.GetSessionId())
	}
	setProjectLedger(t, owner, p.ProjectId, false)
	if got := create(onRequest, true); got.GetSessionId() != on.GetSessionId() {
		t.Fatalf("second session replayed as %s, want %s", got.GetSessionId(), on.GetSessionId())
	}
	parent, err := h.st.GetSession(ctx, on.GetSessionId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	child := store.Session{
		ID: "child", Name: "child", ClaudeSessionID: "cli-child", Agent: parent.Agent,
		UserID: parent.UserID, ProjectID: parent.ProjectID, ParentSessionID: parent.ID,
		DeviceID: parent.DeviceID, CreatedAt: h.clock.Load(), Model: parent.Model,
		AgentInfo: store.AgentInfo{Preparing: true}, Orchestrator: true,
	}
	if _, err := h.st.CreateSession(ctx, child, store.DefaultMaxSessionsPerUser); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("create orchestrator agent: %v, want invalid", err)
	}
	child.Orchestrator = false
	created, err := h.st.CreateSession(ctx, child, store.DefaultMaxSessionsPerUser)
	if err != nil || !created.Session.Issues || created.Session.Orchestrator {
		t.Fatalf("child did not inherit issue tools from its main session: %+v, %v", created.Session, err)
	}
	first.Orchestrator = false
	_, err = owner.sessions.CreateSession(ctx, connect.NewRequest(first))
	wantCode(t, err, connect.CodeAlreadyExists)
}
