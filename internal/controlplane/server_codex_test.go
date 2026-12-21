package controlplane_test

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
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

func TestCodexAgentCreateAndRead(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	ctx := wait.Ctx(t)
	const model, name = "codex-model", "codex-agent"

	p, err := h.provider.CreateProvider(ctx, connect.NewRequest(&pb.CreateProviderRequest{Provider: &pb.Provider{
		Name: "Codex platform", Kind: pb.Provider_KIND_CODEX,
		Credential: &pb.Provider_CodexApiKey_{CodexApiKey: &pb.Provider_CodexApiKey{Key: "codex-test-key"}},
	}}))
	checkAgentTest(t, err)
	id := p.Msg.GetProvider().GetProviderId()
	owner := h.box.Identity.UserID
	stored, err := h.st.GetProvider(ctx, owner, id, time.Now().UnixMilli())
	checkAgentTest(t, err)
	token, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, time.Now())
	checkAgentTest(t, err)
	w, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: "codex-worker", MachineID: "codex-host"}, time.Now())
	checkAgentTest(t, err)
	_, err = h.machines.SetWorkerAgentProvider(ctx, connect.NewRequest(&pb.SetWorkerAgentProviderRequest{
		WorkerId: w.Identity.ID, Agent: pb.AgentKind_AGENT_KIND_CODEX, ProviderId: id,
	}))
	checkAgentTest(t, err)
	_, err = h.st.SetWorkerProviderModels(ctx, w.Identity.ID, id, stored.UpdatedAt, "1",
		[]store.OfferedModel{{ModelID: model, SupportedEfforts: []string{"ultra"}, DefaultEffort: "ultra", SupportedSpeeds: []string{"ultrafast"}}}, time.Now().UnixMilli())
	checkAgentTest(t, err)

	usage := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}}
	visible := func(req *pb.AgentRequest) *pb.AgentReply_Usage_Entry {
		t.Helper()
		for _, entry := range agentRequest(t, main, req).GetUsage().GetEntries() {
			if entry.GetModelId() == model && entry.GetAgent() == pb.AgentKind_AGENT_KIND_CODEX {
				return entry
			}
		}
		return nil
	}

	create := agentCreate(name, "first Codex prompt")
	checkCreate := func() *pb.AgentReply {
		pending := startAgentRequest(t, main, create)
		h.checked(t, h.dispatch(t, name), readyAgent(name))
		return wait.Recv(t, pending)
	}
	create.GetCreate().Model, create.GetCreate().Effort, create.GetCreate().Speed = model, "ultra", "ultrafast"
	if entry := visible(usage); entry != nil {
		t.Fatalf("offline Codex provider = %v, want no models", entry)
	}
	if got := checkCreate().GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_MODEL_UNAVAILABLE || got.GetMessage() != fmt.Sprintf("No connected worker offers model %q.", model) {
		t.Fatalf("create with only an offline worker = %v", got)
	}

	boot, err := uuid.NewV7()
	checkAgentTest(t, err)
	c, err := wc.Dial(ctx, wc.Options{URL: h.base, Token: w.Token, PrincipalID: w.Identity.ID, BootID: boot.String()})
	checkAgentTest(t, err)
	t.Cleanup(func() { _ = c.Close() })
	events, err := c.Attach(ctx, &pb.Attach{MaxSessions: 2, Agents: []*pb.AgentStatus{{
		Agent: pb.AgentKind_AGENT_KIND_CODEX, State: pb.AgentStatus_STATE_INSTALLED, InstalledVersion: "1", TargetVersion: "1",
	}}})
	checkAgentTest(t, err)
	if hint, err := events.NextEvent(ctx); err != nil || hint.GetAgentsWanted() == nil {
		t.Fatalf("Attach event = %v, %v", hint, err)
	}
	if entry := visible(usage); entry == nil || !slices.Equal(entry.GetEfforts(), []string{"ultra"}) {
		t.Fatalf("attached Codex provider = %v, want model %s", entry, model)
	}
	mainSession, err := h.api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: h.project, ClientRequestId: "codex-main",
		Config: &pb.SessionConfig{Model: model}}))
	checkAgentTest(t, err)
	if got := mainSession.Msg.GetSession().GetConfig().GetAgent(); got != pb.AgentKind_AGENT_KIND_CODEX {
		t.Fatalf("main session uses %s, want Codex", got)
	}
	if got := mainSession.Msg.GetSession().GetConfig().GetEffort(); got != "ultra" {
		t.Fatalf("main effort = %q, want ultra", got)
	}
	filter := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{Agents: []pb.AgentKind{pb.AgentKind_AGENT_KIND_CODEX}}}}
	if entries := agentRequest(t, main, filter).GetUsage().GetEntries(); len(entries) != 1 || entries[0].GetModelId() != model {
		t.Fatalf("filtered usage = %v", entries)
	}
	create.GetCreate().Effort = "medium"
	if got := checkCreate().GetRejected().GetCode(); got != pb.AgentReply_Rejected_CODE_INVALID {
		t.Fatalf("unsupported effort = %v", got)
	}
	create.GetCreate().Effort = "ultra"
	pending := startAgentRequest(t, main, create)
	h.checked(t, h.dispatch(t, name), readyAgent(name))
	child := wait.Recv(t, pending).GetCreated().GetSessionId()
	if child == "" {
		t.Fatal("Codex agent was not created")
	}
	session, err := h.st.GetSession(ctx, child, time.Now().UnixMilli())
	checkAgentTest(t, err)
	if session.Agent != store.AgentCodex || session.Local || session.PinnedWorkerID != "" || session.Speed != "ultrafast" || session.PermissionMode != "" {
		t.Fatalf("Codex session placement = %v, %t, %q, %q, %q",
			session.Agent, session.Local, session.PinnedWorkerID, session.Speed, session.PermissionMode)
	}
	list := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}}).GetAgents().GetAgents()
	if len(list) != 1 || list[0].GetAgentKind() != pb.AgentKind_AGENT_KIND_CODEX {
		t.Fatalf("agent list = %v", list)
	}

	for {
		hint, err := events.Next(ctx)
		checkAgentTest(t, err)
		if hint.GetOffer().GetSessionId() == child {
			break
		}
	}
	sessionCall := func(req *pb.SessionRequest) *pb.SessionReply {
		t.Helper()
		resp, err := c.Session(ctx, req)
		checkAgentTest(t, err)
		if resp.GetRejected() != nil || resp.GetFenced() != nil {
			t.Fatalf("session reply = %v", resp)
		}
		return resp
	}
	lease := sessionCall(wc.Acquire(child, true)).GetLease()
	if lease == nil || lease.GetConfig().GetLocal() || lease.GetDeviceId() != h.box.Identity.ID {
		t.Fatalf("expected remote Codex lease with the device id, got %v", lease)
	}
	epoch := lease.GetEpoch()
	sessionCall(wc.Patch(child, epoch, &pb.PatchSessionState{CodexThreadId: new("codex-thread")}))
	sessionCall(wc.TakeInputs(child, epoch))
	sessionCall(wc.Started(child, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))

	longReply := strings.Repeat("é", 18000)
	reply, err := json.Marshal(map[string]string{"type": "agentMessage", "text": longReply})
	checkAgentTest(t, err)
	durable := []*pb.PublishEvents_Event{{Kind: pb.SessionEvent_KIND_USER, Json: `{"message":{"content":"first Codex prompt"}}`}}
	result, err := json.Marshal(map[string]any{"result": "nonadjacent reply", "is_error": true,
		"errors": []string{"app-server error", "Codex turn diagnostic"}, "duration_ms": 15,
		"usage": map[string]int{"input_tokens": 12, "output_tokens": 4}, "total_cost_usd": 0.000015})
	checkAgentTest(t, err)
	for _, raw := range []string{
		string(reply),
		`{"type":"agentMessage","text":"nonadjacent reply"}`,
		`{"type":"reasoning","summary":["considering approach"],"content":["read the files"]}`,
		`{"type":"commandExecution","command":"echo hello","aggregatedOutput":"hello output"}`,
		`{"type":"fileChange","changes":[{"path":"main.go","kind":{"type":"update"},"diff":"+ new line"}]}`,
		`{"type":"mcpToolCall","server":"circus","tool":"attachment_list","arguments":{},"result":{"content":[]}}`,
		`{"type":"webSearch","query":"search phrase"}`,
		`{"type":"plan","text":"write the tests"}`,
		`{"type":"contextCompaction"}`,
	} {
		durable = append(durable, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_ITEM, Json: raw})
	}
	durable = append(durable,
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_ERROR, Json: `{"error":{"message":"app-server error"},"willRetry":false}`},
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_RESULT, Json: string(result)},
	)
	sessionCall(wc.Publish(child, epoch, 1, durable...))
	ended := wc.Ended(child, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_ERROR, nil)
	ended.GetReportTurn().UsageJson = `{"input_tokens":12,"output_tokens":4,"duration_ms":15,"total_cost_usd":0.000015}`
	sessionCall(ended)
	sessionCall(wc.Release(child, epoch, pb.ReleaseLease_REASON_IDLE))
	h.waitNote(t, "error", "Codex turn diagnostic")
	session, err = h.st.GetSession(ctx, child, time.Now().UnixMilli())
	checkAgentTest(t, err)
	if session.Usage.InputTokens != 12 || session.Usage.OutputTokens != 4 || session.Usage.DurationMs != 15 || session.Usage.CostMicroUSD != 15 {
		t.Fatalf("Codex turn usage = %+v", session.Usage)
	}

	read := &pb.AgentRequest_Read{Name: name, Turn: 1}
	var rendered strings.Builder
	for pages := 0; ; pages++ {
		got := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: read}}).GetTranscript()
		if got.GetTurn() != 1 || len(got.GetText()) > 32<<10 || pages >= 8 {
			t.Fatalf("invalid Codex read page %d", pages)
		}
		rendered.WriteString(got.GetText())
		read.PageToken = got.GetNextPageToken()
		if read.PageToken == "" {
			break
		}
	}
	if count := strings.Count(rendered.String(), "nonadjacent reply"); count != 2 {
		t.Fatalf("read rendered %d copies of the nonadjacent reply, want 2", count)
	}
	for _, once := range []string{longReply, "[error] app-server error", "[error] Codex turn diagnostic"} {
		if count := strings.Count(rendered.String(), once); count != 1 {
			t.Fatalf("read rendered %d copies of %q", count, once[:min(len(once), 32)])
		}
	}
	for _, text := range []string{longReply, "User: first Codex prompt", "considering approach", "read the files", "echo hello", "hello output", "main.go", "+ new line",
		"circus/attachment_list", "search phrase", "write the tests", "context compacted", "app-server error", "[error]"} {
		if !strings.Contains(rendered.String(), text) {
			t.Fatalf("Codex read did not render %q", text[:min(len(text), 64)])
		}
	}
	if response := agentRequest(t, main, agentSend(name, "next", false)); response.GetOk() == nil {
		t.Fatalf("send = %v", response)
	}
	for {
		hint, err := events.Next(ctx)
		checkAgentTest(t, err)
		if hint.GetOffer().GetSessionId() == child {
			break
		}
	}
	epoch = sessionCall(wc.Acquire(child, true)).GetLease().GetEpoch()
	sessionCall(wc.TakeInputs(child, epoch))
	sessionCall(wc.Started(child, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	sessionCall(wc.Publish(child, epoch, 1,
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_ITEM, Json: `{"type":"agentMessage","text":"adjacent reply"}`},
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CODEX_REVIEW, Json: `{"method":"item/autoApprovalReview/completed","params":{"targetItemId":"command"}}`},
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CONTEXT, Json: `{"used_tokens":12,"max_tokens":100,"model":"codex-model","selected_model":"codex-model"}`},
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_RESULT, Json: `{"result":"adjacent reply","errors":[]}`},
	))
	sessionCall(wc.Ended(child, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil))
	read = &pb.AgentRequest_Read{Name: name, Turn: 2}
	got := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: read}}).GetTranscript()
	if strings.Count(got.GetText(), "adjacent reply") != 1 {
		t.Fatalf("adjacent reply read = %v", got)
	}

	mainID := mainSession.Msg.GetSession().GetSessionId()
	_, err = h.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{
		SessionId: mainID, ClientMsgId: "ask", Text: "Ask a question",
	}))
	checkAgentTest(t, err)
	for {
		hint, err := events.Next(ctx)
		checkAgentTest(t, err)
		if hint.GetOffer().GetSessionId() == mainID {
			break
		}
	}
	mainEpoch := sessionCall(wc.Acquire(mainID, true)).GetLease().GetEpoch()
	raw := `{"questions":[{"id":"q","header":"Question","question":"` + strings.Repeat("é", (4<<10)/2+1) + `","options":null}]}`
	refused, err := c.Session(ctx, wc.Op(mainID, mainEpoch, &pb.RequestApproval{
		Kind: pb.ApprovalKind_APPROVAL_KIND_QUESTION, Tool: "request_user_input", ToolUseId: "long-question", InputJson: raw,
	}))
	checkAgentTest(t, err)
	if got := refused.GetRejected(); got.GetCode() != pb.SessionReply_Rejected_CODE_INVALID ||
		!strings.Contains(got.GetMessage(), "4096") {
		t.Fatalf("overlong question = %v", refused)
	}
	sessionCall(wc.TakeInputs(mainID, mainEpoch))
	sessionCall(wc.Started(mainID, mainEpoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	const asyncJSON = `{"questions":[{"id":"[\"request_user_input_async\",\"call\",0]","header":"Question 1","question":"Color?","isOther":true,"options":[{"label":"Blue","description":""}]}]}`
	ask := wc.Op(mainID, mainEpoch, &pb.RequestApproval{Kind: pb.ApprovalKind_APPROVAL_KIND_QUESTION, Tool: "request_user_input_async", ToolUseId: "call", InputJson: asyncJSON, Display: "Color?"})
	approvalID := sessionCall(ask).GetApproval().GetApprovalId()
	if again := sessionCall(ask).GetApproval(); !again.GetDeduplicated() || again.GetApprovalId() != approvalID {
		t.Fatalf("duplicate question = %v", again)
	}
	pendingApprovals, err := h.api.ListApprovals(ctx, connect.NewRequest(&pb.ListApprovalsRequest{SessionId: mainID}))
	checkAgentTest(t, err)
	if a := pendingApprovals.Msg.GetApprovals(); len(a) != 1 || a[0].GetTool() != "request_user_input_async" || a[0].GetInputJson() != asyncJSON || a[0].GetExpiresAtUnixMs() != 0 {
		t.Fatalf("async approval = %v", a)
	}
	checkCounts := func(session *pb.Session, want uint32) {
		t.Helper()
		if session.GetSessionId() != mainID || session.GetPendingApprovalCount() != 0 || session.GetPendingAsyncQuestionCount() != want {
			t.Fatalf("expected 0 blocking and %d async requests for %s, got %v", want, mainID, session)
		}
	}
	snapshot := func() *pb.Session {
		t.Helper()
		resp, err := h.api.GetSession(ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: mainID}))
		checkAgentTest(t, err)
		return resp.Msg
	}
	current := snapshot()
	checkCounts(current, 1)
	if current.GetState() != pb.Session_STATE_RUNNING {
		t.Fatalf("question changed turn state: %v", current)
	}
	listMain, err := h.api.ListSessions(ctx, connect.NewRequest(&pb.ListSessionsRequest{ProjectId: h.project}))
	checkAgentTest(t, err)
	index := slices.IndexFunc(listMain.Msg.GetSessions(), func(s *pb.Session) bool { return s.GetSessionId() == mainID })
	if index < 0 {
		t.Fatal("missing main session")
	}
	checkCounts(listMain.Msg.GetSessions()[index], 1)
	updated, err := h.api.UpdateSession(ctx, connect.NewRequest(&pb.UpdateSessionRequest{SessionId: mainID, Title: new("Question pending")}))
	checkAgentTest(t, err)
	checkCounts(updated.Msg, 1)
	answer := &pb.QuestionAnswer{Question: "Color?", Selected: []string{"Blue"}, Other: "Red"}
	resolve := func() error {
		_, err := h.api.ResolveApproval(ctx, connect.NewRequest(&pb.ResolveApprovalRequest{ApprovalId: approvalID, Approve: true, Answers: []*pb.QuestionAnswer{answer}}))
		return err
	}
	if err := resolve(); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("ambiguous answer: %v", err)
	}
	answer.Other = ""
	checkAgentTest(t, resolve())
	checkAgentTest(t, resolve())
	checkCounts(snapshot(), 0)
	inputs := sessionCall(wc.TakeInputs(mainID, mainEpoch)).GetInputs().GetInputs()
	const want = `<send_user_message_question_reply>
[{"answer":"Blue","question":"Color?","questionItemId":"[\"request_user_input_async\",\"call\",0]"}]
</send_user_message_question_reply>`
	if len(inputs) != 2 || inputs[0].GetText() != "Ask a question" || inputs[1].GetKind() != pb.SessionReply_Inputs_Input_KIND_ANSWER || inputs[1].GetText() != want {
		t.Fatalf("answer during active turn = %v", inputs)
	}
	// A NOW input can already be taken when the worker reports the stop.
	// The answer and replacement must be delivered in the same take.
	_, err = h.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{
		SessionId: mainID, ClientMsgId: "now", Text: "Replacement", Priority: pb.InputPriority_INPUT_PRIORITY_NOW,
	}))
	checkAgentTest(t, err)
	take := func() []*pb.SessionReply_Inputs_Input {
		return sessionCall(wc.TakeInputs(mainID, mainEpoch)).GetInputs().GetInputs()
	}
	if got := take(); len(got) != 3 || got[2].GetText() != "Replacement" {
		t.Fatalf("taken before stop = %v", got)
	}
	stop := wc.Ended(mainID, mainEpoch, 1, pb.TurnOutcome_TURN_OUTCOME_STOPPED, &pb.ReportTurn_Persisted{InputIds: []string{inputs[0].InputId}})
	stop.GetReportTurn().DeferredInputIds = []string{inputs[1].InputId}
	sessionCall(stop)
	replacement := take()
	if len(replacement) != 2 || !replacement[0].GetDeferred() || replacement[0].GetText() != want ||
		replacement[1].GetDeferred() || replacement[1].GetPriority() != pb.InputPriority_INPUT_PRIORITY_NOW {
		t.Fatalf("replacement = %v", replacement)
	}
	sessionCall(wc.Started(mainID, mainEpoch, 2, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	sessionCall(wc.Patch(mainID, mainEpoch, &pb.PatchSessionState{Persisted: &pb.ReportTurn_Persisted{InputIds: []string{replacement[1].InputId}}}))
	sessionCall(stop)
	if got := take(); len(got) != 1 || got[0].InputId != inputs[1].InputId {
		t.Fatalf("duplicate stop changed subsequent delivery: %v", got)
	}
	// Losing the thread expires both pending questions once, even on release retry.
	sessionCall(wc.Patch(mainID, mainEpoch, &pb.PatchSessionState{CodexThreadId: new("missing-thread")}))
	var ids []string
	for _, id := range []string{"second", "third"} {
		a := sessionCall(wc.Op(mainID, mainEpoch, &pb.RequestApproval{
			Kind: pb.ApprovalKind_APPROVAL_KIND_QUESTION, Tool: "request_user_input_async", ToolUseId: id,
			InputJson: strings.ReplaceAll(asyncJSON, "call", id), Display: "Color?",
		}))
		ids = append(ids, a.GetApproval().GetApprovalId())
	}
	checkCounts(snapshot(), 2)
	for range 2 {
		sessionCall(wc.Release(mainID, mainEpoch, pb.ReleaseLease_REASON_CODEX_THREAD_LOST))
	}
	checkCounts(snapshot(), 0)
	page, err := h.st.ReadEvents(ctx, store.EventFilter{SessionID: mainID, Limit: 100, MaxBytes: store.MaxTranscriptPageBytes})
	checkAgentTest(t, err)
	for _, id := range ids {
		a, err := h.st.GetApproval(ctx, id)
		checkAgentTest(t, err)
		if a.State != store.ApprovalExpired || a.InputJSON != "" {
			t.Fatalf("expired question = %v", a)
		}
		count := 0
		for _, e := range page.Events {
			if e.Kind == store.EventKindApprovalResolved && strings.Contains(string(e.Payload), id) &&
				strings.Contains(string(e.Payload), `"kind":"question"`) && strings.Contains(string(e.Payload), `"state":"expired"`) {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("%d expiry events for %s", count, id)
		}
	}
}

func TestAgentUsagePerKindAndModelQuota(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	ctx := wait.Ctx(t)
	h.waitSession(t, h.parent.SessionId, func(s store.Session) bool { return s.LastTurnOutcome == store.TurnCompleted })
	wait.For(t, func() bool {
		p, err := h.st.GetProvider(ctx, h.box.Identity.UserID, h.providerID, time.Now().UnixMilli())
		checkAgentTest(t, err)
		return p.Usage != nil
	})
	now := time.Now().UnixMilli()
	windows := []store.UsageWindow{
		{Name: "five_hour", Utilization: 0.3, ResetsAt: now + 60_000},
		{Name: "model_sonnet", ModelScoped: true, ModelMatch: "sonnet", Utilization: 1, ResetsAt: now + 120_000},
		{Name: "model_", ModelScoped: true, Utilization: 1, ResetsAt: now + 180_000},
	}
	stored, err := h.st.SetProviderUsage(ctx, h.providerID, store.ProviderUsage{ObservedAt: now, Windows: windows})
	checkAgentTest(t, err)
	if !stored {
		t.Fatal("quota update did not apply")
	}
	kind := pb.AgentKind_AGENT_KIND_CLAUDE_CODE
	request := func(kinds ...pb.AgentKind) *pb.AgentReply {
		t.Helper()
		return agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{Agents: kinds}}})
	}
	entries := request(kind).GetUsage().GetEntries()
	if len(entries) < 2 {
		t.Fatalf("wanted multiple models, got %v", entries)
	}
	for _, e := range entries {
		if e.GetAgent() != kind || !slices.Equal(e.GetEfforts(), store.Efforts) || !slices.Equal(e.GetSpeeds(), []string{"fast"}) {
			t.Errorf("Claude Code entry = %v", e)
		}
		if e.GetModelId() == providertest.Model {
			if !e.GetExhausted() || e.GetResetsAtUnixMs() != windows[1].ResetsAt || len(e.GetWindows()) != 2 ||
				e.GetWindows()[1].GetModelMatch() != "sonnet" {
				t.Errorf("scoped model = %v", e)
			}
		} else if e.GetExhausted() || e.GetResetsAtUnixMs() != 0 || len(e.GetWindows()) != 1 ||
			e.GetWindows()[0].GetName() != "five_hour" {
			t.Errorf("unrelated model = %v", e)
		}
	}
	if !slices.ContainsFunc(entries, func(e *pb.AgentReply_Usage_Entry) bool { return e.GetModelId() == providertest.Model }) {
		t.Fatalf("missing scoped model in %v", entries)
	}
	if empty := request(pb.AgentKind_AGENT_KIND_CODEX).GetUsage(); empty == nil || len(empty.GetEntries()) != 0 {
		t.Fatalf("expected an empty Codex catalog, got %v", empty)
	}
	for _, kinds := range [][]pb.AgentKind{{kind, kind}, {pb.AgentKind_AGENT_KIND_UNSPECIFIED}, {pb.AgentKind(99)}} {
		if got := request(kinds...).GetRejected(); got.GetCode() != pb.AgentReply_Rejected_CODE_INVALID {
			t.Errorf("filter %v = %v", kinds, got)
		}
	}
}

