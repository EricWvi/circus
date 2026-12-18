package controlplane_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
)

type agentLease struct {
	identity             *pb.SessionReply_Identity
	orchestrator, issues bool
	call                 fakeworker.AgentRequester
	release              func(context.Context) error
}

type agentHarness struct {
	*harness
	api                         circusv1connect.SessionServiceClient
	provider                    circusv1connect.ProviderServiceClient
	machines                    circusv1connect.MachineServiceClient
	project, worker, providerID string
	parent                      *pb.Session
	leases                      chan agentLease
	daemon                      *wire.Link

	box auth.Enrollment
}

func newAgentHarness(t *testing.T, online bool) *agentHarness {
	t.Helper()
	return newAgentHarnessWithConfig(t, online, controlplane.Config{})
}

func newAgentHarnessWithConfig(t *testing.T, online bool, cfg controlplane.Config) *agentHarness {
	t.Helper()
	h := newServer(t, cfg, nil)
	ctx := wait.Ctx(t)
	var token string
	for line := range strings.SplitSeq(h.logs.String(), "\n") {
		var rec struct{ URL string }
		if json.Unmarshal([]byte(line), &rec) == nil && rec.URL != "" {
			u, _ := url.Parse(rec.URL)
			token = u.Query().Get("token")
		}
	}
	jar, err := cookiejar.New(nil)
	checkAgentTest(t, err)
	browser := &http.Client{Jar: jar}
	t.Cleanup(browser.CloseIdleConnections)
	who, err := circusv1connect.NewAuthServiceClient(browser, h.base).Setup(ctx, connect.NewRequest(&pb.SetupRequest{
		Token: token, Email: "admin@example.com", Password: "password-123", DisplayName: "Agent Owner",
	}))
	checkAgentTest(t, err)
	owner := who.Msg.GetUser().GetUserId()
	box := h.enrollBox(t, ctx, owner, time.Now())
	var daemon *wire.Link
	if online {
		daemon = attachAgentDaemon(t, h.base, box)
	}
	enrollToken, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, time.Now())
	checkAgentTest(t, err)
	w, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: enrollToken, Kind: store.KindWorker, Name: "worker", MachineID: "m1"}, time.Now())
	checkAgentTest(t, err)
	provider := circusv1connect.NewProviderServiceClient(browser, h.base)
	machines := circusv1connect.NewMachineServiceClient(browser, h.base)
	providerID := providertest.Use(ctx, t, provider, machines, "Default provider", w.Identity.ID)
	projects := circusv1connect.NewProjectServiceClient(browser, h.base)
	p, err := projects.CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Agents", Locations: []*pb.Project_Location{{Device: "box", Path: "/work/project"}},
	}))
	checkAgentTest(t, err)
	projectID := p.Msg.GetProject().GetProjectId()
	_, err = projects.UpdateProject(ctx, connect.NewRequest(&pb.UpdateProjectRequest{ProjectId: projectID,
		ExpectedUpdatedAtUnixMs: new(p.Msg.GetProject().GetUpdatedAtUnixMs()), SetupScript: new("echo setup")}))
	checkAgentTest(t, err)
	api := circusv1connect.NewSessionServiceClient(browser, h.base)
	leases := make(chan agentLease, 32)
	workerCtx, stop := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(workerCtx, fakeworker.Options{MaxSessions: 16, StreamDelay: time.Millisecond,
			Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
			Credential: credfile.File{ControlPlaneURL: h.base, Role: credfile.RoleWorker, PrincipalID: w.Identity.ID, Token: w.Token},
			AgentOps: func(_ string, l *pb.SessionReply_Lease, request fakeworker.AgentRequester, release func(context.Context) error) {
				leases <- agentLease{identity: l.GetIdentity(), orchestrator: l.GetOrchestrator(), issues: l.GetIssues(), call: request, release: release}
			},
		})
	}()
	t.Cleanup(func() {
		stop()
		if err := wait.Recv(t, done); err != nil && !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	})
	wait.For(t, func() bool {
		agents, err := h.st.ListWorkerAgents(t.Context(), w.Identity.ID)
		a, ok := agents.Get(store.AgentClaudeCode)
		if err != nil || !ok || !a.Runs() {
			return false
		}
		p, err := h.st.GetProvider(ctx, owner, providerID, time.Now().UnixMilli())
		return err == nil && p.OffersOn(w.Identity.ID, providertest.Model, "")
	})
	main, err := api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ClientRequestId: "main", Orchestrator: true,
		ProjectId: projectID, Config: providertest.Config()}))
	checkAgentTest(t, err)
	_, err = api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{
		SessionId: main.Msg.GetSession().GetSessionId(), ClientMsgId: "main-input", Text: "start",
	}))
	checkAgentTest(t, err)
	return &agentHarness{harness: h, api: api, provider: provider, machines: machines, project: projectID, worker: w.Identity.ID,
		providerID: providerID, parent: main.Msg.GetSession(), leases: leases, daemon: daemon, box: box}
}

