package workerlink_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workerlink"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/storetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/EricWvi/circus/internal/wire/wiretest"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

type rawFileStub func(context.Context, string, string, *pb.RawFileRequest) (*pb.RawFileResult, error)

func (s rawFileStub) RawFile(ctx context.Context, user, device string, r *pb.RawFileRequest) (*pb.RawFileResult, error) {
	return s(ctx, user, device, r)
}

func issueCreate(title, body string, parent uint64, deps ...uint64) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Create_{Create: &pb.IssueRequest_Create{
		Title: title, Body: &body, Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1, ParentNumber: parent, DependsOn: deps,
	}}}
}

func issueComment(number uint64, text string) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Comment_{Comment: &pb.IssueRequest_Comment{Number: number, Body: &text}}}
}

func issueRead(number uint64) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Read_{Read: &pb.IssueRequest_Read{Number: number}}}
}

func issueUpdates(number *uint64) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Updates_{Updates: &pb.IssueRequest_Updates{Number: number}}}
}

func issueUpdate(patch *pb.IssueRequest_Update) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Update_{Update: patch}}
}

func issueSearch(queries ...string) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Search_{Search: &pb.IssueRequest_Search{Queries: queries}}}
}

func issueClose(number uint64) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Close_{Close: &pb.IssueRequest_Close{Number: number}}}
}

func issueReopen(number uint64) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Reopen_{Reopen: &pb.IssueRequest_Reopen{Number: number}}}
}

func issueBrief() *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Brief_{Brief: &pb.IssueRequest_Brief{}}}
}

func issueComments(number uint64, ids ...string) *pb.IssueRequest {
	return &pb.IssueRequest{Op: &pb.IssueRequest_Comments_{Comments: &pb.IssueRequest_Comments{Number: number, CommentIds: ids}}}
}

func issueCall(t *testing.T, c *wc.Client, session string, epoch uint64, req *pb.IssueRequest) *pb.IssueReply {
	t.Helper()
	req.SessionId, req.Epoch = session, epoch
	reply, err := c.Issue(wait.Ctx(t), req)
	must(t, err)
	return reply
}

func issueCode(t *testing.T, reply *pb.IssueReply, code pb.IssueReply_Rejected_Code, want string) {
	t.Helper()
	if r := reply.GetRejected(); r.GetCode() != code || r.GetMessage() != want {
		t.Fatalf("reply = %v, want %s with %q", reply, code, want)
	}
}

func issueAgent(t *testing.T, l *sessionLink, now int64, root string) (store.Session, store.Lease) {
	t.Helper()
	ctx := t.Context()
	main, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	mainLease, err := l.st.GetLease(ctx, main.ID)
	must(t, err)
	created, err := l.st.CreateSession(ctx, store.Session{ID: "agent", UserID: main.UserID, ProjectID: main.ProjectID,
		ClaudeSessionID: "agent-transcript", DeviceID: main.DeviceID, ParentSessionID: main.ID, Name: "issue-agent", Model: main.Model,
		AgentInfo: store.AgentInfo{Preparing: true}, CreatedAt: now}, store.DefaultMaxSessionsPerUser)
	must(t, err)
	a := created.Session
	must(t, l.st.FinishAgentPreparation(ctx, a, store.AgentInfo{Path: root}, now))
	lease, err := l.st.AcquireLease(ctx, store.LeaseRequest{SessionID: a.ID, WorkerID: mainLease.WorkerID, BootID: mainLease.BootID,
		ConnID: mainLease.ConnID, Now: now, ExpiresAt: now + time.Minute.Milliseconds()})
	must(t, err)
	if lease.Lease.Epoch == 0 {
		t.Fatalf("agent lease = %+v", lease)
	}
	return a, lease.Lease
}

