//go:build e2e && linux

package e2e

import (
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func issueScript(t *testing.T, req *pb.IssueRequest) string {
	t.Helper()
	arg, err := protojson.Marshal(req)
	must(t, err)
	return "/fake issue " + string(arg)
}

func issueResult(t *testing.T, w *sessionWatch) *pb.IssueReply {
	t.Helper()
	reply := &pb.IssueReply{}
	fakeWorkerReply(t, w, reply)
	return reply
}

func fakeWorkerReply(t *testing.T, w *sessionWatch, reply proto.Message) {
	t.Helper()
	var result *pb.SessionEvent
	// The offline case must answer well before the daemon's raw file timeout.
	w.within(testwait.Timeout, func() {
		result = w.until(func(e *pb.SessionEvent) bool {
			return !e.GetEphemeral() && (e.GetKind() == pb.SessionEvent_KIND_RESULT || e.GetKind() == pb.SessionEvent_KIND_ERROR)
		})
	})
	if result.GetKind() == pb.SessionEvent_KIND_ERROR {
		t.Fatalf("fake worker script failed to return %T: %v", reply, result)
	}
	must(t, protojson.Unmarshal([]byte(eventString(t, result, "result")), reply))
	w.session.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
}

func mainIssue(a *daemonAgentTest, req *pb.IssueRequest) *pb.IssueReply {
	a.t.Helper()
	a.main.send(issueScript(a.t, req), pb.InputPriority_INPUT_PRIORITY_NORMAL)
	return issueResult(a.t, a.watch)
}

func createIssue(a *daemonAgentTest, spec *pb.IssueRequest_Create) uint64 {
	a.t.Helper()
	reply := mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Create_{Create: spec}})
	if number := reply.GetCreated().GetNumber(); number != 0 {
		return number
	}
	a.t.Fatalf("create issue %q: %v", spec.GetTitle(), reply)
	return 0
}

func readIssue(a *daemonAgentTest, number uint64, toPath *string) *pb.IssueReply_ReadResult {
	a.t.Helper()
	reply := mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Read_{Read: &pb.IssueRequest_Read{Number: number, ToPath: toPath}}})
	if read := reply.GetRead(); read.GetIssue().GetNumber() == number {
		return read
	}
	a.t.Fatalf("read issue #%d: %v", number, reply)
	return nil
}

func closeIssue(a *daemonAgentTest, number uint64) *pb.IssueReply {
	a.t.Helper()
	return mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Close_{Close: &pb.IssueRequest_Close{Number: number}}})
}

func requireIssueOK(t *testing.T, reply *pb.IssueReply) {
	t.Helper()
	if reply.GetOk() == nil {
		t.Fatalf("expected IssueReply.Ok, got %v", reply)
	}
}

func requireIssueRejection(t *testing.T, reply *pb.IssueReply, code pb.IssueReply_Rejected_Code) string {
	t.Helper()
	if rejected := reply.GetRejected(); rejected.GetCode() == code {
		return rejected.GetMessage()
	}
	t.Fatalf("expected issue rejection %s, got %v", code, reply)
	return ""
}

func issueCommentID(t *testing.T, reply *pb.IssueReply) string {
	t.Helper()
	if id := reply.GetCommented().GetCommentId(); id != "" {
		return id
	}
	t.Fatalf("expected committed issue comment, got %v", reply)
	return ""
}

func TestFakeWorkerIssuesWithDaemon(t *testing.T) {
	stack := newDaemonAgentStack(t)
	t.Run("tree-updates-and-web", stack.testIssueViews)
	t.Run("file-arguments", stack.testIssueFiles)
}

