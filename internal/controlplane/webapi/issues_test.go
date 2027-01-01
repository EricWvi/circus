package webapi_test

import (
	"context"
	"net/http"
	"slices"
	"sync/atomic"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
)

type issueReadFailureStore struct {
	store.Store
	fail atomic.Bool
}

func (s *issueReadFailureStore) ReadTx(ctx context.Context, f func(context.Context, store.Ops) error) error {
	if s.fail.Load() {
		return store.ErrBusy
	}
	return s.Store.ReadTx(ctx, f)
}

func TestIssueWebAuthorizationAndValidation(t *testing.T) {
	var failing *issueReadFailureStore
	h, owner := newHarness(t, func(cfg *webapi.Config) {
		failing = &issueReadFailureStore{Store: cfg.Store}
		cfg.Store = failing
	})
	ctx := t.Context()
	p := owner.mustCreate(t, "Project")
	setProjectLedger(t, owner, p.ProjectId, true)
	api := circusv1connect.NewIssueServiceClient(owner.http, h.server.URL)
	anon := circusv1connect.NewIssueServiceClient(http.DefaultClient, h.server.URL)
	other := h.signIn(t, "issue-user", "issue-user@example.com")
	foreign := circusv1connect.NewIssueServiceClient(other.http, h.server.URL)
	for _, tc := range []struct {
		api  circusv1connect.IssueServiceClient
		code connect.Code
	}{
		{anon, connect.CodeUnauthenticated},
		{foreign, connect.CodeNotFound},
	} {
		_, err := tc.api.ListIssues(ctx, connect.NewRequest(&pb.ListIssuesRequest{ProjectId: p.ProjectId}))
		wantCode(t, err, tc.code)
		_, err = tc.api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId, Number: 1}))
		wantCode(t, err, tc.code)
		_, err = tc.api.ListIssueComments(ctx, connect.NewRequest(&pb.ListIssueCommentsRequest{ProjectId: p.ProjectId, Number: 1}))
		wantCode(t, err, tc.code)
	}
	for _, field := range []string{"project_id", "state", "type", "priority", "page_size", "page_token"} {
		r := &pb.ListIssuesRequest{ProjectId: p.ProjectId}
		switch field {
		case "project_id":
			r.ProjectId = ""
		case "state":
			r.State = 99
		case "type":
			r.Type = 99
		case "priority":
			r.Priority = 99
		case "page_size":
			r.PageSize = 101
		case "page_token":
			r.PageToken = "invalid"
		}
		_, err := api.ListIssues(ctx, connect.NewRequest(r))
		wantField(t, err, connect.CodeInvalidArgument, field)
	}
	_, err := api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId}))
	wantField(t, err, connect.CodeInvalidArgument, "number")
	_, err = api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId, Number: 42}))
	wantCode(t, err, connect.CodeNotFound)
	_, err = api.ListIssueComments(ctx, connect.NewRequest(&pb.ListIssueCommentsRequest{ProjectId: p.ProjectId, Number: 42}))
	wantCode(t, err, connect.CodeNotFound)
	bad := connect.NewRequest(&pb.ListIssuesRequest{ProjectId: p.ProjectId})
	bad.Header().Set("Origin", "https://foreign.example")
	_, err = api.ListIssues(ctx, bad)
	wantCode(t, err, connect.CodePermissionDenied)
	badGet := connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId, Number: 1})
	badGet.Header().Set("Origin", "https://foreign.example")
	_, err = api.GetIssue(ctx, badGet)
	wantCode(t, err, connect.CodePermissionDenied)
	badComments := connect.NewRequest(&pb.ListIssueCommentsRequest{ProjectId: p.ProjectId, Number: 1})
	badComments.Header().Set("Origin", "https://foreign.example")
	_, err = api.ListIssueComments(ctx, badComments)
	wantCode(t, err, connect.CodePermissionDenied)
	failing.fail.Store(true)
	_, err = api.ListIssues(ctx, connect.NewRequest(&pb.ListIssuesRequest{ProjectId: p.ProjectId}))
	wantCode(t, err, connect.CodeUnavailable)
	failing.fail.Store(false)
	if err := h.st.MarkProjectDeleting(ctx, h.owner.ID, p.ProjectId, h.clock.Load()); err != nil {
		t.Fatal(err)
	}
	_, err = api.ListIssues(ctx, connect.NewRequest(&pb.ListIssuesRequest{ProjectId: p.ProjectId}))
	wantCode(t, err, connect.CodeNotFound)
}

