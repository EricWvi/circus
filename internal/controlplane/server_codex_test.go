package controlplane_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

func TestCodexAgentCreateAndRead(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	ctx := wait.Ctx(t)
	const model, name = "codex-model", "codex-agent"
	_, err := h.api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: h.project, ClientRequestId: "codex-main",
		Config: &pb.SessionConfig{Agent: pb.AgentKind_AGENT_KIND_CODEX, Model: model}}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument || !strings.Contains(err.Error(), "agent") {
		t.Fatalf("main Codex creation = %v", err)
	}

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
		[]store.OfferedModel{{ModelID: model, SupportedEfforts: []string{"ultra"}}}, time.Now().UnixMilli())
	checkAgentTest(t, err)

	usage := &pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}}
	visible := func() *pb.AgentReply_Providers_Entry {
		t.Helper()
		list := agentRequest(t, main, usage).GetProviders().GetProviders()
		if len(list) != 2 {
			t.Fatalf("agent usage did not list both kinds: %v", list)
		}
		for _, entry := range list {
			if entry.GetProviderId() == id && entry.GetKind() == pb.Provider_KIND_CODEX {
				return entry
			}
		}
		t.Fatalf("Codex provider missing from usage: %v", list)
		return nil
	}

	create := agentCreate(name, "first Codex prompt", id)
	create.GetCreate().Model, create.GetCreate().Effort, create.GetCreate().Fast = model, "ultra", true
	if entry := visible(); entry.GetOnline() || len(entry.GetModels()) != 0 {
		t.Fatalf("offline Codex provider = %v, want no models", entry)
	}
	if got := agentRequest(t, main, create).GetRejected().GetCode(); got != pb.AgentReply_Rejected_CODE_PROVIDER_UNAVAILABLE {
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
	if entry := visible(); !entry.GetOnline() || len(entry.GetModels()) != 1 || entry.GetModels()[0].GetModelId() != model {
		t.Fatalf("attached Codex provider = %v, want model %s", entry, model)
	}
	create.GetCreate().Effort = "medium"
	if got := agentRequest(t, main, create).GetRejected().GetCode(); got != pb.AgentReply_Rejected_CODE_INVALID {
		t.Fatalf("unsupported effort = %v", got)
	}
	create.GetCreate().Effort = "ultra"
	pending := startAgentRequest(t, main, create)
	h.prepared(t, h.dispatch(t, name), readyAgent(name))
	child := wait.Recv(t, pending).GetCreated().GetSessionId()
	if child == "" {
		t.Fatal("Codex agent was not created")
	}
	session, err := h.st.GetSession(ctx, child, time.Now().UnixMilli())
	checkAgentTest(t, err)
	if session.Agent != store.AgentCodex || session.Local || session.PinnedWorkerID != "" || !session.Fast || session.PermissionMode != "" {
		t.Fatalf("Codex session placement = %v, %t, %q, %t, %q",
			session.Agent, session.Local, session.PinnedWorkerID, session.Fast, session.PermissionMode)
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
	if lease == nil || lease.GetConfig().GetLocal() || lease.GetDefaultDeviceId() != h.box.Identity.ID {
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
		`{"type":"mcpToolCall","server":"circus","tool":"library_list","arguments":{},"result":{"content":[]}}`,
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
		"circus/library_list", "search phrase", "write the tests", "context compacted", "app-server error", "[error]"} {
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
		&pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_RESULT, Json: `{"result":"adjacent reply","errors":[]}`},
	))
	sessionCall(wc.Ended(child, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil))
	read = &pb.AgentRequest_Read{Name: name, Turn: 2}
	got := agentRequest(t, main, &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: read}}).GetTranscript()
	if strings.Count(got.GetText(), "adjacent reply") != 1 {
		t.Fatalf("adjacent reply read = %v", got)
	}

}