func (s *daemonAgentStack) testIssueViews(t *testing.T) {
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.openProject(t, dir, "", true)
	const parentTitle, firstTitle, secondTitle = "Release", "Documentation", "Fix installer"
	const priorBody = "Installer findings"
	parent := createIssue(a, &pb.IssueRequest_Create{Title: parentTitle, Body: proto.String("Release checklist"),
		Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1})
	first := createIssue(a, &pb.IssueRequest_Create{Title: firstTitle, Body: proto.String("## Summary\n\nDocumentation is ready."),
		Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1, ParentNumber: parent})
	second := createIssue(a, &pb.IssueRequest_Create{Title: secondTitle, Body: proto.String(priorBody),
		Type: pb.Issue_TYPE_BUG, Priority: pb.Issue_PRIORITY_P0, ParentNumber: parent, DependsOn: []uint64{first}})

	const name, prompt = "installer-agent", "Check the installer."
	req := a.createRequest(name, prompt)
	req.GetCreate().IssueNumber = second
	agent := a.create(req)
	a.note(name, "completed", prompt)
	read := readIssue(a, second, nil)
	if participants := read.GetParticipants(); len(participants) != 1 ||
		participants[0].GetParticipant().GetAgentSessionId() != agent.GetSessionId() || len(read.GetComments()) != 0 {
		t.Fatalf("issue immediately after agent creation: %v", read)
	}
	agentWatch := a.session(agent.GetSessionId()).watch(0)
	logOnFailure(t, agentWatch)
	remoteDone(t, agentWatch)

	mainComment := func(body string) string {
		t.Helper()
		return issueCommentID(t, mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Comment_{Comment: &pb.IssueRequest_Comment{
			Number: second, Body: &body,
		}}}))
	}
	agentIssue := func(req *pb.IssueRequest) *pb.IssueReply {
		t.Helper()
		requireAgentOK(t, a.send(name, issueScript(t, req), false))
		reply := issueResult(t, agentWatch)
		a.note(name, "completed", "")
		return reply
	}
	const beforeText, agentText, afterText = "Before the agent comment", "Installer reproduced", "After the agent comment"
	before := mainComment(beforeText)
	own := issueCommentID(t, agentIssue(&pb.IssueRequest{Op: &pb.IssueRequest_Comment_{Comment: &pb.IssueRequest_Comment{
		Number: second, Body: proto.String(agentText),
	}}}))
	const newTitle = "Fix installer retry"
	requireIssueOK(t, mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Update_{Update: &pb.IssueRequest_Update{
		Number: second, Title: proto.String(newTitle),
	}}}))
	after := mainComment(afterText)

	brief := func() []*pb.IssueReply_BriefResult_Entry {
		t.Helper()
		reply := mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Brief_{Brief: &pb.IssueRequest_Brief{}}})
		if reply.GetBrief() == nil || reply.GetBrief().GetOmittedIssues() != 0 {
			t.Fatalf("Brief: %v", reply)
		}
		return reply.GetBrief().GetIssues()
	}
	entries := brief()
	if len(entries) != 3 || entries[0].GetNumber() != parent || entries[0].GetParentNumber() != 0 ||
		entries[1].GetNumber() != first || entries[1].GetParentNumber() != parent ||
		entries[2].GetNumber() != second || entries[2].GetParentNumber() != parent ||
		entries[0].GetChildrenTotal() != 2 || entries[0].GetChildrenClosed() != 0 {
		t.Fatalf("Brief issue tree: %v", entries)
	}
	entry := entries[2]
	deps, participants := entry.GetOpenDependencies(), entry.GetParticipants()
	if len(deps) != 1 || deps[0].GetNumber() != first || !deps[0].GetOpen() ||
		len(participants) != 1 || participants[0].GetParticipant().GetAgentSessionId() != agent.GetSessionId() ||
		participants[0].GetParticipant().GetAgentSessionName() != name || participants[0].GetState() != pb.Session_STATE_IDLE ||
		entry.GetNewCommentCount() != 3 || entry.GetNewestComment().GetCommentId() != after {
		t.Fatalf("Brief dependent issue: %v", entry)
	}

	requireIssueRejection(t, closeIssue(a, parent), pb.IssueReply_Rejected_CODE_CHILDREN_OPEN)
	requireIssueOK(t, closeIssue(a, first))
	entries = brief()
	if len(entries) != 2 || entries[0].GetNumber() != parent || entries[0].GetChildrenTotal() != 2 ||
		entries[0].GetChildrenClosed() != 1 || entries[0].GetNewCommentCount() != 0 ||
		entries[1].GetNumber() != second || entries[1].GetParentNumber() != parent ||
		entries[1].GetNewCommentCount() != 0 || len(entries[1].GetOpenDependencies()) != 0 {
		t.Fatalf("second Brief: %v", entries)
	}

	reply := agentIssue(&pb.IssueRequest{Op: &pb.IssueRequest_Updates_{Updates: &pb.IssueRequest_Updates{Number: &second}}})
	updates := reply.GetUpdates().GetIssues()
	if len(updates) != 1 || reply.GetUpdates().GetNextPageToken() != "" {
		t.Fatalf("agent Updates: %v", reply)
	}
	change := updates[0]
	if comments := change.GetComments(); change.GetNumber() != second || change.GetTitle() != newTitle ||
		change.Body != nil || change.Open != nil || len(comments) != 1 ||
		comments[0].GetCommentId() != after || comments[0].GetText() != afterText {
		t.Fatalf("agent Updates since its own comment: %v", change)
	}

	api := circusv1connect.NewIssueServiceClient(s.browser, s.h.base)
	project := read.GetIssue().GetProjectId()
	ctx := testwait.Ctx(t)
	for _, tc := range []struct {
		name string
		req  *pb.ListIssuesRequest
		want []uint64
	}{
		{"default open", &pb.ListIssuesRequest{}, []uint64{parent, second}},
		{"closed", &pb.ListIssuesRequest{State: pb.ListIssuesRequest_STATE_CLOSED}, []uint64{first}},
		{"type", &pb.ListIssuesRequest{Type: pb.Issue_TYPE_BUG}, []uint64{second}},
		{"priority", &pb.ListIssuesRequest{Priority: pb.Issue_PRIORITY_P1}, []uint64{parent}},
		{"combined", &pb.ListIssuesRequest{State: pb.ListIssuesRequest_STATE_ALL, Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1}, []uint64{parent, first}},
	} {
		tc.req.ProjectId = project
		response, err := api.ListIssues(ctx, connect.NewRequest(tc.req))
		must(t, err)
		var numbers []uint64
		for _, i := range response.Msg.GetIssues() {
			if i.GetProjectId() != project || i.GetBody() != "" {
				t.Fatalf("ListIssues (%s) metadata: %v", tc.name, i)
			}
			numbers = append(numbers, i.GetNumber())
		}
		slices.Sort(numbers)
		if !slices.Equal(numbers, tc.want) || response.Msg.GetNextPageToken() != "" {
			t.Fatalf("ListIssues (%s): %v, want issues %v", tc.name, response.Msg, tc.want)
		}
	}

	get := &pb.GetIssueRequest{ProjectId: project, Number: second}
	detail, err := api.GetIssue(ctx, connect.NewRequest(get))
	must(t, err)
	issue := detail.Msg.GetIssue()
	if issue.GetNumber() != second || issue.GetTitle() != newTitle || issue.GetBody() != priorBody ||
		issue.GetAuthorSessionId() != a.main.id || !proto.Equal(detail.Msg.GetParent(), &pb.IssueReference{Number: parent, Title: parentTitle, Open: true}) ||
		len(detail.Msg.GetDependencies()) != 1 || !proto.Equal(detail.Msg.GetDependencies()[0], &pb.IssueReference{Number: first, Title: firstTitle}) ||
		len(detail.Msg.GetParticipants()) != 1 || !proto.Equal(detail.Msg.GetParticipants()[0], participants[0].GetParticipant()) {
		t.Fatalf("GetIssue for the dependent issue: %v", detail.Msg)
	}
	root, err := api.GetIssue(ctx, connect.NewRequest(&pb.GetIssueRequest{ProjectId: project, Number: parent}))
	must(t, err)
	children := root.Msg.GetChildren()
	if root.Msg.GetParent() != nil || len(children) != 2 ||
		!proto.Equal(children[0], &pb.IssueReference{Number: first, Title: firstTitle}) ||
		!proto.Equal(children[1], &pb.IssueReference{Number: second, Title: newTitle, Open: true}) {
		t.Fatalf("GetIssue for the parent: %v", root.Msg)
	}

	var token string
	for _, want := range []struct{ id, body, author string }{
		{before, beforeText, a.main.id}, {own, agentText, agent.GetSessionId()}, {after, afterText, a.main.id},
	} {
		page, err := api.ListIssueComments(ctx, connect.NewRequest(&pb.ListIssueCommentsRequest{
			ProjectId: project, Number: second, PageSize: 1, PageToken: token,
		}))
		must(t, err)
		comments := page.Msg.GetComments()
		token = page.Msg.GetNextPageToken()
		if len(comments) != 1 || comments[0].GetId() != want.id || comments[0].GetBody() != want.body ||
			comments[0].GetIssueNumber() != second || comments[0].GetAuthorSessionId() != want.author ||
			(token == "") != (want.id == after) {
			t.Fatalf("ListIssueComments page for %s: %v", want.id, page.Msg)
		}
	}
	checkForeignIssueProject(t, s.h, project, second)
}

