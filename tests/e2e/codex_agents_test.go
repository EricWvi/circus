//go:build e2e && linux

package e2e

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakedaemon"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

func createCodexAPIProvider(t *testing.T, providers circusv1connect.ProviderServiceClient, key string) string {
	return createNamedCodexAPIProvider(t, providers, "Codex API", key)
}

func createNamedCodexAPIProvider(t *testing.T, providers circusv1connect.ProviderServiceClient, name, key string) string {
	t.Helper()
	res, err := providers.CreateProvider(testwait.Ctx(t), connect.NewRequest(&pb.CreateProviderRequest{Provider: &pb.Provider{
		Name: name, Kind: pb.Provider_KIND_CODEX,
		Credential: &pb.Provider_CodexApiKey_{CodexApiKey: &pb.Provider_CodexApiKey{Key: key}},
	}}))
	must(t, err)
	return res.Msg.GetProvider().GetProviderId()
}

func selectCodexProvider(t *testing.T, machines circusv1connect.MachineServiceClient, workerID, providerID string) {
	t.Helper()
	_, err := machines.SetWorkerAgentProvider(testwait.Ctx(t), connect.NewRequest(&pb.SetWorkerAgentProviderRequest{
		WorkerId: workerID, Agent: pb.AgentKind_AGENT_KIND_CODEX, ProviderId: providerID,
	}))
	must(t, err)
}

func codexWorkerAgent(t *testing.T, ctx context.Context, machines circusv1connect.MachineServiceClient, workerID string) *pb.WorkerAgent {
	t.Helper()
	res, err := machines.ListWorkers(ctx, connect.NewRequest(&pb.ListWorkersRequest{}))
	must(t, err)
	for _, worker := range res.Msg.GetWorkers() {
		if worker.GetWorkerId() == workerID && worker.GetOnline() {
			for _, agent := range worker.GetAgents() {
				if agent.GetStatus().GetAgent() == pb.AgentKind_AGENT_KIND_CODEX {
					return agent
				}
			}
		}
	}
	return nil
}

type fakeCodexStack struct {
	*daemonAgentStack
	machines  circusv1connect.MachineServiceClient
	providers circusv1connect.ProviderServiceClient
}

func newFakeCodexStack(t *testing.T, opts fakeworker.Options) *fakeCodexStack {
	t.Helper()
	opts.EnableCodex = true
	stack := newDaemonAgentStackWithWorker(t, opts)
	s := &fakeCodexStack{
		daemonAgentStack: stack,
		machines:         circusv1connect.NewMachineServiceClient(stack.browser, stack.h.base),
		providers:        circusv1connect.NewProviderServiceClient(stack.browser, stack.h.base),
	}
	s.waitWorker(t, s.h.worker.PrincipalID)
	return s
}

func (s *fakeCodexStack) waitWorker(t *testing.T, id string) {
	t.Helper()
	ctx := testwait.Ctx(t)
	testwait.For(t, func() bool {
		return agentRuns(codexWorkerAgent(t, ctx, s.machines, id))
	})
}

func (s *fakeCodexStack) apiProvider(t *testing.T, worker string) string {
	t.Helper()
	id := createCodexAPIProvider(t, s.providers, "sk-fake-codex")
	selectCodexProvider(t, s.machines, worker, id)
	s.waitProvider(t, id, func(p *pb.Provider) bool {
		return len(workerModelList(p, worker)) == 2
	})
	return id
}

func (s *fakeCodexStack) chatProvider(t *testing.T, worker, name string, success chan<- string) string {
	t.Helper()
	ctx := testwait.Ctx(t)
	res, err := s.providers.CreateProvider(ctx, connect.NewRequest(&pb.CreateProviderRequest{Provider: &pb.Provider{
		Name: name, Kind: pb.Provider_KIND_CODEX,
		Credential: &pb.Provider_CodexChatgpt_{CodexChatgpt: &pb.Provider_CodexChatgpt{WorkerId: worker}},
	}}))
	must(t, err)
	id := res.Msg.GetProvider().GetProviderId()
	selectCodexProvider(t, s.machines, worker, id)
	login, err := s.providers.StartCodexLogin(ctx, connect.NewRequest(&pb.StartCodexLoginRequest{ProviderId: id}))
	must(t, err)
	loginID := login.Msg.GetLogin().GetLoginId()
	testwait.For(t, func() bool {
		res, err := s.providers.GetCodexLogin(ctx, connect.NewRequest(&pb.GetCodexLoginRequest{ProviderId: id, LoginId: loginID}))
		must(t, err)
		return res.Msg.GetLogin().GetState() == pb.CodexLogin_STATE_AWAITING_USER
	})
	success <- loginID
	s.waitProvider(t, id, func(p *pb.Provider) bool { return len(workerModelList(p, worker)) == 2 })
	return id
}

