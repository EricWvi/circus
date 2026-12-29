package workerlink_test

import (
	"context"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/workerlink"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func TestAgentCreateAcceptsFastThroughWorkerLink(t *testing.T) {
	l := newSessionLink(t, clock.Real{}, nil, nil, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Agent = func(_ context.Context, _ context.Context, _ string, _ store.Fence, req *pb.AgentRequest, _ uint64, _ int) *pb.AgentReply {
			if req.GetCreate().GetSpeed() != "fast" {
				t.Errorf("Create passed to the handler without fast: %v", req)
			}
			return &pb.AgentReply{Result: &pb.AgentReply_Created_{Created: &pb.AgentReply_Created{SessionId: "fast-agent"}}}
		}
	})
	l.acquire(t)
	reply, err := l.c.Agent(wait.Ctx(t), &pb.AgentRequest{SessionId: "s1", Epoch: l.epoch,
		Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{
			Name: "fast-agent", Cwd: ".", Prompt: "hello", Model: providertest.Model, Speed: "fast",
		}}})
	must(t, err)
	if reply.GetCreated().GetSessionId() != "fast-agent" {
		t.Fatalf("Create with fast = %v", reply)
	}
}

func TestReportTurnFastValidation(t *testing.T) {
	clk := clock.Real{}
	l := newSessionLink(t, clk, nil, nil)
	l.acquire(t)
	ctx := t.Context()
	now := clk.Now().UnixMilli()
	main, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	created, err := l.st.CreateSession(ctx, store.Session{ID: "fast-agent", Name: "fast-agent", ParentSessionID: main.ID,
		UserID: main.UserID, ProjectID: main.ProjectID, ClaudeSessionID: "agent-transcript", DeviceID: main.DeviceID,
		Model: main.Model, CreatedAt: now, Speed: "fast", StartDirectory: "/work"}, 10)
	must(t, err)
	agent := created.Session
	epoch := uint64(peerLease(t, l, agent.ID, now).Epoch)
	started := peerSessionOp(t, l, wc.Started(agent.ID, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	end := wc.Ended(agent.ID, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil)
	for _, tc := range []struct {
		fast  *pb.FastState
		field string
	}{
		{&pb.FastState{}, "speed.state"},
		{&pb.FastState{State: "ultrafast"}, "speed.state"},
		{&pb.FastState{State: "invalid"}, "speed.state"},
		{&pb.FastState{State: "standard", Reason: strings.Repeat("é", 33)}, "speed.reason"},
	} {
		end.GetReportTurn().Speed = tc.fast
		reply, err := l.c.Session(wait.Ctx(t), end)
		must(t, err)
		if r := reply.GetRejected(); r.GetCode() != pb.SessionReply_Rejected_CODE_INVALID || !strings.Contains(r.GetMessage(), tc.field) {
			t.Fatalf("ReportTurn with invalid %s in %v = %v", tc.field, tc.fast, reply)
		}
	}
	sess, err := l.st.GetSession(ctx, agent.ID, now)
	must(t, err)
	if sess.State != store.SessionRunning || sess.AgentInfo.Speed != nil {
		t.Fatalf("session after invalid reports = %s, fast = %+v", sess.State, sess.AgentInfo.Speed)
	}
	end.GetReportTurn().Speed = &pb.FastState{State: "fast"}
	if reply := peerSessionOp(t, l, end); reply.GetTurn().GetTurnNo() != started.GetTurn().GetTurnNo() || reply.GetTurn() == nil {
		t.Fatalf("valid ReportTurn retry = %v", reply)
	}
	sess, err = l.st.GetSession(ctx, agent.ID, now)
	must(t, err)
	want := store.FastState{State: "fast"}
	if sess.AgentInfo.Speed == nil || *sess.AgentInfo.Speed != want {
		t.Fatalf("stored state after valid retry = %+v, want %+v", sess.AgentInfo.Speed, want)
	}
}

func TestAgentStartFailureOncePerInputOrTurn(t *testing.T) {
	clk := clock.Real{}
	l := newPeerLink(t, clk, 0)
	ctx := t.Context()
	now := clk.Now().UnixMilli()
	main, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	agent := store.Session{ID: "child", Name: "otter", ParentSessionID: main.ID,
		UserID: main.UserID, ProjectID: main.ProjectID, DeviceID: main.DeviceID,
		ClaudeSessionID: "child", Model: main.Model, StartDirectory: "/work", CreatedAt: now}
	_, err = l.st.CreateSession(ctx, agent, 10)
	must(t, err)
	send := func(id string) {
		t.Helper()
		_, err := l.st.SendAgentInput(ctx, agent, main.Name, peerUserInput(agent.ID, id, now), id == "first")
		must(t, err)
	}
	fail := func(path string) {
		t.Helper()
		epoch := uint64(peerLease(t, l, agent.ID, now).Epoch)
		if path != "" {
			peerSessionOp(t, l, wc.Publish(agent.ID, epoch, 1, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_ERROR, Json: `{"message":"missing ` + path + `","scope":"start","code":"cwd_not_directory"}`}))
		}
		for range 2 {
			peerSessionOp(t, l, wc.Release(agent.ID, epoch, pb.ReleaseLease_REASON_ERROR))
		}
	}
	send("first")
	fail("")
	fail("/first")
	fail("/retry")
	fail("/retry-again")
	send("second")
	fail("") // The preceding epoch's error must not consume this input's notification.
	fail("/second")
	fail("/retry-second")

	epoch := uint64(peerLease(t, l, agent.ID, now).Epoch)
	peerSessionOp(t, l, wc.Started(agent.ID, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	peerSessionOp(t, l, wc.Ended(agent.ID, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil))
	peerSessionOp(t, l, wc.Release(agent.ID, epoch, pb.ReleaseLease_REASON_ERROR))
	fail("/relaunch")
	fail("/retry-relaunch")

	send("last")
	epoch = uint64(peerLease(t, l, agent.ID, now).Epoch)
	peerSessionOp(t, l, wc.Publish(agent.ID, epoch, 1, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_ERROR, Json: `{"message":"deleting","scope":"start"}`}))
	must(t, l.st.MarkSessionDeleting(ctx, agent.ID, now))
	peerSessionOp(t, l, wc.Release(agent.ID, epoch, pb.ReleaseLease_REASON_ERROR))

	batch := peerSessionOp(t, l, wc.TakeInputs(main.ID, l.epoch)).GetInputs().GetInputs()
	var notes []string
	for _, in := range batch {
		if strings.Contains(in.Text, "<status>start_failed</status>") {
			notes = append(notes, in.Text)
		}
	}
	if len(notes) != 3 {
		t.Fatalf("unexpected launch notifications: %v", batch)
	}
	for i, path := range []string{"/first", "/second", "/relaunch"} {
		if !strings.Contains(notes[i], "<result>missing "+path+"</result>") {
			t.Fatalf("wrong launch notification: %q", notes[i])
		}
	}
}
