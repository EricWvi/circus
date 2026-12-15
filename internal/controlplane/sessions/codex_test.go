package sessions_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
)

const codexTestModel = "codex-test"

func codexAttach() *pb.Attach {
	return &pb.Attach{MaxSessions: 8, Agents: append(wc.ClaudeInstalled(), &pb.AgentStatus{
		Agent: pb.AgentKind_AGENT_KIND_CODEX, State: pb.AgentStatus_STATE_INSTALLED, InstalledVersion: "1", TargetVersion: "1",
	})}
}

func (f *fixture) codexProvider(id, bound string) store.Provider {
	f.t.Helper()
	p := store.Provider{ID: id, UserID: f.user.ID, Name: id, Kind: store.ProviderKindCodex,
		CodexWorkerID: bound, CreatedAt: ms(f), UpdatedAt: ms(f), MaxSessions: 1}
	if bound != "" {
		p.Credential = store.ProviderCredentialCodexChatGPT
	} else {
		p.Credential = store.ProviderCredentialCodexAPIKey
		var err error
		p.Secrets, err = f.cfg.Secrets.Seal(id, providers.Secrets{Key: "test-key-1234"})
		must(f.t, err)
	}
	got, err := f.st.CreateProvider(f.t.Context(), p)
	must(f.t, err)
	return got
}

func (f *fixture) useCodex(worker, provider string) {
	f.t.Helper()
	_, err := f.st.SetWorkerAgentProvider(f.t.Context(), f.user.ID, worker, store.AgentCodex, provider)
	must(f.t, err)
	must(f.t, f.svc.RefreshWorkerAgents(f.t.Context(), worker))
	f.svc.ProvidersChanged(f.user.ID)
}

// localWorker enrolls a worker named name on the device's machine and
// returns its index: the device's only local worker (a machine runs one
// worker per OS user and control plane; the fixture's other workers are
// machines of their own).
func (f *fixture) localWorker(name string) int {
	f.t.Helper()
	ctx := f.t.Context()
	for _, w := range f.workers {
		if w.Identity.MachineID == f.device.MachineID {
			f.t.Fatalf("the device's machine has worker %s already", w.Identity.Name)
		}
	}
	now := f.clk.Now()
	token, _, err := auth.CreateEnrollToken(ctx, f.st, f.user.ID, store.KindWorker, time.Hour, now)
	must(f.t, err)
	e, err := auth.Enroll(ctx, f.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: name,
		MachineID: f.device.MachineID, Hostname: "host-desk", OS: "linux", Arch: "amd64"}, now)
	must(f.t, err)
	f.workers = append(f.workers, e)
	return len(f.workers) - 1
}

func workerLaunchEnv(t *testing.T, c *wc.Client, provider string) *pb.SessionReply {
	t.Helper()
	ctx := wait.Ctx(t)
	op, err := c.Open(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_GetLaunchEnv{GetLaunchEnv: &pb.GetLaunchEnv{ProviderId: provider}}})
	must(t, err)
	reply, err := op.Next(ctx)
	must(t, err)
	return reply.GetSessionReply()
}

func codexReport(t *testing.T, c *wc.Client, r *pb.CodexProviderReport) {
	t.Helper()
	must(t, c.SendRaw(wait.Ctx(t), &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexProviderReport{CodexProviderReport: r}}))
	// ResumeLeases is a transport barrier and is handled inline.
	_, err := c.Resume(wait.Ctx(t))
	must(t, err)
}

func codexModels(effort string) []*pb.OfferedModel {
	return []*pb.OfferedModel{{
		ModelId: codexTestModel, IsDefault: true, SupportedEfforts: []string{effort}, DefaultEffort: effort,
		ServiceTiers: []string{"priority"},
	}}
}

func sendModels(t *testing.T, c *wc.Client, p store.Provider, models []*pb.OfferedModel) {
	t.Helper()
	must(t, c.SendRaw(wait.Ctx(t), modelReport(p, "1", models)))
	_, err := c.Resume(wait.Ctx(t))
	must(t, err)
}

func modelReport(p store.Provider, version string, models []*pb.OfferedModel) *pb.WorkerUplink {
	return &pb.WorkerUplink{Payload: &pb.WorkerUplink_ModelsReport{ModelsReport: &pb.ModelsReport{
		ProviderId: p.ID, ProviderUpdatedAtUnixMs: p.UpdatedAt, AgentVersion: version, Models: models,
	}}}
}

func wantedCodexIDs(event *pb.WorkerEvent) []string {
	var ids []string
	for _, p := range event.GetProvidersWanted().GetProviders() {
		if p.GetKind() == pb.Provider_KIND_CODEX {
			ids = append(ids, p.GetProviderId())
		}
	}
	return ids
}

func codexDiscovery(t *testing.T, ev wc.Events, want ...string) {
	t.Helper()
	for {
		event, err := ev.NextEvent(wait.Ctx(t))
		must(t, err)
		if event.GetProvidersWanted() != nil && slices.Equal(wantedCodexIDs(event), want) {
			return
		}
	}
}

func (f *fixture) codexSession(id string) {
	f.t.Helper()
	f.codexSessionInMode(id, true)
}

func (f *fixture) codexSessionInMode(id string, local bool) {
	f.t.Helper()
	ctx := f.t.Context()
	child, err := f.st.CreateSession(ctx, store.Session{
		ID: id, Name: id, ParentSessionID: "parent", UserID: f.user.ID, ProjectID: "p1", ClaudeSessionID: "unused-" + id,
		DeviceID: f.device.ID, Agent: store.AgentCodex, Model: codexTestModel, Effort: "ultra", Fast: true,
		Local: local, CreatedAt: ms(f), AgentInfo: store.AgentInfo{Preparing: true},
	}, store.DefaultMaxSessionsPerUser)
	must(f.t, err)
	must(f.t, f.st.FinishAgentPreparation(ctx, child.Session, store.AgentInfo{Path: "/work/codex"}, ms(f)))
	f.input(id, "go", store.InputNormal)
}