func (s *fakeCodexStack) waitProvider(t *testing.T, id string, ready func(*pb.Provider) bool) *pb.Provider {
	t.Helper()
	ctx := testwait.Ctx(t)
	var provider *pb.Provider
	testwait.For(t, func() bool {
		res, err := s.providers.GetProvider(ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: id}))
		must(t, err)
		provider = res.Msg.GetProvider()
		return ready(provider)
	})
	return provider
}

func codexCreate(name, prompt, model string, fast bool) *pb.AgentRequest {
	return &pb.AgentRequest{Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{
		Name: name, Prompt: prompt, Model: model, Effort: "low", Fast: fast,
	}}}
}

func codexResult(t *testing.T, event *pb.SessionEvent) (reply, failure string, usage store.TurnUsage) {
	t.Helper()
	var result struct {
		Result     string
		IsError    bool `json:"is_error"`
		Errors     []string
		DurationMs int64 `json:"duration_ms"`
		Usage      struct {
			InputTokens  int64 `json:"input_tokens"`
			OutputTokens int64 `json:"output_tokens"`
		}
	}
	must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &result))
	if result.IsError != (len(result.Errors) > 0) {
		t.Fatalf("inconsistent Codex result: %v", event)
	}
	return result.Result, strings.Join(result.Errors, "\n"), store.TurnUsage{
		InputTokens: result.Usage.InputTokens, OutputTokens: result.Usage.OutputTokens, DurationMs: result.DurationMs,
	}
}

