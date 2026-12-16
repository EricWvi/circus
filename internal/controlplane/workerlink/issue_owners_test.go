package workerlink_test

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func checkOwnerCount(t *testing.T, r *pb.IssueReply, want uint32) {
	t.Helper()
	if r.GetOk() == nil || r.GetOk().GetOwnerChangedCount() != want {
		t.Fatalf("Update = %v, want owner_changed_count=%d", r, want)
	}
}

func TestIssueOwnershipThroughWorkerLink(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	main, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	other := peerMain(t, l, "other", "", now, false)
	deleting := peerMain(t, l, "deleting", "", now, false)
	must(t, l.st.MarkSessionDeleting(ctx, deleting.ID, now))
	otherLease := peerLease(t, l, other.ID, now)
	agent, agentLease := issueAgent(t, l, now, "/work/agent")
	a := func(req *pb.IssueRequest) *pb.IssueReply { return issueCall(t, l.c, main.ID, l.epoch, req) }
	b := func(req *pb.IssueRequest) *pb.IssueReply {
		return issueCall(t, l.c, other.ID, uint64(otherLease.Epoch), req)
	}
	create := func(call func(*pb.IssueRequest) *pb.IssueReply, title string, parent uint64, deps ...uint64) uint64 {
		t.Helper()
		r := call(issueCreate(title, "## Summary", parent, deps...))
		if r.GetCreated() == nil {
			t.Fatalf("Create %q = %v", title, r)
		}
		return r.GetCreated().Number
	}
	root := create(a, "Root", 0)
	closed := create(a, "Closed intermediary", root)
	checkOwnerCount(t, a(issueClose(closed)), 0)
	throughClosed := create(a, "Open through closed", closed)
	mixed := create(b, "Different owner", root, root)
	throughMixed := create(a, "Open through different owner", mixed)
	closedLeaf := create(a, "Closed leaf", root)
	checkOwnerCount(t, a(issueClose(closedLeaf)), 0)
	if got := a(issueRead(root)).GetRead().GetIssue(); got.GetOwnerSessionId() != main.ID || got.GetOwnerSessionName() != main.Name {
		t.Fatalf("initial owner = %v", got)
	}

	for _, req := range []*pb.IssueRequest{issueUpdate(&pb.IssueRequest_Update{Number: root}), issueClose(root), issueReopen(closed),
		issueUpdate(&pb.IssueRequest_Update{Number: root, Owner: &other.Name}), issueUpdate(&pb.IssueRequest_Update{Number: root, Release: true})} {
		issueCode(t, b(req), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, fmt.Sprintf("Session %s owns issue #%d.", main.Name, max(req.GetClose().GetNumber(), req.GetReopen().GetNumber(), req.GetUpdate().GetNumber())))
	}
	take := func(n uint64) *pb.IssueRequest {
		return issueUpdate(&pb.IssueRequest_Update{Number: n, TakeOver: true})
	}
	give := func(name string) *pb.IssueRequest {
		return issueUpdate(&pb.IssueRequest_Update{Number: root, Owner: &name})
	}
	release := func(n uint64) *pb.IssueRequest { return issueUpdate(&pb.IssueRequest_Update{Number: n, Release: true}) }
	issueCode(t, b(take(root)), pb.IssueReply_Rejected_CODE_OWNER_ALIVE, fmt.Sprintf("Session %s owns issue #%d and its CLI is alive.", main.Name, root))
	checkOwnerCount(t, a(take(root)), 0)
	checkOwnerCount(t, a(give(main.Name)), 0)
	for _, patch := range []*pb.IssueRequest_Update{
		{Number: root, Owner: &other.Name, Release: true}, {Number: root, Owner: &other.Name, TakeOver: true}, {Number: root, TakeOver: true, Release: true},
	} {
		issueCode(t, a(issueUpdate(patch)), pb.IssueReply_Rejected_CODE_INVALID, "The request can specify only one of owner, take_over=true or release=true.")
	}
	for _, name := range []string{"", "Bad name"} {
		issueCode(t, a(give(name)), pb.IssueReply_Rejected_CODE_INVALID, fmt.Sprintf("The session name %q is reserved or invalid. Names must be 1 to 48 bytes of lowercase letters and digits separated by single hyphens.", name))
	}
	for _, name := range []string{"does-not-exist", agent.Name} {
		issueCode(t, a(give(name)), pb.IssueReply_Rejected_CODE_NOT_FOUND, "Main session "+name+" was not found.")
	}
	issueCode(t, a(give(deleting.Name)), pb.IssueReply_Rejected_CODE_DELETING, "Session "+deleting.Name+" is being deleted.")
	must(t, l.st.SetSessionsArchived(ctx, other.UserID, []string{other.ID}, true, now))
	issueCode(t, a(give(other.Name)), pb.IssueReply_Rejected_CODE_TARGET_ARCHIVED, "Session "+other.Name+" is archived.")
	must(t, l.st.SetSessionsArchived(ctx, other.UserID, []string{other.ID}, false, now+1))

	childCall := func(req *pb.IssueRequest) *pb.IssueReply {
		return issueCall(t, l.c, agent.ID, uint64(agentLease.Epoch), req)
	}
	comment := childCall(issueComment(root, "user-authored comment")).GetCommented().GetCommentId()
	if !store.ValidIssueCommentID(comment) {
		t.Fatalf("comment id = %q", comment)
	}
	issueCode(t, a(issueUpdate(&pb.IssueRequest_Update{Number: root, Owner: &other.Name, ParentNumber: &throughMixed})),
		pb.IssueReply_Rejected_CODE_CYCLE, fmt.Sprintf("The change would create a cycle in the parent graph: #%d -> #%d -> #%d -> #%d.", root, throughMixed, mixed, root))
	if read := a(issueRead(root)).GetRead(); read.Issue.OwnerSessionId != main.ID || len(read.Comments) != 1 {
		t.Fatalf("failed handover left changes: %v", read)
	}
	checkOwnerCount(t, a(issueUpdate(&pb.IssueRequest_Update{Number: root, Owner: &other.Name, Title: new("Handed over")})), 3)
	for _, n := range []uint64{root, throughClosed, throughMixed} {
		reply := a(issueRead(n))
		read := reply.GetRead()
		if len(read.GetComments()) == 0 {
			t.Fatalf("Read #%d after handover = %v", n, reply)
		}
		c := read.Comments[len(read.Comments)-1]
		if read.Issue.OwnerSessionId != other.ID || read.Issue.AuthorSessionId != main.ID ||
			c.Kind != pb.IssueComment_KIND_OWNER_CHANGE || c.AuthorSessionId != main.ID || c.Text != "" ||
			c.OwnerChange.GetPreviousOwnerSessionId() != main.ID || c.OwnerChange.GetNewOwnerSessionId() != other.ID {
			t.Fatalf("handover #%d = %v", n, read)
		}
		issueCode(t, a(issueComments(n, c.CommentId)), pb.IssueReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf("The requested comment %s on issue #%d was not found in this project.", c.CommentId, n))
	}
	for _, n := range []uint64{closed, mixed, closedLeaf} {
		if read := a(issueRead(n)).GetRead(); len(read.Comments) != 0 {
			t.Fatalf("unmoved issue #%d got timeline changes: %v", n, read)
		}
	}
	if u := childCall(issueUpdates(&root)).GetUpdates(); len(u.GetIssues()) != 1 || u.Issues[0].GetTitle() != "Handed over" ||
		len(u.Issues[0].Comments) != 1 || u.Issues[0].Comments[0].Kind != pb.IssueComment_KIND_OWNER_CHANGE {
		t.Fatalf("agent Updates = %v", u)
	}
	brief := b(issueBrief()).GetBrief()
	var forest []uint64
	for _, e := range brief.GetIssues() {
		forest = append(forest, e.Number)
	}
	if !slices.Equal(forest, []uint64{root, mixed, throughMixed, throughClosed}) ||
		brief.Issues[3].ParentNumber != 0 || brief.Issues[0].NewCommentCount != 1 ||
		brief.Issues[0].NewestComment.GetCommentId() != comment {
		t.Fatalf("owned forest = %v", brief)
	}
	checkOwnerCount(t, b(take(root)), 0)
	issueCode(t, a(take(root)), pb.IssueReply_Rejected_CODE_OWNER_ALIVE, fmt.Sprintf("Session %s owns issue #%d and its CLI is alive.", other.Name, root))
	_, err = l.st.ReleaseLease(ctx, peerFence(otherLease, time.Now().UnixMilli()))
	must(t, err)
	if brief := a(issueBrief()).GetBrief(); len(brief.GetUnownedIssues()) != 0 {
		t.Fatalf("released owner listed as unowned: %v", brief)
	}
	checkOwnerCount(t, a(take(root)), 4)
	checkOwnerCount(t, a(issueUpdate(&pb.IssueRequest_Update{Number: root, Release: true, Title: new("Released with edit")})), 4)
	read := a(issueRead(root)).GetRead()
	last := read.Comments[len(read.Comments)-1]
	if read.Issue.OwnerSessionId != "" || read.Issue.OwnerSessionName != "" || read.Issue.Title != "Released with edit" ||
		last.OwnerChange.GetPreviousOwnerSessionId() != main.ID || last.OwnerChange.GetNewOwnerSessionId() != "" {
		t.Fatalf("Release = %v", read)
	}
	checkOwnerCount(t, a(release(root)), 0)
	for _, req := range []*pb.IssueRequest{issueUpdate(&pb.IssueRequest_Update{Number: root}), issueClose(root), issueReopen(root), give(main.Name),
		issueUpdate(&pb.IssueRequest_Update{Number: root, Release: true, Title: new("forbidden")})} {
		issueCode(t, a(req), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, fmt.Sprintf("Issue #%d has no owner.", root))
	}
	brief = a(issueBrief()).GetBrief()
	forest = nil
	for _, e := range brief.GetUnownedIssues() {
		forest = append(forest, e.Number)
	}
	if !slices.Equal(forest, []uint64{root, throughClosed, mixed, throughMixed}) || len(brief.GetIssues()) != 0 {
		t.Fatalf("unowned section = %v", brief)
	}
	otherLease = peerLease(t, l, other.ID, time.Now().UnixMilli())
	checkOwnerCount(t, b(take(root)), 4)
	taken := b(issueRead(root)).GetRead()
	last = taken.Comments[len(taken.Comments)-1]
	if last.OwnerChange.GetPreviousOwnerSessionId() != "" || last.OwnerChange.GetNewOwnerSessionId() != other.ID ||
		last.AuthorSessionId != other.ID {
		t.Fatalf("takeover of unowned issue = %v", last)
	}
	brief = b(issueBrief()).GetBrief()
	if brief.Issues[0].NewCommentCount != 0 || brief.Issues[0].NewestComment.GetCommentId() != comment {
		t.Fatalf("owner changes counted as comments: %v", brief)
	}
	must(t, l.st.SetSessionsArchived(ctx, other.UserID, []string{other.ID}, true, time.Now().UnixMilli()))
	if brief := a(issueBrief()).GetBrief(); len(brief.GetUnownedIssues()) != 4 {
		t.Fatalf("archived owner unowned section = %v", brief)
	}
	checkOwnerCount(t, a(take(root)), 4)
	must(t, l.st.SetSessionsArchived(ctx, main.UserID, []string{main.ID}, true, time.Now().UnixMilli()))
	checkOwnerCount(t, b(take(closedLeaf)), 1)
	if read := b(issueRead(closedLeaf)).GetRead(); read.GetIssue().GetClosedAtUnixMs() == 0 || read.GetIssue().GetOwnerSessionId() != other.ID {
		t.Fatalf("closed issue after takeover = %v", read)
	}
	checkOwnerCount(t, b(issueReopen(closedLeaf)), 0)
}

