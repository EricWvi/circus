package webapi_test

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/store"
)

func TestSessionGitAccess(t *testing.T) {
	ctx := t.Context()
	const side = pb.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED
	h, owner, main := filesHarness(t, func(_ context.Context, device string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		if device != "d1" {
			t.Errorf("device %q", device)
		}
		if status := q.GetSessionGitStatus(); status != nil && status.Root == "/work" && status.SummaryOnly {
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_SessionGitStatus{SessionGitStatus: &pb.GetSessionGitStatusResponse{Status: &pb.SessionGitStatus{Repository: true, StagedCount: 4}}}}, nil
		}
		if diff := q.GetSessionGitDiff(); diff != nil && diff.Root == "/work" && diff.Side == side && diff.Path == "--help" {
			return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_SessionGitDiff{SessionGitDiff: &pb.GetSessionGitDiffResponse{Version: "token"}}}, nil
		}
		t.Errorf("unexpected query %v", q)
		return nil, gateway.ErrQueryUnsupported
	})
	rpc := func(c *client) api.SessionGitServiceClient {
		return api.NewSessionGitServiceClient(c.http, h.server.URL)
	}
	check := func(c *client, id string, code connect.Code, reason string) {
		t.Helper()
		status, err := rpc(c).GetSessionGitStatus(ctx, connect.NewRequest(&pb.GetSessionGitStatusRequest{SessionId: id, SummaryOnly: true}))
		if code == 0 {
			if err != nil || status.Msg.Status.StagedCount != 4 {
				t.Fatal(status, err)
			}
		} else {
			checkSearchError(t, err, code, reason)
		}
		diff, err := rpc(c).GetSessionGitDiff(ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: id, Path: "--help", Side: side}))
		if code == 0 {
			if err != nil || diff.Msg.Version != "token" {
				t.Fatal(diff, err)
			}
		} else {
			checkSearchError(t, err, code, reason)
		}
	}
	check(owner, main.ID, 0, "")
	draft := store.Session{ID: "draft", Draft: true, ProjectID: main.ProjectID, UserID: main.UserID, DeviceID: main.DeviceID, ClaudeSessionID: "draft-cli", Model: main.Model, CreatedAt: h.clock.Load(), StartDirectory: "/work"}
	if _, err := h.st.CreateSession(ctx, draft, 100); err != nil {
		t.Fatal(err)
	}
	check(owner, draft.ID, 0, "")
	check(h.signIn(t, "other", "other@example.com"), main.ID, connect.CodeNotFound, "NOT_FOUND")
	check(owner, "missing", connect.CodeNotFound, "NOT_FOUND")
	for _, path := range []string{"", "/a", "a//b", "a/../b", "a/./b", "a\x00", strings.Repeat("a", 4097)} {
		_, err := rpc(owner).GetSessionGitDiff(ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: main.ID, Path: path, Side: side}))
		checkSearchError(t, err, connect.CodeInvalidArgument, "GIT_INVALID_PATH")
	}
	_, err := rpc(owner).GetSessionGitDiff(ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: main.ID, Path: "a"}))
	checkSearchError(t, err, connect.CodeInvalidArgument, "GIT_INVALID_PATH")
	h.setOnline("d1", false)
	check(owner, main.ID, connect.CodeUnavailable, "GIT_DEVICE_OFFLINE")
	h.setOnline("d1", true)
	agent := store.Session{ID: "agent", Name: "helper", ParentSessionID: main.ID, ProjectID: main.ProjectID, UserID: main.UserID, DeviceID: main.DeviceID, ClaudeSessionID: "child", Model: main.Model, CreatedAt: h.clock.Load(), StartDirectory: "/work"}
	if _, err := h.st.CreateSession(ctx, agent, 100); err != nil {
		t.Fatal(err)
	}
	check(owner, agent.ID, connect.CodeInvalidArgument, "GIT_MAIN_SESSION_ONLY")
	workspace := main
	workspace.ID, workspace.ClientRequestID, workspace.ClaudeSessionID, workspace.Workspace = "workspace", "ws", "ws", true
	if _, err := h.st.CreateSession(ctx, workspace, 100); err != nil {
		t.Fatal(err)
	}
	check(owner, workspace.ID, connect.CodeFailedPrecondition, "GIT_FOLDER_NOT_READY")
	if err := owner.setArchived(t, true, main.ID); err != nil {
		t.Fatal(err)
	}
	check(owner, main.ID, connect.CodeFailedPrecondition, "GIT_SESSION_ARCHIVED")
}