func TestFakeWorkerCodexAgentWithDaemon(t *testing.T) {
	s := newFakeCodexStack(t, fakeworker.Options{})
	providerID := s.apiProvider(t, s.h.worker.PrincipalID)
	dir := t.TempDir()
	initAgentRepo(t, dir)
	releaseSetup := agentSetupGate(t, dir)
	a := s.open(t, dir, `read -r _ <>"$CIRCUS_PROJECT_DIR/setup-gate"`)
	start := func(req *pb.AgentRequest) (*sessionBrowser, *sessionWatch) {
		t.Helper()
		type answer struct {
			reply *pb.AgentReply
			err   error
		}
		// agent_create waits for daemon preparation. Observe the child before
		// unblocking preparation so the watch sees its ephemeral deltas.
		done := make(chan answer, 1)
		ctx := testwait.Ctx(t)
		go func() {
			reply, err := a.request(ctx, req)
			done <- answer{reply: reply, err: err}
		}()
		name := req.GetCreate().GetName()
		var child *sessionBrowser
		testwait.For(t, func() bool {
			list, err := a.main.api.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{ParentSessionId: a.main.id}))
			must(t, err)
			for _, agent := range list.Msg.GetSessions() {
				if agent.GetName() == name && agent.GetAgent().GetPreparing() {
					child = a.session(agent.GetSessionId())
					return true
				}
			}
			return false
		})
		watch := child.watch(0)
		logOnFailure(t, watch)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		releaseSetup()
		res := testwait.Recv(t, done)
		must(t, res.err)
		if res.reply.GetCreated().GetSessionId() != child.id {
			t.Fatalf("agent_create = %v, want session %s", res.reply, child.id)
		}
		return child, watch
	}
	const name, prompt = "codex-agent", "Inspect the checkout"
	child, watch := start(codexCreate(name, prompt, fakeworker.CodexModel, true))

	events := durableUntil(t, watch, turnResult)
	reply, failure, usage := codexResult(t, events[len(events)-1])
	if reply != "You said:\n\n> "+prompt || failure != "" || usage.InputTokens <= 0 || usage.OutputTokens <= 0 {
		t.Fatalf("Codex result = %q, error = %q, usage = %+v", reply, failure, usage)
	}
	var itemTypes, deltaMethods []string
	var started bool
	var inputs int
	for _, event := range watch.all {
		switch event.GetKind() {
		case pb.SessionEvent_KIND_TURN_STARTED:
			started = true
		case pb.SessionEvent_KIND_USER:
			if !started {
				t.Fatal("Codex USER arrived before TURN_STARTED")
			}
			inputs++
		case pb.SessionEvent_KIND_CODEX_ITEM:
			itemTypes = append(itemTypes, eventString(t, event, "type"))
		case pb.SessionEvent_KIND_CODEX_DELTA:
			if !event.GetEphemeral() {
				t.Fatalf("durable Codex delta: %v", event)
			}
			deltaMethods = append(deltaMethods, eventString(t, event, "method"))
		}
	}
	if inputs != 1 {
		t.Fatalf("Codex USER events = %d, want 1", inputs)
	}
	if !slices.Equal(itemTypes, []string{"commandExecution", "fileChange", "agentMessage"}) ||
		!slices.Equal(deltaMethods, []string{"item/commandExecution/outputDelta", "item/agentMessage/delta"}) {
		t.Fatalf("Codex items = %v, delta methods = %v", itemTypes, deltaMethods)
	}

	a.note(name, "completed", "<result>"+reply+"</result>")
	state := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if state.GetTurnCount() != 1 || state.GetPinnedWorkerId() != "" || state.GetLeaseWorkerId() != s.h.worker.PrincipalID ||
		!state.GetConfig().GetLocal() || state.GetLeaseProviderId() != providerID {
		t.Fatalf("Codex session after its turn = %v", state)
	}
	stored, err := s.h.st.GetSession(a.main.ctx, child.id, time.Now().UnixMilli())
	must(t, err)
	if stored.CodexThreadID == "" {
		t.Fatal("Codex thread ID was not recorded")
	}
	lease, err := s.h.st.GetLease(a.main.ctx, child.id)
	must(t, err)
	recovery, err := s.h.st.GetRecovery(a.main.ctx, store.Fence{
		SessionID: child.id, Epoch: lease.Epoch, WorkerID: lease.WorkerID, BootID: lease.BootID, ConnID: lease.ConnID,
		Now: time.Now().UnixMilli(),
	})
	must(t, err)
	if len(recovery.Inputs) != 0 {
		t.Fatal("delivered Codex input still needs recovery")
	}
	turns, err := s.h.st.ListTurns(a.main.ctx, store.TurnFilter{SessionID: child.id, Limit: 2})
	must(t, err)
	if len(turns) != 1 || turns[0].Usage != usage {
		t.Fatalf("stored turns = %v, want one turn with usage %+v", turns, usage)
	}
	list := a.call(&pb.AgentRequest{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}})
	if agents := list.GetAgents().GetAgents(); len(agents) != 1 ||
		agents[0].GetAgentKind() != pb.AgentKind_AGENT_KIND_CODEX ||
		agents[0].GetModel() != fakeworker.CodexModel || agents[0].GetEffort() != "low" ||
		!agents[0].GetFast() || agents[0].GetAgent().GetFast().GetState() != pb.FastState_STATE_ON {
		t.Fatalf("agent_list = %v", list)
	}
	read := a.call(&pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: name, Turn: 1}}})
	transcript := read.GetTranscript()
	if transcript.GetTurn() != 1 || transcript.GetNextPageToken() != "" {
		t.Fatalf("session_read = %v", read)
	}
	for _, text := range []string{"User: " + prompt, "[tool] command pwd", agentWorktree(dir, name),
		"[tool] file change add codex.txt", "+hello from Codex", reply} {
		if !strings.Contains(transcript.GetText(), text) {
			t.Errorf("session_read lacks %q: %s", text, transcript.GetText())
		}
	}

	const failing = "codex-error"
	bad, errorWatch := start(codexCreate(failing, "/fake codex-error", fakeworker.CodexMiniModel, true))
	events = durableUntil(t, errorWatch, turnResult)
	if !slices.Contains(kinds(events), "CODEX_ERROR") {
		t.Fatalf("failed Codex turn events = %v", kinds(events))
	}
	reply, failure, _ = codexResult(t, events[len(events)-1])
	if reply != "" || failure != "scripted Codex error" {
		t.Fatalf("failed Codex result = %q, error = %q", reply, failure)
	}
	a.note(failing, "error", "<fast>off (model_unsupported)</fast>\n<result>"+failure+"</result>")
	fast := bad.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_ERROR).GetAgent().GetFast()
	if fast.GetState() != pb.FastState_STATE_OFF || fast.GetReason() != "model_unsupported" {
		t.Fatalf("fast state for standard tier model = %v", fast)
	}
}

