package controlplane_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

// TestSessionFlowThroughServer drives one session end to end through the
// real server: a Web user (cookie) creates a project and a session and
// sends a message; the worker link offers the session to an attached
// worker, which acquires it, takes the input, reports a turn and publishes
// events; a WatchSession stream sees the view in order; Interrupt and
// transcript quota refusal reach the worker as Nudges.
func TestSessionFlowThroughServer(t *testing.T) {
	h := newServer(t, controlplane.Config{MaxSessionTranscriptBytes: 1024}, nil)
	ctx := wait.Ctx(t)
	var token string
	for line := range strings.SplitSeq(h.logs.String(), "\n") {
		var rec struct {
			URL string `json:"url"`
		}
		if json.Unmarshal([]byte(line), &rec) == nil && rec.URL != "" {
			u, _ := url.Parse(rec.URL)
			token = u.Query().Get("token")
		}
	}
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	t.Cleanup(client.CloseIdleConnections)
	setup, err := circusv1connect.NewAuthServiceClient(client, h.base).Setup(ctx, connect.NewRequest(&circusv1.SetupRequest{DisplayName: "Admin", Token: token, Email: "admin@example.com", Password: "password-123"}))
	if err != nil {
		t.Fatal(err)
	}
	owner := setup.Msg.GetUser()
	daemon := h.enrollBox(t, ctx, owner.GetUserId(), time.Now())
	enrollToken, _, err := auth.CreateEnrollToken(ctx, h.st, owner.GetUserId(), store.KindWorker, time.Hour, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	worker, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: enrollToken, Kind: store.KindWorker, Name: "w", MachineID: "m2"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	providerID := providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(client, h.base), circusv1connect.NewMachineServiceClient(client, h.base),
		"Gateway", worker.Identity.ID)
	providertest.Report(ctx, t, h.st, owner.GetUserId(), worker.Identity.ID, providerID, providertest.Model)

	project, err := circusv1connect.NewProjectServiceClient(client, h.base).CreateProject(ctx, connect.NewRequest(&circusv1.CreateProjectRequest{
		Name: "Project", Locations: []*circusv1.Project_Location{{Device: "box", Path: "/work"}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	w, err := wc.Dial(ctx, wc.Options{URL: h.base, Token: worker.Token, PrincipalID: worker.Identity.ID, BootID: uuid.Must(uuid.NewV7()).String()})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	hints, err := w.Attach(ctx, &circusv1.Attach{MaxSessions: 1, Agents: wc.ClaudeInstalled()})
	if err != nil {
		t.Fatal(err)
	}
	if event, err := hints.NextEvent(ctx); err != nil || event.GetAgentsWanted() == nil {
		t.Fatalf("worker attachment = %v, %v", event, err)
	}

	api := circusv1connect.NewSessionServiceClient(client, h.base)
	created, err := api.CreateSession(ctx, connect.NewRequest(&circusv1.CreateSessionRequest{ClientRequestId: "create-session", ProjectId: project.Msg.Project.ProjectId, Config: providertest.Config()}))
	if err != nil {
		t.Fatal(err)
	}
	id := created.Msg.Session.SessionId
	stream, err := api.WatchSession(ctx, connect.NewRequest(&circusv1.WatchSessionRequest{SessionId: id}))
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	events := make(chan *circusv1.SessionEvent, 64)
	go func() {
		defer close(events)
		for stream.Receive() {
			events <- stream.Msg()
		}
	}()
	nextEvent := func(want circusv1.SessionEvent_Kind) *circusv1.SessionEvent {
		t.Helper()
		for {
			select {
			case e, ok := <-events:
				if !ok {
					t.Fatalf("stream ended waiting for %v: %v", want, stream.Err())
				}
				if e.GetKind() == want {
					return e
				}
				if !e.GetEphemeral() {
					t.Fatalf("event %v before %v", e, want)
				}
			case <-ctx.Done():
				t.Fatalf("no %v", want)
			}
		}
	}

	hint := func(match func(*circusv1.WorkerEvent) bool) *circusv1.WorkerEvent {
		t.Helper()
		for {
			e, err := hints.Next(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if match(e) {
				return e
			}
		}
	}
	session := func(req *circusv1.SessionRequest) *circusv1.SessionReply {
		t.Helper()
		r, err := w.Session(ctx, req)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}

	sent, err := api.SendMessage(ctx, connect.NewRequest(&circusv1.SendMessageRequest{SessionId: id, ClientMsgId: "m1", Text: "hello"}))
	if err != nil {
		t.Fatal(err)
	}
	if e := nextEvent(circusv1.SessionEvent_KIND_INPUT_ACCEPTED); e.GetSeq() != sent.Msg.EventSeq || !strings.Contains(e.GetPayloadJson(), `"text":"hello"`) {
		t.Fatalf("input event %v", e)
	}
	wait.For(t, func() bool {
		res, err := api.GetSession(ctx, connect.NewRequest(&circusv1.GetSessionRequest{SessionId: id}))
		return err == nil && res.Msg.GetQueueReason() == circusv1.QueueReason_QUEUE_REASON_DEVICE_OFFLINE
	})
	h.attachTestDaemon(t, ctx, daemon.Identity.ID, daemon.Token)
	hint(func(e *circusv1.WorkerEvent) bool { return e.GetOffer().GetSessionId() == id })
	lease := session(wc.Acquire(id, true)).GetLease()
	if lease.GetEpoch() != 1 || lease.GetConfig().GetDefaultDevice() != "box" {
		t.Fatalf("lease %v", lease)
	}
	epoch := lease.GetEpoch()
	inputs := session(wc.TakeInputs(id, epoch)).GetInputs().GetInputs()
	if len(inputs) != 1 || inputs[0].GetText() != "hello" || inputs[0].GetInputId() != sent.Msg.InputId {
		t.Fatalf("inputs %v", inputs)
	}
	if r := session(wc.Started(id, epoch, 1, circusv1.TurnOrigin_TURN_ORIGIN_INPUT)); r.GetTurn().GetTurnNo() != 1 {
		t.Fatalf("started %v", r)
	}
	if r := session(wc.Publish(id, epoch, 1,
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_TURN_STARTED, Json: `{"origin":"input"}`},
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_TOOL_PROGRESS, Json: `{"p":1}`, Ephemeral: true},
		&circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_ASSISTANT, Json: `{"a":1}`})); r.GetOk() == nil {
		t.Fatalf("publish %v", r)
	}
	nextEvent(circusv1.SessionEvent_KIND_TURN_STARTED)
	nextEvent(circusv1.SessionEvent_KIND_ASSISTANT)

	if _, err := api.Interrupt(ctx, connect.NewRequest(&circusv1.InterruptRequest{SessionId: id})); err != nil {
		t.Fatal(err)
	}
	n := hint(func(e *circusv1.WorkerEvent) bool {
		return e.GetNudge().GetSessionId() == id && hasNudgeReason(e.GetNudge(), circusv1.WorkerEvent_Nudge_REASON_INTERRUPT)
	}).GetNudge()
	if n.GetInterruptTurnNo() != 1 {
		t.Fatalf("interrupt nudge %v", n)
	}
	if r := session(wc.Ended(id, epoch, 1, circusv1.TurnOutcome_TURN_OUTCOME_STOPPED, &circusv1.ReportTurn_Persisted{InputIds: []string{sent.Msg.InputId}})); r.GetTurn().GetTurnNo() != 1 {
		t.Fatalf("ended %v", r)
	}
	nextEvent(circusv1.SessionEvent_KIND_TURN_STOPPED)

	if r := session(wc.Append(id, epoch, "", 1, &circusv1.TranscriptEntry{Json: strings.Repeat("x", 1024)})); r.GetRejected().GetCode() != circusv1.SessionReply_Rejected_CODE_TRANSCRIPT_FULL {
		t.Fatalf("quota refusal %v", r)
	}
	hint(func(e *circusv1.WorkerEvent) bool {
		return e.GetNudge().GetSessionId() == id && hasNudgeReason(e.GetNudge(), circusv1.WorkerEvent_Nudge_REASON_RELEASE)
	})
	if e := nextEvent(circusv1.SessionEvent_KIND_SESSION_STATE); e.GetPayloadJson() != `{"state":"read_only","reason":"transcript_full"}` {
		t.Fatalf("read-only event %v", e)
	}
	if r := session(wc.Release(id, epoch, circusv1.ReleaseLease_REASON_RELEASED)); r.GetOk() == nil {
		t.Fatalf("release %v", r)
	}
}

func hasNudgeReason(n *circusv1.WorkerEvent_Nudge, r circusv1.WorkerEvent_Nudge_Reason) bool {
	for _, v := range n.GetReasons() {
		if v == r {
			return true
		}
	}
	return false
}

func TestSendMessageNowInterruptsAtInputTextBudget(t *testing.T) {
	h := newServer(t, controlplane.Config{}, nil)
	client, owner := h.machineBrowser(t, true)
	ctx := wait.Ctx(t)
	device := h.enrollBox(t, ctx, owner, time.Now())
	h.attachTestDaemon(t, ctx, device.Identity.ID, device.Token)
	token, _, err := auth.CreateEnrollToken(ctx, h.st, owner, store.KindWorker, time.Hour, time.Now())
	checkAgentTest(t, err)
	worker, err := auth.Enroll(ctx, h.st, auth.EnrollRequest{Token: token, Kind: store.KindWorker, Name: "w", MachineID: "w"}, time.Now())
	checkAgentTest(t, err)
	// Configure the provider through the server so it can decrypt the credential.
	providerID := providertest.Use(ctx, t, circusv1connect.NewProviderServiceClient(client, h.base),
		circusv1connect.NewMachineServiceClient(client, h.base), "Gateway", worker.Identity.ID)
	providertest.Report(ctx, t, h.st, owner, worker.Identity.ID, providerID, providertest.Model)
	project, err := circusv1connect.NewProjectServiceClient(client, h.base).CreateProject(ctx, connect.NewRequest(&circusv1.CreateProjectRequest{
		Name: "Project", Locations: []*circusv1.Project_Location{{Device: "box", Path: "/work"}},
	}))
	checkAgentTest(t, err)
	w, err := wc.Dial(ctx, wc.Options{URL: h.base, Token: worker.Token, PrincipalID: worker.Identity.ID, BootID: uuid.Must(uuid.NewV7()).String()})
	checkAgentTest(t, err)
	t.Cleanup(func() { _ = w.Close() })
	hints, err := w.Attach(ctx, &circusv1.Attach{MaxSessions: 1, Agents: wc.ClaudeInstalled()})
	checkAgentTest(t, err)
	event, err := hints.NextEvent(ctx)
	checkAgentTest(t, err)
	if event.GetAgentsWanted() == nil {
		t.Fatalf("worker attachment = %v", event)
	}

	api := circusv1connect.NewSessionServiceClient(client, h.base)
	created, err := api.CreateSession(ctx, connect.NewRequest(&circusv1.CreateSessionRequest{
		ClientRequestId: "session", ProjectId: project.Msg.GetProject().GetProjectId(), Config: providertest.Config(),
	}))
	checkAgentTest(t, err)
	id := created.Msg.GetSession().GetSessionId()

	// Each Web input leaves room for its view-event envelope. Together they fill the text budget.
	const messageBytes = store.MaxInputTextBytes - 4096
	for i := range 9 {
		size := messageBytes
		if i == 8 {
			size = (2 << 20) - 8*messageBytes
		}
		_, err := api.SendMessage(ctx, connect.NewRequest(&circusv1.SendMessageRequest{
			SessionId: id, ClientMsgId: fmt.Sprintf("queued-%d", i), Text: strings.Repeat("x", size),
		}))
		checkAgentTest(t, err)
	}
	for {
		hint, err := hints.Next(ctx)
		checkAgentTest(t, err)
		if hint.GetOffer().GetSessionId() == id {
			break
		}
	}
	lease, err := w.Session(ctx, wc.Acquire(id, true))
	checkAgentTest(t, err)
	epoch := lease.GetLease().GetEpoch()
	if epoch == 0 {
		t.Fatalf("acquire = %v", lease)
	}
	take := func() []*circusv1.SessionReply_Inputs_Input {
		t.Helper()
		reply, err := w.Session(ctx, wc.TakeInputs(id, epoch))
		checkAgentTest(t, err)
		if reply.GetInputs() == nil {
			t.Fatalf("take inputs = %v", reply)
		}
		return reply.GetInputs().GetInputs()
	}
	if got := len(take()); got != 9 {
		t.Fatalf("initial batch = %d inputs, want 9", got)
	}
	started, err := w.Session(ctx, wc.Started(id, epoch, 1, circusv1.TurnOrigin_TURN_ORIGIN_INPUT))
	checkAgentTest(t, err)
	if started.GetTurn().GetTurnNo() != 1 {
		t.Fatalf("start turn = %v", started)
	}
	sent, err := api.SendMessage(ctx, connect.NewRequest(&circusv1.SendMessageRequest{SessionId: id,
		ClientMsgId: "now", Text: "interrupt", Priority: circusv1.InputPriority_INPUT_PRIORITY_NOW}))
	checkAgentTest(t, err)
	for {
		hint, err := hints.Next(ctx)
		checkAgentTest(t, err)
		if n := hint.GetNudge(); n.GetSessionId() == id && hasNudgeReason(n, circusv1.WorkerEvent_Nudge_REASON_INTERRUPT) {
			break
		}
	}
	batch := take()
	if len(batch) != 10 || batch[9].GetInputId() != sent.Msg.GetInputId() ||
		batch[9].GetPriority() != circusv1.InputPriority_INPUT_PRIORITY_NOW {
		t.Fatalf("NOW after interrupt nudge = %d inputs, want the 9 unconfirmed inputs and the NOW input", len(batch))
	}
}