func attachAgentDaemon(t *testing.T, base string, box auth.Enrollment) *wire.Link {
	t.Helper()
	link := connectAgentDaemon(t, base, box)
	msg, err := link.Receive(wait.Ctx(t))
	checkAgentTest(t, err)
	if msg.(*pb.DaemonDownlink).GetListJobs() == nil {
		t.Fatalf("expected job sync, got %v", msg)
	}
	sendAgentJobSnapshot(t, link)
	return link
}

func sendAgentJobSnapshot(t *testing.T, link *wire.Link) {
	t.Helper()
	checkAgentTest(t, link.Send(wait.Ctx(t), &pb.DaemonUplink{Payload: &pb.DaemonUplink_JobSnapshot{JobSnapshot: &pb.JobSnapshot{}}}))
}

func connectAgentDaemon(t *testing.T, base string, box auth.Enrollment) *wire.Link {
	t.Helper()
	ctx := wait.Ctx(t)
	ws := "ws://" + strings.TrimPrefix(base, "http://") + "/v1/link/daemon"
	conn, _, err := wire.DialWebSocket(ctx, ws, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + box.Token}}})
	checkAgentTest(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	_, opts, err := wire.DialHello(ctx, conn, wire.DaemonUplink, &pb.Hello{
		ProtocolVersion: wire.ProtocolVersion, BootId: "agent-test-daemon", Features: []string{wire.FeaturePrepareWorkspace},
	}, box.Identity.ID, wire.Options{})
	checkAgentTest(t, err)
	link, err := wire.New(conn, wire.DaemonSide, opts)
	checkAgentTest(t, err)
	t.Cleanup(func() { _ = link.Close() })
	return link
}

func checkAgentTest(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (h *agentHarness) dispatch(t *testing.T, name string) *pb.DeviceCall {
	t.Helper()
	ctx := wait.Ctx(t)
	for {
		m, err := h.daemon.Receive(ctx)
		checkAgentTest(t, err)
		call := m.(*pb.DaemonDownlink).GetDispatchCall().GetCall()
		if call == nil {
			continue
		}
		if req := call.GetCheckDirectory(); req.GetCwd() != name || req.GetStartDirectory() != "/work/project" {
			t.Fatalf("unexpected directory check %v", call)
		}
		return call
	}
}

func (h *agentHarness) checked(t *testing.T, call *pb.DeviceCall, result *pb.CheckDirectoryResult) {
	t.Helper()
	checkAgentTest(t, h.daemon.Send(wait.Ctx(t), &pb.DaemonUplink{Payload: &pb.DaemonUplink_Result{Result: &pb.DeviceResult{
		CallId: call.GetCallId(), Output: &pb.ToolOutput{},
		Detail: &pb.DeviceResult_CheckDirectory{CheckDirectory: result},
	}}}))
}

func startAgentRequest(t *testing.T, lease agentLease, r *pb.AgentRequest) <-chan *pb.AgentReply {
	t.Helper()
	ctx := wait.Ctx(t)
	reply := make(chan *pb.AgentReply, 1)
	go func() {
		got, err := lease.call(ctx, r)
		if err != nil {
			t.Error(err)
		}
		reply <- got
	}()
	return reply
}

func agentRequest(t *testing.T, lease agentLease, r *pb.AgentRequest) *pb.AgentReply {
	t.Helper()
	got, err := lease.call(wait.Ctx(t), r)
	checkAgentTest(t, err)
	return got
}

func agentCreate(name, prompt string) *pb.AgentRequest {
	return &pb.AgentRequest{Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{
		Name: name, Cwd: name, Prompt: prompt, Model: providertest.Model,
	}}}
}

func agentSend(name, text string, interrupt bool) *pb.AgentRequest {
	return &pb.AgentRequest{Op: &pb.AgentRequest_Send_{Send: &pb.AgentRequest_Send{Name: name, Text: text, Interrupt: interrupt}}}
}