func TestFakeWorkerCodexChatGPTLogin(t *testing.T) {
	success := make(chan string, 1)
	releases := make(chan func(context.Context) error, 2)
	s := newFakeCodexStack(t, fakeworker.Options{
		CodexLoginSuccess: success,
		AgentOps:          captureCodexRelease(releases),
	})
	res, err := s.providers.CreateProvider(testwait.Ctx(t), connect.NewRequest(&pb.CreateProviderRequest{Provider: &pb.Provider{
		Name: "Codex ChatGPT", Kind: pb.Provider_KIND_CODEX,
		Credential: &pb.Provider_CodexChatgpt_{CodexChatgpt: &pb.Provider_CodexChatgpt{WorkerId: s.h.worker.PrincipalID}},
	}}))
	must(t, err)
	id := res.Msg.GetProvider().GetProviderId()
	selectCodexProvider(t, s.machines, s.h.worker.PrincipalID, id)
	accountState := func(state pb.CodexAccount_State) func(*pb.Provider) bool {
		return func(p *pb.Provider) bool { return p.GetCodexChatgpt().GetAccount().GetState() == state }
	}
	s.waitProvider(t, id, accountState(pb.CodexAccount_STATE_NOT_LOGGED_IN))

	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	online := func(want bool) {
		t.Helper()
		req := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{Agents: []pb.AgentKind{pb.AgentKind_AGENT_KIND_CODEX}}}}
		usage := a.call(req).GetUsage()
		offered := slices.ContainsFunc(usage.GetEntries(), func(e *pb.AgentReply_Usage_Entry) bool {
			return e.GetModelId() == fakeworker.CodexModel && len(e.GetEfforts()) > 0
		})
		if usage == nil || offered != want {
			t.Fatalf("expected Codex model availability %t, got %v", want, usage)
		}
	}
	online(false)
	start := func() string {
		t.Helper()
		ctx := testwait.Ctx(t)
		res, err := s.providers.StartCodexLogin(ctx, connect.NewRequest(&pb.StartCodexLoginRequest{ProviderId: id}))
		must(t, err)
		attempt := res.Msg.GetLogin()
		loginID := attempt.GetLoginId()
		if loginID == "" || attempt.GetState() != pb.CodexLogin_STATE_STARTING {
			t.Fatalf("StartCodexLogin = %v", attempt)
		}
		watch, err := s.providers.WatchCodexLogin(ctx, connect.NewRequest(&pb.WatchCodexLoginRequest{ProviderId: id, LoginId: loginID}))
		must(t, err)
		defer func() { _ = watch.Close() }()
		for watch.Receive() {
			login := watch.Msg().GetLogin()
			if login.GetState() == pb.CodexLogin_STATE_STARTING {
				continue
			}
			if login.GetState() != pb.CodexLogin_STATE_AWAITING_USER || login.GetLoginId() != loginID ||
				login.GetVerificationUrl() == "" || login.GetUserCode() == "" || login.GetExpiresAtUnixMs() <= time.Now().UnixMilli() {
				t.Fatalf("unexpected device-code challenge state %s", login.GetState())
			}
			return loginID
		}
		t.Fatalf("login watch ended before device code: %v", watch.Err())
		return ""
	}
	waitLogin := func(loginID string, want pb.CodexLogin_State) {
		t.Helper()
		ctx := testwait.Ctx(t)
		testwait.For(t, func() bool {
			res, err := s.providers.GetCodexLogin(ctx, connect.NewRequest(&pb.GetCodexLoginRequest{ProviderId: id, LoginId: loginID}))
			must(t, err)
			login := res.Msg.GetLogin()
			if login.GetState() != want {
				return false
			}
			if login.GetUserCode() != "" || login.GetVerificationUrl() != "" {
				t.Fatal("finished Codex login still includes a device-code challenge")
			}
			return true
		})
	}
	completeLogin := func(loginID string) {
		t.Helper()
		success <- loginID
		waitLogin(loginID, pb.CodexLogin_STATE_SUCCEEDED)
		p := s.waitProvider(t, id, func(p *pb.Provider) bool {
			return accountState(pb.CodexAccount_STATE_LOGGED_IN)(p) && len(workerModelList(p, s.h.worker.PrincipalID)) == 2 && len(p.GetUsage().GetWindows()) == 2
		})
		windows := p.GetUsage().GetWindows()
		if windows[0].GetCodexLimitId() != "codex" || windows[0].GetDurationMinutes() != 300 ||
			windows[1].GetCodexLimitId() != "codex" || windows[1].GetDurationMinutes() != 10080 {
			t.Fatalf("Codex rate limits = %v", windows)
		}
		online(true)
	}

	canceled := start()
	online(false)
	_, err = s.providers.CancelCodexLogin(testwait.Ctx(t), connect.NewRequest(&pb.CancelCodexLoginRequest{ProviderId: id, LoginId: canceled}))
	must(t, err)
	waitLogin(canceled, pb.CodexLogin_STATE_CANCELED)
	online(false)
	completeLogin(start())

	const name = "chatgpt-agent"
	created := a.create(codexCreate(name, "Confirm the login", fakeworker.CodexModel, false))
	a.note(name, "completed", "Confirm the login")
	child := a.session(created.GetSessionId())
	held := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if held.GetLeaseProviderId() != id {
		t.Fatalf("agent lease provider = %q, want %q", held.GetLeaseProviderId(), id)
	}
	logout := connect.NewRequest(&pb.LogoutCodexRequest{ProviderId: id})
	if _, err := s.providers.LogoutCodex(testwait.Ctx(t), logout); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("LogoutCodex with a lease = %v, want failed precondition", err)
	}
	release := testwait.Recv(t, releases)
	must(t, release(testwait.Ctx(t)))
	loggedOut, err := s.providers.LogoutCodex(testwait.Ctx(t), connect.NewRequest(&pb.LogoutCodexRequest{ProviderId: id}))
	must(t, err)
	if p := loggedOut.Msg.GetProvider(); !accountState(pb.CodexAccount_STATE_NOT_LOGGED_IN)(p) ||
		len(p.GetUsage().GetWindows()) != 0 {
		t.Fatalf("provider after logout = %v", p)
	}
	s.waitProvider(t, id, func(p *pb.Provider) bool {
		return len(workerModelList(p, s.h.worker.PrincipalID)) == 0
	})
	requireAgentOK(t, a.send(name, "Continue after signing in", false))
	queued := waitCodexProviderQueue(child)
	if queued.GetTurnCount() != 1 {
		t.Fatalf("signed-out Codex agent started another turn: %v", queued)
	}
	loginID := start()
	waitCodexProviderQueue(child)
	completeLogin(loginID)
	a.note(name, "completed", "Continue after signing in")
	if final := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); final.GetTurnCount() != 2 {
		t.Fatalf("agent did not resume after signing in: %v", final)
	}
}