func TestIssueWebFiltersSnapshotsAndPaging(t *testing.T) {
	h, owner := newHarness(t)
	h.addSessionCatalog(t)
	ctx, now := t.Context(), h.clock.Load()
	h.device(t, "d1", "box", "linux")
	p := owner.mustCreate(t, "Project", loc("box", "/work"))
	setProjectLedger(t, owner, p.ProjectId, true)
	main := owner.mustSession(t, p.ProjectId)
	api := circusv1connect.NewIssueServiceClient(owner.http, h.server.URL)
	create := func(name string, typ store.IssueType, priority store.IssuePriority, parent uint64, deps ...uint64) uint64 {
		t.Helper()
		n, err := h.st.CreateIssue(ctx, store.Issue{ProjectID: p.ProjectId, Title: name, Type: typ, Priority: priority,
			Parent: parent, Dependencies: deps, AuthorID: main.SessionId, AuthorName: main.Name, CreatedAt: now,
			Body: "## Summary\nFull issue body"})
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	root, child := create("Root", 1, 2, 0), create("Child", 2, 1, 1, 1)
	peer := create("Peer", 1, 2, 0, root)
	if err := h.st.SetIssueClosed(ctx, p.ProjectId, child, true, now); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, text := range []string{"oldest", "second", "third"} {
		id, err := h.st.AddIssueComment(ctx, p.ProjectId, root, store.Session{ID: main.SessionId, Name: main.Name}, text, now)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	req := &pb.ListIssuesRequest{ProjectId: p.ProjectId, PageSize: 1}
	list := func(r *pb.ListIssuesRequest) *pb.ListIssuesResponse {
		t.Helper()
		result, err := api.ListIssues(ctx, connect.NewRequest(r))
		if err != nil {
			t.Fatal(err)
		}
		return result.Msg
	}
	first := list(req)
	if len(first.Issues) != 1 || first.Issues[0].Number != peer || first.Issues[0].Body != "" ||
		!slices.Equal(first.Issues[0].DependsOn, []uint64{root}) || first.NextPageToken == "" {
		t.Fatalf("default issue page = %v", first)
	}
	req.PageToken, req.State = first.NextPageToken, pb.ListIssuesRequest_STATE_OPEN
	second := list(req)
	if len(second.Issues) != 1 || second.Issues[0].Number != root || second.Issues[0].ChildrenTotal != 1 ||
		second.Issues[0].ChildrenClosed != 1 || second.NextPageToken != "" {
		t.Fatalf("second issue page = %v", second)
	}
	req.State = pb.ListIssuesRequest_STATE_ALL
	_, err := api.ListIssues(ctx, connect.NewRequest(req))
	wantField(t, err, connect.CodeInvalidArgument, "page_token")
	closed := list(&pb.ListIssuesRequest{ProjectId: p.ProjectId, State: pb.ListIssuesRequest_STATE_CLOSED, Type: pb.Issue_TYPE_BUG, Priority: pb.Issue_PRIORITY_P0})
	if len(closed.Issues) != 1 || closed.Issues[0].Number != child {
		t.Fatalf("closed issue filter = %v", closed)
	}
	all := list(&pb.ListIssuesRequest{ProjectId: p.ProjectId, State: pb.ListIssuesRequest_STATE_ALL, Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1})
	if len(all.Issues) != 2 || all.Issues[0].Number != peer || all.Issues[1].Number != root {
		t.Fatalf("all issue filters = %v", all)
	}

	info, err := api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId, Number: child}))
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Msg; got.GetParent().GetNumber() != root || len(got.Dependencies) != 1 || got.Dependencies[0].Number != root ||
		got.Issue.Body != "## Summary\nFull issue body" {
		t.Fatalf("issue details = %v", got)
	}
	after := &pb.ListIssueCommentsRequest{ProjectId: p.ProjectId, Number: root, PageSize: 2}
	page, err := api.ListIssueComments(ctx, connect.NewRequest(after))
	if err != nil {
		t.Fatal(err)
	}
	if got := page.Msg; len(got.Comments) != 2 || got.Comments[0].Id != ids[0] || got.Comments[1].Id != ids[1] ||
		got.Comments[0].Body != "oldest" || got.NextPageToken == "" {
		t.Fatalf("comment page = %v", got)
	}
	after.PageToken = page.Msg.NextPageToken
	last, err := api.ListIssueComments(ctx, connect.NewRequest(after))
	if err != nil {
		t.Fatal(err)
	}
	if got := last.Msg; len(got.Comments) != 1 || got.Comments[0].Id != ids[2] || got.NextPageToken != "" {
		t.Fatalf("last comment page = %v", got)
	}
	after.Number = child
	_, err = api.ListIssueComments(ctx, connect.NewRequest(after))
	wantField(t, err, connect.CodeInvalidArgument, "page_token")
}