func readyAgent(name string) *pb.CheckDirectoryResult {
	return &pb.CheckDirectoryResult{Path: "/work/project/" + name}
}

func (h *agentHarness) waitSession(t *testing.T, id string, test func(store.Session) bool) {
	t.Helper()
	wait.For(t, func() bool {
		s, err := h.st.GetSession(t.Context(), id, time.Now().UnixMilli())
		return err == nil && test(s)
	})
}

func (h *agentHarness) waitNote(t *testing.T, status, text string) {
	t.Helper()
	want, tag := "<status>"+status+"</status>", "agent_stopped"
	wait.For(t, func() bool {
		p, err := h.st.ReadEvents(t.Context(), store.EventFilter{
			SessionID: h.parent.SessionId, Limit: store.MaxPageSize, MaxBytes: store.MaxTranscriptPageBytes,
		})
		if err != nil {
			return false
		}
		for _, event := range p.Events {
			if event.Kind == "USER" && strings.Contains(string(event.Payload), tag) &&
				strings.Contains(string(event.Payload), want) && strings.Contains(string(event.Payload), text) {
				return true
			}
		}
		return false
	})
}

func TestAgentSessionLifecycleThroughWorkerLink(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	if !main.orchestrator || main.issues || main.identity.GetSessionName() != h.parent.GetName() || main.identity.GetUserName() != "Agent Owner" {
		t.Fatalf("main lease identity = %v", main.identity)
	}
	const name = "brave-otter-test"
	pending := startAgentRequest(t, main, agentCreate(name, "agent first input"))
	call := h.dispatch(t, name)
	h.checked(t, call, readyAgent(name))
	created := wait.Recv(t, pending).GetCreated()
	if created.GetAgent().GetPath() != readyAgent(name).Path {
		t.Fatalf("Create reply = %v", created)
	}
	id := created.GetSessionId()
	child := wait.Recv(t, h.leases)
	if child.orchestrator || child.issues || child.identity.GetParentSessionName() != h.parent.GetName() || child.identity.GetSessionName() != name {
		t.Fatalf("agent lease identity = %v", child.identity)
	}
	list := &pb.AgentRequest{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}}
	if got := agentRequest(t, child, list).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_NOT_ALLOWED || got.GetMessage() != "This session does not run agents." {
		t.Fatalf("agent List code = %v", got)
	}
	h.waitNote(t, "completed", "agent first input")
	read := &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: name}}}
	if got := agentRequest(t, main, read).GetTranscript(); got.GetTurn() != 1 || !strings.Contains(got.GetText(), "agent first input") {
		t.Fatalf("Read reply = %v", got)
	}
	if got := agentRequest(t, main, list).GetAgents().GetAgents(); len(got) != 1 || got[0].GetName() != name || got[0].GetTurnCount() != 1 || got[0].GetProviderName() != "Default provider" {
		t.Fatalf("List reply = %v", got)
	}
	usage := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}}
	if got := agentRequest(t, main, usage).GetUsage().GetEntries(); !slices.ContainsFunc(got, func(e *pb.AgentReply_Usage_Entry) bool {
		return e.GetAgent() == pb.AgentKind_AGENT_KIND_CLAUDE_CODE && e.GetModelId() == providertest.Model && len(e.GetWindows()) != 0
	}) {
		t.Fatalf("Usage reply = %v", got)
	}
	ctx := wait.Ctx(t)
	l, err := h.api.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{ProjectId: h.project}))
	checkAgentTest(t, err)
	if len(l.Msg.Sessions) != 1 || l.Msg.Sessions[0].SessionId != h.parent.SessionId {
		t.Fatalf("main list = %v", l.Msg)
	}
	l, err = h.api.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{ParentSessionId: h.parent.SessionId, Archived: true, ProjectId: "ignored"}))
	checkAgentTest(t, err)
	if entries := l.Msg.GetSessions(); len(entries) != 1 || entries[0].GetSessionId() != id || entries[0].GetUnread() {
		t.Fatalf("children list = %v", l.Msg)
	}
	if cwd := l.Msg.Sessions[0].GetConfig().GetCwd(); cwd != readyAgent(name).GetPath() {
		t.Fatalf("child config = %v", l.Msg.Sessions[0].GetConfig())
	}
	_, err = h.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: id, ClientMsgId: "rejected", Text: "no"}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("user SendMessage to agent = %v", err)
	}
	_, err = h.api.SetSessionsArchived(ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{SessionIds: []string{id}, Archived: true}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("archive agent = %v", err)
	}
	if got := agentRequest(t, main, agentSend(name, "/fake slow 30", false)); got.GetOk() == nil {
		t.Fatalf("Send = %v", got)
	}
	h.waitSession(t, id, func(s store.Session) bool { return s.State == store.SessionRunning && s.TurnCount == 2 })
	if got := agentRequest(t, main, agentSend(name, "redirected", true)); got.GetOk() == nil {
		t.Fatalf("Send with interrupt = %v", got)
	}
	h.waitNote(t, "completed", "redirected")
	h.requireNoAgentNote(t, "stopped")
	h.requireNoAgentNote(t, "interrupted")
	if got := agentRequest(t, main, agentSend(name, "/fake slow 30", false)); got.GetOk() == nil {
		t.Fatalf("Send = %v", got)
	}
	h.waitSession(t, id, func(s store.Session) bool { return s.State == store.SessionRunning && s.TurnCount == 4 })
	if got := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Stop_{Stop: &pb.AgentRequest_Stop{Name: name}}}); got.GetOk() == nil {
		t.Fatalf("Stop = %v", got)
	}
	h.waitNote(t, "stopped", name)
	shutdown := &pb.AgentRequest{Op: &pb.AgentRequest_Shutdown_{Shutdown: &pb.AgentRequest_Shutdown{Name: name}}}
	for range 2 {
		if got := agentRequest(t, main, shutdown); got.GetOk() == nil {
			t.Fatalf("Shutdown = %v", got)
		}
	}
	h.waitSession(t, id, func(s store.Session) bool { return s.State == store.SessionReadOnly && s.AgentInfo.ShutdownAt != 0 })
	if got := agentRequest(t, main, agentSend(name, "no", false)).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_SHUT_DOWN || got.GetMessage() != "Agent "+name+" has been shut down." {
		t.Fatalf("Send after Shutdown = %v", got)
	}
	_, err = h.api.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: h.parent.SessionId}))
	checkAgentTest(t, err)
	if _, err := h.st.GetSession(ctx, id, time.Now().UnixMilli()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("agent still visible after parent deletion: %v", err)
	}
}

