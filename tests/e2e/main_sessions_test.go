//go:build e2e && linux

package e2e

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

type mainSessionPair struct {
	h       *harness
	project string
	a, b    *daemonAgentTest
	leases  sync.Map // Session ID to fakeMainLease.
}

type fakeMainLease struct {
	request fakeworker.AgentRequester
	release func(context.Context) error
}

func newMainSessionPair(t *testing.T) *mainSessionPair {
	t.Helper()
	h := newHarness(t)
	disconnectCatalog := h.attachInstalledWorker()
	defer disconnectCatalog()
	api, project := browserSessionAPI(t, h)
	projects := circusv1connect.NewProjectServiceClient(h.browser(), h.base)
	setLedgerAndIssues(t, testwait.Ctx(t), projects, project, true)
	open := func() *daemonAgentTest {
		s := openFakeSession(t, api, project)
		w := s.watch(0)
		logOnFailure(t, w)
		return &daemonAgentTest{t: t, h: h, main: s, watch: w}
	}
	return &mainSessionPair{h: h, project: project, a: open(), b: open()}
}

func (p *mainSessionPair) start(t *testing.T, opts fakeworker.Options) (aName, bName string) {
	t.Helper()
	opts.AgentOps = func(id string, _ *pb.SessionReply_Lease, request fakeworker.AgentRequester, release func(context.Context) error) {
		p.leases.Store(id, fakeMainLease{request, release})
	}
	startFakeWorker(t, p.h, opts)
	ready := func(a *daemonAgentTest, text string) string {
		a.main.send(text, pb.InputPriority_INPUT_PRIORITY_NORMAL)
		durableUntil(t, a.watch, turnResult)
		state := a.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		lease, ok := p.leases.Load(a.main.id)
		if !ok {
			t.Fatalf("no fake worker lease for %s", state.GetName())
		}
		a.request = lease.(fakeMainLease).request
		return state.GetName()
	}
	return ready(p.a, "Ready to coordinate"), ready(p.b, "Ready to receive messages")
}

func (p *mainSessionPair) release(t *testing.T, s *sessionBrowser) {
	t.Helper()
	lease, ok := p.leases.Load(s.id)
	if !ok {
		t.Fatalf("no lease to release for %s", s.id)
	}
	must(t, lease.(fakeMainLease).release(testwait.Ctx(t)))
	released, err := p.h.st.GetLease(s.ctx, s.id)
	must(t, err)
	if released.WorkerID != "" {
		t.Fatalf("worker still holds the lease: %+v", released)
	}
}

func setMainArchived(s *sessionBrowser, archived bool) {
	s.t.Helper()
	_, err := s.api.SetSessionsArchived(s.ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{
		SessionIds: []string{s.id}, Archived: archived,
	}))
	must(s.t, err)
}

func sendAgentScript(a *daemonAgentTest, req *pb.AgentRequest) {
	a.t.Helper()
	arg, err := protojson.Marshal(req)
	must(a.t, err)
	a.main.send("/fake agent "+string(arg), pb.InputPriority_INPUT_PRIORITY_NORMAL)
}

func agentScriptReply(a *daemonAgentTest) *pb.AgentReply {
	a.t.Helper()
	reply := &pb.AgentReply{}
	fakeWorkerReply(a.t, a.watch, reply)
	return reply
}

func mainAgent(a *daemonAgentTest, req *pb.AgentRequest) *pb.AgentReply {
	a.t.Helper()
	sendAgentScript(a, req)
	return agentScriptReply(a)
}

func turnResult(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_RESULT }

func peerNotification(name, user, message string) string {
	return fmt.Sprintf("<peer-notification>\n<name>%s</name>\n<user>%s</user>\n"+
		"This is from another main session talking with its own user, not yours.\n"+
		"<message>%s</message>\n</peer-notification>", name, user, message)
}

type turnInput struct {
	content, note string
	synthetic     bool
}

func peerTurnInput(name, message string) turnInput {
	return turnInput{content: peerNotification(name, "Admin", message), note: "peer_message", synthetic: true}
}