func TestCodexWorkerReportsAndLeases(t *testing.T) {
	f := newFixture(t)
	p := f.codexProvider("platform", "")
	f.useCodex(f.workers[0].Identity.ID, p.ID)
	far := f.dial(0, "remote")
	farEvents := f.attachWith(far, codexAttach())
	codexDiscovery(t, farEvents, p.ID)
	r := workerLaunchEnv(t, far, p.ID)
	if env := r.GetLaunchEnv(); env.GetCodexApiKey() != "test-key-1234" || env.GetProviderUpdatedAtUnixMs() != p.UpdatedAt || len(env.GetEnv()) != 0 {
		t.Fatal("worker launch environment does not contain the expected Codex credential and version")
	}
	if r := workerLaunchEnv(t, far, baseProvider); r.GetLaunchEnv().GetProviderUpdatedAtUnixMs() != f.stored(baseProvider).UpdatedAt {
		t.Fatalf("chosen Claude provider launch environment = %v", r.GetRejected())
	}
	wantRejected(t, workerLaunchEnv(t, far, ""), pb.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, workerLaunchEnv(t, far, "missing"), pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)

	sendModels(t, far, p, codexModels("ultra"))
	ctx := t.Context()
	wait.For(t, func() bool { return f.stored(p.ID).OffersOn(f.workers[0].Identity.ID, codexTestModel, "ultra") })
	current := f.stored(p.ID)
	if current.UpdatedAt != p.UpdatedAt {
		t.Fatalf("model report moved the configuration version to %d", current.UpdatedAt)
	}
	oversized := make([]*pb.OfferedModel, 33)
	for i := range oversized {
		oversized[i] = &pb.OfferedModel{ModelId: fmt.Sprintf("extra-%d", i)}
	}
	sendModels(t, far, p, oversized)
	if got := f.stored(p.ID); !got.OffersOn(f.workers[0].Identity.ID, codexTestModel, "ultra") {
		t.Fatalf("oversized model report replaced valid models: %v", got.WorkerModels)
	}

	f.session("parent", -1)
	f.codexSession("codex-first")
	wait.For(t, func() bool {
		return f.svc.QueueReason("codex-first") == pb.QueueReason_QUEUE_REASON_WORKER_OFFLINE
	})
	s := f.get("codex-first")
	if !s.Local || s.PinnedWorkerID != "" {
		t.Fatalf("queued placement = local %t, pin %q", s.Local, s.PinnedWorkerID)
	}
	wantRejected(t, call(t, far, wc.Acquire(s.ID, true)), pb.SessionReply_Rejected_CODE_NOT_OFFERED)

	i := f.localWorker("local")
	localID := f.workers[i].Identity.ID
	near := f.dial(i, "local")
	ev := f.attachWith(near, codexAttach())
	codexDiscovery(t, ev)
	wantRejected(t, workerLaunchEnv(t, near, p.ID), pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	f.useCodex(localID, p.ID)
	sendModels(t, near, p, codexModels("ultra"))
	offerTo(t, ev, s.ID)
	reply := call(t, near, wc.Acquire(s.ID, true))
	lease := reply.GetLease()
	placed := f.get(s.ID)
	if lease == nil || !lease.GetConfig().GetLocal() || lease.GetConfig().GetAgent() != pb.AgentKind_AGENT_KIND_CODEX ||
		!lease.GetConfig().GetFast() || lease.GetClaudeSessionId() != "" || lease.GetHasTranscript() ||
		placed.LeaseWorkerID != localID || placed.PinnedWorkerID != "" {
		t.Fatalf("first Codex lease = %v", reply)
	}
	epoch := lease.GetEpoch()
	f.codexSession("codex-second")
	wait.For(t, func() bool { return f.svc.QueueReason("codex-second") == pb.QueueReason_QUEUE_REASON_PROVIDER_FULL })

	wantOk(t, call(t, near, wc.Patch(s.ID, epoch, &pb.PatchSessionState{CodexThreadId: new("thread-1")})), false)
	wantOk(t, call(t, near, wc.Patch(s.ID, epoch, &pb.PatchSessionState{CodexThreadId: new("thread-1")})), false)
	for _, id := range []string{"", "thread-2", strings.Repeat("x", 129)} {
		wantRejected(t, call(t, near, wc.Patch(s.ID, epoch, &pb.PatchSessionState{CodexThreadId: &id})), pb.SessionReply_Rejected_CODE_INVALID)
	}
	state := call(t, near, wc.State(s.ID, epoch, pb.GetSessionState_SECTION_NONE)).GetState().GetState()
	if state.GetCodexThreadId() != "thread-1" {
		t.Fatalf("scalar state = %v", state)
	}

	other := f.codexProvider("other", "")
	f.useCodex(localID, other.ID)
	if r := workerLaunchEnv(t, near, p.ID); r.GetLaunchEnv() == nil {
		t.Fatalf("worker could not fetch the provider of its held lease: %v", r.GetRejected())
	}
	if r := call(t, near, wc.LaunchEnv(s.ID, epoch)); r.GetLaunchEnv() == nil {
		t.Fatalf("lease could not fetch its provider after reassignment: %v", r.GetRejected())
	}

	first := call(t, near, wc.TakeInputs(s.ID, epoch))
	if len(first.GetInputs().GetInputs()) != 1 {
		t.Fatalf("first input = %v", first)
	}
	if r := call(t, near, wc.Started(s.ID, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT)); r.GetTurn().GetTurnNo() != 1 {
		t.Fatalf("start turn = %v", r)
	}
	disconnect := wc.Ended(s.ID, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED, nil)
	disconnect.GetReportTurn().CodexEnvironmentDisconnected = true
	wantRejected(t, call(t, near, disconnect), pb.SessionReply_Rejected_CODE_INVALID)
	item := &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_ITEM, Json: `{"type":"agentMessage","text":"partial"}`}
	delta := &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_DELTA, Ephemeral: true, Json: `{"method":"item/agentMessage/delta","params":{}}`}
	review := &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_REVIEW, Json: `{"method":"item/autoApprovalReview/started","params":{}}`}
	contextEvent := &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CONTEXT, Json: `{"used_tokens":12,"max_tokens":100,"model":"gpt-example","selected_model":"gpt-example"}`}
	wantOk(t, call(t, near, wc.Publish(s.ID, epoch, 1, item, delta, review, contextEvent)), false)
	wantRejected(t, call(t, near, wc.Publish(s.ID, epoch, 2, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_ERROR, Ephemeral: true})), pb.SessionReply_Rejected_CODE_INVALID)
	wantOk(t, call(t, near, wc.Publish(s.ID, epoch, 2, item)), true)
	wantRejected(t, call(t, near, wc.Publish(s.ID, epoch, 3, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_DELTA})), pb.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, near, wc.Publish(s.ID, epoch, 4, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_REVIEW, Ephemeral: true})), pb.SessionReply_Rejected_CODE_INVALID)
	// Queue hints for the other agent can be emitted after this delta.
	var deltas int
	f.bus.mu.Lock()
	for i, event := range f.bus.ephemeral {
		if f.bus.ephemeralIDs[i] == s.ID && event.GetKind() == pb.SessionEvent_KIND_CODEX_DELTA &&
			event.GetEphemeral() && event.GetPayloadJson() == delta.GetJson() {
			deltas++
		}
	}
	f.bus.mu.Unlock()
	if deltas != 1 {
		t.Fatalf("published %d copies of the Codex delta, want 1", deltas)
	}

	wantOk(t, call(t, near, wc.Release(s.ID, epoch, pb.ReleaseLease_REASON_CODEX_THREAD_LOST)), false)
	wantOk(t, call(t, near, wc.Release(s.ID, epoch, pb.ReleaseLease_REASON_CODEX_THREAD_LOST)), true)
	lost := f.get(s.ID)
	if lost.State != store.SessionReadOnly || !lost.AgentInfo.CodexThreadLost || lost.LastTurnOutcome != store.TurnInterrupted {
		t.Fatalf("thread-lost state = %v, %v, %v", lost.State, lost.AgentInfo.CodexThreadLost, lost.LastTurnOutcome)
	}
	events, err := f.st.ReadEvents(ctx, store.EventFilter{SessionID: s.ID, Limit: 100, MaxBytes: store.MaxTranscriptPageBytes})
	must(t, err)
	var tail []store.SessionEvent
	for _, event := range events.Events {
		if event.Kind == "RESULT" || event.Kind == store.EventKindTurnInterrupted || event.Kind == "SESSION_STATE" {
			tail = append(tail, event)
		}
	}
	if len(tail) != 3 || tail[0].Kind != "RESULT" || !strings.Contains(string(tail[0].Payload), `"is_error":false`) ||
		tail[1].Kind != store.EventKindTurnInterrupted || !strings.Contains(string(tail[2].Payload), "codex_thread_lost") {
		t.Fatalf("lease loss tail = %v", tail)
	}

	// A report fetched before a configuration change must not overwrite the catalog.
	current.Name = "renamed"
	current, err = f.st.UpdateProvider(ctx, f.user.ID, current, nil)
	must(t, err)
	sendModels(t, far, p, nil)
	after, err := f.st.GetProvider(ctx, f.user.ID, p.ID, ms(f))
	must(t, err)
	if after.UpdatedAt != current.UpdatedAt || len(after.WorkerModels) != 0 {
		t.Fatalf("stale report replaced models %v", after.WorkerModels)
	}
}