func TestIssueOperationsThroughWorkerLink(t *testing.T) {
	clk := clock.Real{}
	var faulty *storetest.Faulty
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		faulty = storetest.NewFaulty(st)
		cfg.Issue = (webapi.IssueLink{Store: faulty, Clock: clk}).LinkIssue
	})
	l.acquire(t)
	main := func(r *pb.IssueRequest) *pb.IssueReply { return issueCall(t, l.c, "s1", l.epoch, r) }
	agent, lease := issueAgent(t, l, clk.Now().UnixMilli(), "/work/agent")
	child := func(r *pb.IssueRequest) *pb.IssueReply { return issueCall(t, l.c, agent.ID, uint64(lease.Epoch), r) }

	for _, op := range []*pb.IssueRequest{
		issueCreate("fail", "", 0), issueUpdate(&pb.IssueRequest_Update{Number: 1}), issueClose(1), issueReopen(1), issueBrief(),
	} {
		issueCode(t, child(op), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, "Only a main session can perform this issue operation.")
	}
	issueCode(t, main(issueUpdates(nil)), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, "Only agents can use issue_updates.")
	issueCode(t, main(issueRead(0)), pb.IssueReply_Rejected_CODE_INVALID, "An issue number is required.")
	issueCode(t, main(issueRead(^uint64(0))), pb.IssueReply_Rejected_CODE_NOT_FOUND, "The requested issue #18446744073709551615 was not found in this project.")
	issueCode(t, main(issueSearch("a", "b", "c", "d", "e", "f", "g", "h", "i")), pb.IssueReply_Rejected_CODE_INVALID, "The request requires 1 to 8 search queries.")
	issueCode(t, main(issueSearch("")), pb.IssueReply_Rejected_CODE_INVALID, "Each search query must be valid UTF-8, 1 to 256 bytes.")
	issueCode(t, main(issueSearch("Fix", "fix")), pb.IssueReply_Rejected_CODE_INVALID, "Search queries must be distinct when case is ignored.")
	issueCode(t, main(issueComment(1, "")), pb.IssueReply_Rejected_CODE_INVALID, "The comment body must contain at least one byte.")
	issueCode(t, main(issueCreate("invalid\u2028title", "", 0)), pb.IssueReply_Rejected_CODE_INVALID, "The issue title must be one line of valid UTF-8, 1 to 512 bytes.")
	issueCode(t, main(issueCreate("invalid target", "", 99)), pb.IssueReply_Rejected_CODE_NOT_FOUND, "The requested issue #99 was not found in this project.")
	issueCode(t, main(issueCreate("too many dependencies", "", 0, make([]uint64, 65)...)),
		pb.IssueReply_Rejected_CODE_LIMIT, "The request exceeds the limit of 64 dependencies per list.")

	faulty.FailWrite(1, store.ErrBusy)
	issueCode(t, main(issueCreate("fail", "", 0)), pb.IssueReply_Rejected_CODE_UNAVAILABLE, "The issue store is temporarily unavailable.")
	if got := main(issueCreate("Root Straße", "body", 0)).GetCreated().GetNumber(); got != 1 {
		t.Fatalf("first issue = %d", got)
	}
	if got := main(issueCreate("Child", "## Summary", 1, 1)).GetCreated().GetNumber(); got != 2 {
		t.Fatalf("child issue = %d", got)
	}
	issueCode(t, main(issueUpdate(&pb.IssueRequest_Update{Number: 1, ParentNumber: new(uint64(2))})),
		pb.IssueReply_Rejected_CODE_CYCLE, "The change would create a cycle in the parent graph: #1 -> #2 -> #1.")
	issueCode(t, main(issueUpdate(&pb.IssueRequest_Update{Number: 1, AddDependsOn: []uint64{2}})),
		pb.IssueReply_Rejected_CODE_CYCLE, "The change would create a cycle in the dependency graph: #1 -> #2 -> #1.")
	issueCode(t, main(issueClose(1)), pb.IssueReply_Rejected_CODE_CHILDREN_OPEN, "Issue #1 has open direct children: #2.")
	if got := main(issueClose(2)); got.GetOk() == nil {
		t.Fatalf("Close = %v", got)
	}
	issueCode(t, main(issueClose(1)), pb.IssueReply_Rejected_CODE_SUMMARY_MISSING, "Issue #1 lacks the required summary heading.")

	issueCode(t, child(issueUpdates(new(uint64(1)))), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, "The calling agent does not participate in issue #1.")
	issueCode(t, child(issueUpdates(new(uint64(0)))), pb.IssueReply_Rejected_CODE_INVALID, "An issue number must be nonzero and cannot be combined with a page token.")
	id := child(issueComment(1, "agent body")).GetCommented().GetCommentId()
	longBody := strings.Repeat("a", 1023) + "é tail"
	other := main(issueComment(1, longBody)).GetCommented().GetCommentId()
	if !store.ValidIssueCommentID(id) || !store.ValidIssueCommentID(other) {
		t.Fatalf("comment ids = %q %q", id, other)
	}
	if got := main(issueUpdate(&pb.IssueRequest_Update{Number: 1, Body: new("\t \r\n## 总结\r\nWork.")})); got.GetOk() == nil {
		t.Fatalf("Update = %v", got)
	}
	if got := main(issueClose(1)); got.GetOk() == nil {
		t.Fatalf("Close root = %v", got)
	}
	if got := main(issueReopen(1)); got.GetOk() == nil {
		t.Fatalf("Reopen = %v", got)
	}
	const marker = "\n[Truncated. Use issue_comments for the full comment.]"
	wantPreview := strings.Repeat("a", 1023) + marker
	update := child(issueUpdates(nil)).GetUpdates()
	if got := update.GetIssues(); len(got) != 1 || got[0].GetBody() != "\t \r\n## 总结\r\nWork." ||
		got[0].Open == nil || !got[0].GetOpen() || got[0].Title != nil || len(got[0].Comments) != 1 ||
		got[0].Comments[0].GetText() != wantPreview {
		t.Fatalf("Updates = %v", update)
	}
	if got := child(issueUpdates(new(uint64(1)))).GetUpdates(); len(got.GetIssues()) != 1 {
		t.Fatalf("Updates with number = %v", got)
	}
	read := child(issueRead(1)).GetRead()
	if read.GetIssue().GetChildrenClosed() != 1 || read.GetChildren()[0].GetOpen() || len(read.GetParticipants()) != 1 ||
		read.GetParticipants()[0].GetParticipant().GetAgentSessionId() != agent.ID || len(read.GetComments()) != 2 ||
		read.GetComments()[0].GetCommentId() != id || read.GetComments()[1].GetText() != wantPreview {
		t.Fatalf("Read = %v", read)
	}
	if r := main(issueRead(2)).GetRead(); r.GetParent().GetNumber() != 1 || r.GetDependencies()[0].GetNumber() != 1 {
		t.Fatalf("relations = %v", r)
	}
	comments := child(issueComments(1, other, id)).GetComments().GetComments()
	if len(comments) != 2 || comments[0].GetBody() != longBody || comments[1].GetId() != id {
		t.Fatalf("Comments = %v", comments)
	}
	issueCode(t, main(issueComments(1, "abcdefgh", id)), pb.IssueReply_Rejected_CODE_NOT_FOUND, "The requested comment abcdefgh on issue #1 was not found in this project.")
	issueCode(t, main(issueComments(1, id, id)), pb.IssueReply_Rejected_CODE_INVALID, "Comment IDs must be distinct and each match [a-z2-7]{8}.")
	issueCode(t, main(issueComments(1, make([]string, 51)...)), pb.IssueReply_Rejected_CODE_INVALID, "The request requires 1 to 50 distinct comment IDs.")
	hits := child(issueSearch("SSE", "absent", "STRASSE")).GetSearch().GetHits()
	if len(hits) != 1 || hits[0].GetSnippet() != "Straße" || !slices.Equal(hits[0].GetMatched(), []string{"SSE", "STRASSE"}) {
		t.Fatalf("Search = %v", hits)
	}
	faulty.FailWrite(2, store.ErrBusy) // fail the commit after the Brief mark write
	issueCode(t, main(issueBrief()), pb.IssueReply_Rejected_CODE_UNAVAILABLE, "The issue store is temporarily unavailable.")
	for _, want := range []uint32{2, 0} {
		brief := main(issueBrief()).GetBrief()
		if got := brief.GetIssues(); len(got) != 1 || got[0].GetNewCommentCount() != want ||
			got[0].GetNewestComment().GetText() != strings.Repeat("a", 256) {
			t.Fatalf("Brief = %v, want %d new comments", brief, want)
		}
	}
	if reply := issueCall(t, l.c, "s1", l.epoch+1, issueRead(1)); reply.GetFenced().GetEpoch() != l.epoch {
		t.Fatalf("fenced Read = %v", reply)
	}
	caller, err := l.st.GetSession(t.Context(), "s1", clk.Now().UnixMilli())
	must(t, err)
	must(t, l.st.MarkProjectDeleting(t.Context(), "owner", "p", clk.Now().UnixMilli()))
	issueCode(t, main(issueRead(1)), pb.IssueReply_Rejected_CODE_DELETING, "Session "+caller.Name+" is being deleted.")
}