func checkTurnInputs(t *testing.T, events []*pb.SessionEvent, turn uint64, want ...turnInput) {
	t.Helper()
	var starts int
	var inputs []turnInput
	for _, e := range events {
		switch e.GetKind() {
		case pb.SessionEvent_KIND_TURN_STARTED:
			starts++
			if got := eventString(t, e, "turn_no"); got != fmt.Sprint(turn) || eventString(t, e, "origin") != "input" {
				t.Fatalf("turn %d did not start from input: %v", turn, e)
			}
		case pb.SessionEvent_KIND_USER:
			var payload struct {
				Note      string `json:"circus_note"`
				Synthetic bool   `json:"isSynthetic"`
				Message   struct{ Role, Content string }
			}
			must(t, json.Unmarshal([]byte(e.GetPayloadJson()), &payload))
			if payload.Message.Role != "user" || starts != 1 {
				t.Fatalf("input outside turn %d: %v", turn, e)
			}
			inputs = append(inputs, turnInput{payload.Message.Content, payload.Note, payload.Synthetic})
		}
	}
	if starts != 1 || !slices.Equal(inputs, want) {
		t.Fatalf("turn %d had %d starts and inputs %+v, want one start and %+v", turn, starts, inputs, want)
	}
	checkResult(t, events[len(events)-1], "success", "completed", false)
}

type peerStreamGate struct {
	clock.Real
	paused atomic.Bool
	resume chan time.Time
}

func (g *peerStreamGate) After(d time.Duration) <-chan time.Time {
	if d == fakeWorkerStreamDelay && g.paused.Load() {
		return g.resume
	}
	return g.Real.After(d)
}