func TestIssueBriefBudgetsUnownedFirst(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 4<<10)
	now := time.Now().UnixMilli()
	ctx := t.Context()
	main, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	archived := peerMain(t, l, "archived", "", now, false)
	dropped := peerMain(t, l, "dropped", "", now, false)
	inactive := peerMain(t, l, "inactive", "", now, false)
	must(t, l.st.SetSessionsArchived(ctx, main.UserID, []string{archived.ID}, true, now))
	must(t, l.st.MarkSessionDeleting(ctx, dropped.ID, now))
	must(t, l.st.DeleteSession(ctx, dropped.ID, now))
	must(t, l.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		for i := 1; i <= 55; i++ {
			author := archived
			title := fmt.Sprintf("issue-%d", i)
			switch i {
			case 1:
				author = main
			case 2:
				author = inactive
			case 3:
				author = dropped
			case 11:
				title = strings.Repeat("x", 512)
			}
			_, err := tx.CreateIssue(ctx, store.Issue{ProjectID: main.ProjectID, AuthorID: author.ID, AuthorName: author.Name,
				Title: title, Type: 1, Priority: 1, CreatedAt: now})
			must(t, err)
		}
		return nil
	}))
	brief := issueCall(t, l.c, main.ID, l.epoch, issueBrief()).GetBrief()
	if len(brief.GetUnownedIssues()) != 50 || brief.OmittedUnownedIssues != 3 || brief.UnownedIssues[0].Number != 3 ||
		brief.UnownedIssues[49].Number != 52 || len(brief.GetIssues()) != 1 || brief.Issues[0].Number != 1 {
		t.Fatalf("Brief sections = %d owned, %d unowned, %d omitted", len(brief.GetIssues()), len(brief.GetUnownedIssues()), brief.GetOmittedUnownedIssues())
	}
	checkOwnerCount(t, issueCall(t, l.c, main.ID, l.epoch, issueUpdate(&pb.IssueRequest_Update{Number: 3, TakeOver: true})), 1)
	must(t, l.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		long := strings.Repeat("y", 512)
		for n := uint64(4); n <= 55; n++ {
			must(t, tx.UpdateIssue(ctx, main.ProjectID, n, store.IssuePatch{Title: &long}, now))
		}
		return nil
	}))
	brief = issueCall(t, l.c, main.ID, l.epoch, issueBrief()).GetBrief()
	if len(brief.GetUnownedIssues()) != 7 || brief.OmittedUnownedIssues != 45 || brief.UnownedIssues[0].Number != 4 ||
		brief.UnownedIssues[6].Number != 10 || len(brief.GetIssues()) != 2 {
		t.Fatalf("byte-bounded Brief = %d owned, %d unowned, %d omitted", len(brief.GetIssues()), len(brief.GetUnownedIssues()), brief.GetOmittedUnownedIssues())
	}
}