func TestSessionGitErrors(t *testing.T) {
	cases := map[string]struct {
		err    error
		device pb.DeviceQueryError_Code
		code   connect.Code
		reason string
	}{
		"link":        {gateway.ErrQueryLinkClosed, 0, connect.CodeUnavailable, "GIT_DEVICE_OFFLINE"},
		"unsupported": {gateway.ErrQueryUnsupported, 0, connect.CodeUnavailable, "GIT_DEVICE_OFFLINE"},
		"old":         {nil, pb.DeviceQueryError_CODE_UNSUPPORTED, connect.CodeUnavailable, "GIT_DEVICE_OFFLINE"},
		"shutdown":    {nil, pb.DeviceQueryError_CODE_SHUTTING_DOWN, connect.CodeUnavailable, "GIT_DEVICE_OFFLINE"},
		"deadline":    {context.DeadlineExceeded, 0, connect.CodeUnavailable, "GIT_TIMEOUT"},
		"timeout":     {nil, pb.DeviceQueryError_CODE_GIT_TIMEOUT, connect.CodeUnavailable, "GIT_TIMEOUT"},
		"queue":       {gateway.ErrQueryBusy, 0, connect.CodeResourceExhausted, "GIT_BUSY"},
		"busy":        {nil, pb.DeviceQueryError_CODE_BUSY, connect.CodeResourceExhausted, "GIT_BUSY"},
		"unsafe":      {nil, pb.DeviceQueryError_CODE_GIT_UNSAFE_REPOSITORY, connect.CodeFailedPrecondition, "GIT_UNSAFE_REPOSITORY"},
		"unavailable": {nil, pb.DeviceQueryError_CODE_GIT_UNAVAILABLE, connect.CodeFailedPrecondition, "GIT_UNAVAILABLE"},
		"invalid":     {nil, pb.DeviceQueryError_CODE_GIT_INVALID_PATH, connect.CodeInvalidArgument, "GIT_INVALID_PATH"},
		"absent":      {nil, pb.DeviceQueryError_CODE_GIT_NOT_REPOSITORY, connect.CodeFailedPrecondition, "GIT_NOT_REPOSITORY"},
		"unchanged":   {nil, pb.DeviceQueryError_CODE_GIT_PATH_NOT_CHANGED, connect.CodeNotFound, "GIT_PATH_NOT_CHANGED"},
		"io":          {nil, pb.DeviceQueryError_CODE_GIT_IO, connect.CodeInternal, "INTERNAL"},
	}
	h, owner, main := filesHarness(t, func(_ context.Context, _ string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		tc := cases["unsafe"]
		if diff := q.GetSessionGitDiff(); diff != nil {
			tc = cases[diff.Path]
		}
		if tc.err != nil {
			return nil, tc.err
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: tc.device}}}, nil
	})
	rpc := api.NewSessionGitServiceClient(owner.http, h.server.URL)
	_, err := rpc.GetSessionGitStatus(t.Context(), connect.NewRequest(&pb.GetSessionGitStatusRequest{SessionId: main.ID}))
	checkSearchError(t, err, connect.CodeFailedPrecondition, "GIT_UNSAFE_REPOSITORY")
	for name, tc := range cases {
		_, err := rpc.GetSessionGitDiff(t.Context(), connect.NewRequest(&pb.GetSessionGitDiffRequest{SessionId: main.ID, Side: pb.SessionGitSide_SESSION_GIT_SIDE_STAGED, Path: name}))
		checkSearchError(t, err, tc.code, tc.reason)
	}
}

func TestSessionGitWriteAuthentication(t *testing.T) {
	h, owner, _ := filesHarness(t, func(context.Context, string, *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
		t.Error("unexpected device query")
		return nil, nil
	})
	ctx := t.Context()
	for c, code := range map[*client]connect.Code{owner: connect.CodeUnimplemented, h.browser(t): connect.CodeUnauthenticated} {
		rpc := api.NewSessionGitServiceClient(c.http, h.server.URL)
		if code == connect.CodeUnauthenticated {
			_, err := rpc.GetSessionGitStatus(ctx, connect.NewRequest(&pb.GetSessionGitStatusRequest{}))
			wantCode(t, err, code)
			_, err = rpc.GetSessionGitDiff(ctx, connect.NewRequest(&pb.GetSessionGitDiffRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.StageSessionGitChanges(ctx, connect.NewRequest(&pb.StageSessionGitChangesRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.UnstageSessionGitChanges(ctx, connect.NewRequest(&pb.UnstageSessionGitChangesRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.ApplySessionGitHunk(ctx, connect.NewRequest(&pb.ApplySessionGitHunkRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.DiscardSessionGitChanges(ctx, connect.NewRequest(&pb.DiscardSessionGitChangesRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.CommitSessionGit(ctx, connect.NewRequest(&pb.CommitSessionGitRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.CreateSessionGitBranch(ctx, connect.NewRequest(&pb.CreateSessionGitBranchRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.FetchSessionGit(ctx, connect.NewRequest(&pb.FetchSessionGitRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.PullSessionGit(ctx, connect.NewRequest(&pb.PullSessionGitRequest{}))
			wantCode(t, err, code)
		}
		{
			_, err := rpc.PushSessionGit(ctx, connect.NewRequest(&pb.PushSessionGitRequest{}))
			wantCode(t, err, code)
		}
	}
}
