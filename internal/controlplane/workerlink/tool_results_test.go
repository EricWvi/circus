package workerlink_test

import (
	"context"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workerlink"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

// Keep the real worker, provider catalog and fence. Supply target states and
// store failures that would otherwise require filling queues or deleting rows.
type resultStore struct {
	store.Store
	caller, target                                                store.Session
	createErr, sendErr, projectErr, targetErr, turnErr, callerErr error
	issueErr                                                      error
}

func (s *resultStore) Tx(ctx context.Context, fn func(context.Context, store.Ops) error) error {
	return fn(ctx, s)
}

func (s *resultStore) ReadTx(ctx context.Context, fn func(context.Context, store.Ops) error) error {
	return fn(ctx, s)
}

func (s *resultStore) GetSessionIncludingDeleting(context.Context, string, int64) (store.Session, error) {
	return s.caller, s.callerErr
}

func (s *resultStore) GetIssue(ctx context.Context, project string, n uint64, preview bool) (store.IssueDetails, error) {
	if s.issueErr != nil {
		return store.IssueDetails{}, s.issueErr
	}
	return s.Store.GetIssue(ctx, project, n, preview)
}

func (s *resultStore) GetProject(ctx context.Context, user, id string) (store.Project, error) {
	if s.projectErr != nil {
		return store.Project{}, s.projectErr
	}
	return s.Store.GetProject(ctx, user, id)
}

func (s *resultStore) GetAgentSession(context.Context, string, string, int64) (store.Session, error) {
	return s.target, s.targetErr
}

func (s *resultStore) GetProjectNamedSession(context.Context, string, string, int64) (store.Session, error) {
	return s.target, s.targetErr
}

func (s *resultStore) SessionCLIAlive(context.Context, string, int64) (bool, error) {
	return false, nil
}

func (s *resultStore) AgentTurnRange(context.Context, string, int64) (int64, int64, store.TurnOutcome, error) {
	return 0, 1, "", s.turnErr
}

func (s *resultStore) ReadEvents(context.Context, store.EventFilter) (store.EventPage, error) {
	return store.EventPage{Events: []store.SessionEvent{{Seq: 1, Truncated: true}}}, nil
}

func (s *resultStore) CreateSession(_ context.Context, child store.Session, _ int) (store.SessionCreated, error) {
	return store.SessionCreated{Session: child, Created: true}, s.createErr
}

func (s *resultStore) SendAgentInput(context.Context, store.Session, string, store.Input, bool) (store.InputSubmitted, error) {
	return store.InputSubmitted{}, s.sendErr
}

func TestToolLinkRejections(t *testing.T) {
	ctx := t.Context()
	var service *webapi.AgentService
	st := &resultStore{}
	online := true
	l := newSessionLink(t, clock.Real{}, nil, nil, func(cfg *workerlink.Config, db *sqlite.DB) {
		st.Store = db
		service = webapi.NewAgentService(webapi.AgentConfig{Store: st, Clock: clock.Real{}, Sessions: cfg.Sessions, Logger: cfg.Logger,
			Submit: func(_ context.Context, _, _ string, call *pb.DeviceCall) (workspaces.Subscription, error) {
				checked := &pb.CheckDirectoryResult{Path: "/work"}
				if call.GetCheckDirectory().StartDirectory == "relative" {
					checked.Error = "missing absolute start directory"
				}
				return directoryReply{&pb.CallUpdate{Update: &pb.CallUpdate_Result{Result: &pb.DeviceResult{Detail: &pb.DeviceResult_CheckDirectory{CheckDirectory: checked}}}}}, nil
			}, Supports: func(string, string) (bool, bool) { return online, true }})
	})
	l.acquire(t)
	now := time.Now().UnixMilli()
	caller, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	lease, err := l.st.GetLease(ctx, caller.ID)
	must(t, err)
	fence := peerFence(lease, now)
	st.caller = caller
	st.caller.Orchestrator = true
	st.target = store.Session{ID: "child", Name: "otter", State: store.SessionReadOnly}
	call := func(req *pb.AgentRequest, code pb.AgentReply_Rejected_Code, want string) {
		t.Helper()
		r := service.LinkAgent(ctx, ctx, caller.UserID, fence, req, 1, 1<<20)
		peerCode(t, r, code, want)
	}
	create := &pb.AgentRequest_Create{Name: "otter", Cwd: ".", Prompt: "work", Model: caller.Model}
	req := &pb.AgentRequest{Op: &pb.AgentRequest_Create_{Create: create}}
	invalid, missing, limit, stopped := pb.AgentReply_Rejected_CODE_INVALID, pb.AgentReply_Rejected_CODE_NOT_FOUND, pb.AgentReply_Rejected_CODE_LIMIT, pb.AgentReply_Rejected_CODE_SHUT_DOWN
	create.IssueNumber = 12
	call(req, missing, "Issue #12 was not found in this project.")
	create.IssueNumber = 0
	create.Model = "example"
	call(req, pb.AgentReply_Rejected_CODE_MODEL_UNAVAILABLE, `No connected worker offers model "example".`)
	create.Model = caller.Model
	create.Effort = "ultra"
	call(req, invalid, fmt.Sprintf("Effort %q is unavailable for model %q.", "ultra", caller.Model))
	create.Effort = ""
	online = false
	call(req, pb.AgentReply_Rejected_CODE_DEVICE_UNAVAILABLE, "The device for main session "+caller.Name+" is offline.")
	online = true
	st.createErr = store.ErrSessionNameTaken
	call(req, pb.AgentReply_Rejected_CODE_NAME_TAKEN, "The name otter is already taken in this project.")
	st.createErr = &store.LimitError{What: store.LimitSessions, Max: store.DefaultMaxSessionsPerUser}
	call(req, limit, "The user has reached the session limit of 10000.")
	st.createErr = nil
	st.caller.StartDirectory = "relative"
	call(req, pb.AgentReply_Rejected_CODE_CWD_INVALID, `Cannot use working directory ".": missing absolute start directory.`)
	st.caller.StartDirectory = caller.StartDirectory
	send := &pb.AgentRequest{Op: &pb.AgentRequest_Send_{Send: &pb.AgentRequest_Send{Name: "otter", Text: "work"}}}
	call(send, stopped, "The transcript of agent otter is full.")
	st.target.AgentInfo.ShutdownAt = now
	call(send, stopped, "Agent otter has been shut down.")
	st.target.AgentInfo = store.AgentInfo{CodexThreadLost: true}
	call(send, stopped, "The Codex thread for agent otter was lost.")
	call(&pb.AgentRequest{Op: &pb.AgentRequest_SendPeer_{SendPeer: &pb.AgentRequest_SendPeer{Name: "otter", Text: "work"}}}, stopped, "The Codex thread for session otter was lost.")
	st.target.AgentInfo = store.AgentInfo{}
	st.target.State = store.SessionIdle
	for _, tc := range []struct {
		err  error
		want string
	}{
		{&store.LimitError{What: store.LimitBusyAgents, Max: store.MaxBusyAgents}, "The main session has reached its limit of 8 busy agents."},
		{store.ErrModelQueueFull, "The last input slot for otter requires an available model."},
		{&store.LimitError{What: store.LimitPendingInputs, Count: store.MaxOpenInputs}, "The input queue for otter is full with 32 pending inputs."},
		{fmt.Errorf("%w: unknown limit", store.ErrLimit), "The agent operation exceeds a limit."},
	} {
		st.sendErr = tc.err
		call(send, limit, tc.want)
	}
	st.targetErr = store.ErrNotFound
	call(send, missing, "Agent otter was not found.")
	st.targetErr = store.ErrInvalid
	call(send, invalid, "The request for otter is invalid.")
	st.targetErr = nil
	read := &pb.AgentRequest_Read{Name: "otter", Turn: 1}
	req = &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: read}}
	call(req, missing, "Session otter has no matching turn (requested 1, total 0).")
	st.target.TurnCount = 1
	st.turnErr = store.ErrNotFound
	call(req, missing, "Session otter has no matching turn (requested 1, total 1).")
	st.turnErr = nil
	read.PageToken = "bad"
	call(req, invalid, "The page token is invalid for session otter, turn 1.")
	read.PageToken = base64.RawURLEncoding.EncodeToString([]byte(`{"Session":"child","Turn":1,"Offset":999}`))
	call(req, invalid, "The page offset is invalid for session otter, turn 1.")
	call(&pb.AgentRequest{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{Agents: []pb.AgentKind{0}}}}, invalid, "The list of agent kinds contains duplicates or unsupported kinds.")
	st.caller.Deleting = true
	call(send, pb.AgentReply_Rejected_CODE_DELETING, "Main session "+caller.Name+" is being deleted or is read-only.")
	st.caller.Deleting = false
	st.callerErr = store.ErrBusy
	call(send, pb.AgentReply_Rejected_CODE_UNAVAILABLE, "The agent operation is temporarily unavailable.")
	st.callerErr = store.ErrNotFound
	call(send, missing, "The requested agent or session was not found.")
	st.callerErr = store.ErrInvalid
	call(send, invalid, "The agent request is invalid.")
	st.callerErr = nil
	issues := webapi.IssueLink{Store: st, Clock: clock.Real{}}
	st.projectErr = store.ErrNotFound
	issueCode(t, issues.LinkIssue(ctx, caller.UserID, fence, issueRead(12), 1, 1<<20), pb.IssueReply_Rejected_CODE_DELETING, "The project is being deleted.")
	st.projectErr = nil
	for _, tc := range []struct {
		cause error
		code  pb.IssueReply_Rejected_Code
		want  string
	}{
		{store.ErrInvalid, pb.IssueReply_Rejected_CODE_INVALID, "The issue request is invalid."},
		{store.ErrNotFound, pb.IssueReply_Rejected_CODE_NOT_FOUND, "The requested issue or session was not found."},
		{store.ErrLimit, pb.IssueReply_Rejected_CODE_LIMIT, "The request exceeds an issue limit."},
		{store.ErrIssueCycle, pb.IssueReply_Rejected_CODE_CYCLE, "The change would create an issue relation cycle."},
		{store.ErrIssueChildrenOpen, pb.IssueReply_Rejected_CODE_CHILDREN_OPEN, "Issue #12 has open direct children."},
	} {
		st.issueErr = fmt.Errorf("%w: private diagnostic", tc.cause)
		issueCode(t, issues.LinkIssue(ctx, caller.UserID, fence, issueRead(12), 1, 1<<20), tc.code, tc.want)
	}
	st.issueErr = nil
	issueCode(t, issues.LinkIssue(ctx, caller.UserID, fence, &pb.IssueRequest{}, 1, 1<<20), pb.IssueReply_Rejected_CODE_INVALID, "The issue operation is missing.")
}

