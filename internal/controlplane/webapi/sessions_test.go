package webapi_test

import (
	"errors"
	"strings"
	"sync"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/storetest"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

// recordingWaker records Wake calls as "session:REASON,REASON".
type recordingWaker struct {
	mu    sync.Mutex
	calls []string
}

func (w *recordingWaker) Wake(id string, reasons ...circusv1.WorkerEvent_Nudge_Reason) {
	names := make([]string, len(reasons))
	for i, r := range reasons {
		names[i] = strings.TrimPrefix(r.String(), "REASON_")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls = append(w.calls, id+":"+strings.Join(names, ","))
}

// take returns the calls since the last take.
func (w *recordingWaker) take() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	calls := w.calls
	w.calls = nil
	return calls
}

func (c *client) createSession(t *testing.T, req *circusv1.CreateSessionRequest) (*circusv1.Session, error) {
	t.Helper()
	if req.Config == nil {
		req.Config = &circusv1.SessionConfig{}
	}
	if req.Config.Model == "" {
		req.Config.Model = testModel
	}
	resp, err := c.sessions.CreateSession(t.Context(), connect.NewRequest(req))
	if err != nil {
		return nil, err
	}
	return resp.Msg.Session, nil
}

func (c *client) mustSession(t *testing.T, projectID string) *circusv1.Session {
	t.Helper()
	s, err := c.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: uuid.NewString(), ProjectId: projectID})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func (c *client) send(t *testing.T, sessionID, clientMsgID, text string) (*circusv1.SendMessageResponse, error) {
	t.Helper()
	resp, err := c.sessions.SendMessage(t.Context(), connect.NewRequest(&circusv1.SendMessageRequest{SessionId: sessionID, ClientMsgId: clientMsgID, Text: text}))
	if err != nil {
		return nil, err
	}
	return resp.Msg, nil
}

func (c *client) getSession(t *testing.T, id string) *circusv1.Session {
	t.Helper()
	resp, err := c.sessions.GetSession(t.Context(), connect.NewRequest(&circusv1.GetSessionRequest{SessionId: id}))
	if err != nil {
		t.Fatal(err)
	}
	return resp.Msg
}