func TestAgentCreateDeviceRevokedDuringCheck(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	const name = "revoked-device"
	pending := startAgentRequest(t, main, agentCreate(name, "unused"))
	call := h.dispatch(t, name)
	// Model a successful result already read by the gateway. Credential
	// revalidation can close the socket as soon as the deletion commits.
	deliver := controlplane.DeviceResultHandler(t.Context(), h.srv, h.box.Identity.ID)
	if deliver == nil {
		t.Fatal("missing daemon connection")
	}
	deleted, err := h.st.DeleteIdentity(t.Context(), store.KindDevice, h.box.Identity.ID, time.Now().UnixMilli())
	checkAgentTest(t, err)
	if !deleted {
		t.Fatal("device was already deleted")
	}
	checkAgentTest(t, deliver(&pb.DeviceResult{
		CallId: call.GetCallId(), Output: &pb.ToolOutput{},
		Detail: &pb.DeviceResult_CheckDirectory{CheckDirectory: readyAgent(name)},
	}))
	if got := wait.Recv(t, pending); got.GetRejected().GetCode() != pb.AgentReply_Rejected_CODE_DEVICE_UNAVAILABLE {
		t.Fatalf("creation after revocation: %v", got)
	}
	if _, err := h.st.GetAgentSession(t.Context(), h.parent.SessionId, name, time.Now().UnixMilli()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("agent after revocation: %v", err)
	}
}