func issueTestProjectPath(t *testing.T, st *sqlite.DB, now int64, root string) {
	t.Helper()
	ctx := t.Context()
	project, err := st.GetProject(ctx, "owner", "p")
	must(t, err)
	sess, err := st.GetSession(ctx, "s1", now)
	must(t, err)
	_, err = st.UpdateProject(ctx, project.UserID, project.ID, store.ProjectPatch{ExpectedUpdatedAt: &project.UpdatedAt,
		Locations: []store.ProjectLocation{{DeviceID: sess.DeviceID, Path: root}}, UpdatedAt: now + 1})
	must(t, err)
}

func TestIssueChecksFenceAgainAfterReadingBodyFile(t *testing.T) {
	clk := clock.Real{}
	started, proceed := make(chan struct{}), make(chan struct{})
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		issueTestProjectPath(t, st, clk.Now().UnixMilli(), "/work/project")
		files := rawFileStub(func(ctx context.Context, _, _ string, _ *pb.RawFileRequest) (*pb.RawFileResult, error) {
			close(started)
			select {
			case <-proceed:
				return &pb.RawFileResult{Outcome: &pb.RawFileResult_Content{Content: []byte("file contents")}}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})
		cfg.Issue = (webapi.IssueLink{Store: st, Clock: clk, Files: files}).LinkIssue
	})
	l.acquire(t)
	ctx := wait.Ctx(t)
	req := issueCreate("with file", "", 0)
	req.SessionId, req.Epoch = "s1", l.epoch
	req.GetCreate().Body, req.GetCreate().BodyPath = nil, new("/work/project/body")
	stream, err := l.c.OpenIssue(ctx, req)
	must(t, err)
	wait.Recv(t, started)
	lease, err := l.st.GetLease(ctx, "s1")
	must(t, err)
	_, err = l.st.ReleaseLease(ctx, store.Fence{SessionID: "s1", Epoch: lease.Epoch, WorkerID: lease.WorkerID, BootID: lease.BootID,
		ConnID: lease.ConnID, Now: clk.Now().UnixMilli()})
	must(t, err)
	close(proceed)
	r, err := stream.IssueReply(ctx)
	must(t, err)
	if r.GetFenced() == nil {
		t.Fatalf("file operation after losing lease = %v", r)
	}
	rows, err := l.st.ListIssues(ctx, store.IssueFilter{ProjectID: "p", State: store.IssueAll, Limit: 10})
	must(t, err)
	if len(rows) != 0 {
		t.Fatalf("fenced file operation created issues: %v", rows)
	}
}