func TestCodexChatGPTAttachmentAndReport(t *testing.T) {
	f := newFixture(t)
	i := f.localWorker("local")
	worker := f.workers[i].Identity.ID
	c := f.dial(i, "initial")
	ev := f.attachWith(c, codexAttach())
	codexDiscovery(t, ev)
	p := f.codexProvider("chatgpt", worker)
	f.svc.ProvidersChanged(f.user.ID)
	codexDiscovery(t, ev, p.ID)
	if r := workerLaunchEnv(t, c, p.ID); r.GetLaunchEnv() == nil || r.GetLaunchEnv().CodexApiKey != nil {
		t.Fatalf("bound signed-out launch configuration = %v", r)
	}
	other := f.dial(0, "other")
	f.attachWith(other, codexAttach())
	wantRejected(t, workerLaunchEnv(t, other, p.ID), pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	f.useCodex(worker, p.ID)
	report := &pb.CodexProviderReport{ProviderId: p.ID, ProviderUpdatedAtUnixMs: p.UpdatedAt,
		Account: &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN, Email: "codex@example.com"},
		Usage: &pb.ProviderUsage{ObservedAtUnixMs: 1, Windows: []*pb.ProviderUsage_Window{
			{Name: "five_hour", CodexLimitId: "codex", DurationMinutes: 300, Utilization: 0.2},
			{Name: "five_hour", CodexLimitId: "other-bucket", DurationMinutes: 300, Utilization: 1.2},
		}},
	}
	codexReport(t, c, report)
	sendModels(t, c, p, codexModels("ultra"))
	f.session("parent", -1)
	f.codexSession("codex-first")
	offerTo(t, ev, "codex-first")
	epoch := acquire(t, c, "codex-first")
	if err := f.svc.LogoutCodex(wait.Ctx(t), f.user.ID, p.ID); !errors.Is(err, sessions.ErrCodexPrecondition) {
		t.Fatalf("logout with a live lease = %v", err)
	}
	wantRejected(t, call(t, c, wc.Release("codex-first", epoch, pb.ReleaseLease_REASON_CODEX_THREAD_LOST)), pb.SessionReply_Rejected_CODE_INVALID)
	wantOk(t, call(t, c, wc.Release("codex-first", epoch, pb.ReleaseLease_REASON_IDLE)), false)

	d := f.dial(i, "initial")
	dev := f.attachWith(d, codexAttach())
	codexDiscovery(t, dev, p.ID)
	wait.For(t, func() bool {
		return f.svc.QueueReason("codex-first") == pb.QueueReason_QUEUE_REASON_NO_PROVIDER
	})
	// A report from the old connection cannot confirm the new attachment.
	codexReport(t, c, report)
	wantRejected(t, call(t, d, wc.Acquire("codex-first", true)), pb.SessionReply_Rejected_CODE_NOT_OFFERED)
	codexReport(t, d, report)
	offerTo(t, dev, "codex-first")
	epoch = acquire(t, d, "codex-first")
	current, err := f.st.GetProvider(t.Context(), f.user.ID, p.ID, ms(f))
	must(t, err)
	if current.Usage == nil || current.Usage.ObservedAt != ms(f) || len(current.Usage.Windows) != 2 ||
		current.Usage.Windows[1].Utilization != 1 || current.Usage.Windows[1].CodexLimitID != "other-bucket" ||
		current.Usage.Windows[1].DurationMinutes != 300 {
		t.Fatalf("stored rate limits = %+v", current.Usage)
	}
	report.Account = &pb.CodexAccount{State: pb.CodexAccount_STATE_NEEDS_LOGIN}
	report.Usage = nil
	codexReport(t, d, report)
	wantRejected(t, call(t, d, wc.LaunchEnv("codex-first", epoch)), pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	current, err = f.st.GetProvider(t.Context(), f.user.ID, p.ID, ms(f))
	must(t, err)
	if current.CodexAccount.State != store.CodexNeedsLogin || current.CodexAccount.Email != "" ||
		current.Usage != nil || current.UpdatedAt != p.UpdatedAt {
		t.Fatalf("needs-login state = %+v", current.CodexAccount)
	}
}

func TestCodexKindsRejectedForClaudeLease(t *testing.T) {
	f := newFixture(t)
	c := f.dial(0, "claude")
	ev := f.attach(c, 8)
	f.session("claude", -1)
	f.input("claude", "prompt", store.InputNormal)
	offerTo(t, ev, "claude")
	epoch := acquire(t, c, "claude")
	call(t, c, wc.Started("claude", epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	disconnect := wc.Ended("claude", epoch, 1, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED, nil)
	disconnect.GetReportTurn().CodexEnvironmentDisconnected = true
	wantRejected(t, call(t, c, disconnect), pb.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Patch("claude", epoch, &pb.PatchSessionState{CodexThreadId: new("thread")})), pb.SessionReply_Rejected_CODE_INVALID)
	for i, kind := range []pb.SessionEvent_Kind{
		pb.SessionEvent_KIND_CODEX_ITEM, pb.SessionEvent_KIND_CODEX_DELTA, pb.SessionEvent_KIND_CODEX_ERROR, pb.SessionEvent_KIND_CODEX_REVIEW,
	} {
		event := &pb.PublishEvents_Event{Kind: kind, Ephemeral: kind == pb.SessionEvent_KIND_CODEX_DELTA, Json: "{}"}
		wantRejected(t, call(t, c, wc.Publish("claude", epoch, uint64(i+1), event)), pb.SessionReply_Rejected_CODE_INVALID)
	}
	if got := f.get("claude").DroppedEventBatches; got != 4 {
		t.Fatalf("dropped batches = %d", got)
	}
}

func TestCodexAccountCommandsOnWorkerLink(t *testing.T) {
	const child = "codex-logout"
	scheduler := newPauseStore()
	f := newFixture(t, withPause(scheduler))
	resumeScheduler := sync.OnceFunc(func() { close(scheduler.resume) })
	defer resumeScheduler()
	w := f.workers[f.localWorker("codex-local")]
	ctx := wait.Ctx(t)
	conn, _, err := wire.DialWebSocket(ctx, "ws"+strings.TrimPrefix(f.srv.URL, "http")+"/v1/link/worker", &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + w.Token}},
	})
	must(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	_, opts, err := wire.DialHello(ctx, conn, wire.WorkerUplink, &pb.Hello{ProtocolVersion: wire.ProtocolVersion, BootId: f.boot("commands")}, w.Identity.ID, wire.Options{})
	must(t, err)
	link, err := wire.New(conn, wire.WorkerSide, opts)
	must(t, err)
	t.Cleanup(func() { _ = link.Close() })
	must(t, link.Send(ctx, &pb.WorkerUplink{RequestId: 1, Payload: &pb.WorkerUplink_Attach{Attach: codexAttach()}}))
	receive := func() *pb.WorkerDownlink {
		t.Helper()
		msg, err := link.Receive(ctx)
		must(t, err)
		return msg.(*pb.WorkerDownlink)
	}
	acquireRejected := func(requestID uint64, want pb.SessionReply_Rejected_Code) {
		t.Helper()
		must(t, link.Send(ctx, &pb.WorkerUplink{RequestId: requestID, Payload: &pb.WorkerUplink_Session{Session: wc.Acquire(child, true)}}))
		for {
			post := receive()
			if post.GetRequestId() == requestID {
				wantRejected(t, post.GetSessionReply(), want)
				return
			}
		}
	}
	for receive().GetWorkerEvent().GetProvidersWanted() == nil {
	}
	p := f.codexProvider("chatgpt", w.Identity.ID)
	attempt, err := f.svc.StartCodexLogin(ctx, f.user.ID, p.ID)
	must(t, err)
	m := receive()
	if cmd := m.GetCodexAccountCommand(); m.GetRequestId() != 0 || cmd.GetOperationId() != attempt.GetLoginId() ||
		cmd.GetProviderId() != p.ID || cmd.GetAction() != pb.CodexAccountCommand_ACTION_START_LOGIN {
		t.Fatalf("account command = %v", m)
	}
	must(t, link.Send(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexAccountUpdate{CodexAccountUpdate: &pb.CodexAccountUpdate{
		ProviderId: p.ID, OperationId: attempt.GetLoginId(), Update: &pb.CodexAccountUpdate_LoginResult_{
			LoginResult: &pb.CodexAccountUpdate_LoginResult{State: pb.CodexLogin_STATE_SUCCEEDED, Account: &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN}},
		},
	}}}))
	wait.For(t, func() bool {
		a, err := f.svc.GetCodexLogin(ctx, f.user.ID, p.ID, attempt.GetLoginId())
		return err == nil && a.GetState() == pb.CodexLogin_STATE_SUCCEEDED
	})

	f.useCodex(w.Identity.ID, p.ID)
	must(t, link.Send(ctx, modelReport(p, "1", codexModels("ultra"))))
	wait.For(t, func() bool {
		current, err := f.st.GetProvider(ctx, f.user.ID, p.ID, ms(f))
		return err == nil && current.OffersOn(w.Identity.ID, codexTestModel, "ultra")
	})
	f.session("parent", -1)
	f.codexSession(child)
	for receive().GetWorkerEvent().GetOffer().GetSessionId() != child {
	}
	f.settle()
	// Hold the logout rescan before it can withdraw the offer. This makes
	// Acquire reach the account gate while the logout is in flight.
	scheduler.pauseSettle(child)
	loggedOut := make(chan error, 1)
	go func() { loggedOut <- f.svc.LogoutCodex(ctx, f.user.ID, p.ID) }()
	var logout *pb.CodexAccountCommand
	for logout == nil {
		logout = receive().GetCodexAccountCommand()
	}
	if logout.GetAction() != pb.CodexAccountCommand_ACTION_LOGOUT {
		t.Fatalf("logout command = %v", logout)
	}
	wait.Recv(t, scheduler.entered)
	acquireRejected(2, pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	resumeScheduler()
	must(t, link.Send(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexAccountUpdate{CodexAccountUpdate: &pb.CodexAccountUpdate{
		ProviderId: p.ID, OperationId: logout.GetOperationId(), Update: &pb.CodexAccountUpdate_LogoutResult_{
			LogoutResult: &pb.CodexAccountUpdate_LogoutResult{Error: "app-server refused"},
		},
	}}}))
	if err := wait.Recv(t, loggedOut); !errors.Is(err, sessions.ErrCodexPrecondition) || !strings.Contains(err.Error(), "app-server refused") {
		t.Fatalf("failed logout = %v", err)
	}
	for receive().GetWorkerEvent().GetOffer().GetSessionId() != child {
	}
	go func() { loggedOut <- f.svc.LogoutCodex(ctx, f.user.ID, p.ID) }()
	logout = nil
	for logout == nil {
		logout = receive().GetCodexAccountCommand()
	}
	// This time the rescan gets to withdraw the offer before Acquire.
	f.waitReason(child, pb.QueueReason_QUEUE_REASON_NO_PROVIDER)
	acquireRejected(3, pb.SessionReply_Rejected_CODE_NOT_OFFERED)

	must(t, link.Send(ctx, &pb.WorkerUplink{Payload: &pb.WorkerUplink_CodexAccountUpdate{CodexAccountUpdate: &pb.CodexAccountUpdate{
		ProviderId: p.ID, OperationId: logout.GetOperationId(), Update: &pb.CodexAccountUpdate_LogoutResult_{
			LogoutResult: &pb.CodexAccountUpdate_LogoutResult{},
		},
	}}}))
	must(t, wait.Recv(t, loggedOut))
	current, err := f.st.GetProvider(ctx, f.user.ID, p.ID, ms(f))
	must(t, err)
	if current.CodexAccount.State != store.CodexNotLoggedIn {
		t.Fatalf("logout did not clear provider report: %v", current.CodexAccount.State)
	}
}

