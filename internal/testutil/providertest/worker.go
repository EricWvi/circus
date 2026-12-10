package providertest

import (
	"context"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

// HoldWorkerSlot attaches a Claude Code worker and keeps its sole slot
// occupied by a running main session until test cleanup.
func HoldWorkerSlot(ctx context.Context, t *testing.T, api circusv1connect.SessionServiceClient, url string, worker auth.Enrollment, project string) {
	t.Helper()
	boot, err := uuid.NewV7()
	if err != nil {
		t.Fatal(err)
	}
	id := worker.Identity.ID
	c, err := wc.Dial(ctx, wc.Options{URL: url, PrincipalID: id, Token: worker.Token, BootID: boot.String()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	events, err := c.Attach(ctx, &pb.Attach{MaxSessions: 1, Agents: []*pb.AgentStatus{{
		Agent: pb.AgentKind_AGENT_KIND_CLAUDE_CODE, State: pb.AgentStatus_STATE_INSTALLED, InstalledVersion: "1", TargetVersion: "1",
	}}})
	if err != nil {
		t.Fatal(err)
	}
	session, err := api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{
		ProjectId: project, ClientRequestId: "hold-slot-" + id, Config: Config(), PinnedWorkerId: &id,
	}))
	if err != nil {
		t.Fatal(err)
	}
	sid := session.Msg.GetSession().GetSessionId()
	if _, err := api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: sid, ClientMsgId: "hold-slot", Text: "hold slot"})); err != nil {
		t.Fatal(err)
	}
	for {
		hint, err := events.Next(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if hint.GetOffer().GetSessionId() == sid {
			break
		}
	}
	call := func(req *pb.SessionRequest) *pb.SessionReply {
		t.Helper()
		reply, err := c.Session(ctx, req)
		if err != nil || reply.GetRejected() != nil || reply.GetFenced() != nil {
			t.Fatalf("hold worker slot: %v, %v", reply, err)
		}
		return reply
	}
	lease := call(wc.Acquire(sid, true)).GetLease()
	if lease == nil {
		t.Fatal("worker did not acquire the session")
	}
	call(wc.TakeInputs(sid, lease.GetEpoch()))
	call(wc.Started(sid, lease.GetEpoch(), 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
}