func TestIssueFileArgumentsThroughWorkerLink(t *testing.T) {
	const fileBody = "**file body**\r\nsecond line\r\n"
	clk := clock.Real{}
	var stub rawFileStub
	var stubMu sync.Mutex
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		cfg.Issue = (webapi.IssueLink{Store: st, Clock: clk, Files: rawFileStub(func(ctx context.Context, user, device string,
			r *pb.RawFileRequest) (*pb.RawFileResult, error) {
			stubMu.Lock()
			call := stub
			stubMu.Unlock()
			return call(ctx, user, device, r)
		})}).LinkIssue
		issueTestProjectPath(t, st, clk.Now().UnixMilli(), "/work/project")
	})
	l.acquire(t)
	main := func(r *pb.IssueRequest) *pb.IssueReply { return issueCall(t, l.c, "s1", l.epoch, r) }
	mainSession, err := l.st.GetSession(t.Context(), "s1", clk.Now().UnixMilli())
	must(t, err)
	var mu sync.Mutex
	var writes []string
	var expectedErr error
	var expectedFail pb.RawFileResult_Failure_Code
	stubMu.Lock()
	stub = func(_ context.Context, user, device string, r *pb.RawFileRequest) (*pb.RawFileResult, error) {
		mu.Lock()
		defer mu.Unlock()
		if user != "owner" || device != mainSession.DeviceID || r.MaxBytes != store.MaxIssueBodyBytes ||
			r.AllowedRoot != "/work/project" && r.AllowedRoot != "/work/agent" || !strings.HasPrefix(r.Path, r.AllowedRoot+"/") {
			t.Errorf("unexpected raw file order for %s/%s: %v", user, device, r)
		}
		if r.Path == "/work/project/broken" {
			return &pb.RawFileResult{}, nil
		}
		if expectedErr != nil {
			return nil, expectedErr
		}
		if expectedFail != 0 {
			return &pb.RawFileResult{Outcome: &pb.RawFileResult_Failure_{Failure: &pb.RawFileResult_Failure{
				Code: expectedFail, Message: "device detail",
			}}}, nil
		}
		if w := r.GetWrite(); w != nil {
			writes = append(writes, string(w.Content))
			return &pb.RawFileResult{Outcome: &pb.RawFileResult_Written_{Written: &pb.RawFileResult_Written{
				ByteCount: uint32(len(w.Content)),
			}}}, nil
		}
		return &pb.RawFileResult{Outcome: &pb.RawFileResult_Content{Content: []byte(fileBody)}}, nil
	}
	stubMu.Unlock()
	create := issueCreate("From file", "", 0)
	create.GetCreate().Body, create.GetCreate().BodyPath = nil, new("/work/project/input.md")
	if n := main(create).GetCreated().GetNumber(); n != 1 {
		t.Fatalf("file create #%d", n)
	}
	update := issueUpdate(&pb.IssueRequest_Update{Number: 1, BodyPath: new("/work/project/input.md")})
	if r := main(update); r.GetOk() == nil {
		t.Fatalf("file update = %v", r)
	}
	agent, lease := issueAgent(t, l, clk.Now().UnixMilli(), "/work/agent")
	agentComment := issueComment(1, "")
	agentComment.GetComment().Body, agentComment.GetComment().BodyPath = nil, new("/work/agent/input.md")
	firstID := issueCall(t, l.c, agent.ID, uint64(lease.Epoch), agentComment).GetCommented().GetCommentId()
	secondID := main(issueComment(1, "Main comment")).GetCommented().GetCommentId()
	if !store.ValidIssueCommentID(firstID) || !store.ValidIssueCommentID(secondID) {
		t.Fatalf("file comment = %q, second comment = %q", firstID, secondID)
	}
	output := "/work/project/.circus/tmp/issue.md"
	read := issueRead(1)
	read.GetRead().ToPath = &output
	full := issueComments(1, secondID, firstID)
	full.GetComments().ToPath = &output
	parent := main(issueCreate("Parent", "", 0)).GetCreated().GetNumber()
	child := main(issueCreate("Child", "", 1)).GetCreated().GetNumber()
	if parent == 0 || child == 0 {
		t.Fatalf("relation issue numbers = %d and %d", parent, child)
	}
	if r := main(issueUpdate(&pb.IssueRequest_Update{Number: 1, ParentNumber: &parent, AddDependsOn: []uint64{parent}})); r.GetOk() == nil {
		t.Fatalf("add parent and dependency = %v", r)
	}
	writtenContent := func(i int) string {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if len(writes) <= i {
			t.Fatalf("expected write %d, got %d writes", i+1, len(writes))
		}
		return writes[i]
	}
	assertReadWrite := func(i int, body string) {
		t.Helper()
		inline := main(issueRead(1)).GetRead()
		if inline.GetIssue().GetBody() != body || inline.GetWritten() != nil || inline.GetParent().GetNumber() != parent ||
			len(inline.GetChildren()) != 1 || inline.GetChildren()[0].GetNumber() != child ||
			len(inline.GetDependencies()) != 1 || inline.GetDependencies()[0].GetNumber() != parent ||
			len(inline.GetParticipants()) != 1 || len(inline.GetComments()) != 2 {
			t.Fatal("inline Read has unexpected body, relations, participants, comments or write confirmation")
		}
		inline.Issue.Body = ""
		inline.Written = &pb.IssueReply_Written{Path: output, ByteCount: uint32(len(body))}
		r := main(read)
		if !proto.Equal(r.GetRead(), inline) {
			t.Fatalf("Read with to_path = %v, want %v", r, inline)
		}
		if content := writtenContent(i); content != body {
			t.Fatalf("file differs from issue body: wrote %d bytes, want %d", len(content), len(body))
		}
	}
	assertReadWrite(0, fileBody)
	commentReply := main(full)
	commentFile := writtenContent(1)
	if w := commentReply.GetWritten(); w.GetPath() != output || w.GetByteCount() != uint32(len(commentFile)) || !utf8.ValidString(commentFile) {
		t.Fatalf("Comments Written = %v", commentReply)
	}
	if want := fmt.Sprintf("## Comments\n\n### Comment %s by %s\n\nMain comment\n\n### Comment %s by %s\n\n%s\n",
		secondID, mainSession.Name, firstID, agent.Name, fileBody); commentFile != want {
		t.Fatalf("rendered Comments = %q, want %q", commentFile, want)
	}

	broken := issueRead(1)
	broken.GetRead().ToPath = new("/work/project/broken")
	issueCode(t, main(broken), pb.IssueReply_Rejected_CODE_INVALID, "The device returned an invalid file write byte count.")
	issueCode(t, main(issueUpdate(&pb.IssueRequest_Update{Number: 1, BodyPath: broken.GetRead().ToPath})), pb.IssueReply_Rejected_CODE_INVALID, "The device did not return file content.")
	reserved := issueRead(1)
	reserved.GetRead().ToPath = new("/work/project/.circus/.gitignore")
	issueCode(t, main(reserved), pb.IssueReply_Rejected_CODE_INVALID, "The file .circus/.gitignore is reserved and cannot be written.")
	for _, tc := range []struct {
		code pb.RawFileResult_Failure_Code
		rule string
	}{
		{pb.RawFileResult_Failure_CODE_INVALID, "The request for \"/work/project/input.md\" is invalid or the path is not an allowed destination."},
		{pb.RawFileResult_Failure_CODE_NOT_FOUND, "The device could not find \"/work/project/input.md\", its parent, the session root or a symlink target."},
		{pb.RawFileResult_Failure_CODE_NOT_REGULAR, "The path \"/work/project/input.md\" does not resolve to the required regular file or directory."},
		{pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT, "The path \"/work/project/input.md\" resolves outside the session root."},
		{pb.RawFileResult_Failure_CODE_TOO_LARGE, "The file \"/work/project/input.md\" exceeds the 256 KiB size limit."},
		{pb.RawFileResult_Failure_CODE_NOT_UTF8, "The file \"/work/project/input.md\" contains invalid UTF-8."},
		{pb.RawFileResult_Failure_CODE_PERMISSION_DENIED, "The device denied permission to access \"/work/project/input.md\"."},
		{pb.RawFileResult_Failure_CODE_IO, "The device encountered an I/O error while accessing \"/work/project/input.md\"."},
	} {
		mu.Lock()
		expectedFail = tc.code
		mu.Unlock()
		issueCode(t, main(update), pb.IssueReply_Rejected_CODE_INVALID, tc.rule)
	}
	for _, offline := range []error{gateway.ErrDeviceOffline, gateway.ErrQueryLinkClosed, context.DeadlineExceeded} {
		mu.Lock()
		expectedErr = offline
		mu.Unlock()
		issueCode(t, main(update), pb.IssueReply_Rejected_CODE_DEVICE_UNAVAILABLE, "The session's device is offline, disconnected or did not answer.")
	}
	for _, tc := range []struct {
		err  error
		code pb.IssueReply_Rejected_Code
		hint string
	}{
		{wire.ErrBusy, pb.IssueReply_Rejected_CODE_UNAVAILABLE, "The device is busy."},
		{wire.ErrTooLarge, pb.IssueReply_Rejected_CODE_LIMIT, "The file content is too large for the link."},
		{store.ErrBusy, pb.IssueReply_Rejected_CODE_UNAVAILABLE, "The device file request is temporarily unavailable."},
	} {
		mu.Lock()
		expectedErr = tc.err
		mu.Unlock()
		issueCode(t, main(update), tc.code, tc.hint)
		issueCode(t, main(read), tc.code, tc.hint)
	}
	for _, bad := range []string{"", "relative", "/work/project/../project/unclean", "/work/project-namesake/file", "/work/project"} {
		want := "The file path must be a clean absolute UTF-8 device path of at most 4096 bytes without NUL."
		if bad == "/work/project-namesake/file" || bad == "/work/project" {
			want = "The file path must be strictly inside the session's start directory or worktree."
		}
		issueCode(t, main(issueUpdate(&pb.IssueRequest_Update{Number: 1, BodyPath: &bad})), pb.IssueReply_Rejected_CODE_INVALID, want)
	}
	issueCode(t, main(issueUpdate(&pb.IssueRequest_Update{Number: 1, BodyPath: new("/work/project/body"), Body: new("")})),
		pb.IssueReply_Rejected_CODE_INVALID, "The request requires exactly one of body or body_path.")
	mu.Lock()
	expectedErr, expectedFail = nil, 0
	mu.Unlock()
	big := strings.Repeat("b", store.MaxIssueBodyBytes)
	for i, body := range []string{big, ""} {
		if r := main(issueUpdate(&pb.IssueRequest_Update{Number: 1, Body: &body})); r.GetOk() == nil {
			t.Fatalf("inline update of %d bytes = %v", len(body), r)
		}
		assertReadWrite(i+2, body)
	}
	bigComment := main(issueComment(1, big)).GetCommented().GetCommentId()
	if !store.ValidIssueCommentID(bigComment) {
		t.Fatalf("comment id = %q", bigComment)
	}
	oversize := issueComments(1, bigComment)
	oversize.GetComments().ToPath = &output
	issueCode(t, main(oversize), pb.IssueReply_Rejected_CODE_INVALID, "The rendered Markdown exceeds the 256 KiB output limit.")
	mu.Lock()
	defer mu.Unlock()
	if len(writes) != 4 {
		t.Fatalf("unexpected file writes: %d", len(writes))
	}
}