type discoveryReadFailure struct {
	store.Store
	failed chan struct{}
	once   atomic.Bool
}

func (s *discoveryReadFailure) ListProviders(ctx context.Context, user string, now int64) ([]store.Provider, error) {
	if s.once.CompareAndSwap(false, true) {
		close(s.failed)
		return nil, context.DeadlineExceeded
	}
	return s.Store.ListProviders(ctx, user, now)
}

func TestCodexDiscoveryRetriesWithoutReattach(t *testing.T) {
	failed := make(chan struct{})
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.Store = &discoveryReadFailure{Store: cfg.Store, failed: failed}
	})
	p := f.codexProvider("platform", "")
	f.useCodex(f.workers[0].Identity.ID, p.ID)
	c := f.dial(0, "discovery")
	ev := f.attachWith(c, codexAttach())
	wait.Recv(t, failed)
	deadline := wait.Ctx(t)
	for {
		f.clk.Advance(time.Second)
		// Leave time for the sender to arm its first backoff and retry.
		ctx, cancel := context.WithTimeout(deadline, 50*time.Millisecond)
		event, err := ev.NextEvent(ctx)
		cancel()
		if err == nil && slices.Equal(wantedCodexIDs(event), []string{p.ID}) {
			break
		}
		if deadline.Err() != nil {
			t.Fatal("missing Codex discovery retry")
		}
		select {
		case <-c.Done():
			t.Fatal("worker link closed during discovery retry")
		default:
		}
	}
}