func waitCodexProviderQueue(child *sessionBrowser) *pb.Session {
	child.t.Helper()
	var state *pb.Session
	testwait.For(child.t, func() bool {
		res, err := child.api.GetSession(child.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: child.id}))
		must(child.t, err)
		state = res.Msg
		return state.GetState() == pb.Session_STATE_QUEUED &&
			state.GetQueueReason() == pb.QueueReason_QUEUE_REASON_NO_PROVIDER
	})
	return state
}

func TestFakeWorkerCodexRemotePlacement(t *testing.T) {
	h := newHarnessWithDaemon(t, false)
	device := connectWorkspaceDaemon(t, h, uuid.NewString(), wire.FeaturePrepareWorkspace, wire.FeatureRemoveWorkspace)
	credential, err := credfile.Load(filepath.Join(h.dir, "config/circus/daemon.json"))
	must(t, err)
	dir := t.TempDir()
	// Session cleanup still needs workspace replies after t.Context ends.
	daemonCtx, stopDaemon := context.WithCancel(context.Background())
	daemonDone := make(chan error, 1)
	echos := make(chan string, 8)
	go func() {
		echo := fakedaemon.CodexEcho{DeviceID: credential.PrincipalID, Echoed: func(line []byte) { echos <- string(line) }}
		for {
			msg, err := device.link.Receive(daemonCtx)
			if err != nil {
				daemonDone <- err
				return
			}
			m := msg.(*pb.DaemonDownlink)
			handled, err := echo.Handle(daemonCtx, m, device.link.Send)
			if !handled && err == nil {
				switch {
				case m.GetListJobs() != nil:
					err = device.link.Send(daemonCtx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_JobSnapshot{JobSnapshot: &pb.JobSnapshot{}}})
				case m.GetDispatchCall().GetCall().GetPrepareWorkspace().GetWorktree() != nil:
					call := m.GetDispatchCall().GetCall()
					result := workspaceResult(call.GetCallId(), filepath.Join(dir, "remote-worktree"), pb.PrepareWorkspaceResult_ACTION_WORKTREE_CREATED)
					result.GetPrepareWorkspace().Branch = "agent/remote-codex"
					result.GetPrepareWorkspace().BaseCommit = strings.Repeat("1", 40)
					err = device.link.Send(daemonCtx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_Result{Result: result}})
				case m.GetDispatchCall().GetCall().GetRemoveWorkspace() != nil:
					call := m.GetDispatchCall().GetCall()
					result := &pb.DeviceResult{CallId: call.CallId, Output: &pb.ToolOutput{},
						Detail: &pb.DeviceResult_RemoveWorkspace{RemoveWorkspace: &pb.RemoveWorkspaceResult{
							Outcome: pb.RemoveWorkspaceResult_OUTCOME_REMOVED, Path: call.GetRemoveWorkspace().GetPath(),
						}}}
					err = device.link.Send(daemonCtx, &pb.DaemonUplink{Payload: &pb.DaemonUplink_Result{Result: result}})
				default:
					if reply := ledgerReply(m); reply != nil {
						err = device.link.Send(daemonCtx, reply)
					}
				}
			}
			if err != nil {
				daemonDone <- err
				return
			}
		}
	}()
	t.Cleanup(func() {
		stopDaemon()
		if err := testwait.Recv(t, daemonDone); err != nil && !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	})
	stack := startDaemonAgentStack(t, h, fakeworker.Options{EnableCodex: true})
	s := &fakeCodexStack{daemonAgentStack: stack,
		machines:  circusv1connect.NewMachineServiceClient(stack.browser, h.base),
		providers: circusv1connect.NewProviderServiceClient(stack.browser, h.base)}
	ctx := testwait.Ctx(t)
	token, _, err := auth.CreateEnrollToken(ctx, s.h.st, s.h.user(), store.KindWorker, time.Hour, time.Now())
	must(t, err)
	enrolled, err := auth.Enroll(ctx, s.h.st, auth.EnrollRequest{
		Token: token, Kind: store.KindWorker, Name: "far", MachineID: "another-machine", OS: "linux", Arch: "amd64",
	}, time.Now())
	must(t, err)
	far := credfile.File{ControlPlaneURL: s.h.base, Role: credfile.RoleWorker, PrincipalID: enrolled.Identity.ID, Token: enrolled.Token}
	startFakeWorker(t, &harness{worker: far}, fakeworker.Options{EnableCodex: true})
	s.waitWorker(t, far.PrincipalID)
	s.apiProvider(t, far.PrincipalID)

	a := s.open(t, dir, "")
	const name = "remote-codex"
	const prompt = "Run on the remote execution device"
	created := a.create(codexCreate(name, prompt, fakeworker.CodexModel, false))
	child := a.session(created.GetSessionId())
	a.note(name, "completed", prompt)
	ran := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if ran.GetConfig().GetLocal() || ran.GetPinnedWorkerId() != "" || ran.GetLeaseWorkerId() != far.PrincipalID || ran.GetTurnCount() != 1 {
		t.Fatalf("expected one remote Codex turn on the selected worker: %v", ran)
	}
	for _, method := range []string{"initialize", "initialized", "exec/echo"} {
		line := testwait.Recv(t, echos)
		var rpc struct{ Method string }
		must(t, json.Unmarshal([]byte(line), &rpc))
		if rpc.Method != method {
			t.Fatalf("daemon saw %q, want %q", rpc.Method, method)
		}
	}
}