func TestIssueOrderingAndUnwatchKeepAdmissionSlot(t *testing.T) {
	clk := clock.Real{}
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		link := webapi.IssueLink{Store: st, Clock: clk}
		cfg.Issue = func(ctx context.Context, user string, f store.Fence, r *pb.IssueRequest, id uint64, limit int) *pb.IssueReply {
			if r.GetCreate() != nil {
				started <- struct{}{}
				select {
				case <-release:
				case <-ctx.Done():
				}
			}
			return link.LinkIssue(ctx, user, f, r, id, limit)
		}
	})
	l.acquire(t)
	ctx := wait.Ctx(t)
	open := func(r *pb.IssueRequest) *wc.Stream {
		r.SessionId, r.Epoch = "s1", l.epoch
		s, err := l.c.OpenIssue(ctx, r)
		must(t, err)
		return s
	}
	first := open(issueCreate("first", "", 0))
	wait.Recv(t, started)
	must(t, first.Unwatch(ctx))
	second := open(issueComment(1, "after unwatched create"))
	third := open(issueUpdate(&pb.IssueRequest_Update{Number: 1, Title: new("updated")}))
	fourth := open(issueRead(1))
	excess := open(issueRead(1))
	r, err := excess.IssueReply(ctx)
	must(t, err)
	issueCode(t, r, pb.IssueReply_Rejected_CODE_LIMIT, "The limit of four issue operations in progress has been reached.")
	close(release)
	r, err = second.IssueReply(ctx)
	must(t, err)
	if r.GetCommented() == nil {
		t.Fatalf("Comment ran before the unwatched Create: %v", r)
	}
	r, err = third.IssueReply(ctx)
	must(t, err)
	if r.GetOk() == nil {
		t.Fatalf("Update = %v", r)
	}
	r, err = fourth.IssueReply(ctx)
	must(t, err)
	read := r.GetRead()
	if read.GetIssue().GetTitle() != "updated" || len(read.GetComments()) != 1 {
		t.Fatalf("Read ran before a predecessor: %v", read)
	}
}