func TestAgentCreateOffline(t *testing.T) {
	t.Run("offline", func(t *testing.T) {
		h := newAgentHarness(t, false)
		lease := wait.Recv(t, h.leases)
		for range 2 {
			if got := agentRequest(t, lease, agentCreate("offline", "prompt")).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_DEVICE_UNAVAILABLE || got.GetMessage() != "The device for main session "+h.parent.GetName()+" is offline." {
				t.Fatalf("offline Create = %v", got)
			}
		}
	})
}
func TestAgentPlacementAndBusyLimit(t *testing.T) {
	h := newAgentHarness(t, true)
	lease := wait.Recv(t, h.leases)
	ctx := wait.Ctx(t)
	owner := h.box.Identity.UserID
	token, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, time.Now())
	checkAgentTest(t, err)
	spare, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: "spare", MachineID: "elsewhere"}, time.Now())
	checkAgentTest(t, err)
	other := providertest.Use(ctx, t, h.provider, h.machines, "Other provider", spare.Identity.ID)
	providertest.Report(ctx, t, h.st, owner, spare.Identity.ID, other, providertest.Model)
	providertest.HoldWorkerSlot(ctx, t, h.api, h.base, spare, h.project)
	const spareModel = "spare-model"
	providertest.Report(ctx, t, h.st, owner, spare.Identity.ID, other, spareModel)
	create := func(name, model string) string {
		t.Helper()
		req := agentCreate(name, "queued prompt")
		req.GetCreate().Model = model
		r := startAgentRequest(t, lease, req)
		h.checked(t, h.dispatch(t, name), readyAgent(name))
		got := wait.Recv(t, r)
		if got.GetCreated() == nil {
			t.Fatalf("Create %s = %v", name, got)
		}
		return got.GetCreated().GetSessionId()
	}
	reason := func(id string, want pb.QueueReason) {
		t.Helper()
		wait.For(t, func() bool {
			got, err := h.api.GetSession(t.Context(), connect.NewRequest(&pb.GetSessionRequest{SessionId: id}))
			return err == nil && got.Msg.GetQueueReason() == want
		})
	}
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool {
		return s.State == store.SessionIdle && s.TurnCount == 1 && s.LastTurnOutcome == store.TurnCompleted
	})
	_, err = h.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: h.parent.SessionId, ClientMsgId: "hold-main-lease", Text: "/fake slow 30"}))
	checkAgentTest(t, err)
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.State == store.SessionRunning && s.TurnCount == 2 })
	idle := create("idle-target", providertest.Model)
	if child := wait.Recv(t, h.leases); child.identity.GetSessionName() != "idle-target" {
		t.Fatalf("unexpected idle target lease: %v", child.identity)
	}
	h.waitSession(t, idle, func(s store.Session) bool { return s.State == store.SessionIdle && s.TurnCount == 1 })
	fullProvider := providertest.Spec("Default provider", "sk-test-key")
	fullProvider.ProviderId, fullProvider.MaxSessions = h.providerID, 1
	_, err = h.provider.UpdateProvider(ctx, connect.NewRequest(&pb.UpdateProviderRequest{Provider: fullProvider}))
	checkAgentTest(t, err)
	wait.For(t, func() bool {
		p, err := h.st.GetProvider(ctx, owner, h.providerID, time.Now().UnixMilli())
		return err == nil && p.OffersOn(h.worker, providertest.Model, "")
	})
	full := create("full-provider", providertest.Model)
	reason(full, pb.QueueReason_QUEUE_REASON_PROVIDER_FULL)
	waiting := create("worker-full", spareModel)
	reason(waiting, pb.QueueReason_QUEUE_REASON_WORKERS_FULL)
	for i := 2; i < store.MaxBusyAgents; i++ {
		create(fmt.Sprintf("queued-%d", i), spareModel)
	}
	pending := startAgentRequest(t, lease, agentCreate("one-too-many", "prompt"))
	h.checked(t, h.dispatch(t, "one-too-many"), readyAgent("one-too-many"))
	if got := wait.Recv(t, pending).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_LIMIT || got.GetMessage() != "The main session has reached its limit of 8 busy agents." {
		t.Fatalf("Create beyond busy limit = %v", got)
	}
	if got := agentRequest(t, lease, agentSend("idle-target", "starts a new turn", false)).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_LIMIT || got.GetMessage() != "The main session has reached its limit of 8 busy agents." {
		t.Fatalf("Send to idle agent at limit = %v", got)
	}
	if got := agentRequest(t, lease, agentSend("worker-full", "to a queued agent", false)); got.GetOk() == nil {
		t.Fatalf("Send to busy agent at limit = %v", got)
	}
	providertest.Choose(wait.Ctx(t), t, h.machines, h.worker, other)
	h.waitSession(t, full, func(s store.Session) bool {
		return s.LeaseProviderID == other && s.State == store.SessionIdle && s.TurnCount == 1
	})
	if entries := agentRequest(t, lease, &pb.AgentRequest{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}}).GetAgents().GetAgents(); !slices.ContainsFunc(entries, func(e *pb.AgentReply_Agents_Entry) bool {
		return e.GetSessionId() == waiting && e.GetProviderName() == ""
	}) {
		t.Fatalf("an agent waiting for a worker should have no provider: %v", entries)
	}
}