func TestCodexLeaseLossUsesViewBudget(t *testing.T) {
	for _, running := range []bool{false, true} {
		t.Run(fmt.Sprintf("running=%t", running), func(t *testing.T) {
			f := newFixture(t, func(cfg *sessions.Config) { cfg.MaxViewBytes = 1 })
			i := f.localWorker("local")
			p := f.codexProvider("platform", "")
			f.useCodex(f.workers[i].Identity.ID, p.ID)
			c := f.dial(i, "budget")
			ev := f.attachWith(c, codexAttach())
			codexDiscovery(t, ev, p.ID)
			sendModels(t, c, p, codexModels("ultra"))
			f.session("parent", -1)
			const id = "budget-agent"
			f.codexSession(id)
			offerTo(t, ev, id)
			epoch := acquire(t, c, id)
			wantOk(t, call(t, c, wc.Patch(id, epoch, &pb.PatchSessionState{CodexThreadId: new("thread")})), false)
			reason, kind := pb.ReleaseLease_REASON_CODEX_THREAD_LOST, "SESSION_STATE"
			if running {
				call(t, c, wc.TakeInputs(id, epoch))
				if reply := call(t, c, wc.Started(id, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT)); reply.GetTurn().GetTurnNo() != 1 {
					t.Fatalf("start turn = %v", reply)
				}
				reason, kind = pb.ReleaseLease_REASON_IDLE, "RESULT"
			}
			wantOk(t, call(t, c, wc.Release(id, epoch, reason)), false)
			page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: id, Limit: 20, MaxBytes: store.MaxTranscriptPageBytes})
			must(t, err)
			for _, event := range page.Events {
				if event.Kind == kind {
					if !event.Truncated || len(event.Payload) != 0 {
						t.Fatalf("%s exceeded the configured view budget: %+v", kind, event)
					}
					return
				}
			}
			t.Fatalf("missing %s boundary", kind)
		})
	}
}

func TestRemoteCodexDeviceOfflineAndWorkerMove(t *testing.T) {
	var online atomic.Bool
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.DeviceAttached = func(string) bool { return online.Load() }
	})
	p := f.codexProvider("remote-provider", "")
	f.useCodex(f.workers[0].Identity.ID, p.ID)
	c := f.dial(0, "remote-codex")
	ev := f.attachWith(c, codexAttach())
	codexDiscovery(t, ev, p.ID)
	sendModels(t, c, p, codexModels("ultra"))
	f.session("parent", -1)
	f.codexSessionInMode("remote-child", false)
	f.waitReason("remote-child", pb.QueueReason_QUEUE_REASON_DEVICE_OFFLINE)
	wantRejected(t, call(t, c, wc.Acquire("remote-child", true)), pb.SessionReply_Rejected_CODE_NOT_OFFERED)

	online.Store(true)
	f.svc.DeviceLinksChanged(f.user.ID)
	offerTo(t, ev, "remote-child")
	lease := call(t, c, wc.Acquire("remote-child", true)).GetLease()
	if lease.GetDeviceId() != f.device.ID || lease.GetConfig().GetLocal() || f.get("remote-child").LeaseWorkerID != f.workers[0].Identity.ID {
		t.Fatalf("remote lease = %v", lease)
	}
	stored, err := f.st.GetLease(t.Context(), "remote-child")
	must(t, err)
	for _, tc := range []struct {
		device, conn string
		allowed      bool
	}{
		{f.device.ID, stored.ConnID, true},
		{f.device.ID, "obsolete-conn", false},
		{"another-device", stored.ConnID, false},
	} {
		a, err := f.st.CodexTunnelAuthority(t.Context(), f.user.ID, tc.device, stored.WorkerID, stored.BootID, tc.conn, "", ms(f))
		must(t, err)
		if (a.DeviceValid && a.BootCurrent && a.LiveLease) != tc.allowed {
			t.Fatalf("authority for device %s, conn %s = %+v", tc.device, tc.conn, a)
		}
	}
	wantOk(t, call(t, c, wc.Release("remote-child", lease.GetEpoch(), pb.ReleaseLease_REASON_IDLE)), false)
	must(t, c.Close())
	nearby := f.localWorker("now-local")
	f.useCodex(f.workers[nearby].Identity.ID, p.ID)
	near := f.dial(nearby, "nearby")
	nearEvents := f.attachWith(near, codexAttach())
	codexDiscovery(t, nearEvents, p.ID)
	sendModels(t, near, p, codexModels("ultra"))
	wait.For(t, func() bool { return f.stored(p.ID).OffersOn(f.workers[nearby].Identity.ID, codexTestModel, "ultra") })
	offerTo(t, nearEvents, "remote-child")
	acquire(t, near, "remote-child")
	if child := f.get("remote-child"); child.Local || child.LeaseWorkerID != f.workers[nearby].Identity.ID || child.PinnedWorkerID != "" {
		t.Fatalf("remote agent did not move to the available worker: %+v", child)
	}
}