func TestIssueFeedEnvelopeBounds(t *testing.T) {
	const limit = 32 << 10
	clk := clock.Real{}
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		cfg.Wire.MaxMessageBytes, cfg.Wire.MaxFragmentBytes = limit, 16<<10
		cfg.Issue = (webapi.IssueLink{Store: st, Clock: clk}).LinkIssue
	})
	l.acquire(t)
	agent, lease := issueAgent(t, l, clk.Now().UnixMilli(), "/work/agent")
	ctx := t.Context()
	main, err := l.st.GetSession(ctx, "s1", clk.Now().UnixMilli())
	must(t, err)
	title := strings.Repeat("t", 512)
	body := strings.Repeat("b", limit/2)
	var last uint64
	for range 80 {
		now := clk.Now().UnixMilli()
		n, err := l.st.CreateIssue(ctx, store.Issue{Title: title, Body: "", Type: 1, Priority: 1, ProjectID: main.ProjectID,
			AuthorID: main.ID, AuthorName: main.Name, CreatedAt: now})
		must(t, err)
		must(t, l.st.RegisterIssueParticipant(ctx, main.ProjectID, n, agent.ID, now))
		must(t, l.st.UpdateIssue(ctx, main.ProjectID, n, store.IssuePatch{Body: &body}, now))
		_, err = l.st.AddIssueComment(ctx, main.ProjectID, n, main, "unread", now)
		must(t, err)
		last = n
	}
	first := issueCall(t, l.c, "s1", l.epoch, issueBrief()).GetBrief()
	if len(first.GetIssues()) == 0 || first.GetOmittedIssues() == 0 ||
		len(first.GetIssues())+int(first.GetOmittedIssues()) != int(last) || first.Issues[0].GetNewCommentCount() != 1 {
		t.Fatalf("invalid Brief counts: returned %d, omitted %d", len(first.GetIssues()), first.GetOmittedIssues())
	}
	second := issueCall(t, l.c, "s1", l.epoch, issueBrief()).GetBrief()
	if second.GetIssues()[0].GetNewCommentCount() != 0 {
		t.Fatal("Brief did not advance past comments")
	}
	readUpdates := func(token string) *pb.IssueReply {
		r := issueUpdates(nil)
		r.GetUpdates().PageToken = token
		return issueCall(t, l.c, agent.ID, uint64(lease.Epoch), r)
	}
	var numbers []uint64
	var token string
	for range 3 {
		page := readUpdates(token).GetUpdates()
		if len(page.GetIssues()) != 1 || page.GetNextPageToken() == "" {
			t.Fatalf("Updates page = %d entries, token = %q", len(page.GetIssues()), page.GetNextPageToken())
		}
		numbers = append(numbers, page.Issues[0].Number)
		token = page.NextPageToken
	}
	if !slices.Equal(numbers, []uint64{1, 2, 3}) {
		t.Fatalf("Updates order = %v", numbers)
	}
	issueCode(t, readUpdates("corrupt"), pb.IssueReply_Rejected_CODE_INVALID, "The page token does not match an earlier issue_updates page for this session.")
	must(t, l.st.UpdateIssue(ctx, main.ProjectID, 1, store.IssuePatch{Body: new(strings.Repeat("x", limit))}, clk.Now().UnixMilli()))
	issueCode(t, readUpdates(""), pb.IssueReply_Rejected_CODE_LIMIT, "The issue reply exceeds the link limit of 32768 bytes.")
}