// lease gives the session's lease to a worker of the session owner and
// returns its fence.
func (h *harness) lease(t *testing.T, sessionID string) store.Fence {
	t.Helper()
	ctx := t.Context()
	now := h.clock.Load()
	if _, err := h.st.GetIdentity(ctx, store.KindWorker, "w1"); errors.Is(err, store.ErrNotFound) {
		if err := h.st.CreateIdentity(ctx, store.Identity{ID: "w1", Kind: store.KindWorker, UserID: h.owner.ID, Name: "worker", MachineID: "machine", CreatedAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	h.leaseProvider(t, "w1")
	r, err := h.st.AcquireLease(ctx, store.LeaseRequest{SessionID: sessionID, WorkerID: "w1", BootID: "boot", ConnID: "conn", Now: now, ExpiresAt: now + 3_600_000, Fresh: true})
	if err != nil {
		t.Fatal(err)
	}
	return store.Fence{SessionID: sessionID, Epoch: r.Lease.Epoch, WorkerID: "w1", BootID: "boot", ConnID: "conn", Now: now}
}

// leaseProvider gives worker a Claude Code provider that offers testModel
// unless it chose one already.
func (h *harness) leaseProvider(t *testing.T, worker string) {
	t.Helper()
	ctx := t.Context()
	agents, err := h.st.ListWorkerAgents(ctx, worker)
	if err != nil {
		t.Fatal(err)
	}
	if a, _ := agents.Get(store.AgentClaudeCode); a.ProviderID != "" {
		return
	}
	const id = "lease-provider"
	p, err := h.st.GetProvider(ctx, h.owner.ID, id, h.clock.Load())
	if errors.Is(err, store.ErrNotFound) {
		var sealed []byte
		sealed, err = h.box.Seal(id, providers.Secrets{Key: "sk-lease"})
		if err != nil {
			t.Fatal(err)
		}
		p, err = h.st.CreateProvider(ctx, store.Provider{ID: id, UserID: h.owner.ID, Name: "Lease provider", Kind: store.ProviderKindClaudeCode,
			Credential: store.ProviderCredentialAPI, Scheme: store.ProviderSchemeXAPIKey, SonnetModel: testModel, Secrets: sealed, CreatedAt: h.clock.Load(), UpdatedAt: h.clock.Load()})
	}
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := h.st.SetWorkerProviderModels(ctx, worker, id, p.UpdatedAt, "test", []store.OfferedModel{{ModelID: testModel, SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts}, {ModelID: "claude-opus-5-5", SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts}}, h.clock.Load()); err != nil || !ok {
		t.Fatalf("report lease model: %v, %v", ok, err)
	}
	if _, err := h.st.SetWorkerAgentProvider(ctx, h.owner.ID, worker, store.AgentClaudeCode, id); err != nil {
		t.Fatal(err)
	}
}

// startTurn makes the session running with a worker's STARTED report.
func (h *harness) startTurn(t *testing.T, f store.Fence, localSeq int64) {
	t.Helper()
	if _, err := h.st.ReportTurn(t.Context(), f, store.TurnReport{LocalSeq: localSeq, Phase: store.TurnStarted, Origin: store.TurnFromInput, At: h.clock.Load()}); err != nil {
		t.Fatal(err)
	}
}

// requestApproval records a pending approval the way the worker link does.
func (h *harness) requestApproval(t *testing.T, f store.Fence, id string) {
	t.Helper()
	now := h.clock.Load()
	_, err := h.st.RequestApproval(t.Context(), f, store.Approval{
		ApprovalID: id, ToolUseID: "tu-" + id, Tool: "bash", DeviceID: "d1", MatchKey: strings.Repeat("a", 63) + id[len(id)-1:],
		Display: "rm -rf build", Reason: "outside the project", CreatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
}

// events reads the session's stored view events.
func (h *harness) events(t *testing.T, id string) []store.SessionEvent {
	t.Helper()
	page, err := h.st.ReadEvents(t.Context(), store.EventFilter{SessionID: id, Limit: store.MaxPageSize, MaxBytes: store.MaxTranscriptPageBytes})
	if err != nil {
		t.Fatal(err)
	}
	return page.Events
}

// foreignSession gives another Web user a project, device and session.
func (h *harness) foreignSession(t *testing.T, webUser, projectID, sessionID string) {
	t.Helper()
	now := h.clock.Load()
	if _, err := h.st.CreateProject(t.Context(), store.Project{ID: projectID, UserID: webUser, Name: projectID, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	deviceID := webUser + "-device"
	if err := h.st.CreateIdentity(t.Context(), store.Identity{Kind: store.KindDevice, ID: deviceID, UserID: webUser, Name: "desk", MachineID: deviceID, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.CreateSession(t.Context(), store.Session{ID: sessionID, ClientRequestID: sessionID, UserID: webUser, ProjectID: projectID, ClaudeSessionID: "claude-" + sessionID, DeviceID: deviceID, CreatedAt: now, UpdatedAt: now, LastActivityAt: now}, 100); err != nil {
		t.Fatal(err)
	}
}

// TestSessionAuthorization calls every RPC as another Web user on the super
// user's session (or its project or approval): each answers NOT_FOUND and
// changes nothing. Every call site of the ownership check has a case here
// that would succeed, or fail differently, without it.
func TestSessionAuthorization(t *testing.T) {
	h, super := newHarness(t)
	ctx := t.Context()
	p, sess := sessionSetup(t, h, super)
	id := sess.SessionId
	if _, err := super.send(t, id, "m1", "hello"); err != nil {
		t.Fatal(err)
	}
	fence := h.lease(t, id)
	h.startTurn(t, fence, 1)
	h.requestApproval(t, fence, "ap1")
	before := super.getSession(t, id)
	eventsBefore := len(h.events(t, id))
	h.waker.take()

	bob := h.signIn(t, "bob", "bob@example.com")
	h.foreignSession(t, "bob", "bob-project", "bob-session")
	notFound := func(what string, err error) {
		t.Helper()
		if connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("%s: %v, want NOT_FOUND", what, err)
		}
	}
	_, err := bob.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "foreign-project", ProjectId: p.ProjectId})
	notFound("CreateSession", err)
	_, err = bob.send(t, id, "m2", "from bob")
	notFound("SendMessage", err)
	_, err = bob.sessions.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: id}))
	notFound("GetSession", err)
	_, err = bob.sessions.UpdateSession(ctx, connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Title: proto.String("bob's")}))
	notFound("UpdateSession", err)
	_, err = bob.sessions.ListApprovals(ctx, connect.NewRequest(&circusv1.ListApprovalsRequest{SessionId: id}))
	notFound("ListApprovals", err)
	_, err = bob.sessions.ResolveApproval(ctx, connect.NewRequest(&circusv1.ResolveApprovalRequest{ApprovalId: "ap1", Approve: true}))
	notFound("ResolveApproval", err)
	_, err = bob.sessions.Interrupt(ctx, connect.NewRequest(&circusv1.InterruptRequest{SessionId: id}))
	notFound("Interrupt", err)
	_, err = bob.sessions.DeleteSession(ctx, connect.NewRequest(&circusv1.DeleteSessionRequest{SessionId: id}))
	notFound("DeleteSession", err)
	_, err = bob.sessions.RecoverSession(ctx, connect.NewRequest(&circusv1.RecoverSessionRequest{SessionId: id, AcceptTranscriptGap: true}))
	notFound("RecoverSession", err)
	stream, err := bob.sessions.WatchSession(ctx, connect.NewRequest(&circusv1.WatchSessionRequest{SessionId: id}))
	if err == nil {
		if stream.Receive() {
			t.Fatalf("WatchSession sent %v to another user", stream.Msg())
		}
		err = stream.Err()
		stream.Close()
	}
	notFound("WatchSession", err)
	_, err = bob.sessions.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{ProjectId: p.ProjectId}))
	notFound("ListSessions with the project", err)
	// Unfiltered lists hold only the caller's sessions.
	list, err := bob.sessions.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil || len(list.Msg.Sessions) != 1 || list.Msg.Sessions[0].SessionId != "bob-session" {
		t.Fatalf("bob's list = %v, %v", list, err)
	}
	list, err = super.sessions.ListSessions(ctx, connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil || len(list.Msg.Sessions) != 1 || list.Msg.Sessions[0].SessionId != id {
		t.Fatalf("super's list = %v, %v", list, err)
	}
	_, err = super.sessions.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: "bob-session"}))
	notFound("super reading bob's session", err)

	after := super.getSession(t, id)
	if after.State != before.State || after.Title != before.Title || after.LastActivityAtUnixMs != before.LastActivityAtUnixMs || after.PendingApprovalCount != 1 {
		t.Fatalf("session changed: %v, was %v", after, before)
	}
	if n := len(h.events(t, id)); n != eventsBefore {
		t.Fatalf("events: %d, was %d", n, eventsBefore)
	}
	s, err := h.st.GetSession(ctx, id, h.clock.Load())
	if err != nil || s.InterruptTurnNo != 0 {
		t.Fatalf("interrupt level = %v, %v", s.InterruptTurnNo, err)
	}
	wantCalls(t, "wakes", h.waker.take())
	if h.bus.Watchers() != 0 {
		t.Fatalf("watchers = %d", h.bus.Watchers())
	}
}