func TestConcurrentIssueTakeoversRespectCurrentOwner(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	now := time.Now().UnixMilli()
	ctx := t.Context()
	first := peerMain(t, l, "first", "", now, false)
	second := peerMain(t, l, "second", "", now, false)
	absent := peerMain(t, l, "absent", "", now, false)
	n, err := l.st.CreateIssue(ctx, store.Issue{ProjectID: absent.ProjectID, AuthorID: absent.ID,
		AuthorName: absent.Name, Title: "Available issue", Type: 1, Priority: 1, CreatedAt: now})
	must(t, err)
	ctx = wait.Ctx(t)
	type result struct {
		reply *pb.IssueReply
		err   error
	}
	start, results := make(chan struct{}), make(chan result, 2)
	for _, contender := range []store.Session{first, second} {
		lease := peerLease(t, l, contender.ID, now)
		go func() {
			<-start
			req := issueUpdate(&pb.IssueRequest_Update{Number: n, TakeOver: true})
			req.SessionId, req.Epoch = contender.ID, uint64(lease.Epoch)
			reply, err := l.c.Issue(ctx, req)
			results <- result{reply, err}
		}()
	}
	close(start)
	var accepted int
	for range 2 {
		r := <-results
		must(t, r.err)
		if r.reply.GetOk() != nil {
			checkOwnerCount(t, r.reply, 1)
			accepted++
		} else {
			details, err := l.st.GetIssue(ctx, absent.ProjectID, n, false)
			must(t, err)
			issueCode(t, r.reply, pb.IssueReply_Rejected_CODE_OWNER_ALIVE, fmt.Sprintf("Session %s owns issue #%d and its CLI is alive.", details.Issue.OwnerName, n))
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted %d concurrent takeovers, want 1", accepted)
	}
	read := issueCall(t, l.c, "s1", l.epoch, issueRead(n)).GetRead()
	if len(read.GetComments()) != 1 || read.GetIssue().GetOwnerSessionId() == absent.ID {
		t.Fatalf("takeover wrote incorrect history: %v", read)
	}
}

func TestIssueOwnershipRequiresIssueToolsThroughWorkerLink(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	b, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	setSwitch := func(enabled bool) {
		t.Helper()
		_, err := l.st.UpdateProject(ctx, b.UserID, b.ProjectID, store.ProjectPatch{
			LedgerAndIssues: &enabled, UpdatedAt: now,
		})
		must(t, err)
	}
	setSwitch(false)
	a := peerMain(t, l, "without-issue-tools", "", now, false)
	setSwitch(true)
	if a.Issues || !b.Issues {
		t.Fatalf("captured issue flags: A=%t B=%t, want false/true", a.Issues, b.Issues)
	}
	aLease := peerLease(t, l, a.ID, now)
	callA := func(req *pb.IssueRequest) *pb.IssueReply {
		return issueCall(t, l.c, a.ID, uint64(aLease.Epoch), req)
	}
	callB := func(req *pb.IssueRequest) *pb.IssueReply {
		return issueCall(t, l.c, b.ID, l.epoch, req)
	}
	create := func(title string, parent uint64) uint64 {
		t.Helper()
		r := callB(issueCreate(title, "Body", parent))
		if r.GetCreated() == nil {
			t.Fatalf("create %q = %v", title, r)
		}
		return r.GetCreated().GetNumber()
	}
	root := create("Root", 0)
	child := create("Child", root)
	details := func(n uint64) store.IssueDetails {
		t.Helper()
		d, err := l.st.GetIssue(ctx, b.ProjectID, n, true)
		must(t, err)
		return d
	}
	beforeRoot, beforeChild := details(root), details(child)
	choose := "Session " + a.Name + " does not have issue tools."
	issueCode(t, callB(issueUpdate(&pb.IssueRequest_Update{
		Number: root, Owner: &a.Name, Title: new("Rejected edit"),
	})), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, choose)
	if !reflect.DeepEqual(details(root), beforeRoot) || !reflect.DeepEqual(details(child), beforeChild) {
		t.Fatal("rejected handover changed the root or child issue")
	}

	issueCode(t, callA(issueCreate("Rejected create", "Body", 0)), pb.IssueReply_Rejected_CODE_NOT_ALLOWED, choose)
	checkOwnerCount(t, callB(issueUpdate(&pb.IssueRequest_Update{Number: root, Release: true})), 2)
	beforeRoot, beforeChild = details(root), details(child)
	issueCode(t, callA(issueUpdate(&pb.IssueRequest_Update{Number: root, TakeOver: true})),
		pb.IssueReply_Rejected_CODE_NOT_ALLOWED, choose)
	if !reflect.DeepEqual(details(root), beforeRoot) || !reflect.DeepEqual(details(child), beforeChild) {
		t.Fatal("rejected takeover changed the root or child issue")
	}
}