func TestAgentReadPagingErrorAndArchive(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	const name = "long-reply"
	text := strings.Repeat("é", 18000)
	req := startAgentRequest(t, main, agentCreate(name, text))
	h.checked(t, h.dispatch(t, name), readyAgent(name))
	id := wait.Recv(t, req).GetCreated().GetSessionId()
	if id == "" {
		t.Fatal("no agent created")
	}
	h.waitNote(t, "completed", "[truncated:")
	read := &pb.AgentRequest_Read{Name: name, Turn: 1}
	var rendered strings.Builder
	for pages := 0; ; pages++ {
		got := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: read}}).GetTranscript()
		if got.GetTurn() != 1 || len(got.GetText()) > 32<<10 || pages >= 16 {
			t.Fatalf("invalid read page %d, turn %d, bytes %d", pages, got.GetTurn(), len(got.GetText()))
		}
		rendered.WriteString(got.GetText())
		read.PageToken = got.GetNextPageToken()
		if read.PageToken == "" {
			if pages == 0 {
				t.Fatal("large turn fit in a single page")
			}
			break
		}
	}
	if !strings.Contains(rendered.String(), text) {
		t.Fatal("read pages did not reconstruct the message")
	}
	if got := agentRequest(t, main, agentSend(name, "/fake error", false)); got.GetOk() == nil {
		t.Fatalf("Send error request = %v", got)
	}
	h.waitNote(t, "error", "scripted worker error")
	if got := agentRequest(t, main, agentSend(name, "/fake ratelimit", false)); got.GetOk() == nil {
		t.Fatalf("Send error result request = %v", got)
	}
	h.waitNote(t, "error", "You've hit your 5-hour limit")
	if got := agentRequest(t, main, agentSend(name, "/fake slow 30", false)); got.GetOk() == nil {
		t.Fatalf("Send archive request = %v", got)
	}
	h.waitSession(t, id, func(s store.Session) bool { return s.State == store.SessionRunning && s.TurnCount == 4 })
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.State == store.SessionIdle })
	parent, err := h.st.GetSession(t.Context(), h.parent.SessionId, time.Now().UnixMilli())
	checkAgentTest(t, err)
	_, err = h.api.SetSessionsArchived(wait.Ctx(t), connect.NewRequest(&pb.SetSessionsArchivedRequest{
		SessionIds: []string{h.parent.GetSessionId()}, Archived: true,
	}))
	checkAgentTest(t, err)
	h.waitSession(t, id, func(s store.Session) bool {
		return s.State == store.SessionIdle && s.LastTurnOutcome == store.TurnStopped
	})
	h.requireNoAgentNote(t, "stopped")
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool {
		return s.ArchivedAt != 0 && s.TurnCount == parent.TurnCount && s.State == store.SessionIdle
	})
	_, err = h.api.SendMessage(wait.Ctx(t), connect.NewRequest(&pb.SendMessageRequest{
		SessionId: h.parent.SessionId, ClientMsgId: "after-archive", Text: "take held notifications",
	}))
	checkAgentTest(t, err)
	h.waitNote(t, "stopped", name)
}

func TestAgentArchivedNoteStartsTurnOnUnarchive(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	const name = "archive-agent"
	reply := startAgentRequest(t, main, agentCreate(name, "/fake slow 30"))
	h.checked(t, h.dispatch(t, name), readyAgent(name))
	id := wait.Recv(t, reply).GetCreated().GetSessionId()
	if id == "" {
		t.Fatal("no agent created")
	}
	h.waitSession(t, id, func(s store.Session) bool { return s.State == store.SessionRunning })
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.State == store.SessionIdle && s.TurnCount == 1 })
	_, err := h.api.SetSessionsArchived(wait.Ctx(t), connect.NewRequest(&pb.SetSessionsArchivedRequest{
		SessionIds: []string{h.parent.SessionId}, Archived: true,
	}))
	checkAgentTest(t, err)
	h.waitSession(t, id, func(s store.Session) bool {
		return s.State == store.SessionIdle && s.LastTurnOutcome == store.TurnStopped
	})
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool {
		return s.ArchivedAt != 0 && s.State == store.SessionIdle && s.TurnCount == 1
	})
	h.requireNoAgentNote(t, "stopped")
	_, err = h.api.SetSessionsArchived(wait.Ctx(t), connect.NewRequest(&pb.SetSessionsArchivedRequest{
		SessionIds: []string{h.parent.SessionId},
	}))
	checkAgentTest(t, err)
	h.waitNote(t, "stopped", name)
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.ArchivedAt == 0 && s.TurnCount == 2 })
}