func TestIssueWebOwnersAndTimeline(t *testing.T) {
	h, client := newHarness(t)
	h.addSessionCatalog(t)
	ctx, now := t.Context(), h.clock.Load()
	h.device(t, "d1", "box", "linux")
	p := client.mustCreate(t, "Project", loc("box", "/work"))
	setProjectLedger(t, client, p.ProjectId, true)
	main := client.mustSession(t, p.ProjectId)
	peer := client.mustSession(t, p.ProjectId)
	actor := store.Session{ID: main.SessionId, Name: main.Name}
	n, err := h.st.CreateIssue(ctx, store.Issue{ProjectID: p.ProjectId, Title: "Issue", Type: 1, Priority: 1,
		AuthorID: actor.ID, AuthorName: actor.Name, CreatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	id, err := h.st.AddIssueComment(ctx, p.ProjectId, n, actor, "actual comment", now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.st.ChangeIssueOwner(ctx, p.ProjectId, n, actor, store.Session{ID: peer.SessionId, Name: peer.Name}, nil, now)
	if err != nil {
		t.Fatal(err)
	}
	api := circusv1connect.NewIssueServiceClient(client.http, h.server.URL)
	list, err := api.ListIssues(ctx, connect.NewRequest(&pb.ListIssuesRequest{ProjectId: p.ProjectId}))
	if err != nil {
		t.Fatal(err)
	}
	got, err := api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId, Number: n}))
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range []*pb.Issue{list.Msg.Issues[0], got.Msg.Issue} {
		if issue.OwnerSessionId != peer.SessionId || issue.OwnerSessionName != peer.Name || issue.AuthorSessionId != actor.ID {
			t.Fatalf("issue owner = %v", issue)
		}
	}
	req := &pb.ListIssueCommentsRequest{ProjectId: p.ProjectId, Number: n, PageSize: 1}
	first, err := api.ListIssueComments(ctx, connect.NewRequest(req))
	if err != nil {
		t.Fatal(err)
	}
	req.PageToken = first.Msg.NextPageToken
	second, err := api.ListIssueComments(ctx, connect.NewRequest(req))
	if err != nil {
		t.Fatal(err)
	}
	c, change := first.Msg.Comments[0], second.Msg.Comments[0]
	if req.PageToken == "" || second.Msg.NextPageToken != "" || c.Kind != pb.IssueComment_KIND_COMMENT || c.Id != id || c.OwnerChange != nil ||
		change.Kind != pb.IssueComment_KIND_OWNER_CHANGE || change.Body != "" || change.AuthorSessionId != actor.ID ||
		change.OwnerChange.GetPreviousOwnerSessionName() != actor.Name || change.OwnerChange.GetNewOwnerSessionId() != peer.SessionId {
		t.Fatalf("timeline pages = %v / %v", first.Msg, second.Msg)
	}
}

func TestIssueReadsWhileSwitchOff(t *testing.T) {
	h, owner := newHarness(t)
	p := owner.mustCreate(t, "Project")
	ctx := t.Context()
	api := circusv1connect.NewIssueServiceClient(owner.http, h.server.URL)
	_, list := api.ListIssues(ctx, connect.NewRequest(&pb.ListIssuesRequest{ProjectId: p.ProjectId}))
	_, read := api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: p.ProjectId, Number: 1}))
	_, comments := api.ListIssueComments(ctx, connect.NewRequest(&pb.ListIssueCommentsRequest{ProjectId: p.ProjectId, Number: 1}))
	for _, err := range []error{list, read, comments} {
		wantCode(t, err, connect.CodeFailedPrecondition)
		if e := err.(*connect.Error); e.Message() != "issues are off for this project" {
			t.Errorf("browser issue rejection = %v", err)
		}
	}
}

func TestIssueParticipantLink(t *testing.T) {
	h, owner := newHarness(t)
	h.addSessionCatalog(t)
	ctx, now := t.Context(), h.clock.Load()
	h.device(t, "d1", "box", "linux")
	p := owner.mustCreate(t, "Project", loc("box", "/work"))
	setProjectLedger(t, owner, p.ProjectId, true)
	parent := owner.mustSession(t, p.ProjectId)
	main, err := h.st.GetSession(ctx, parent.SessionId, now)
	if err != nil {
		t.Fatal(err)
	}
	agent := store.Session{ID: "child", Name: "helper", ParentSessionID: main.ID, ProjectID: main.ProjectID,
		UserID: main.UserID, DeviceID: main.DeviceID, ClaudeSessionID: "claude-child",
		Model: main.Model, CreatedAt: now, StartDirectory: "/work"}
	if _, err := h.st.CreateSession(ctx, agent, store.DefaultMaxSessionsPerUser); err != nil {
		t.Fatal(err)
	}

	n, err := h.st.CreateIssue(ctx, store.Issue{ProjectID: main.ProjectID, Title: "Issue", Type: 1, Priority: 1,
		AuthorID: main.ID, AuthorName: main.Name, CreatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.RegisterIssueParticipant(ctx, main.ProjectID, n, agent.ID, now); err != nil {
		t.Fatal(err)
	}
	api := circusv1connect.NewIssueServiceClient(owner.http, h.server.URL)
	res, err := api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: main.ProjectID, Number: n}))
	if err != nil {
		t.Fatal(err)
	}
	got := res.Msg.Participants
	if len(got) != 1 || got[0].AgentSessionId != agent.ID || got[0].MainSessionId != main.ID || got[0].AgentSessionName != agent.Name {
		t.Fatalf("participants = %v", got)
	}
}