func TestCodexEnvironmentDisconnectNote(t *testing.T) {
	for _, fenced := range []bool{false, true} {
		name := "worker report"
		if fenced {
			name = "lease fencing"
		}
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			p := f.codexProvider("remote-provider", "")
			f.useCodex(f.workers[0].Identity.ID, p.ID)
			c := f.dial(0, "remote-codex")
			ev := f.attachWith(c, codexAttach())
			codexDiscovery(t, ev, p.ID)
			sendModels(t, c, p, codexModels("ultra"))
			f.session("parent", -1)
			id := "remote-child"
			f.codexSessionInMode(id, false)
			offerTo(t, ev, id)
			epoch := acquire(t, c, id)
			in := call(t, c, wc.TakeInputs(id, epoch)).GetInputs().GetInputs()
			if len(in) != 1 {
				t.Fatalf("initial inputs = %v", in)
			}
			wantOk(t, call(t, c, wc.Patch(id, epoch, &pb.PatchSessionState{Persisted: &pb.ReportTurn_Persisted{
				InputIds: []string{in[0].GetInputId()},
			}})), false)
			start := wc.Started(id, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT)
			start.GetReportTurn().CodexEnvironmentDisconnected = true
			wantRejected(t, call(t, c, start), pb.SessionReply_Rejected_CODE_INVALID)
			start.GetReportTurn().CodexEnvironmentDisconnected = false
			if got := call(t, c, start).GetTurn().GetTurnNo(); got != 1 {
				t.Fatalf("started turn %d", got)
			}
			end := wc.Ended(id, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil)
			end.GetReportTurn().CodexEnvironmentDisconnected = true
			wantRejected(t, call(t, c, end), pb.SessionReply_Rejected_CODE_INVALID)
			end.GetReportTurn().Outcome = pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED
			if fenced {
				l, err := f.st.GetLease(t.Context(), id)
				must(t, err)
				must(t, f.st.MarkCodexEnvironmentLost(t.Context(), f.device.ID, l.WorkerID, l.BootID))
				wantOk(t, call(t, c, wc.Release(id, epoch, pb.ReleaseLease_REASON_RELEASED)), false)
			} else {
				for range 2 {
					if got := call(t, c, end).GetTurn().GetTurnNo(); got != 1 {
						t.Fatalf("ended turn %d", got)
					}
				}
				if got := call(t, c, wc.TakeInputs(id, epoch)).GetInputs().GetInputs(); len(got) != 0 {
					t.Fatalf("note delivered without a starting input: %v", got)
				}
			}
			if s := f.get(id); s.State != store.SessionIdle || s.TurnCount != 1 {
				t.Fatalf("note started another turn: %s, turns=%d", s.State, s.TurnCount)
			}
			f.input(id, "start again", store.InputNormal)
			if fenced {
				offerTo(t, ev, id)
				epoch = acquire(t, c, id)
			}
			got := call(t, c, wc.TakeInputs(id, epoch)).GetInputs().GetInputs()
			const note = "[circus codex] The execution device disconnected. Commands from the interrupted turn may not have completed."
			if len(got) != 2 || got[0].GetNote() != "codex_environment_disconnected" || got[0].GetText() != note ||
				got[0].GetPriority() != pb.InputPriority_INPUT_PRIORITY_NORMAL || got[1].GetText() != "start again" {
				t.Fatalf("next starter and its note = %v", got)
			}
			seq := uint64(2)
			if fenced {
				seq = 1
			}
			call(t, c, wc.Started(id, epoch, seq, pb.TurnOrigin_TURN_ORIGIN_INPUT))
			again := wc.Ended(id, epoch, seq, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED,
				&pb.ReportTurn_Persisted{InputIds: []string{got[0].InputId, got[1].InputId}})
			again.GetReportTurn().CodexEnvironmentDisconnected = true
			if turn := call(t, c, again).GetTurn().GetTurnNo(); turn != 2 {
				t.Fatalf("second interrupted turn = %d", turn)
			}
			f.input(id, "after second loss", store.InputNormal)
			next := call(t, c, wc.TakeInputs(id, epoch)).GetInputs().GetInputs()
			if len(next) != 2 || next[0].GetNote() != "codex_environment_disconnected" || next[0].InputId == got[0].InputId {
				t.Fatalf("second disconnect did not get its own note: %v", next)
			}
		})
	}
}