func TestAgentUsageCatalogAndLinkByteLimits(t *testing.T) {
	h := newAgentHarnessWithConfig(t, true, controlplane.Config{MaxMessageBytes: 256 << 10})
	main := wait.Recv(t, h.leases)
	ctx := wait.Ctx(t)
	owner := h.box.Identity.UserID
	var providers []string
	for i := range auth.MaxLiveWorkers - 1 {
		token, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, time.Now())
		checkAgentTest(t, err)
		name := fmt.Sprintf("catalog-%d", i)
		w, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: name, MachineID: name}, time.Now())
		checkAgentTest(t, err)
		id := providertest.Use(ctx, t, h.provider, h.machines, name, w.Identity.ID)
		providers = append(providers, id)
		now := time.Now().UnixMilli()
		p, err := h.st.GetProvider(ctx, owner, id, now)
		checkAgentTest(t, err)
		var models []store.OfferedModel
		for j := range store.MaxOfferedModels {
			models = append(models, store.OfferedModel{
				ModelID:     fmt.Sprintf("%s-%02d-%s", name, j, strings.Repeat("m", 210)),
				DisplayName: strings.Repeat("d", 120),
			})
		}
		_, err = h.st.SetWorkerProviderModels(ctx, w.Identity.ID, id, p.UpdatedAt, "1", models, now)
		checkAgentTest(t, err)
		codex, err := h.provider.CreateProvider(ctx, connect.NewRequest(&pb.CreateProviderRequest{Provider: &pb.Provider{
			Name: name + " Codex", Kind: pb.Provider_KIND_CODEX,
			Credential: &pb.Provider_CodexApiKey_{CodexApiKey: &pb.Provider_CodexApiKey{Key: "codex-test-key"}},
		}}))
		checkAgentTest(t, err)
		cp := codex.Msg.GetProvider()
		_, err = h.machines.SetWorkerAgentProvider(ctx, connect.NewRequest(&pb.SetWorkerAgentProviderRequest{
			WorkerId: w.Identity.ID, Agent: pb.AgentKind_AGENT_KIND_CODEX, ProviderId: cp.GetProviderId(),
		}))
		checkAgentTest(t, err)
		for i := range models {
			models[i].SupportedEfforts = []string{"low"}
		}
		_, err = h.st.SetWorkerProviderModels(ctx, w.Identity.ID, cp.GetProviderId(), cp.GetUpdatedAtUnixMs(), "1", models, time.Now().UnixMilli())
		checkAgentTest(t, err)
		boot, err := uuid.NewV7()
		checkAgentTest(t, err)
		c, err := wc.Dial(ctx, wc.Options{URL: h.base, Token: w.Token, PrincipalID: w.Identity.ID, BootID: boot.String()})
		checkAgentTest(t, err)
		t.Cleanup(func() { _ = c.Close() })
		events, err := c.Attach(ctx, &pb.Attach{MaxSessions: 1, Agents: append(wc.ClaudeInstalled(), &pb.AgentStatus{
			Agent: pb.AgentKind_AGENT_KIND_CODEX, State: pb.AgentStatus_STATE_INSTALLED, InstalledVersion: "1", TargetVersion: "1",
		})})
		checkAgentTest(t, err)
		if hint, err := events.NextEvent(ctx); err != nil || hint.GetAgentsWanted() == nil {
			t.Fatalf("Attach event = %v, %v", hint, err)
		}
	}
	req := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}}
	first := agentRequest(t, main, req).GetUsage().GetEntries()
	if len(first) != 128 {
		t.Fatalf("catalog has %d entries, want 128 from over 160 offers", len(first))
	}
	usage := store.ProviderUsage{ObservedAt: time.Now().UnixMilli()}
	for i := range store.MaxUsageWindows {
		usage.Windows = append(usage.Windows, store.UsageWindow{
			Name: fmt.Sprintf("%02d_%s", i, strings.Repeat("w", 60)), Utilization: 0.5, ResetsAt: usage.ObservedAt + 3600_000,
			ModelScoped: true, ModelMatch: strings.Repeat("m", 64), DurationMinutes: 10080,
		})
	}
	for _, id := range providers {
		_, err := h.st.SetProviderUsage(ctx, id, usage)
		checkAgentTest(t, err)
	}
	trimmed := agentRequest(t, main, req).GetUsage().GetEntries()
	if len(trimmed) == 0 || len(trimmed) >= len(first) {
		t.Fatalf("byte-limited catalog has %d of %d entries", len(trimmed), len(first))
	}
	for i, entry := range trimmed {
		if entry.GetModelId() != first[i].GetModelId() || entry.GetAgent() != first[i].GetAgent() {
			t.Fatalf("entry %d changed from %s to %s", i, first[i].GetModelId(), entry.GetModelId())
		}
		if entry.GetAgent() == pb.AgentKind_AGENT_KIND_CLAUDE_CODE && strings.HasPrefix(entry.GetModelId(), "catalog-") && len(entry.GetWindows()) != store.MaxUsageWindows {
			t.Fatalf("trimmed an individual model's windows: %v", entry)
		}
	}
}