func TestFakeWorkerMainSessionsWithDaemon(t *testing.T) {
	p := newMainSessionPair(t)
	a, b := p.a, p.b
	initAgentRepo(t, p.h.dir)
	finishAgent := agentSetupGate(t, p.h.dir)

	stream := &peerStreamGate{resume: make(chan time.Time)}
	resumeStream := sync.OnceFunc(func() {
		stream.paused.Store(false)
		close(stream.resume)
	})
	var pauseLaunch atomic.Bool
	launch, resumeLaunch, loaded := make(chan struct{}), make(chan struct{}), make(chan struct{})
	resumed := sync.OnceFunc(func() { close(loaded) })
	continueLaunch := sync.OnceFunc(func() { close(resumeLaunch) })
	aName, bName := p.start(t, fakeworker.Options{
		Clock: stream,
		LaunchEnv: func(id string, _ *pb.SessionReply) {
			if id == b.main.id && pauseLaunch.CompareAndSwap(true, false) {
				close(launch)
				select {
				case <-resumeLaunch:
				case <-t.Context().Done():
				}
			}
		},
		TranscriptLoaded: func(id string, _ *pb.TranscriptEntry) {
			if id == b.main.id {
				resumed()
			}
		},
	})
	defer resumeStream()
	defer continueLaunch()

	issue := createIssue(a, &pb.IssueRequest_Create{Title: "Coordinate the release", Body: proto.String("Review the release."),
		Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1})
	const agentName, agentResult = "release-agent", "Bash finished."
	req := a.createRequest(agentName, "/fake bash read -r _ <> ../../../setup-gate; printf 'Agent work complete'")
	req.GetCreate().IssueNumber = issue
	agent := a.create(req)
	agentWatch := a.session(agent.GetSessionId()).watch(0)
	logOnFailure(t, agentWatch)
	durableUntil(t, agentWatch, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_TURN_STARTED })

	team := func(archived bool) []*pb.AgentReply_Team_Entry {
		t.Helper()
		reply := mainAgent(a, &pb.AgentRequest{Op: &pb.AgentRequest_Team_{Team: &pb.AgentRequest_Team{IncludeArchived: archived}}})
		if reply.GetTeam() == nil || reply.GetTeam().GetOmittedSessions() != 0 {
			t.Fatalf("Team: %v", reply)
		}
		entries := reply.GetTeam().GetSessions()
		if len(entries) == 0 || entries[0].GetSessionId() != a.main.id || entries[0].GetName() != aName ||
			!entries[0].GetIsCaller() || !entries[0].GetCliAlive() || entries[0].GetState() != pb.Session_STATE_RUNNING ||
			entries[0].GetUserDisplayName() != "Admin" || entries[0].GetStartDirectory() != p.h.dir {
			t.Fatalf("Team caller: %v", entries)
		}
		return entries
	}
	entries := team(false)
	if len(entries) != 2 || entries[1].GetSessionId() != b.main.id || entries[1].GetName() != bName ||
		entries[1].GetIsCaller() || !entries[1].GetCliAlive() || entries[1].GetState() != pb.Session_STATE_IDLE {
		t.Fatalf("Team with two live sessions: %v", entries)
	}
	if busy := entries[0].GetBusyAgents(); len(busy) != 1 || busy[0].GetName() != agentName ||
		busy[0].GetState() != pb.Session_STATE_RUNNING || !slices.Equal(busy[0].GetIssueNumbers(), []uint64{issue}) {
		t.Fatalf("Team caller's busy agents: %v", busy)
	}
	finishAgent()
	a.note(agentName, "completed", "")

	read := func(caller *daemonAgentTest, name string) *pb.AgentReply {
		t.Helper()
		return mainAgent(caller, &pb.AgentRequest{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: name}}})
	}
	if transcript := read(b, agentName).GetTranscript(); transcript.GetTurn() != 1 ||
		transcript.GetTurns() != 1 || !strings.Contains(transcript.GetText(), agentResult) {
		t.Fatalf("session_read of another main session's agent: %v", transcript)
	}

	send := func(text string) *pb.AgentRequest {
		return &pb.AgentRequest{Op: &pb.AgentRequest_SendPeer_{SendPeer: &pb.AgentRequest_SendPeer{Name: bName, Text: text}}}
	}
	checkSent := func(reply *pb.AgentReply, disposition pb.AgentReply_PeerSent_Disposition, reason pb.AgentReply_PeerSent_HoldReason, state pb.Session_State) {
		t.Helper()
		sent := reply.GetPeerSent()
		if sent == nil || sent.GetDisposition() != disposition || sent.GetHoldReason() != reason || sent.GetState() != state {
			t.Fatalf("session_send = %v, want %s, %s, %s", reply, disposition, reason, state)
		}
	}
	sendIdle := func(text string) {
		t.Helper()
		checkSent(mainAgent(a, send(text)), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
	}
	turn := b.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED).GetTurnCount()
	db, err := sql.Open("sqlite", "file:"+p.h.db+"?mode=ro&_pragma=busy_timeout(5000)")
	must(t, err)
	t.Cleanup(func() { must(t, db.Close()) })
	complete := func(events []*pb.SessionEvent, inputs ...turnInput) {
		t.Helper()
		turn++
		events = append(events, durableUntil(t, b.watch, turnResult)...)
		checkTurnInputs(t, events, turn, inputs...)
		if state := b.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != turn {
			t.Fatalf("B after turn %d: %v", turn, state)
		}
	}

	const first, during = "Please review <build> & logs.\nThanks.", "Add the test output."
	stream.paused.Store(true)
	sendAgentScript(a, send(first))
	start := durableUntil(t, b.watch, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_TURN_STARTED })
	// The scripted reply and B's turn are both paused. Send over A's held
	// lease so B cannot finish before the second message is accepted.
	checkSent(a.call(send(during)), pb.AgentReply_PeerSent_DISPOSITION_RUNNING_TURN, 0, pb.Session_STATE_RUNNING)
	testwait.For(t, func() bool {
		var taken bool
		must(t, db.QueryRowContext(b.main.ctx, `SELECT EXISTS (
			SELECT 1 FROM session_inputs WHERE session_id = ? AND note = 'peer_message' AND text = ? AND state = 'taken'
		)`, b.main.id, peerNotification(aName, "Admin", during)).Scan(&taken))
		return taken
	})
	resumeStream()
	checkSent(agentScriptReply(a), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
	complete(start, peerTurnInput(aName, first), peerTurnInput(aName, during))
	for _, text := range []string{"Second peer-started turn", "Third peer-started turn"} {
		sendIdle(text)
		complete(nil, peerTurnInput(aName, text))
	}

	const held, later, userText = "Hold this for the user", "Hold this after the first note", "Continue with both notes"
	for _, text := range []string{held, later} {
		checkSent(mainAgent(a, send(text)), pb.AgentReply_PeerSent_DISPOSITION_HELD,
			pb.AgentReply_PeerSent_HOLD_REASON_PEER_TURN_LIMIT, pb.Session_STATE_IDLE)
	}
	checkHeld := func(archived bool, count int) {
		t.Helper()
		state := b.main.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		pending, err := p.h.st.PendingSessionInputs(b.main.ctx, b.main.id)
		must(t, err)
		var notes, pendingNotes int
		must(t, db.QueryRowContext(b.main.ctx, `SELECT COUNT(*), COUNT(CASE WHEN state = 'pending' THEN 1 END)
			FROM session_inputs WHERE session_id = ? AND note = 'peer_message' AND state <> 'persisted'`, b.main.id).
			Scan(&notes, &pendingNotes))
		if state.GetTurnCount() != turn || (state.GetArchivedAtUnixMs() != 0) != archived || pending ||
			notes != count || pendingNotes != count {
			t.Fatalf("B with held notes: %v, runnable=%t, unpersisted=%d, pending=%d, want turn %d, archived=%t, and %d held",
				state, pending, notes, pendingNotes, turn, archived, count)
		}
	}
	checkHeld(false, 2)
	setMainArchived(b.main, true)
	requireAgentRejection(t, mainAgent(a, send("Reject this while archived")), pb.AgentReply_Rejected_CODE_ARCHIVED)
	checkHeld(true, 2)
	if entries := team(false); len(entries) != 1 {
		t.Fatalf("Team included the archived peer by default: %v", entries)
	}
	if entries := team(true); len(entries) != 2 || entries[1].GetSessionId() != b.main.id ||
		!entries[1].GetArchived() || entries[1].GetCliAlive() || entries[1].GetState() != pb.Session_STATE_IDLE {
		t.Fatalf("Team with include_archived: %v", entries)
	}
	setMainArchived(b.main, false)
	checkHeld(false, 2)
	b.main.send(userText, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	complete(nil, peerTurnInput(aName, held), peerTurnInput(aName, later), turnInput{content: userText})
	const afterReset = "This can start a turn again"
	sendIdle(afterReset)
	complete(nil, peerTurnInput(aName, afterReset))

	requireAgentRejection(t, read(a, bName), pb.AgentReply_Rejected_CODE_SESSION_ALIVE)
	p.release(t, b.main)
	if transcript := read(a, bName).GetTranscript(); transcript.GetTurn() != turn || transcript.GetTurns() != turn ||
		transcript.GetNextPageToken() != "" || !strings.Contains(transcript.GetText(), peerNotification(aName, "Admin", afterReset)) {
		t.Fatalf("session_read of released B's turn %d: %v", turn, transcript)
	}

	// Pause the resumed worker between lease acquisition and TakeInputs.
	// Transcript loading follows that first TakeInputs, so it confirms a
	// delivery attempt while B is archived.
	const beforeArchive = "Deliver this when unarchived"
	pauseLaunch.Store(true)
	sendIdle(beforeArchive)
	testwait.Recv(t, launch)
	setMainArchived(b.main, true)
	continueLaunch()
	testwait.Recv(t, loaded)
	checkHeld(true, 1)
	setMainArchived(b.main, false)
	complete(nil, peerTurnInput(aName, beforeArchive))
}

func TestFakeWorkerIssueOwnersWithDaemon(t *testing.T) {
	p := newMainSessionPair(t)
	a, b := p.a, p.b
	aName, bName := p.start(t, fakeworker.Options{})
	const parentTitle, childTitle = "Release checklist", "Run the checks"
	create := func(caller *daemonAgentTest, title string, parent uint64) uint64 {
		t.Helper()
		return createIssue(caller, &pb.IssueRequest_Create{
			Title: title, Body: proto.String("## Summary\n\nChecks complete."),
			Type: pb.Issue_TYPE_TASK, Priority: pb.Issue_PRIORITY_P1, ParentNumber: parent,
		})
	}
	parent := create(a, parentTitle, 0)
	open := create(a, childTitle, parent)
	closed := create(a, "Prepare the checks", parent)
	other := create(b, "Write the release notes", 0)
	requireIssueOK(t, closeIssue(a, closed))

	update := func(caller *daemonAgentTest, patch *pb.IssueRequest_Update) *pb.IssueReply {
		t.Helper()
		patch.Number = parent
		return mainIssue(caller, &pb.IssueRequest{Op: &pb.IssueRequest_Update_{Update: patch}})
	}
	checkMoved := func(reply *pb.IssueReply) {
		t.Helper()
		if reply.GetOk() == nil || reply.GetOk().GetOwnerChangedCount() != 2 {
			t.Fatalf("owner update: %v, want two issues moved", reply)
		}
	}
	brief := func(caller *daemonAgentTest, owned []uint64, unowned ...*pb.IssueReply_BriefResult_UnownedIssue) {
		t.Helper()
		reply := mainIssue(caller, &pb.IssueRequest{Op: &pb.IssueRequest_Brief_{Brief: &pb.IssueRequest_Brief{}}})
		result := reply.GetBrief()
		var numbers []uint64
		for _, issue := range result.GetIssues() {
			if issue.GetNewCommentCount() != 0 || issue.GetNewestComment() != nil {
				t.Fatalf("owner events counted as comments: %v", issue)
			}
			numbers = append(numbers, issue.GetNumber())
		}
		sameEntries := slices.EqualFunc(result.GetUnownedIssues(), unowned, func(a, b *pb.IssueReply_BriefResult_UnownedIssue) bool {
			return proto.Equal(a, b)
		})
		if result == nil || result.GetOmittedIssues() != 0 || result.GetOmittedUnownedIssues() != 0 ||
			!slices.Equal(numbers, owned) || !sameEntries {
			t.Fatalf("Brief for %s: %v, want owned %v and unowned %v", caller.main.id, reply, owned, unowned)
		}
	}

	brief(a, []uint64{parent, open})
	brief(b, []uint64{other})
	requireIssueRejection(t, update(b, &pb.IssueRequest_Update{Title: proto.String("Unauthorized edit")}), pb.IssueReply_Rejected_CODE_NOT_ALLOWED)
	requireIssueRejection(t, closeIssue(b, parent), pb.IssueReply_Rejected_CODE_NOT_ALLOWED)
	requireIssueRejection(t, update(b, &pb.IssueRequest_Update{TakeOver: true}), pb.IssueReply_Rejected_CODE_OWNER_ALIVE)
	p.release(t, a.main)
	checkMoved(update(b, &pb.IssueRequest_Update{TakeOver: true}))
	brief(b, []uint64{parent, open, other})

	web := circusv1connect.NewIssueServiceClient(p.h.browser(), p.h.base)
	type ownerChange struct {
		actorID, actorName string
		change             *pb.IssueComment_OwnerChange
	}
	takeover := ownerChange{b.main.id, bName, &pb.IssueComment_OwnerChange{
		PreviousOwnerSessionId: a.main.id, PreviousOwnerSessionName: aName,
		NewOwnerSessionId: b.main.id, NewOwnerSessionName: bName,
	}}
	release := ownerChange{b.main.id, bName, &pb.IssueComment_OwnerChange{
		PreviousOwnerSessionId: b.main.id, PreviousOwnerSessionName: bName,
	}}
	retake := ownerChange{a.main.id, aName, &pb.IssueComment_OwnerChange{
		NewOwnerSessionId: a.main.id, NewOwnerSessionName: aName,
	}}
	checkIssue := func(caller *daemonAgentTest, number uint64, title, ownerID, ownerName string, changes ...ownerChange) {
		t.Helper()
		read := readIssue(caller, number, nil)
		issue := read.GetIssue()
		if issue.GetOwnerSessionId() != ownerID || issue.GetOwnerSessionName() != ownerName ||
			issue.GetAuthorSessionId() != a.main.id || issue.GetAuthorSessionName() != aName ||
			issue.GetTitle() != title || (issue.GetClosedAtUnixMs() != 0) != (number == closed) {
			t.Fatalf("Read #%d: %v, want title %q and owner %q (%s)", number, issue, title, ownerName, ownerID)
		}
		list, err := web.ListIssueComments(caller.main.ctx, connect.NewRequest(&pb.ListIssueCommentsRequest{
			ProjectId: p.project, Number: number,
		}))
		must(t, err)
		previews, entries := read.GetComments(), list.Msg.GetComments()
		if len(previews) != len(changes) || len(entries) != len(changes) || list.Msg.GetNextPageToken() != "" {
			t.Fatalf("timeline for #%d: Read %v, ListIssueComments %v, want %d entries", number, previews, list.Msg, len(changes))
		}
		for i, want := range changes {
			preview, entry := previews[i], entries[i]
			if preview.GetKind() != pb.IssueComment_KIND_OWNER_CHANGE || preview.GetAuthorSessionId() != want.actorID ||
				preview.GetAuthorSessionName() != want.actorName || preview.GetText() != "" ||
				!proto.Equal(preview.GetOwnerChange(), want.change) {
				t.Fatalf("Read #%d timeline entry %d: %v, want %+v", number, i, preview, want)
			}
			if entry.GetKind() != pb.IssueComment_KIND_OWNER_CHANGE || entry.GetId() == "" ||
				entry.GetId() != preview.GetCommentId() || entry.GetIssueNumber() != number ||
				entry.GetAuthorSessionId() != want.actorID || entry.GetAuthorSessionName() != want.actorName ||
				entry.GetBody() != "" || !proto.Equal(entry.GetOwnerChange(), want.change) {
				t.Fatalf("ListIssueComments #%d entry %d: %v, want %+v", number, i, entry, want)
			}
		}
	}
	checkIssue(b, parent, parentTitle, b.main.id, bName, takeover)
	checkIssue(b, open, childTitle, b.main.id, bName, takeover)
	checkIssue(b, closed, "Prepare the checks", a.main.id, aName)

	setMainArchived(a.main, true)
	requireIssueRejection(t, update(b, &pb.IssueRequest_Update{Owner: &aName}), pb.IssueReply_Rejected_CODE_TARGET_ARCHIVED)
	checkMoved(update(b, &pb.IssueRequest_Update{Release: true}))
	checkIssue(b, parent, parentTitle, "", "", takeover, release)
	checkIssue(b, open, childTitle, "", "", takeover, release)
	unowned := []*pb.IssueReply_BriefResult_UnownedIssue{{Number: parent, Title: parentTitle}, {Number: open, Title: childTitle}}
	brief(b, []uint64{other}, unowned...)
	brief(a, nil, unowned...)
	// B still holds the lease it used to release the issues.
	lease, err := p.h.st.GetLease(b.main.ctx, b.main.id)
	must(t, err)
	if lease.WorkerID == "" || lease.ExpiresAt <= time.Now().UnixMilli() {
		t.Fatalf("B lost its live lease before A took over: %+v", lease)
	}
	checkMoved(update(a, &pb.IssueRequest_Update{TakeOver: true}))
	checkIssue(a, parent, parentTitle, a.main.id, aName, takeover, release, retake)
	checkIssue(a, open, childTitle, a.main.id, aName, takeover, release, retake)
	brief(a, []uint64{parent, open})
	brief(b, []uint64{other})
}