func TestCodexStoppedSteersWaitAcrossIdleRelease(t *testing.T) {
	f := newFixture(t)
	p := f.codexProvider("remote-provider", "")
	f.useCodex(f.workers[0].Identity.ID, p.ID)
	c := f.dial(0, "remote-codex")
	ev := f.attachWith(c, codexAttach())
	codexDiscovery(t, ev, p.ID)
	sendModels(t, c, p, codexModels("ultra"))
	f.session("parent", -1)
	const id = "remote-child"
	f.codexSessionInMode(id, false)
	offerTo(t, ev, id)
	epoch := acquire(t, c, id)
	take := func() []*pb.SessionReply_Inputs_Input {
		return call(t, c, wc.TakeInputs(id, epoch)).GetInputs().GetInputs()
	}
	first := take()
	call(t, c, wc.Started(id, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	wantOk(t, call(t, c, wc.Patch(id, epoch, &pb.PatchSessionState{Persisted: &pb.ReportTurn_Persisted{InputIds: []string{first[0].InputId}}})), false)
	steer := f.input(id, "steered", store.InputNormal)
	if got := take(); len(got) != 1 || got[0].InputId != steer.InputID {
		t.Fatalf("steer = %v", got)
	}
	stop := wc.Ended(id, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_STOPPED, nil)
	stop.GetReportTurn().DeferredInputIds = []string{steer.InputID}
	bad := wc.Ended(id, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil)
	bad.GetReportTurn().DeferredInputIds = []string{steer.InputID}
	wantRejected(t, call(t, c, bad), pb.SessionReply_Rejected_CODE_INVALID)
	bad.GetReportTurn().Outcome = pb.TurnOutcome_TURN_OUTCOME_STOPPED
	bad.GetReportTurn().Persisted = &pb.ReportTurn_Persisted{InputIds: []string{steer.InputID}}
	wantRejected(t, call(t, c, bad), pb.SessionReply_Rejected_CODE_INVALID)
	if call(t, c, stop).GetTurn() == nil {
		t.Fatal("missing stop report")
	}
	// A retry of the original user message must not clear the hold.
	f.input(id, "steered", store.InputNormal)
	if got := take(); len(got) != 0 {
		t.Fatalf("take after stop = %v", got)
	}
	idle, err := f.st.ListIdleLeases(t.Context(), p.ID, ms(f), nil, 10)
	must(t, err)
	if !slices.ContainsFunc(idle, func(l store.IdleLease) bool { return l.SessionID == id }) {
		t.Fatalf("stopped lease not idle: %v", idle)
	}
	wantOk(t, call(t, c, wc.Release(id, epoch, pb.ReleaseLease_REASON_IDLE)), false)
	if got := f.get(id).State; got != store.SessionIdle {
		t.Fatalf("release made the stopped steer runnable: %s", got)
	}
	cold, err := f.st.ListColdCandidates(t.Context(), store.StorageActive, ms(f), nil, 10)
	must(t, err)
	if !slices.ContainsFunc(cold, func(s store.ColdSession) bool { return s.ID == id }) {
		t.Fatalf("not eligible for cold storage: %v", cold)
	}
	f.input(id, "next", store.InputNormal)
	offerTo(t, ev, id)
	epoch = acquire(t, c, id)
	if got := take(); len(got) != 2 || !got[0].Deferred || got[1].Deferred || got[0].Text != "steered" || got[1].Text != "next" {
		t.Fatalf("redelivery = %v", got)
	}
}

func TestCodexEnvironmentNoteStaysDeferredUntilStarter(t *testing.T) {
	f := newFixture(t)
	p := f.codexProvider("remote-provider", "")
	f.useCodex(f.workers[0].Identity.ID, p.ID)
	c := f.dial(0, "remote-codex")
	ev := f.attachWith(c, codexAttach())
	codexDiscovery(t, ev, p.ID)
	sendModels(t, c, p, codexModels("ultra"))
	f.session("parent", -1)
	const id = "remote-child"
	f.codexSessionInMode(id, false)
	offerTo(t, ev, id)
	epoch := acquire(t, c, id)
	endInterrupted := func(seq uint64, inputs []*pb.SessionReply_Inputs_Input) {
		t.Helper()
		marks := &pb.ReportTurn_Persisted{}
		for _, input := range inputs {
			marks.InputIds = append(marks.InputIds, input.InputId)
		}
		end := wc.Ended(id, epoch, seq, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED, marks)
		end.GetReportTurn().CodexEnvironmentDisconnected = true
		if got := call(t, c, end).GetTurn(); got == nil {
			t.Fatal("interrupted report did not end the turn")
		}
	}
	take := func() []*pb.SessionReply_Inputs_Input {
		return call(t, c, wc.TakeInputs(id, epoch)).GetInputs().GetInputs()
	}
	start := func(seq uint64) {
		t.Helper()
		if got := call(t, c, wc.Started(id, epoch, seq, pb.TurnOrigin_TURN_ORIGIN_INPUT)).GetTurn(); got == nil {
			t.Fatal("missing STARTED")
		}
	}
	inputs := take()
	start(1)
	endInterrupted(1, inputs)

	// Folding other deferred categories must leave the disconnect note.
	deferred := func(key string) store.Input {
		return store.Input{InputID: key, ClientMsgID: key, SessionID: id, Text: "snapshot note", Note: "ledger_merged",
			Kind: store.InputNote, Priority: store.InputNormal, Deferred: true, CreatedAt: ms(f)}
	}
	for i := range store.MaxDeferredNotes {
		_, err := f.st.SubmitInput(t.Context(), deferred(fmt.Sprintf("snapshot-%d", i)))
		must(t, err)
	}
	n, err := f.st.FoldDeferredNotes(t.Context(), deferred("folded"))
	must(t, err)
	if n != store.MaxDeferredNotes {
		t.Fatalf("folded %d notes", n)
	}

	start(2)
	f.input(id, "running input", store.InputNormal)
	running := take()
	if len(running) == 0 {
		t.Fatal("running input was not delivered")
	}
	for _, item := range running {
		if item.Note == "codex_environment_disconnected" {
			t.Fatal("a disconnect note steered a running turn")
		}
	}
	endInterrupted(2, running)
	f.input(id, "third starter", store.InputNormal)
	withNote := take()
	if len(withNote) != 2 || withNote[0].Note != "codex_environment_disconnected" || withNote[1].Text != "third starter" {
		t.Fatalf("expected one folded-independent disconnect note and a starter: %v", withNote)
	}
	wantOk(t, call(t, c, wc.Patch(id, epoch, &pb.PatchSessionState{Persisted: &pb.ReportTurn_Persisted{
		InputIds: []string{withNote[1].InputId},
	}})), false)
	wantOk(t, call(t, c, wc.Release(id, epoch, pb.ReleaseLease_REASON_IDLE)), false)
	if got := f.get(id).State; got != store.SessionIdle {
		t.Fatalf("released lease made the disconnect note runnable: %s", got)
	}
	f.input(id, "after release", store.InputNormal)
	offerTo(t, ev, id)
	epoch = acquire(t, c, id)
	replayed := take()
	if len(replayed) != 2 || replayed[0].InputId != withNote[0].InputId || replayed[1].Text != "after release" {
		t.Fatalf("deferred note did not accompany the next starter: %v", replayed)
	}
}

func TestCodexThreadChangesProviderOnSameWorker(t *testing.T) {
	f := newFixture(t)
	sessions.DisableFallback(f.svc)
	worker := f.workers[0].Identity.ID
	first := f.codexProvider("first", "")
	second := f.codexProvider("second", "")
	f.useCodex(worker, first.ID)
	c := f.dial(0, "codex")
	ev := f.attachWith(c, codexAttach())
	sendModels(t, c, first, codexModels("ultra"))
	_, err := f.st.SetWorkerProviderModels(t.Context(), worker, second.ID, second.UpdatedAt, "fixture",
		[]store.OfferedModel{{ModelID: codexTestModel, SupportedEfforts: []string{"ultra"}}}, ms(f))
	must(t, err)
	wait.For(t, func() bool { return f.stored(first.ID).OffersOn(worker, codexTestModel, "ultra") })
	f.session("parent", 1)
	f.codexSessionInMode("child", false)
	offerTo(t, ev, "child")
	epoch := acquire(t, c, "child")
	wantOk(t, call(t, c, wc.Patch("child", epoch, &pb.PatchSessionState{CodexThreadId: new("original-thread")})), false)
	const rollout = "codex-rollout"
	line := &pb.TranscriptEntry{Json: `{"type":"session_meta"}`}
	wantOk(t, call(t, c, wc.Append("child", epoch, rollout, 1, line)), false)
	wantOk(t, call(t, c, wc.Append("child", epoch, rollout, 1, line)), true)
	turn(t, c, "child", epoch, 1)
	wantOk(t, call(t, c, wc.Release("child", epoch, pb.ReleaseLease_REASON_IDLE)), false)
	if child := f.get("child"); child.PinnedWorkerID != "" || child.LastLeaseWorkerID != worker ||
		child.LastLeaseProviderID != first.ID || child.LeaseWorkerID != "" || child.LeaseProviderID != "" {
		t.Fatalf("released lease did not retain its placement: %+v", child)
	}

	f.input("child", "next", store.InputNormal)
	offerTo(t, ev, "child")
	f.settle()
	// Leave a stale offer in memory and change the provider in the store.
	_, err = f.st.SetWorkerAgentProvider(t.Context(), f.user.ID, worker, store.AgentCodex, second.ID)
	must(t, err)
	next := acquire(t, c, "child")
	if child := f.get("child"); child.State == store.SessionReadOnly || child.CodexThreadID != "original-thread" || child.LeaseProviderID != second.ID {
		t.Fatalf("thread could not move to the selected provider: %+v", child)
	}
	if r := call(t, c, wc.Append("child", epoch, rollout, 2, line)); r.GetFenced().GetEpoch() != next {
		t.Fatalf("old epoch append = %v, want fence at %d", r, next)
	}
	page := call(t, c, wc.Load("child", next, rollout, 0, 1<<20)).GetTranscriptPage()
	if !page.GetDone() || page.GetNextSeq() != 1 || len(page.GetEntries()) != 1 ||
		page.GetEntries()[0].GetJson() != line.GetJson() || page.GetEntries()[0].GetUuid() != "" {
		t.Fatalf("restored Codex rollout = %v", page)
	}
	wantRejected(t, call(t, c, wc.Append("child", next, rollout, 2, line)), pb.SessionReply_Rejected_CODE_INVALID)
	wantOk(t, call(t, c, wc.Append("child", next, rollout, 1, line)), false)
}

func TestCodexLeaseAffinity(t *testing.T) {
	for _, tc := range []struct {
		name        string
		utilization float64
		noReset     bool
		unavailable string
		want        int
	}{
		{name: "better quota elsewhere", utilization: 0.90},
		{name: "above ninety percent without a reset", utilization: 0.99, noReset: true, want: 1},
		{name: "above ninety percent", utilization: 0.91, want: 1},
		{name: "excluded", utilization: 1, want: 1},
		{name: "worker offline", utilization: 0.5, unavailable: "offline", want: 1},
		{name: "effort no longer offered", utilization: 0.5, unavailable: "effort", want: 1},
		{name: "account needs login", utilization: 0.5, unavailable: "account", want: 1},
		{name: "same provider on another worker", unavailable: "shared"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			w0, w1 := f.workers[0].Identity.ID, f.workers[1].Identity.ID
			bound := w0
			if tc.unavailable == "shared" {
				bound = ""
			}
			c0 := f.dial(0, "first")
			ev0 := f.attachWith(c0, codexAttach())
			first := f.codexProvider("first", bound)
			f.useCodex(w0, first.ID)
			report := &pb.CodexProviderReport{
				ProviderId: first.ID, ProviderUpdatedAtUnixMs: first.UpdatedAt,
				Account: &pb.CodexAccount{State: pb.CodexAccount_STATE_LOGGED_IN},
			}
			if bound != "" {
				_, err := f.st.SetWorkerAgentProvider(t.Context(), f.user.ID, w1, store.AgentCodex, first.ID)
				if !errors.Is(err, store.ErrProviderUnavailable) {
					t.Fatalf("assign ChatGPT provider outside its worker: %v", err)
				}
				codexReport(t, c0, report)
			}
			sendModels(t, c0, first, codexModels("ultra"))
			f.session("parent", -1)
			const id = "child"
			f.codexSessionInMode(id, false)
			offerTo(t, ev0, id)
			epoch := acquire(t, c0, id)
			turn(t, c0, id, epoch, 1)
			wantOk(t, call(t, c0, wc.Release(id, epoch, pb.ReleaseLease_REASON_IDLE)), false)

			second := first
			c1 := f.dial(1, "second")
			ev1 := f.attachWith(c1, codexAttach())
			if bound != "" {
				second = f.codexProvider("second", w1)
			}
			f.useCodex(w1, second.ID)
			if bound != "" {
				otherReport := &pb.CodexProviderReport{
					ProviderId: second.ID, ProviderUpdatedAtUnixMs: second.UpdatedAt, Account: report.Account,
					Usage: &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{{
						Name: "five_hour", CodexLimitId: "codex", Utilization: 0.1, ResetsAtUnixMs: ms(f) + 3600_000,
					}}},
				}
				codexReport(t, c1, otherReport)
				// The window with the highest utilization can have a better
				// score than the other window, or no score at all.
				report.Usage = &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{
					{Name: "five_hour", CodexLimitId: "codex", Utilization: tc.utilization, ResetsAtUnixMs: ms(f) + 60_000},
					{Name: "seven_day", CodexLimitId: "codex", Utilization: 0.3, ResetsAtUnixMs: ms(f) + 24*3600_000},
				}}
				if tc.noReset {
					report.Usage.Windows[0].ResetsAtUnixMs = 0
				}
				codexReport(t, c0, report)
			}
			sendModels(t, c1, second, codexModels("ultra"))
			switch tc.unavailable {
			case "offline":
				must(t, c0.Close())
			case "effort":
				sendModels(t, c0, first, codexModels("low"))
			case "account":
				report.Account = &pb.CodexAccount{State: pb.CodexAccount_STATE_NEEDS_LOGIN}
				report.Usage = nil
				codexReport(t, c0, report)
			}
			f.input(id, "next", store.InputNormal)
			offerTo(t, []wc.Events{ev0, ev1}[tc.want], id)
			acquire(t, []*wc.Client{c0, c1}[tc.want], id)
			lease := f.lease(id)
			if lease.WorkerID != []string{w0, w1}[tc.want] || lease.ProviderID != []string{first.ID, second.ID}[tc.want] {
				t.Fatalf("lease = %+v", lease)
			}
		})
	}
}