type pauseFirstIssueWrite struct {
	wire.Conn
	once sync.Once
}

func (c *pauseFirstIssueWrite) WriteMessage(ctx context.Context, data []byte) error {
	if err := c.Conn.WriteMessage(ctx, data); err != nil {
		return err
	}
	m, err := wire.Decode(wire.WorkerDownlink, data, wire.DefaultMaxMessageBytes)
	if err == nil && m.(*pb.WorkerDownlink).GetIssueReply() != nil {
		// Let the worker see the reply while the server is still in its
		// socket write, before the writer could signal a write receipt.
		c.once.Do(func() {
			select {
			case <-ctx.Done():
			case <-time.After(25 * time.Millisecond):
			}
		})
	}
	return nil
}

func TestIssueSlotsReleasedBeforeReply(t *testing.T) {
	var handler *workerlink.Handler
	l := newSessionLink(t, clock.Real{}, nil, func(h *workerlink.Handler) { handler = h }, func(cfg *workerlink.Config, _ *sqlite.DB) {
		cfg.Issue = func(context.Context, string, store.Fence, *pb.IssueRequest, uint64, int) *pb.IssueReply {
			return &pb.IssueReply{Result: &pb.IssueReply_Ok_{Ok: &pb.IssueReply_Ok{}}}
		}
	})
	must(t, l.c.Close())
	peer, server := wiretest.Pipe(wiretest.Options{})
	ctx := wait.Ctx(t)
	ready, done := make(chan error, 1), make(chan struct{})
	go func() {
		defer close(done)
		handler.ServeConn(ctx, auth.Principal{ID: l.worker.Identity.ID, UserID: l.worker.Identity.UserID,
			CredentialID: l.worker.CredentialID, Kind: store.KindWorker}, &pauseFirstIssueWrite{Conn: server},
			func(err error) { ready <- err })
	}()
	defer func() {
		_ = peer.Close()
		wait.Recv(t, done)
	}()
	client, err := wc.Accept(ctx, peer, wc.Options{PrincipalID: l.worker.Identity.ID, BootID: uuid.Must(uuid.NewV7()).String()})
	must(t, err)
	defer client.Close()
	must(t, wait.Recv(t, ready))
	events, err := client.Attach(ctx, &pb.Attach{MaxSessions: 1, Agents: wc.ClaudeInstalled()})
	must(t, err)
	offer, err := events.Next(ctx)
	must(t, err)
	if offer.GetOffer().GetSessionId() != "s1" {
		t.Fatalf("offer = %v", offer)
	}
	l.c = client
	l.acquire(t)

	request := func() *pb.IssueRequest {
		req := issueRead(1)
		req.SessionId, req.Epoch = "s1", l.epoch
		return req
	}
	initial := make([]*wc.Stream, 4)
	for i := range initial {
		initial[i], err = client.OpenIssue(ctx, request())
		must(t, err)
	}
	var wg sync.WaitGroup
	for caller, stream := range initial {
		wg.Go(func() {
			r, err := stream.IssueReply(ctx)
			for i := range 300 {
				if err != nil || r.GetOk() == nil {
					t.Errorf("caller %d, iteration %d: reply %v, error %v", caller, i, r, err)
					return
				}
				r, err = client.Issue(ctx, request())
			}
			if err != nil || r.GetOk() == nil {
				t.Errorf("caller %d: last reply %v, error %v", caller, r, err)
			}
		})
	}
	wg.Wait()
}

