//go:build e2e && linux

package e2e

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func TestFakeWorkerCodexMainSession(t *testing.T) {
	stack := newFakeCodexStack(t, fakeworker.Options{})
	workerID := stack.h.worker.PrincipalID
	providerID := stack.apiProvider(t, workerID)
	stack.waitProvider(t, stack.h.providerID, func(p *pb.Provider) bool {
		return slices.ContainsFunc(workerModelList(p, workerID), func(m *pb.OfferedModel) bool {
			return m.GetModelId() == providertest.Model
		})
	})
	initAgentRepo(t, stack.h.dir)
	api, project := browserSessionAPI(t, stack.h)
	session := openSessionWithConfig(t, api, project, &pb.SessionConfig{
		Model: fakeworker.CodexModel, Effort: "low", PermissionMode: "ask", Speed: "fast",
	})
	watch := session.watch(0)
	logOnFailure(t, watch)
	result := func() string {
		t.Helper()
		e := watch.until(turnResult)
		reply, failure, _ := codexResult(t, e)
		if failure != "" {
			t.Fatalf("Codex turn failed: %s", failure)
		}
		session.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		return reply
	}

	session.send("Hello, Codex", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	if got := result(); got != "You said:\n\n> Hello, Codex" {
		t.Fatalf("first reply = %q", got)
	}
	state := session.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if cfg := state.GetConfig(); cfg.GetAgent() != pb.AgentKind_AGENT_KIND_CODEX || !cfg.GetLocal() ||
		state.GetPinnedWorkerId() != "" || state.GetLeaseWorkerId() != workerID || state.GetLeaseProviderId() != providerID {
		t.Fatalf("Codex placement = %v", state)
	}
	if !slices.ContainsFunc(watch.all, func(event *pb.SessionEvent) bool {
		return event.GetKind() == pb.SessionEvent_KIND_CONTEXT && !event.GetEphemeral() &&
			!strings.Contains(event.GetPayloadJson(), "compact_at_tokens")
	}) {
		t.Fatal("no durable Codex context without a compaction point")
	}

	const command = "printf 'approved'"
	session.send("/fake approve "+command, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	pending := watch.until(contains(pb.SessionEvent_KIND_APPROVAL_PENDING, ""))
	id := eventString(t, pending, "approval_id")
	if eventString(t, pending, "tool") != "commandExecution" || eventString(t, pending, "device") != "" {
		t.Fatalf("Codex approval = %v", pending)
	}
	if got := result(); got != "I declined the command and asked the user for approval." {
		t.Fatalf("approval request turn = %q", got)
	}
	_, err := api.ResolveApproval(session.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{ApprovalId: id, Approve: true}))
	must(t, err)
	watch.until(contains(pb.SessionEvent_KIND_APPROVAL_RESOLVED, ""))
	if got := result(); got != "Ran the approved command: "+command {
		t.Fatalf("approval retry = %q", got)
	}

	session.send("/fake ask", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	question := watch.until(contains(pb.SessionEvent_KIND_APPROVAL_PENDING, ""))
	if raw := eventString(t, question, "input_json"); eventString(t, question, "tool") != "request_user_input" ||
		!strings.Contains(raw, `"id":"title"`) || !strings.Contains(raw, `"options":null`) {
		t.Fatalf("Codex question = %v", question)
	}
	if got := result(); got != "I asked the user two questions." {
		t.Fatalf("question turn = %q", got)
	}
	_, err = api.ResolveApproval(session.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{
		ApprovalId: eventString(t, question, "approval_id"), Approve: true,
		Answers: []*pb.QuestionAnswer{
			{Question: "Which color should the button be?", Selected: []string{"Blue"}},
			{Question: "What title should appear?", Other: "A new title"},
		},
	}))
	must(t, err)
	if got := result(); !strings.Contains(got, `"Which color should the button be?" (id "color")="Blue", "What title should appear?" (id "title")="A new title"`) {
		t.Fatalf("Codex answer turn = %q", got)
	}

	session.send("/fake ask-async", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	async := watch.until(contains(pb.SessionEvent_KIND_APPROVAL_PENDING, "request_user_input_async"))
	if got := result(); got != "I asked the user two questions." {
		t.Fatalf("async question turn = %q", got)
	}
	// The two questions share one non-blocking request, even after the turn ends.
	state = session.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if state.GetPendingApprovalCount() != 0 || state.GetPendingAsyncQuestionCount() != 1 {
		t.Fatalf("async question counts = %v", state)
	}
	_, err = api.ResolveApproval(session.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{
		ApprovalId: eventString(t, async, "approval_id"), Approve: true,
		Answers: []*pb.QuestionAnswer{{Question: "Which color should the button be?", Selected: []string{"Red"}}, {Question: "What title should appear?", Other: "Title"}},
	}))
	must(t, err)
	if got := result(); !strings.Contains(got, "<send_user_message_question_reply>") || !strings.Contains(got, eventString(t, async, "tool_use_id")) || !strings.Contains(got, `"answer":"Title"`) {
		t.Fatalf("async answer = %q", got)
	}

	_, err = api.UpdateSession(session.ctx, connect.NewRequest(&pb.UpdateSessionRequest{
		SessionId: session.id, PermissionMode: proto.String("auto-review"), Speed: proto.String("standard"),
	}))
	must(t, err)
	testwait.For(t, func() bool {
		current, err := api.GetSession(session.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: session.id}))
		must(t, err)
		cfg := current.Msg.GetConfig()
		return cfg.GetEffectivePermissionMode() == "auto-review" && cfg.EffectiveSpeed != nil && cfg.GetEffectiveSpeed() == "standard"
	})
	_, err = api.SendMessage(session.ctx, connect.NewRequest(&pb.SendMessageRequest{
		SessionId: session.id, ClientMsgId: uuid.NewString(), Text: "/fake codex-settings", Effort: proto.String("high"),
	}))
	must(t, err)
	if got := result(); got != fmt.Sprintf(`{"effort":"high","model":%q,"permission_mode":"auto-review","speed":"standard"}`, fakeworker.CodexModel) {
		t.Fatalf("worker settings = %s", got)
	}
	var methods []string
	var target string
	for _, event := range watch.all {
		switch event.GetKind() {
		case pb.SessionEvent_KIND_CODEX_REVIEW:
			var review struct {
				Method string
				Params struct{ TargetItemID string }
			}
			must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &review))
			if event.GetEphemeral() || (target != "" && target != review.Params.TargetItemID) {
				t.Fatalf("mismatched review event = %v", event)
			}
			methods = append(methods, review.Method)
			target = review.Params.TargetItemID
		}
	}
	if target == "" || !slices.Equal(methods, []string{"item/autoApprovalReview/started", "item/autoApprovalReview/completed"}) ||
		!slices.ContainsFunc(watch.all, func(event *pb.SessionEvent) bool {
			return event.GetKind() == pb.SessionEvent_KIND_CODEX_ITEM && eventString(t, event, "id") == target
		}) {
		t.Fatalf("Guardian target %q, methods %v", target, methods)
	}

	for _, tc := range []struct {
		name, model string
		kind        pb.AgentKind
	}{
		{"codex-child", fakeworker.CodexMiniModel, pb.AgentKind_AGENT_KIND_CODEX},
		{"claude-child", providertest.Model, pb.AgentKind_AGENT_KIND_CLAUDE_CODE},
	} {
		request := codexCreate(tc.name, "/fake ask", tc.model, "standard")
		request.GetCreate().Effort = ""
		wantEffort := "medium"
		if tc.kind == pb.AgentKind_AGENT_KIND_CODEX {
			wantEffort = "low"
		}
		body, err := protojson.Marshal(request)
		must(t, err)
		session.send("/fake agent "+string(body), pb.InputPriority_INPUT_PRIORITY_NORMAL)
		event := watch.until(durableContains(pb.SessionEvent_KIND_RESULT, `created`))
		reply, failure, _ := codexResult(t, event)
		var created pb.AgentReply
		must(t, protojson.Unmarshal([]byte(reply), &created))
		id := created.GetCreated().GetSessionId()
		if failure != "" || id == "" {
			t.Fatalf("agent_create %s = %v, %s", tc.name, &created, failure)
		}
		child := &sessionBrowser{t: t, ctx: session.ctx, api: api, id: id}
		got := child.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		if got.GetParentSessionId() != session.id || got.GetConfig().GetAgent() != tc.kind || got.GetConfig().GetEffort() != wantEffort {
			t.Fatalf("child %s = %v", tc.name, got)
		}
		events := durableUntil(t, child.watch(0), turnResult)
		if reply := eventString(t, events[len(events)-1], "result"); reply != "You said:\n\n> /fake ask" ||
			slices.ContainsFunc(events, func(event *pb.SessionEvent) bool {
				return event.GetKind() == pb.SessionEvent_KIND_APPROVAL_PENDING
			}) {
			t.Fatalf("child %s ran the ask trigger: %q", tc.name, reply)
		}
	}
}