func TestCodexLeaseAffinitySkipsFullPlacement(t *testing.T) {
	for _, tc := range []struct {
		name       string
		workerFull bool
	}{
		{name: "worker full", workerFull: true},
		{name: "provider full"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			sessions.DisableFallback(f.svc)
			first := f.codexProvider("first", "")
			f.useCodex(f.workers[0].Identity.ID, first.ID)
			c0 := f.dial(0, "first")
			attach := codexAttach()
			if tc.workerFull {
				attach.MaxSessions = 1
			}
			ev0 := f.attachWith(c0, attach)
			sendModels(t, c0, first, codexModels("ultra"))
			// Keep the agent's completion note from reserving the only slot.
			f.session("parent", 1)
			const id, blocker = "child", "blocker"
			f.codexSessionInMode(id, false)
			offerTo(t, ev0, id)
			epoch := acquire(t, c0, id)
			turn(t, c0, id, epoch, 1)
			wantOk(t, call(t, c0, wc.Release(id, epoch, pb.ReleaseLease_REASON_IDLE)), false)

			if tc.workerFull {
				// Occupy the worker with a Claude lease, leaving Codex provider capacity.
				f.heldIdle(c0, ev0, blocker)
			} else {
				// This Codex lease fills the provider's single slot.
				f.codexSessionInMode(blocker, false)
				offerTo(t, ev0, blocker)
				blockerEpoch := acquire(t, c0, blocker)
				f.settle()
				turn(t, c0, blocker, blockerEpoch, 1)
			}
			before := f.lease(blocker)
			second := f.codexProvider("second", "")
			f.useCodex(f.workers[1].Identity.ID, second.ID)
			c1 := f.dial(1, "second")
			ev1 := f.attachWith(c1, codexAttach())
			sendModels(t, c1, second, codexModels("ultra"))

			start := len(f.bus.live())
			f.input(id, "next", store.InputNormal)
			offerTo(t, ev1, id)
			if reason := f.svc.QueueReason(id); reason != pb.QueueReason_QUEUE_REASON_UNSPECIFIED {
				t.Fatalf("queue reason with an available worker = %v", reason)
			}
			f.noReleaseIdle(c0, ev0)
			acquire(t, c1, id)
			if got := f.lease(blocker); got != before {
				t.Fatalf("idle lease changed: got %+v, want %+v", got, before)
			}
			f.bus.mu.Lock()
			defer f.bus.mu.Unlock()
			for i := start; i < len(f.bus.ephemeral); i++ {
				event := f.bus.ephemeral[i]
				if f.bus.ephemeralIDs[i] == id && event.GetKind() == pb.SessionEvent_KIND_QUEUE &&
					event.GetPayloadJson() != `{"queue_reason":"unspecified"}` {
					t.Fatalf("queue event with an available worker = %v", event)
				}
			}
		})
	}
}