func captureCodexRelease(releases chan<- func(context.Context) error) func(string, *pb.SessionReply_Lease, fakeworker.AgentRequester, func(context.Context) error) {
	return func(_ string, lease *pb.SessionReply_Lease, _ fakeworker.AgentRequester, release func(context.Context) error) {
		if lease.GetConfig().GetAgent() == pb.AgentKind_AGENT_KIND_CODEX {
			select {
			case releases <- release:
			default:
			}
		}
	}
}

func TestFakeWorkerCodexMovesAfterQuotaExclusion(t *testing.T) {
	for _, anotherWorker := range []bool{false, true} {
		name := "same worker"
		if anotherWorker {
			name = "another worker"
		}
		t.Run(name, func(t *testing.T) {
			success := make(chan string, 1)
			releases := make(chan func(context.Context) error, 2)
			loaded := make(chan *pb.TranscriptEntry, 4)
			opts := fakeworker.Options{
				EnableCodex:       true,
				CodexLoginSuccess: success,
				AgentOps:          captureCodexRelease(releases),
				TranscriptLoaded: func(_ string, entry *pb.TranscriptEntry) {
					select {
					case loaded <- entry:
					default:
					}
				},
			}
			s := newFakeCodexStack(t, opts)
			ctx := testwait.Ctx(t)
			firstWorker := s.h.worker.PrincipalID
			first := s.chatProvider(t, firstWorker, "ChatGPT A", success)

			dir := t.TempDir()
			initAgentRepo(t, dir)
			a := s.open(t, dir, "")
			const agent, firstPrompt, secondPrompt = "movable-codex", "Remember the first turn", "Continue on provider B"
			created := a.create(codexCreate(agent, firstPrompt, fakeworker.CodexModel, false))
			child := a.session(created.GetSessionId())
			a.note(agent, "completed", firstPrompt)
			before := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
			if before.GetLeaseProviderId() != first || before.GetLeaseWorkerId() != firstWorker || before.GetTurnCount() != 1 ||
				!before.GetConfig().GetLocal() {
				t.Fatalf("first turn placement = %v", before)
			}
			release := testwait.Recv(t, releases)
			must(t, release(ctx))

			now := time.Now()
			provider, err := s.h.st.GetProvider(ctx, s.h.user(), first, now.UnixMilli())
			must(t, err)
			written, err := s.h.st.SetCodexProviderReport(ctx, provider, store.CodexProviderReport{Usage: &store.ProviderUsage{
				ObservedAt: now.UnixMilli(),
				Windows: []store.UsageWindow{{
					Name: "five_hour", CodexLimitID: "codex", DurationMinutes: 300, Utilization: 1,
					ResetsAt: now.Add(5 * time.Hour).UnixMilli(),
				}},
			}})
			must(t, err)
			if !written {
				t.Fatal("provider A quota update was not applied")
			}
			otherWorker := ""
			if anotherWorker {
				// A worker with an available provider on a machine of its
				// own (one worker runs per machine; another CIRCUS_INSTANCE
				// on this host would be one). The fake worker's Hello
				// reports no machine, so the enrolled one counts.
				token, _, err := auth.CreateEnrollToken(ctx, s.h.st, s.h.user(), store.KindWorker, time.Hour, time.Now())
				must(t, err)
				enrolled, err := auth.Enroll(ctx, s.h.st, auth.EnrollRequest{
					Token: token, Kind: store.KindWorker, Name: "other-machine", MachineID: "other-machine", OS: "linux", Arch: "amd64",
				}, time.Now())
				must(t, err)
				otherWorker = enrolled.Identity.ID
				cred := credfile.File{ControlPlaneURL: s.h.base, Role: credfile.RoleWorker, PrincipalID: otherWorker, Token: enrolled.Token}
				startFakeWorker(t, &harness{worker: cred}, opts)
				s.waitWorker(t, otherWorker)
				available := createNamedCodexAPIProvider(t, s.providers, "Codex API elsewhere", "sk-fake-codex")
				selectCodexProvider(t, s.machines, otherWorker, available)
				s.waitProvider(t, available, func(p *pb.Provider) bool { return len(workerModelList(p, otherWorker)) == 2 })
			}
			snapshot, err := s.h.st.GetSession(ctx, child.id, time.Now().UnixMilli())
			must(t, err)
			watch := child.watch(uint64(snapshot.LastEventSeq))
			watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
			var second string
			if !anotherWorker {
				second = s.apiProvider(t, firstWorker)
			}
			requireAgentOK(t, a.send(agent, secondPrompt, false))
			moving := -1 // the events of the move: all of them
			if anotherWorker {
				// The agent is local: the other machine's worker never takes
				// it, and it waits for a provider on its own worker. Its
				// worker then changes provider while it waits, which may
				// show a passing reason until the worker reports the new
				// provider's models: only the wait before is checked.
				watch.until(contains(pb.SessionEvent_KIND_QUEUE, "quota_exhausted"))
				if l := child.state(pb.Session_STATE_QUEUED, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); l.GetLeaseWorkerId() != "" {
					t.Fatalf("a worker of another machine took the local agent: %v", l)
				}
				moving = len(watch.all)
				second = s.apiProvider(t, firstWorker)
			}
			a.note(agent, "completed", secondPrompt)
			state := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
			watch.until(durableContains(pb.SessionEvent_KIND_RESULT, secondPrompt))
			if moving < 0 {
				moving = len(watch.all)
			}
			for _, event := range watch.all[:moving] {
				if contains(pb.SessionEvent_KIND_QUEUE, "no_provider")(event) {
					t.Fatalf("moving Codex agent queued without a provider: %v", event)
				}
			}
			if state.GetLeaseProviderId() != second || state.GetLeaseWorkerId() != firstWorker ||
				state.GetPinnedWorkerId() != "" || state.GetTurnCount() != 2 || state.GetAgent().GetCodexThreadLost() {
				t.Fatalf("second turn placement = %v", state)
			}
			saved, err := s.h.st.ReadPackEntries(ctx, child.id, store.TranscriptPageRequest{Subpath: "codex-rollout", Limit: 10, MaxBytes: 1 << 20})
			must(t, err)
			if len(saved) != 4 {
				t.Fatalf("Codex rollout has %d lines, want 4", len(saved))
			}
			for i := range saved {
				if saved[i].UUID != "" || saved[i].Seq != int64(i+1) {
					t.Fatalf("saved Codex rollout line %d = %+v", i+1, saved[i])
				}
			}
			for i := range 2 {
				if entry := testwait.Recv(t, loaded); entry.GetUuid() != "" || entry.GetJson() != string(saved[i].JSON) {
					t.Fatalf("restored entry %d = %v, want %s", i+1, entry, saved[i].JSON)
				}
			}
			var firstLine, thirdLine struct {
				ThreadID string `json:"thread_id"`
				Sequence uint64 `json:"sequence"`
				Text     string `json:"text"`
			}
			must(t, json.Unmarshal(saved[0].JSON, &firstLine))
			must(t, json.Unmarshal(saved[2].JSON, &thirdLine))
			if firstLine.Text != firstPrompt || thirdLine.Text != secondPrompt || firstLine.ThreadID == "" ||
				thirdLine.ThreadID != firstLine.ThreadID || thirdLine.Sequence != 3 || saved[0].Epoch == saved[2].Epoch {
				t.Fatalf("rollout did not continue across leases: first %+v, next %+v", firstLine, thirdLine)
			}
		})
	}
}