func TestSessionCreationPlacementForBothAgentKinds(t *testing.T) {
	success := make(chan string, 1)
	opts := fakeworker.Options{EnableCodex: true, CodexLoginSuccess: success}
	s := newFakeCodexStack(t, opts)
	ctx := testwait.Ctx(t)
	near := s.h.worker.PrincipalID
	nearCodex := s.chatProvider(t, near, "Local ChatGPT", success)
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.open(t, dir, "")
	parent := a.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)

	token, _, err := auth.CreateEnrollToken(ctx, s.h.st, s.h.user(), store.KindWorker, time.Hour, time.Now())
	must(t, err)
	enrolled, err := auth.Enroll(ctx, s.h.st, auth.EnrollRequest{
		Token: token, Kind: store.KindWorker, Name: "far", MachineID: "another-machine", OS: "linux", Arch: "amd64",
	}, time.Now())
	must(t, err)
	far := enrolled.Identity.ID
	farSuccess := make(chan string, 1)
	opts.CodexLoginSuccess = farSuccess
	cred := credfile.File{ControlPlaneURL: s.h.base, Role: credfile.RoleWorker, PrincipalID: far, Token: enrolled.Token}
	startFakeWorker(t, &harness{worker: cred}, opts)
	s.waitWorker(t, far)
	farCodex := s.chatProvider(t, far, "Remote ChatGPT", farSuccess)
	created, err := s.providers.CreateProvider(ctx, connect.NewRequest(&pb.CreateProviderRequest{
		Provider: providertest.Spec("Remote Claude", "sk-far"),
	}))
	must(t, err)
	farClaude := created.Msg.GetProvider().GetProviderId()
	providertest.Choose(ctx, t, s.machines, far, farClaude)
	s.waitProvider(t, farClaude, func(p *pb.Provider) bool {
		return slices.ContainsFunc(workerModelList(p, far), func(m *pb.OfferedModel) bool { return m.GetModelId() == providertest.Model })
	})

	// The workers' own usage reports (each fake turn sends one) must not
	// overwrite the windows set here: these observations are an hour ahead,
	// so every real report is older and discarded.
	observed := time.Now().Add(time.Hour).UnixMilli()
	putUsage := func(claude, codex string, utilization float64) {
		t.Helper()
		now := time.Now()
		observed++
		window := store.UsageWindow{Name: "five_hour", Utilization: utilization, ResetsAt: now.Add(time.Hour).UnixMilli()}
		stored, err := s.h.st.SetProviderUsage(ctx, claude, store.ProviderUsage{ObservedAt: observed, Windows: []store.UsageWindow{window}})
		must(t, err)
		if !stored {
			t.Fatal("Claude quota update was discarded")
		}
		p, err := s.h.st.GetProvider(ctx, s.h.user(), codex, now.UnixMilli())
		must(t, err)
		window.CodexLimitID, window.DurationMinutes = "codex", 300
		stored, err = s.h.st.SetCodexProviderReport(ctx, p, store.CodexProviderReport{
			Usage: &store.ProviderUsage{ObservedAt: observed, Windows: []store.UsageWindow{window}},
		})
		must(t, err)
		if !stored {
			t.Fatal("Codex quota update was discarded")
		}
	}
	putUsage(farClaude, farCodex, 0.1)
	for _, tc := range []struct {
		name   string
		use    float64
		local  bool
		worker string
	}{
		{name: "healthy", use: 0.8, local: true, worker: near},
		{name: "free-choice", use: 0.85, worker: far},
	} {
		putUsage(s.h.providerID, nearCodex, tc.use)
		for _, kind := range []struct {
			name, model string
			agent       pb.AgentKind
		}{
			{"claude", providertest.Model, pb.AgentKind_AGENT_KIND_CLAUDE_CODE},
			{"codex", fakeworker.CodexModel, pb.AgentKind_AGENT_KIND_CODEX},
		} {
			name := tc.name + "-" + kind.name
			check := func(got *pb.Session) {
				t.Helper()
				if got.GetConfig().GetAgent() != kind.agent || got.GetConfig().GetLocal() != tc.local || got.GetPinnedWorkerId() != "" {
					t.Fatalf("%s placement = %v, want %s local=%t and no pin", name, got, kind.name, tc.local)
				}
			}
			main := openSessionWithConfig(t, a.main.api, parent.GetProjectId(), &pb.SessionConfig{Model: kind.model})
			check(main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED))

			child := a.create(codexCreate(name, "Verify creation placement", kind.model, "standard"))
			testwait.For(t, func() bool {
				r, err := a.main.api.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: child.GetSessionId()}))
				must(t, err)
				check(r.Msg)
				if worker := r.Msg.GetLeaseWorkerId(); worker != "" && worker != tc.worker {
					t.Fatalf("%s agent lease worker = %q, want %q", name, worker, tc.worker)
				}
				return r.Msg.GetLeaseWorkerId() != ""
			})
		}
	}
}