func TestSessionUnauthenticated(t *testing.T) {
	h, _ := newHarness(t)
	anonymous := h.browser(t)
	_, err := anonymous.sessions.ListSessions(t.Context(), connect.NewRequest(&circusv1.ListSessionsRequest{}))
	wantCode(t, err, connect.CodeUnauthenticated)
	stream, err := anonymous.sessions.WatchSession(t.Context(), connect.NewRequest(&circusv1.WatchSessionRequest{SessionId: "x"}))
	if err == nil {
		stream.Receive()
		err = stream.Err()
	}
	wantCode(t, err, connect.CodeUnauthenticated)
}

func TestSessionIDArguments(t *testing.T) {
	_, super := newHarness(t)
	ctx := t.Context()
	long := strings.Repeat("x", store.MaxIDBytes+1)
	_, err := super.sessions.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = super.sessions.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: long}))
	wantField(t, err, connect.CodeInvalidArgument, "session_id")
	_, err = super.sessions.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: "missing"}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = super.sessions.ResolveApproval(ctx, connect.NewRequest(&circusv1.ResolveApprovalRequest{ApprovalId: long}))
	wantField(t, err, connect.CodeInvalidArgument, "approval_id")
	_, err = super.sessions.ResolveApproval(ctx, connect.NewRequest(&circusv1.ResolveApprovalRequest{ApprovalId: "missing"}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "no-project"})
	wantCode(t, err, connect.CodeNotFound)
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "missing-project", ProjectId: "missing"})
	wantCode(t, err, connect.CodeNotFound)
}