func checkForeignIssueProject(t *testing.T, h *harness, project string, number uint64) {
	t.Helper()
	ctx := testwait.Ctx(t)
	const user = "another-issue-user"
	now := time.Now().UnixMilli()
	must(t, h.st.CreateUser(ctx, store.User{ID: user, Email: "another-issue-user@example.test", Role: store.RoleUser, CreatedAt: now}))
	token, err := auth.NewToken()
	must(t, err)
	must(t, h.st.CreateWebSession(ctx, store.WebSession{UserID: user, TokenHash: auth.HashToken(token),
		CreatedAt: now, LastUsedAt: now, ExpiresAt: now + time.Minute.Milliseconds()}))
	cookie := &http.Cookie{Name: auth.SessionCookie, Value: token}
	api := circusv1connect.NewIssueServiceClient(http.DefaultClient, h.base)
	list := connect.NewRequest(&pb.ListIssuesRequest{ProjectId: project})
	list.Header().Set("Cookie", cookie.String())
	if _, err := api.ListIssues(ctx, list); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("ListIssues on another user's project: %v, want NOT_FOUND", err)
	}
	get := connect.NewRequest(&pb.GetIssueRequest{ProjectId: project, Number: number})
	get.Header().Set("Cookie", cookie.String())
	if _, err := api.GetIssue(ctx, get); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("GetIssue on another user's project: %v, want NOT_FOUND", err)
	}
	comments := connect.NewRequest(&pb.ListIssueCommentsRequest{ProjectId: project, Number: number})
	comments.Header().Set("Cookie", cookie.String())
	if _, err := api.ListIssueComments(ctx, comments); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("ListIssueComments on another user's project: %v, want NOT_FOUND", err)
	}
}