func TestAgentCreateUnwatchAndOperationLimit(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	type pending struct {
		cancel context.CancelFunc
		reply  chan error
		call   *pb.DeviceCall
	}
	open := make([]pending, 0, 4)
	for i := range 4 {
		name := fmt.Sprintf("checking-%d", i)
		ctx, cancel := context.WithCancel(wait.Ctx(t))
		t.Cleanup(cancel)
		reply := make(chan error, 1)
		go func() {
			_, err := main.call(ctx, agentCreate(name, "prompt"))
			reply <- err
		}()
		open = append(open, pending{cancel, reply, h.dispatch(t, name)})
	}
	usage := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}}
	if got := agentRequest(t, main, usage).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_LIMIT || got.GetMessage() != "Too many requests in progress." {
		t.Fatalf("fifth in-flight operation = %v", got)
	}
	unwatch := func(r pending) {
		t.Helper()
		r.cancel()
		if err := wait.Recv(t, r.reply); !errors.Is(err, context.Canceled) {
			t.Fatalf("Unwatched creation = %v", err)
		}
	}
	unwatch(open[0])
	// The canceled request queues Unwatch before it returns. Send another
	// Create immediately, with the other three still waiting.
	const replacement = "replacement-create"
	fifth := startAgentRequest(t, main, agentCreate(replacement, "prompt"))
	h.checked(t, h.dispatch(t, replacement), readyAgent(replacement))
	if got := wait.Recv(t, fifth); got.GetCreated() == nil {
		t.Fatalf("Create immediately after Unwatch = %v", got)
	}
	for _, r := range open[1:] {
		unwatch(r)
	}
	// A successful short operation confirms the ordered Unwatches reached the server.
	wait.For(t, func() bool {
		got, err := main.call(t.Context(), usage)
		return err == nil && got.GetUsage() != nil
	})
	for _, r := range open {
		h.checked(t, r.call, &pb.CheckDirectoryResult{Error: "missing"})
	}
	h.requireNoAgentNote(t, "start_failed")
}

func TestAgentNormalSendAndShutdownRunning(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	const name = "running-agent"
	r := startAgentRequest(t, main, agentCreate(name, "/fake slow 30"))
	h.checked(t, h.dispatch(t, name), readyAgent(name))
	id := wait.Recv(t, r).GetCreated().GetSessionId()
	h.waitSession(t, id, func(s store.Session) bool { return s.State == store.SessionRunning && s.TurnCount == 1 })
	if got := agentRequest(t, main, agentSend(name, "adjust the existing task", false)); got.GetOk() == nil {
		t.Fatalf("normal Send = %v", got)
	}
	h.waitSession(t, id, func(s store.Session) bool {
		return s.State == store.SessionRunning && s.TurnCount == 1 && s.InterruptTurnNo == 0
	})
	shutdown := &pb.AgentRequest{Op: &pb.AgentRequest_Shutdown_{Shutdown: &pb.AgentRequest_Shutdown{Name: name}}}
	if got := agentRequest(t, main, shutdown); got.GetOk() == nil {
		t.Fatalf("Shutdown = %v", got)
	}
	wait.For(t, func() bool {
		lease, err := h.st.GetLease(t.Context(), id)
		return err == nil && lease.WorkerID == ""
	})
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.State == store.SessionIdle && s.TurnCount == 1 })
	_, err := h.api.SendMessage(wait.Ctx(t), connect.NewRequest(&pb.SendMessageRequest{
		SessionId: h.parent.SessionId, ClientMsgId: "after-shutdown", Text: "shutdown delivery barrier",
	}))
	checkAgentTest(t, err)
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.TurnCount >= 2 && s.State == store.SessionIdle })
	h.requireNoAgentNote(t, "stopped")
	h.requireNoAgentNote(t, "interrupted")
}

func TestAgentWorkerLossNotifiesMainSession(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	const name = "losing-agent"
	req := startAgentRequest(t, main, agentCreate(name, "/fake crash"))
	h.checked(t, h.dispatch(t, name), readyAgent(name))
	id := wait.Recv(t, req).GetCreated().GetSessionId()
	if id == "" {
		t.Fatal("agent was not created")
	}
	h.waitNote(t, "interrupted", name)
}