func TestCreateSessionLocations(t *testing.T) {
	h, super := newHarness(t)
	h.addSessionCatalog(t)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	h.device(t, "d2", "spare", "linux")
	p := super.mustCreate(t, "Project", loc("box", "/work"), loc("box", ""), loc("spare", "/srv"))

	first, err := super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "first", ProjectId: p.ProjectId, Config: &circusv1.SessionConfig{Model: "claude-opus-5-5", PermissionMode: "acceptEdits"}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := first.Config
	if first.ProjectId != p.ProjectId || first.State != circusv1.Session_STATE_IDLE || cfg.Device != "box" || cfg.Model != "claude-opus-5-5" || cfg.PermissionMode != "acceptEdits" ||
		cfg.Cwd != "/work" || first.LastActivityAtUnixMs != h.clock.Load() || first.Title != "" {
		t.Fatalf("first session = %v", first)
	}
	// A location without a path starts in the project's default directory,
	// and becomes the project's last used location without changing it.
	second, err := super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "second", ProjectId: p.ProjectId, LocationIndex: new(uint32(1))})
	if err != nil {
		t.Fatal(err)
	}
	if got := second.Config.Cwd; got != "~/circus/projects/"+p.ProjectId {
		t.Fatalf("default cwd = %q", got)
	}
	resp, err := super.projects.GetProject(ctx, connect.NewRequest(&circusv1.GetProjectRequest{ProjectId: p.ProjectId}))
	if err != nil || resp.Msg.Project.LastUsedLocation != 1 || resp.Msg.Project.UpdatedAtUnixMs != p.UpdatedAtUnixMs {
		t.Fatalf("project after create = %v, %v", resp, err)
	}
	third := super.mustSession(t, p.ProjectId)
	if third.Config.Cwd != second.Config.Cwd {
		t.Fatalf("last used location not used: %v", third.Config)
	}
	got := super.getSession(t, first.SessionId)
	if got.Config.Device != "box" || got.Config.Cwd != "/work" || got.Config.Model != "claude-opus-5-5" {
		t.Fatalf("GetSession config = %v", got.Config)
	}

	// Arguments.
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "bad-index", ProjectId: p.ProjectId, LocationIndex: new(uint32(3))})
	wantField(t, err, connect.CodeInvalidArgument, "location_index")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "device", ProjectId: p.ProjectId, Config: &circusv1.SessionConfig{Device: "box"}})
	wantField(t, err, connect.CodeInvalidArgument, "config.device")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "cwd", ProjectId: p.ProjectId, Config: &circusv1.SessionConfig{Cwd: "/"}})
	wantField(t, err, connect.CodeInvalidArgument, "config.cwd")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "model", ProjectId: p.ProjectId, Config: &circusv1.SessionConfig{Model: strings.Repeat("m", 257)}})
	wantField(t, err, connect.CodeInvalidArgument, "config.model")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "permission-mode", ProjectId: p.ProjectId, Config: &circusv1.SessionConfig{PermissionMode: strings.Repeat("m", 129)}})
	wantField(t, err, connect.CodeInvalidArgument, "config.permission_mode")
	// Plan mode is refused: its ExitPlanMode is disallowed.
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "plan-mode", ProjectId: p.ProjectId, Config: &circusv1.SessionConfig{PermissionMode: "plan"}})
	wantField(t, err, connect.CodeInvalidArgument, "config.permission_mode")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "unknown-worker", ProjectId: p.ProjectId, PinnedWorkerId: new("nobody")})
	wantField(t, err, connect.CodeInvalidArgument, "pinned_worker_id")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "long-worker", ProjectId: p.ProjectId, PinnedWorkerId: new(strings.Repeat("w", 129))})
	wantField(t, err, connect.CodeInvalidArgument, "pinned_worker_id")
	if err := h.st.CreateIdentity(ctx, store.Identity{ID: "w1", Kind: store.KindWorker, UserID: h.owner.ID, Name: "worker", MachineID: "m", CreatedAt: h.clock.Load()}); err != nil {
		t.Fatal(err)
	}
	pinned, err := super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "pinned", ProjectId: p.ProjectId, PinnedWorkerId: new("w1")})
	if err != nil || pinned.PinnedWorkerId != "w1" {
		t.Fatalf("pinned = %v, %v", pinned, err)
	}

	// A revoked device's location refuses new sessions.
	if _, err := h.st.DeleteIdentity(ctx, store.KindDevice, "d2", h.clock.Load()); err != nil {
		t.Fatal(err)
	}
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "revoked", ProjectId: p.ProjectId, LocationIndex: new(uint32(2))})
	wantField(t, err, connect.CodeFailedPrecondition, "location_index")
	// A device taking the revoked one's name is another machine.
	h.device(t, "d3", "spare", "linux")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "revoked", ProjectId: p.ProjectId, LocationIndex: new(uint32(2))})
	wantField(t, err, connect.CodeFailedPrecondition, "location_index")

	// A project without locations.
	empty := super.mustCreate(t, "Empty")
	_, err = super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "empty-project", ProjectId: empty.ProjectId})
	wantField(t, err, connect.CodeFailedPrecondition, "location_index")

	// A Web user without devices.
	bob := h.signIn(t, "bob", "bob@example.com")
	own := bob.mustCreate(t, "Bob's")
	_, err = bob.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "empty-project", ProjectId: own.ProjectId})
	wantField(t, err, connect.CodeFailedPrecondition, "location_index")

	// Every created session is owned by the Web user.
	for _, s := range []*circusv1.Session{first, second, third, pinned} {
		stored, err := h.st.GetSession(ctx, s.SessionId, h.clock.Load())
		if err != nil || stored.UserID != h.owner.ID || stored.DeviceID != "d1" || stored.ProjectID != p.ProjectId {
			t.Fatalf("stored %v, %v", stored, err)
		}
	}
	wantCalls(t, "wakes", h.waker.take())
}

