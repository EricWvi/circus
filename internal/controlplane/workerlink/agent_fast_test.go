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
		cfg.Agent = func(_ context.Context, _ context.Context, _ string, _ store.Fence, req *pb.AgentRequest, _ *func(bool), _ uint64, _ int) *pb.AgentReply {
			if !req.GetCreate().GetFast() {
				t.Errorf("Create passed to the handler without fast: %v", req)
			}
			return &pb.AgentReply{Result: &pb.AgentReply_Created_{Created: &pb.AgentReply_Created{SessionId: "fast-agent"}}}
		}
	})
	l.acquire(t)
	reply, err := l.c.Agent(wait.Ctx(t), &pb.AgentRequest{SessionId: "s1", Epoch: l.epoch,
		Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{
			Name: "fast-agent", Prompt: "hello", Model: providertest.Model, ProviderId: "provider", Fast: true,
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
	mainLease, err := l.st.GetLease(ctx, main.ID)
	must(t, err)
	created, err := l.st.CreateSession(ctx, store.Session{ID: "fast-agent", Name: "fast-agent", ParentSessionID: main.ID,
		UserID: main.UserID, ProjectID: main.ProjectID, ClaudeSessionID: "agent-transcript", DefaultDeviceID: main.DefaultDeviceID,
		Model: main.Model, CreatedAt: now, Fast: true, AgentInfo: store.AgentInfo{ProviderID: mainLease.ProviderID, Preparing: true}}, nil, 10)
	must(t, err)
	agent := created.Session
	must(t, l.st.FinishAgentPreparation(ctx, agent, store.AgentInfo{Path: "/work"}, "", false, false, now))
	epoch := uint64(peerLease(t, l, agent.ID, now).Epoch)
	started := peerSessionOp(t, l, wc.Started(agent.ID, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	end := wc.Ended(agent.ID, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil)
	for _, tc := range []struct {
		fast  *pb.FastState
		field string
	}{
		{&pb.FastState{}, "fast.state"},
		{&pb.FastState{State: 4}, "fast.state"},
		{&pb.FastState{State: -1}, "fast.state"},
		{&pb.FastState{State: pb.FastState_STATE_OFF, Reason: strings.Repeat("é", 33)}, "fast.reason"},
	} {
		end.GetReportTurn().Fast = tc.fast
		reply, err := l.c.Session(wait.Ctx(t), end)
		must(t, err)
		if r := reply.GetRejected(); r.GetCode() != pb.SessionReply_Rejected_CODE_INVALID || !strings.Contains(r.GetMessage(), tc.field) {
			t.Fatalf("ReportTurn with invalid %s in %v = %v", tc.field, tc.fast, reply)
		}
	}
	sess, err := l.st.GetSession(ctx, agent.ID, now)
	must(t, err)
	if sess.State != store.SessionRunning || sess.AgentInfo.Fast != nil {
		t.Fatalf("session after invalid reports = %s, fast = %+v", sess.State, sess.AgentInfo.Fast)
	}
	end.GetReportTurn().Fast = &pb.FastState{State: pb.FastState_STATE_ON}
	if reply := peerSessionOp(t, l, end); reply.GetTurn().GetTurnNo() != started.GetTurn().GetTurnNo() || reply.GetTurn() == nil {
		t.Fatalf("valid ReportTurn retry = %v", reply)
	}
	sess, err = l.st.GetSession(ctx, agent.ID, now)
	must(t, err)
	want := store.FastState{State: store.FastOn}
	if sess.AgentInfo.Fast == nil || *sess.AgentInfo.Fast != want {
		t.Fatalf("stored state after valid retry = %+v, want %+v", sess.AgentInfo.Fast, want)
	}
}