func (s *daemonAgentStack) testIssueFiles(t *testing.T) {
	dir := t.TempDir()
	initAgentRepo(t, dir)
	a := s.openProject(t, dir, "", true)
	const source, body = "draft.md", "Initial draft · 第一行\r\n\r\n Last line  "
	must(t, os.WriteFile(filepath.Join(dir, source), []byte(body), 0600))
	number := createIssue(a, &pb.IssueRequest_Create{Title: "From a file", BodyPath: proto.String(source),
		Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P2})
	requireIssueRejection(t, closeIssue(a, number), pb.IssueReply_Rejected_CODE_SUMMARY_MISSING)

	const relative = ".circus/tmp/export/issue.md"
	export := filepath.Join(dir, relative)
	ignorePath := filepath.Join(dir, ".circus", ".gitignore")
	// Snapshot preparation already installed the ignore file. Remove it
	// to verify that exporting the issue restores it.
	must(t, os.Remove(ignorePath))
	requireAgentPathMissing(t, ignorePath)
	read := readIssue(a, number, proto.String(relative))
	if read.GetIssue().GetBody() != "" || read.GetWritten().GetPath() != export ||
		read.GetWritten().GetByteCount() != uint32(len(body)) {
		t.Fatalf("issue export reply: %v", read)
	}
	exported := readFile(t, export)
	if exported != body {
		t.Fatalf("exported body = %q, want %q", exported, body)
	}
	if ignore := readFile(t, ignorePath); ignore != "*" {
		t.Fatalf(".circus/.gitignore = %q, want *", ignore)
	}

	summary := "## 总结\n\n" + exported
	must(t, os.WriteFile(export, []byte(summary), 0600))
	update := func(file string) *pb.IssueReply {
		t.Helper()
		return mainIssue(a, &pb.IssueRequest{Op: &pb.IssueRequest_Update_{Update: &pb.IssueRequest_Update{
			Number: number, BodyPath: &file,
		}}})
	}
	requireIssueOK(t, update(relative))
	requireIssueOK(t, closeIssue(a, number))

	const name, prompt = "file-agent", "Prepare an issue comment."
	worktree := filepath.Join(dir, name)
	must(t, os.Mkdir(worktree, 0700))
	req := a.createRequest(name, prompt)
	req.GetCreate().Cwd = name
	agent := a.create(req)
	a.note(name, "completed", prompt)
	if agent.GetAgent().GetPath() != worktree {
		t.Fatalf("agent directory: %v, want %s", agent.GetAgent(), worktree)
	}
	const agentBody = "Comment from the agent worktree\n"
	must(t, os.WriteFile(filepath.Join(worktree, source), []byte(agentBody), 0600))
	w := a.session(agent.GetSessionId()).watch(0)
	logOnFailure(t, w)
	remoteDone(t, w)
	comment := &pb.IssueRequest{Op: &pb.IssueRequest_Comment_{Comment: &pb.IssueRequest_Comment{Number: number, BodyPath: proto.String(source)}}}
	requireAgentOK(t, a.send(name, issueScript(t, comment), false))
	commentID := issueCommentID(t, issueResult(t, w))
	a.note(name, "completed", "")

	outside := filepath.Join(t.TempDir(), source)
	must(t, os.WriteFile(outside, []byte("Outside the project\n"), 0600))
	const symlink = "escaped.md"
	must(t, os.Symlink(outside, filepath.Join(dir, symlink)))
	for _, file := range []string{outside, symlink} {
		reply := update(file)
		if message := requireIssueRejection(t, reply, pb.IssueReply_Rejected_CODE_INVALID); !strings.Contains(message, "outside") &&
			!strings.Contains(message, "strictly inside") {
			t.Fatalf("body_path %q rejection did not name the confinement rule: %v", file, reply)
		}
	}

	// Let snapshot collection finish before taking the device offline for
	// the issue call. Session cleanup waits for any in-flight collection.
	testwait.For(t, func() bool {
		row, err := s.h.st.GetSessionLedger(t.Context(), a.main.id, store.MemoryKind)
		must(t, err)
		return !row.CollectionDue()
	})
	s.h.stopDaemon()
	requireIssueRejection(t, update(relative), pb.IssueReply_Rejected_CODE_DEVICE_UNAVAILABLE)
	read = readIssue(a, number, nil)
	if comments := read.GetComments(); read.GetIssue().GetBody() != summary || read.GetIssue().GetClosedAtUnixMs() == 0 ||
		len(comments) != 1 || comments[0].GetCommentId() != commentID || comments[0].GetText() != agentBody {
		t.Fatalf("issue after file updates and rejected writes: %v", read)
	}
}