func TestIssueFilesRefuseUncleanSessionRoots(t *testing.T) {
	clk := clock.Real{}
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		issueTestProjectPath(t, st, clk.Now().UnixMilli(), "/work/elsewhere/../project")
		files := rawFileStub(func(context.Context, string, string, *pb.RawFileRequest) (*pb.RawFileResult, error) {
			t.Error("RawFile sent for a session whose root is not lexically clean")
			return nil, errors.New("unexpected RawFile")
		})
		cfg.Issue = (webapi.IssueLink{Store: st, Clock: clk, Files: files}).LinkIssue
	})
	l.acquire(t)
	const number = 1
	if r := issueCall(t, l.c, "s1", l.epoch, issueCreate("file issue", "body", 0)); r.GetCreated().GetNumber() != number {
		t.Fatalf("Create = %v", r)
	}
	comment := issueComment(number, "")
	comment.GetComment().Body, comment.GetComment().BodyPath = nil, new("/work/project/input.md")
	r := issueCall(t, l.c, "s1", l.epoch, comment)
	if r.GetRejected().GetCode() != pb.IssueReply_Rejected_CODE_INVALID || r.GetRejected().GetMessage() != `Issue file arguments are unavailable because the start directory "/work/elsewhere/../project" is not a clean absolute path.` {
		t.Fatalf("Comment with body_path under an unclean root = %v", r)
	}
	if r := issueCall(t, l.c, "s1", l.epoch, issueComment(number, "inline")); r.GetCommented() == nil {
		t.Fatalf("inline Comment under an unclean root = %v", r)
	}
}

type afterIssueSnapshotStore struct {
	store.Store
	after func(context.Context) error
}

func (s *afterIssueSnapshotStore) ReadTx(ctx context.Context, fn func(context.Context, store.Ops) error) error {
	if err := s.Store.ReadTx(ctx, fn); err != nil {
		return err
	}
	if after := s.after; after != nil {
		s.after = nil
		return after(ctx)
	}
	return nil
}

func TestIssueFileOutputChecksFenceAfterSnapshot(t *testing.T) {
	for _, op := range []string{"Read", "Comments"} {
		t.Run(op, func(t *testing.T) {
			clk := clock.Real{}
			var writes atomic.Int32
			l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
				issueTestProjectPath(t, st, clk.Now().UnixMilli(), "/work/project")
				files := rawFileStub(func(context.Context, string, string, *pb.RawFileRequest) (*pb.RawFileResult, error) {
					writes.Add(1)
					return nil, gateway.ErrDeviceOffline
				})
				cfg.Issue = func(ctx context.Context, user string, f store.Fence, req *pb.IssueRequest, id uint64, limit int) *pb.IssueReply {
					wrapped := &afterIssueSnapshotStore{Store: st, after: func(ctx context.Context) error {
						f.Now = clk.Now().UnixMilli()
						_, err := st.ReleaseLease(ctx, f)
						return err
					}}
					return (webapi.IssueLink{Store: wrapped, Clock: clk, Files: files}).LinkIssue(ctx, user, f, req, id, limit)
				}
			})
			l.acquire(t)
			ctx, now := t.Context(), clk.Now().UnixMilli()
			sess, err := l.st.GetSession(ctx, "s1", now)
			must(t, err)
			number, err := l.st.CreateIssue(ctx, store.Issue{ProjectID: sess.ProjectID, Title: "Snapshot", Body: "body",
				AuthorID: sess.ID, AuthorName: sess.Name, Type: 1, Priority: 1, CreatedAt: now})
			must(t, err)
			commentID, err := l.st.AddIssueComment(ctx, sess.ProjectID, number, sess, "comment", now)
			must(t, err)
			req := issueRead(number)
			out := "/work/project/output.md"
			req.GetRead().ToPath = &out
			if op == "Comments" {
				req = issueComments(number, commentID)
				req.GetComments().ToPath = &out
			}
			r := issueCall(t, l.c, sess.ID, l.epoch, req)
			if r.GetFenced() == nil || writes.Load() != 0 {
				t.Fatalf("reply = %v, raw file requests = %d, want Fenced and no file requests", r, writes.Load())
			}
		})
	}
}

func TestIssueSwitchThroughWorkerLink(t *testing.T) {
	clk := clock.Real{}
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		cfg.Issue = (webapi.IssueLink{Store: st, Clock: clk}).LinkIssue
	})
	lease, err := l.c.Session(wait.Ctx(t), wc.Acquire("s1", true))
	must(t, err)
	if !lease.GetLease().GetIssues() {
		t.Fatalf("lease did not capture the issue switch: %v", lease)
	}
	call := func(req *pb.IssueRequest) *pb.IssueReply {
		return issueCall(t, l.c, "s1", lease.GetLease().GetEpoch(), req)
	}
	if r := call(issueCreate("Existing issue", "Body", 0)); r.GetCreated().GetNumber() != 1 {
		t.Fatalf("create = %v", r)
	}
	for _, enabled := range []bool{false, true} {
		_, err := l.st.UpdateProject(t.Context(), "owner", "p", store.ProjectPatch{
			LedgerAndIssues: &enabled, UpdatedAt: clk.Now().UnixMilli(),
		})
		must(t, err)
		if !enabled {
			for _, req := range []*pb.IssueRequest{issueRead(1), issueCreate("Rejected issue", "Body", 0)} {
				r := call(req).GetRejected()
				if r.GetCode() != pb.IssueReply_Rejected_CODE_NOT_ALLOWED || r.GetMessage() != "Issues are off for this project." {
					t.Fatalf("rejection = %v", r)
				}
			}
		} else if r := call(issueRead(1)); r.GetRead().GetIssue().GetTitle() != "Existing issue" {
			t.Fatalf("read after re-enabling = %v", r)
		}
	}
}