func TestInvalidWorkerToolRequests(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	for _, tc := range []struct {
		req  *pb.AgentRequest
		want string
	}{
		{&pb.AgentRequest{Epoch: l.epoch}, "The agent operation is missing."},
		{&pb.AgentRequest{}, "The session or its lease is invalid."},
		{&pb.AgentRequest{Epoch: l.epoch, Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{Name: "otter", Model: "bad model", Cwd: "."}}}, `The model "bad model" or effort is invalid.`},
	} {
		tc.req.SessionId = "s1"
		r, err := l.c.Agent(wait.Ctx(t), tc.req)
		must(t, err)
		peerCode(t, r, pb.AgentReply_Rejected_CODE_INVALID, tc.want)
	}
	issueCode(t, issueCall(t, l.c, "s1", l.epoch, &pb.IssueRequest{}), pb.IssueReply_Rejected_CODE_INVALID, "The session, lease or issue operation is invalid.")
}

func TestOversizedToolReplies(t *testing.T) {
	l := newSessionLink(t, clock.Real{}, nil, nil, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Wire.MaxMessageBytes = 32 << 10
		cfg.Wire.MaxFragmentBytes = 16 << 10
		cfg.Library = func(context.Context, context.Context, string, store.Fence, *pb.AttachmentRequest, int) *pb.AttachmentReply {
			return &pb.AttachmentReply{Result: &pb.AttachmentReply_Chunk_{Chunk: &pb.AttachmentReply_Chunk{Data: make([]byte, 20<<10)}}}
		}
		cfg.Issue = func(context.Context, string, store.Fence, *pb.IssueRequest, uint64, int) *pb.IssueReply {
			return &pb.IssueReply{Result: &pb.IssueReply_Read{Read: &pb.IssueReply_ReadResult{Issue: &pb.Issue{Body: strings.Repeat("x", 40<<10)}}}}
		}
	})
	l.acquire(t)
	r, err := l.c.Library(wait.Ctx(t), &pb.AttachmentRequest{SessionId: "s1", Epoch: l.epoch, Op: &pb.AttachmentRequest_ListItems_{ListItems: &pb.AttachmentRequest_ListItems{}}})
	must(t, err)
	if r.GetRejected().GetCode() != pb.AttachmentReply_Rejected_CODE_TOO_LARGE || r.GetRejected().GetMessage() != "The attachment reply exceeds the link limit." {
		t.Fatalf("oversized attachment reply = %v", r.GetRejected())
	}
	issueCode(t, issueCall(t, l.c, "s1", l.epoch, issueRead(12)), pb.IssueReply_Rejected_CODE_LIMIT, "The issue reply exceeds the link limit of 32768 bytes.")
}

type directoryReply struct{ update *pb.CallUpdate }

func (r directoryReply) Next(context.Context) (*pb.CallUpdate, error) { return r.update, nil }
func (directoryReply) Close() error                                   { return nil }