func (h *harness) makeReadOnly(t *testing.T, id string) {
	t.Helper()
	ctx := t.Context()
	l, err := h.st.GetLease(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if !l.Live(h.clock.Load()) {
		h.lease(t, id)
	}
	if err := storetest.MakeReadOnly(ctx, h.st, id, h.clock.Load()); err != nil {
		t.Fatal(err)
	}
}
func wantCalls(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("%s = %q, want %q", what, got, want)
	}
}

// addSessionCatalog supplies a live off-device Claude Code model report.
func (h *harness) addSessionCatalog(t *testing.T, extra ...string) {
	t.Helper()
	const worker, provider = "catalog-worker", "lease-provider"
	h.addWorker(t, localWorker{id: worker, machine: "m-catalog", provider: true})
	h.setWorkerOnline(worker, true)
	p, err := h.st.GetProvider(t.Context(), h.owner.ID, provider, h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	models := []store.OfferedModel{{ModelID: testModel, SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts}, {ModelID: "claude-opus-5-5", SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts}}
	for _, model := range extra {
		models = append(models, store.OfferedModel{ModelID: model, SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts})
	}
	if ok, err := h.st.SetWorkerProviderModels(t.Context(), worker, provider, p.UpdatedAt, "test", models, h.clock.Load()); err != nil || !ok {
		t.Fatalf("report session models: %v, %v", ok, err)
	}
}

func (h *harness) setWorkerOnline(worker string, online bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.workers[worker] = online
}

// sessionSetup gives the super user a device "box" (d1) and a project with
// the locations box:/work and box's default directory, and creates one
// session there through the API.
func sessionSetup(t *testing.T, h *harness, super *client, models ...string) (*circusv1.Project, *circusv1.Session) {
	t.Helper()
	h.addSessionCatalog(t, models...)
	h.device(t, "d1", "box", "linux")
	p := super.mustCreate(t, "Project", loc("box", "/work"), loc("box", ""))
	return p, super.mustSession(t, p.ProjectId)
}

// testModel is the model createSession chooses when the request names
// none: the one the provider of h.lease offers.
const testModel = providertest.Model

// createSession creates a session, choosing testModel when req names no
// model (it sets it on req).

func TestRecoverColdGapNotifiesStorageScheduler(t *testing.T) {
	h, browser := newHarness(t)
	_, s := sessionSetup(t, h, browser)
	ctx := t.Context()
	now := h.clock.Load()
	id := s.GetSessionId()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	f := h.lease(t, id)
	_, err := h.st.AppendTranscript(ctx, f, store.TranscriptBatch{BatchSeq: 1, Entries: []store.TranscriptEntry{{UUID: "old", JSON: []byte(`"old history"`)}}},
		store.TranscriptQuota{MaxEntryBytes: store.MaxTranscriptPageBytes, MaxSessionBytes: store.DefaultMaxTranscriptBytes})
	must(err)
	// Even an expired holder must settle before pack can delete its rows.
	h.clock.Store(now + 3_600_001)
	candidates, err := h.st.ListColdCandidates(ctx, store.StorageActive, h.clock.Load(), nil, 10)
	must(err)
	if len(candidates) != 0 {
		t.Fatalf("expired holder remained eligible for packing: %v", candidates)
	}
	_, err = h.st.SettleSession(ctx, id, h.clock.Load())
	must(err)
	candidates, err = h.st.ListColdCandidates(ctx, store.StorageActive, h.clock.Load(), nil, 10)
	must(err)
	if len(candidates) != 1 {
		t.Fatal("settled fixture was not eligible to pack")
	}
	key := store.LibraryObjectKey{UserID: h.owner.ID, SHA256: strings.Repeat("a", 64)}
	_, err = h.st.StageLibraryObject(ctx, store.LibraryObject{LibraryObjectKey: key, Size: 1, StoredSize: 1, Encoding: store.LibraryRaw}, now)
	must(err)
	ok, err := h.st.PackSession(ctx, candidates[0], key, 1, h.clock.Load(), false)
	must(err)
	if !ok {
		t.Fatal("could not pack the fixture")
	}
	packed := candidates[0]
	packed.Stage, packed.Pack = store.StoragePacked, key.SHA256
	ok, err = h.st.BreakSessionPack(ctx, packed, h.clock.Load())
	must(err)
	if !ok {
		t.Fatal("could not mark the fixture broken")
	}
	h.sched.take()
	_, err = browser.sessions.RecoverSession(ctx, connect.NewRequest(&circusv1.RecoverSessionRequest{SessionId: id, AcceptTranscriptGap: true}))
	must(err)
	usage, err := h.st.UserTranscriptBytes(ctx, h.owner.ID)
	must(err)
	recovered, err := h.st.GetSession(ctx, id, h.clock.Load())
	must(err)
	if usage != 0 || recovered.TranscriptBytes != 0 || recovered.StorageStage != store.StorageActive {
		t.Fatalf("accepted gap retained cold charge or stage: %d %d %s", usage, recovered.TranscriptBytes, recovered.StorageStage)
	}
	if got := h.sched.take(); len(got) != 1 || got[0] != h.owner.ID {
		t.Fatalf("quota release did not notify the scheduler: %v", got)
	}
}

func TestSendMessageAttachmentValidation(t *testing.T) {
	h, c := newHarness(t)
	_, session := sessionSetup(t, h, c)
	for _, ids := range [][]string{{"lib_private"}, {"att_missing"}, {"bad"}, make([]string, 11)} {
		_, err := c.sessions.SendMessage(t.Context(), connect.NewRequest(&circusv1.SendMessageRequest{SessionId: session.GetSessionId(), ClientMsgId: "msg", Text: "test", AttachmentIds: ids}))
		if connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("invalid attachments = %v", err)
		}
	}
	key := store.LibraryObjectKey{UserID: h.owner.ID, SHA256: strings.Repeat("a", 64)}
	now := h.clock.Load()
	if _, err := h.st.StageLibraryObject(t.Context(), store.LibraryObject{LibraryObjectKey: key, Encoding: store.LibraryRaw}, now); err != nil {
		t.Fatal(err)
	}
	item, err := h.st.CreateAttachmentFile(t.Context(), session.GetSessionId(), store.LibraryItem{ID: "att_meta", UserID: key.UserID, Name: strings.Repeat("x", 255), Kind: store.LibraryFile, FileCount: 1, SHA256: key.SHA256, CreatedAt: now}, store.DefaultUserStorageQuota)
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.sessions.SendMessage(t.Context(), connect.NewRequest(&circusv1.SendMessageRequest{SessionId: session.GetSessionId(), ClientMsgId: "large", Text: strings.Repeat("x", store.MaxEventPayloadBytes-256), AttachmentIds: []string{item.ID}}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument || fieldOf(err) != "attachment_ids" {
		t.Fatalf("oversized metadata = %v, field %s", err, fieldOf(err))
	}
	if events := h.events(t, session.GetSessionId()); len(events) != 0 {
		t.Fatalf("rejected messages published %v", events)
	}
}
