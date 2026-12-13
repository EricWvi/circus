package controlplane_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func TestIssueAgentRegistrationAndProjectRead(t *testing.T) {
	h := newAgentHarness(t, true)
	main := wait.Recv(t, h.leases)
	ctx := wait.Ctx(t)
	// This fixture exercises the live issue gate through raw worker requests.
	// The lease predates the change and keeps its original tools.
	parent, err := h.st.GetSession(ctx, h.parent.SessionId, time.Now().UnixMilli())
	checkAgentTest(t, err)
	number, err := h.st.CreateIssue(ctx, store.Issue{ProjectID: h.project, Title: "Agent work", Body: "## Summary",
		AuthorID: parent.ID, AuthorName: parent.Name, Type: 1, Priority: 2, CreatedAt: time.Now().UnixMilli()})
	checkAgentTest(t, err)
	checkAgentTest(t, h.st.SetIssueClosed(ctx, h.project, number, true, time.Now().UnixMilli()))
	const name = "issue-worker"
	create := func(n uint64) *pb.AgentRequest {
		req := agentCreate(name, "issue evidence")
		req.GetCreate().IssueNumber = n
		return req
	}
	if !main.orchestrator {
		t.Fatal("main lease is not an orchestrator")
	}
	rejected := agentRequest(t, main, create(number)).GetRejected()
	if rejected.GetCode() != pb.AgentReply_Rejected_CODE_NOT_ALLOWED || rejected.GetMessage() != "Issues are off for this project." {
		t.Fatalf("agent Create with issues off = %v", rejected)
	}
	if _, err := h.st.GetAgentSession(ctx, parent.ID, name, time.Now().UnixMilli()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("agent lookup after rejection = %v, want not found", err)
	}
	_, err = h.st.UpdateProject(ctx, parent.UserID, h.project, store.ProjectPatch{LedgerAndIssues: new(true), UpdatedAt: time.Now().UnixMilli()})
	checkAgentTest(t, err)
	if r := agentRequest(t, main, create(number+1)); r.GetRejected().GetCode() != pb.AgentReply_Rejected_CODE_NOT_FOUND {
		t.Fatalf("Agent Create for absent issue = %v", r)
	}
	members := func() []store.IssueParticipant {
		t.Helper()
		i, err := h.st.GetIssue(ctx, h.project, number, false)
		checkAgentTest(t, err)
		return i.Participants
	}
	pending := startAgentRequest(t, main, create(number))
	call := h.dispatch(t, name)
	preparing, err := h.st.GetAgentSession(ctx, parent.ID, name, time.Now().UnixMilli())
	checkAgentTest(t, err)
	if p := members(); len(p) != 1 || p[0].SessionID != preparing.ID || !p[0].Preparing {
		t.Fatalf("members during preparation = %v", p)
	}
	h.prepared(t, call, failedAgentSetup())
	if r := wait.Recv(t, pending); r.GetRejected().GetCode() != pb.AgentReply_Rejected_CODE_PREPARATION_FAILED {
		t.Fatalf("failed preparation = %v", r)
	}
	if p := members(); len(p) != 0 {
		t.Fatalf("members after failed preparation = %v", p)
	}
	pending = startAgentRequest(t, main, create(number))
	h.prepared(t, h.dispatch(t, name), readyAgent(name))
	id := wait.Recv(t, pending).GetCreated().GetSessionId()
	if p := members(); len(p) != 1 || p[0].SessionID != id || p[0].Preparing {
		t.Fatalf("members after successful preparation = %v", p)
	}
	wait.Recv(t, h.leases) // The child acquires a lease for its first turn.
	h.waitNote(t, "completed", "issue evidence")
	shutdown := &pb.AgentRequest{Op: &pb.AgentRequest_Shutdown_{Shutdown: &pb.AgentRequest_Shutdown{Name: name}}}
	if r := agentRequest(t, main, shutdown); r.GetOk() == nil {
		t.Fatalf("shutdown = %v", r)
	}
	if p := members(); len(p) != 1 || p[0].State != store.SessionReadOnly {
		t.Fatalf("members after shutdown = %v", p)
	}
	_, err = h.api.SetSessionsArchived(ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{
		SessionIds: []string{parent.ID}, Archived: true,
	}))
	checkAgentTest(t, err)
	h.waitSession(t, parent.ID, func(s store.Session) bool { return s.ArchivedAt != 0 })

	other, err := h.api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{
		ClientRequestId: "other-main", Orchestrator: true, ProjectId: h.project, Config: providertest.Config(),
	}))
	checkAgentTest(t, err)
	otherID := other.Msg.GetSession().GetSessionId()
	_, err = h.api.SendMessage(ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: otherID, ClientMsgId: "start", Text: "start"}))
	checkAgentTest(t, err)
	reader := wait.Recv(t, h.leases)
	if reader.identity.GetSessionName() != other.Msg.GetSession().GetName() {
		t.Fatalf("unexpected reader lease = %v", reader.identity)
	}
	read := &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: name}}}
	if r := agentRequest(t, reader, read); !strings.Contains(r.GetTranscript().GetText(), "issue evidence") {
		t.Fatalf("cross-main archived agent read = %v", r)
	}
	for _, op := range []*pb.AgentRequest{agentSend(name, "stop", true), shutdown,
		{Op: &pb.AgentRequest_Stop_{Stop: &pb.AgentRequest_Stop{Name: name}}},
	} {
		if r := agentRequest(t, reader, op); r.GetRejected().GetCode() != pb.AgentReply_Rejected_CODE_NOT_FOUND {
			t.Fatalf("cross-main agent mutation = %v", r)
		}
	}
}