func TestFakeWorkerCodexThreadLost(t *testing.T) {
	releases := make(chan func(context.Context) error, 2)
	s := newFakeCodexStack(t, fakeworker.Options{AgentOps: captureCodexRelease(releases)})
	s.apiProvider(t, s.h.worker.PrincipalID)
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	const name, prompt = "lost-thread", "Remember the first turn"
	created := a.create(codexCreate(name, prompt, fakeworker.CodexModel, false))
	a.note(name, "completed", prompt)
	child := a.session(created.GetSessionId())
	child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	db, err := sql.Open("sqlite", "file:"+s.h.db+"?_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)")
	must(t, err)
	defer func() { must(t, db.Close()) }()
	dropTranscript := func() {
		t.Helper()
		release := testwait.Recv(t, releases)
		must(t, release(child.ctx))
		// Simulate a lost transcript while keeping the durable view available.
		tx, err := db.BeginTx(child.ctx, nil)
		must(t, err)
		defer func() { _ = tx.Rollback() }()
		_, err = tx.ExecContext(child.ctx, `UPDATE users SET transcript_bytes = transcript_bytes -
			(SELECT transcript_bytes FROM sessions WHERE session_id = ?) WHERE id = ?`, child.id, s.h.user())
		must(t, err)
		_, err = tx.ExecContext(child.ctx, `UPDATE sessions SET transcript_bytes = 0 WHERE session_id = ?`, child.id)
		must(t, err)
		_, err = tx.ExecContext(child.ctx, `DELETE FROM transcript_subpaths WHERE session_id = ? AND subpath = 'codex-rollout'`, child.id)
		must(t, err)
		must(t, tx.Commit())
	}
	dropTranscript()
	requireAgentOK(t, a.send(name, "Resume from the worker", false))
	a.note(name, "completed", "Resume from the worker")
	child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	saved, err := s.h.st.ReadPackEntries(child.ctx, child.id, store.TranscriptPageRequest{Subpath: "codex-rollout", Limit: 10, MaxBytes: 1 << 20})
	must(t, err)
	if len(saved) != 4 || !strings.Contains(string(saved[0].JSON), prompt) {
		t.Fatalf("worker did not repopulate the transcript from its local rollout: %v", saved)
	}
	dropTranscript()
	// The second provider also has no local rollout for this thread.
	worker := s.h.worker.PrincipalID
	second := createNamedCodexAPIProvider(t, s.providers, "Other Codex API", "sk-other-codex")
	selectCodexProvider(t, s.machines, worker, second)
	s.waitProvider(t, second, func(p *pb.Provider) bool { return len(workerModelList(p, worker)) == 2 })
	watch := child.watch(0)
	requireAgentOK(t, a.send(name, "Try to resume the lost thread", false))
	durableUntil(t, watch, contains(pb.SessionEvent_KIND_SESSION_STATE, "codex_thread_lost"))
	state := child.state(pb.Session_STATE_READ_ONLY, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if !state.GetAgent().GetCodexThreadLost() || state.GetTurnCount() != 2 || state.GetLeaseProviderId() != "" {
		t.Fatalf("agent with a lost thread = %v", state)
	}
	rejection := requireAgentRejection(t, a.send(name, "Try again", false), pb.AgentReply_Rejected_CODE_SHUT_DOWN)
	if !strings.Contains(strings.ToLower(rejection), "thread") {
		t.Fatalf("send to agent with a lost thread = %q", rejection)
	}
	read := a.call(&pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: name, Turn: 1}}})
	if !strings.Contains(read.GetTranscript().GetText(), prompt) {
		t.Fatalf("session_read after thread loss = %v", read)
	}
}