func (h *agentHarness) agentNoteText(t *testing.T, status string) string {
	t.Helper()
	p, err := h.st.ReadEvents(t.Context(), store.EventFilter{
		SessionID: h.parent.SessionId, Limit: store.MaxPageSize, MaxBytes: store.MaxTranscriptPageBytes,
	})
	checkAgentTest(t, err)
	want := "<status>" + status + "</status>"
	for _, event := range p.Events {
		if event.Kind != "USER" || !strings.Contains(string(event.Payload), "agent_stopped") {
			continue
		}
		var eventText struct {
			Message struct{ Content string }
		}
		if json.Unmarshal(event.Payload, &eventText) == nil && strings.Contains(eventText.Message.Content, want) {
			return eventText.Message.Content
		}
		if strings.Contains(string(event.Payload), want) {
			return string(event.Payload)
		}
	}
	return ""
}

func (h *agentHarness) requireNoAgentNote(t *testing.T, status string) {
	t.Helper()
	if note := h.agentNoteText(t, status); note != "" {
		t.Fatalf("unexpected %s note: %s", status, note)
	}
}

func TestAgentReadBoundsAndToolText(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	const name = "bounded-read"
	const prompt = "/fake slow 30"
	r := startAgentRequest(t, main, agentCreate(name, prompt))
	h.checked(t, h.dispatch(t, name), readyAgent(name))
	id := wait.Recv(t, r).GetCreated().GetSessionId()
	// The worker reports the turn start before it appends the prompt.
	// Keep that prompt ahead of the synthetic events in the transcript.
	h.waitSession(t, id, func(s store.Session) bool {
		if s.State != store.SessionRunning {
			return false
		}
		p, err := h.st.ReadEvents(t.Context(), store.EventFilter{
			SessionID: id, Limit: store.MaxPageSize, MaxBytes: store.MaxTranscriptPageBytes,
		})
		checkAgentTest(t, err)
		return slices.ContainsFunc(p.Events, func(event store.SessionEvent) bool {
			return event.Kind == "USER" && strings.Contains(string(event.Payload), prompt)
		})
	})
	appendEvents := func(n int, kind string, payload []byte) {
		t.Helper()
		for n > 0 {
			events := make([]store.EventInput, min(n, store.MaxEventBatch))
			for i := range events {
				events[i] = store.EventInput{Kind: kind, At: time.Now().UnixMilli(), Payload: payload}
			}
			got, err := h.st.AppendEvents(t.Context(), id, nil, events, store.DefaultMaxViewBytes)
			checkAgentTest(t, err)
			if len(got.Seqs) != len(events) || got.Seqs[len(got.Seqs)-1] == 0 {
				t.Fatalf("events not stored: %v", got)
			}
			n -= len(events)
		}
	}
	appendEvents(2001, "SYSTEM", []byte(`{}`))
	large := []byte(`{"unused":"` + strings.Repeat("x", (256<<10)-13) + `"}`)
	appendEvents(17, "SYSTEM", large)
	appendEvents(1, "ASSISTANT", []byte(`{"message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"`+strings.Repeat("x", 5000)+`"}}]}}`))
	read := &pb.AgentRequest_Read{Name: name}
	for page := 0; page < 3; page++ {
		got := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: read}}).GetTranscript()
		if got == nil {
			t.Fatal("missing transcript")
		}
		if page < 2 {
			if got.GetNextPageToken() == "" || len(got.GetText()) > 512 || strings.Contains(got.GetText(), "[tool]") {
				t.Fatalf("scan budget did not yield page %d: %v", page, got)
			}
		} else {
			line, ok := strings.CutPrefix(got.GetText(), "[tool] ")
			if !ok || len(line) != 257 || !strings.HasPrefix(line, "Bash ") || got.GetNextPageToken() != "" {
				t.Fatalf("tool output length = %d, transcript prefix %.100s", len(line), got.GetText())
			}
		}
		read.PageToken = got.GetNextPageToken()
	}
}

func TestAgentCreateWaitEndsWithMainLease(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool {
		return s.State == store.SessionIdle && s.TurnCount == 1
	})
	const name = "expired-create"
	r := startAgentRequest(t, main, agentCreate(name, "unused"))
	call := h.dispatch(t, name)
	checkAgentTest(t, main.release(wait.Ctx(t)))
	if got := wait.Recv(t, r); got.GetFenced() == nil {
		t.Fatalf("Create after release = %v", got)
	}
	h.checked(t, call, readyAgent(name))
	if _, err := h.st.GetAgentSession(t.Context(), h.parent.SessionId, name, time.Now().UnixMilli()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("agent after lease release: %v", err)
	}
}
