package workerlink_test

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workerlink"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/storetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func newPeerLink(t *testing.T, clk clock.Clock, limit int) *sessionLink {
	t.Helper()
	l := newSessionLink(t, clk, nil, nil, func(cfg *workerlink.Config, st *sqlite.DB) {
		agents := webapi.NewAgentService(webapi.AgentConfig{Store: st, Clock: clk, Sessions: cfg.Sessions,
			Logger: slog.New(slog.DiscardHandler)})
		cfg.Agent = agents.LinkAgent
		cfg.Issue = (webapi.IssueLink{Store: st, Clock: clk, Logger: cfg.Logger}).LinkIssue
		if limit != 0 {
			cfg.Wire.MaxMessageBytes, cfg.Wire.MaxFragmentBytes = limit, min(16<<10, limit)
		}
	})
	l.acquire(t)
	return l
}

func peerMain(t *testing.T, l *sessionLink, id, dir string, now int64, workspace bool) store.Session {
	t.Helper()
	main, err := l.st.GetSession(t.Context(), "s1", now)
	must(t, err)
	created, err := l.st.CreateSession(t.Context(), store.Session{
		ID: id, ClientRequestID: id, UserID: main.UserID, ProjectID: main.ProjectID,
		ClaudeSessionID: id, DeviceID: main.DeviceID, Model: main.Model,
		StartDirectory: dir, Workspace: workspace, CreatedAt: now,
	}, 256)
	must(t, err)
	return created.Session
}

func peerLease(t *testing.T, l *sessionLink, id string, now int64) store.Lease {
	t.Helper()
	holder, err := l.st.GetLease(t.Context(), "s1")
	must(t, err)
	acquired, err := l.st.AcquireLease(t.Context(), store.LeaseRequest{
		SessionID: id, WorkerID: holder.WorkerID, BootID: holder.BootID, ConnID: holder.ConnID,
		Now: now, ExpiresAt: now + time.Minute.Milliseconds(),
	})
	must(t, err)
	return acquired.Lease
}

func peerSessionOp(t *testing.T, l *sessionLink, req *pb.SessionRequest) *pb.SessionReply {
	t.Helper()
	r, err := l.c.Session(wait.Ctx(t), req)
	must(t, err)
	if r.GetRejected() != nil || r.GetFenced() != nil {
		t.Fatalf("session operation %T: %v", req.Op, r)
	}
	return r
}

func peerSend(t *testing.T, l *sessionLink, name, text string) *pb.AgentReply {
	t.Helper()
	r, err := l.c.SendPeer(wait.Ctx(t), "s1", l.epoch, name, text)
	must(t, err)
	return r
}

func checkPeerSent(t *testing.T, reply *pb.AgentReply, disposition pb.AgentReply_PeerSent_Disposition, reason pb.AgentReply_PeerSent_HoldReason, state pb.Session_State) {
	t.Helper()
	s := reply.GetPeerSent()
	if s.GetDisposition() != disposition || s.GetHoldReason() != reason || s.GetState() != state {
		t.Fatalf("SendPeer = %v, want %s %s %s", reply, disposition, reason, state)
	}
}

func peerCode(t *testing.T, r *pb.AgentReply, code pb.AgentReply_Rejected_Code, want string) {
	t.Helper()
	if rejected := r.GetRejected(); rejected.GetCode() != code || rejected.GetMessage() != want {
		t.Fatalf("agent reply = %v, want %s with %q", r, code, want)
	}
}

func TestTeamThroughWorkerLink(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	caller, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	first := peerMain(t, l, "first", "/work/shared", now+300, false)
	second := peerMain(t, l, "second", "", now+300, false)
	archived := peerMain(t, l, "archived", "", now+400, false)
	deleting := peerMain(t, l, "deleting", "", now+500, false)
	_ = peerLease(t, l, first.ID, now)
	must(t, l.st.SetSessionsArchived(ctx, caller.UserID, []string{caller.ID, archived.ID}, true, now))
	must(t, l.st.MarkSessionDeleting(ctx, deleting.ID, now))
	_, err = l.st.UpdateSettings(ctx, caller.UserID, store.UserSettings{DisplayName: new("Current user")})
	must(t, err)
	var enrolled string
	for i := store.MaxBusyAgents - 1; i >= 0; i-- {
		name := fmt.Sprintf("busy-%d", i)
		a, err := l.st.CreateSession(ctx, store.Session{ID: name, Name: name, ParentSessionID: caller.ID,
			UserID: caller.UserID, ProjectID: caller.ProjectID, DeviceID: caller.DeviceID,
			ClaudeSessionID: name, Model: caller.Model, StartDirectory: "/work",
			CreatedAt: now}, 256)
		must(t, err)
		_, err = l.st.SubmitInput(ctx, peerUserInput(name, name, now))
		must(t, err)
		if i == 0 {
			enrolled = a.Session.ID
		}
	}
	must(t, l.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		for i := 1; i <= 19; i++ {
			number, err := tx.CreateIssue(ctx, store.Issue{ProjectID: caller.ProjectID, AuthorID: caller.ID, AuthorName: caller.Name,
				Title: "participating", Body: "## Summary", Type: 1, Priority: 1, CreatedAt: now})
			must(t, err)
			must(t, tx.RegisterIssueParticipant(ctx, caller.ProjectID, number, enrolled, now))
			if i == 2 {
				must(t, tx.SetIssueClosed(ctx, caller.ProjectID, number, true, now))
			}
		}
		return nil
	}))
	team := func(includeArchived bool) *pb.AgentReply_Team {
		r, err := l.c.Team(wait.Ctx(t), caller.ID, l.epoch, includeArchived)
		must(t, err)
		if r.GetTeam() == nil {
			t.Fatalf("Team = %v", r)
		}
		return r.GetTeam()
	}
	wantNames := []string{first.Name, second.Name}
	slices.Sort(wantNames)
	got := team(false)
	if rows := got.GetSessions(); len(rows) != 3 || rows[0].Name != caller.Name || !rows[0].IsCaller || !rows[0].Archived ||
		rows[0].CliAlive || rows[0].UserDisplayName != "Current user" || rows[1].Name != wantNames[0] ||
		rows[2].Name != wantNames[1] || rows[1].CliAlive == rows[2].CliAlive || got.OmittedSessions != 0 {
		t.Fatalf("Team = %v", got)
	}
	busy := got.Sessions[0].BusyAgents
	if len(busy) != 8 || busy[0].Name != "busy-0" || busy[7].Name != "busy-7" || busy[0].State != pb.Session_STATE_QUEUED ||
		len(busy[0].IssueNumbers) != 16 || busy[0].IssueNumbers[1] != 3 || busy[0].IssueNumbers[15] != 17 || busy[0].MoreIssues != 2 {
		t.Fatalf("busy agents = %v", busy)
	}
	got = team(true)
	if len(got.GetSessions()) != 4 || got.Sessions[1].Name != archived.Name || !got.Sessions[1].Archived {
		t.Fatalf("Team including archived = %v", got)
	}
	for i := range 102 {
		peerMain(t, l, fmt.Sprintf("later-%d", i), "", now+int64(1000+i), false)
	}
	got = team(false)
	if len(got.GetSessions()) != 100 || got.OmittedSessions != 5 || got.Sessions[1].SessionId != "later-101" ||
		got.Sessions[99].SessionId != "later-3" {
		t.Fatalf("bounded Team = %d entries, omitted %d", len(got.GetSessions()), got.GetOmittedSessions())
	}
}

func TestTeamNegotiatedEnvelopeBound(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 2<<10)
	now := time.Now().UnixMilli()
	fits := peerMain(t, l, "fits", "/"+strings.Repeat("a", 1200), now+2, false)
	big := peerMain(t, l, "big", "/"+strings.Repeat("b", 2300), now+1, false)
	peerMain(t, l, "small", "/small", now, false)
	r, err := l.c.Team(wait.Ctx(t), "s1", l.epoch, false)
	must(t, err)
	team := r.GetTeam()
	if len(team.GetSessions()) != 2 || team.Sessions[1].SessionId != fits.ID || team.Sessions[1].StartDirectory != fits.StartDirectory ||
		team.GetOmittedSessions() != 2 {
		t.Fatalf("Team negotiated bound = %v", team)
	}
	lease := peerLease(t, l, big.ID, now)
	r, err = l.c.Team(wait.Ctx(t), big.ID, uint64(lease.Epoch), false)
	must(t, err)
	peerCode(t, r, pb.AgentReply_Rejected_CODE_LIMIT, "The caller entry for "+big.Name+" exceeds the team reply limit of 2048 bytes.")
}

func TestSendPeerTargetChecksAndSeparateQuota(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	caller, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	target := peerMain(t, l, "target", "", now, false)
	blocked := peerMain(t, l, "blocked", "", now, true)
	agent, _ := issueAgent(t, l, now, "/work/agent")
	notFound, invalid := pb.AgentReply_Rejected_CODE_NOT_FOUND, pb.AgentReply_Rejected_CODE_INVALID
	peerCode(t, peerSend(t, l, "bad name", "text"), invalid, "The session name \"bad name\" is reserved or invalid. Names must be 1 to 48 bytes of lowercase letters and digits separated by single hyphens.")
	peerCode(t, peerSend(t, l, target.Name, ""), invalid, "The message must contain 1 byte to 256 KiB of UTF-8 text.")
	peerCode(t, peerSend(t, l, target.Name, strings.Repeat("x", store.MaxInputTextBytes+1)), invalid, "The message must contain 1 byte to 256 KiB of UTF-8 text.")
	for _, name := range []string{caller.Name, agent.Name, "unknown"} {
		peerCode(t, peerSend(t, l, name, "text"), notFound, "There is no other main session named "+name+" in this project.")
	}
	lease := peerLease(t, l, target.ID, now)
	must(t, storetest.MakeReadOnly(ctx, l.st, target.ID, now))
	peerCode(t, peerSend(t, l, target.Name, "text"), pb.AgentReply_Rejected_CODE_SHUT_DOWN, "Session "+target.Name+" is read-only because its transcript is full.")
	must(t, l.st.SetSessionsArchived(ctx, caller.UserID, []string{target.ID}, true, now))
	peerCode(t, peerSend(t, l, target.Name, "text"), pb.AgentReply_Rejected_CODE_ARCHIVED, "Session "+target.Name+" is archived, so no message was sent.")
	must(t, l.st.MarkSessionDeleting(ctx, target.ID, now))
	peerCode(t, peerSend(t, l, target.Name, "text"), pb.AgentReply_Rejected_CODE_DELETING, "Session "+target.Name+" is being deleted.")
	_, err = l.st.ReleaseLease(ctx, peerFence(lease, now))
	must(t, err)
	must(t, l.st.DeleteSession(ctx, target.ID, now))
	peerCode(t, peerSend(t, l, target.Name, "text"), notFound, "There is no other main session named "+target.Name+" in this project.")

	checkPeerSent(t, peerSend(t, l, blocked.Name, "workspace wait"), pb.AgentReply_PeerSent_DISPOSITION_HELD,
		pb.AgentReply_PeerSent_HOLD_REASON_TARGET_STATE, pb.Session_STATE_IDLE)
	for range store.MaxPeerNotes - 1 {
		if r := peerSend(t, l, blocked.Name, "peer backlog"); r.GetPeerSent() == nil {
			t.Fatalf("SendPeer before quota = %v", r)
		}
	}
	peerCode(t, peerSend(t, l, blocked.Name, "over quota"), pb.AgentReply_Rejected_CODE_LIMIT, "Session "+blocked.Name+" has reached its limit of 31 pending peer messages.")
	must(t, l.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		for i := range store.MaxOpenInputs {
			_, err := tx.SubmitInput(ctx, peerUserInput(blocked.ID, fmt.Sprintf("user-%d", i), now))
			must(t, err)
		}
		return nil
	}))
}

func peerFence(l store.Lease, now int64) store.Fence {
	return store.Fence{SessionID: l.SessionID, Epoch: l.Epoch, WorkerID: l.WorkerID, BootID: l.BootID, ConnID: l.ConnID, Now: now}
}

func peerUserInput(session, id string, now int64) store.Input {
	return store.Input{SessionID: session, InputID: id, ClientMsgID: id, CreatedAt: now,
		Kind: store.InputUser, Priority: store.InputNormal, Text: "from the user"}
}

func TestPeerDeliveryThroughWorkerLink(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	caller, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	_, err = l.st.UpdateSettings(ctx, caller.UserID, store.UserSettings{DisplayName: new("R&D <用户>")})
	must(t, err)
	target := peerMain(t, l, "target", "", now, false)
	message := strings.Repeat("m", store.MaxInputTextBytes-5) + "<&>\n!"
	checkPeerSent(t, peerSend(t, l, target.Name, message), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
	checkPeerSent(t, peerSend(t, l, target.Name, "later"), pb.AgentReply_PeerSent_DISPOSITION_HELD,
		pb.AgentReply_PeerSent_HOLD_REASON_EARLIER_INPUTS, pb.Session_STATE_QUEUED)
	lease := peerLease(t, l, target.ID, now)
	epoch := uint64(lease.Epoch)
	take := func() []*pb.SessionReply_Inputs_Input {
		return peerSessionOp(t, l, wc.TakeInputs(target.ID, epoch)).GetInputs().GetInputs()
	}
	checkCount := func(want int, state store.SessionState) {
		t.Helper()
		s, err := l.st.GetSession(ctx, target.ID, time.Now().UnixMilli())
		must(t, err)
		if s.PeerTurnCount != want || s.State != state {
			t.Fatalf("target state = %s, peer turn count = %d, want %s and %d", s.State, s.PeerTurnCount, state, want)
		}
	}
	finish := func(turn uint64, batch []*pb.SessionReply_Inputs_Input) {
		t.Helper()
		var ids []string
		var entries []*pb.TranscriptEntry
		for _, in := range batch {
			ids = append(ids, in.InputId)
			entries = append(entries, &pb.TranscriptEntry{Uuid: in.InputId, Json: `{"type":"user"}`})
		}
		peerSessionOp(t, l, wc.Append(target.ID, epoch, "", turn, entries...))
		peerSessionOp(t, l, wc.Ended(target.ID, epoch, turn, pb.TurnOutcome_TURN_OUTCOME_COMPLETED,
			&pb.ReportTurn_Persisted{InputIds: ids}))
	}
	for turn := uint64(1); turn <= 3; turn++ {
		if turn > 1 {
			checkPeerSent(t, peerSend(t, l, target.Name, "next turn"), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
		}
		batch := take()
		wantCount := 1
		if turn == 1 {
			wantCount = 2
		}
		if len(batch) != wantCount || batch[0].Kind != pb.SessionReply_Inputs_Input_KIND_NOTE ||
			batch[0].Priority != pb.InputPriority_INPUT_PRIORITY_NORMAL || batch[0].Note != "peer_message" {
			t.Fatalf("turn %d: unexpected input batch size %d", turn, len(batch))
		}
		if turn == 1 {
			want := "<peer-notification>\n<name>" + caller.Name + "</name>\n<user>R&amp;D &lt;用户&gt;</user>\n" +
				"This is from another main session talking with its own user, not yours.\n<message>" +
				message + "</message>\n</peer-notification>"
			if batch[0].Text != want || !strings.Contains(batch[1].Text, "<message>later</message>") {
				t.Fatal("peer note wrapper or enqueue order differs")
			}
		}
		if retry := take(); len(retry) != len(batch) || retry[0].InputId != batch[0].InputId {
			t.Fatal("TakeInputs retry changed the batch")
		}
		checkCount(int(turn), store.SessionIdle)
		peerSessionOp(t, l, wc.Started(target.ID, epoch, turn, pb.TurnOrigin_TURN_ORIGIN_INPUT))
		if turn == 1 {
			checkPeerSent(t, peerSend(t, l, target.Name, "inside running turn"), pb.AgentReply_PeerSent_DISPOSITION_RUNNING_TURN, 0, pb.Session_STATE_RUNNING)
			batch = take()
			if len(batch) != 3 {
				t.Fatalf("running turn batch length = %d", len(batch))
			}
			checkCount(1, store.SessionRunning)
		}
		finish(turn, batch)
	}
	for _, text := range []string{"held first", "held second"} {
		checkPeerSent(t, peerSend(t, l, target.Name, text), pb.AgentReply_PeerSent_DISPOSITION_HELD,
			pb.AgentReply_PeerSent_HOLD_REASON_PEER_TURN_LIMIT, pb.Session_STATE_IDLE)
	}
	if batch := take(); len(batch) != 0 {
		t.Fatalf("held notes were taken: %v", batch)
	}
	checkCount(3, store.SessionIdle)
	pending, err := l.st.PendingSessionInputs(ctx, target.ID)
	must(t, err)
	if pending {
		t.Fatal("held peer notes made the session schedulable")
	}
	must(t, l.st.SetSessionsArchived(ctx, target.UserID, []string{target.ID}, true, now))
	must(t, l.st.SetSessionsArchived(ctx, target.UserID, []string{target.ID}, false, now+1))
	if batch := take(); len(batch) != 0 {
		t.Fatal("unarchive bypassed the peer turn limit")
	}
	// Input IDs break ties within a millisecond. Keep this user input between the two sets of notes.
	resetAt := time.Now().UnixMilli() + 1
	_, err = l.st.SubmitInput(ctx, peerUserInput(target.ID, "user-reset", resetAt))
	must(t, err)
	wait.For(t, func() bool { return time.Now().UnixMilli() > resetAt })
	checkPeerSent(t, peerSend(t, l, target.Name, "after queued user"), pb.AgentReply_PeerSent_DISPOSITION_HELD,
		pb.AgentReply_PeerSent_HOLD_REASON_PEER_TURN_LIMIT, pb.Session_STATE_IDLE)
	batch := take()
	if len(batch) != 4 || !strings.Contains(batch[3].Text, "<message>after queued user</message>") || !strings.Contains(batch[0].Text, "<message>held first</message>") ||
		!strings.Contains(batch[1].Text, "<message>held second</message>") || batch[2].InputId != "user-reset" {
		t.Fatalf("user reset batch = %v", batch)
	}
	checkCount(0, store.SessionIdle)
	peerSessionOp(t, l, wc.Started(target.ID, epoch, 4, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	finish(4, batch)
	checkPeerSent(t, peerSend(t, l, target.Name, "after reset"), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
}

func TestArchivedPeerNotesBecomeSchedulableOnUnarchive(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	target := peerMain(t, l, "target", "", now, false)
	checkPeerSent(t, peerSend(t, l, target.Name, "before archive"), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
	must(t, l.st.SetSessionsArchived(ctx, target.UserID, []string{target.ID}, true, now))
	s, err := l.st.GetSession(ctx, target.ID, now)
	must(t, err)
	if s.State != store.SessionIdle {
		t.Fatalf("archived peer-only queue = %s", s.State)
	}
	lease := peerLease(t, l, target.ID, now)
	take := func() []*pb.SessionReply_Inputs_Input {
		return peerSessionOp(t, l, wc.TakeInputs(target.ID, uint64(lease.Epoch))).GetInputs().GetInputs()
	}
	if batch := take(); len(batch) != 0 {
		t.Fatal("archived target took a peer note")
	}
	must(t, l.st.SetSessionsArchived(ctx, target.UserID, []string{target.ID}, false, now+1))
	if batch := take(); len(batch) != 1 || batch[0].Note != "peer_message" {
		t.Fatalf("unarchived target batch = %v", batch)
	}
}

func TestReadMainChecksCLIAliveForEachPage(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	target := peerMain(t, l, "target", "", now, false)
	lease := peerLease(t, l, target.ID, now)
	epoch := uint64(lease.Epoch)
	read := func(token string, session string, epoch uint64) *pb.AgentReply {
		t.Helper()
		r, err := l.c.Agent(wait.Ctx(t), &pb.AgentRequest{SessionId: session, Epoch: epoch,
			Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: target.Name, Turn: 1, PageToken: token}}})
		must(t, err)
		return r
	}
	peerSessionOp(t, l, wc.Started(target.ID, epoch, 1, pb.TurnOrigin_TURN_ORIGIN_CLI))
	peerSessionOp(t, l, wc.Publish(target.ID, epoch, 1, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_ASSISTANT,
		Json: `{"message":{"content":"` + strings.Repeat("a", 40<<10) + `"}}`}))
	peerSessionOp(t, l, wc.Ended(target.ID, epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, nil))
	if reply := read("", target.ID, epoch); reply.GetTranscript().GetNextPageToken() == "" {
		t.Fatalf("self read = %v", reply.GetRejected())
	}
	peerCode(t, read("", "s1", l.epoch), pb.AgentReply_Rejected_CODE_SESSION_ALIVE, "Session "+target.Name+" has a live CLI.")
	_, err := l.st.ReleaseLease(ctx, peerFence(lease, time.Now().UnixMilli()))
	must(t, err)
	first := read("", "s1", l.epoch).GetTranscript()
	if first.GetNextPageToken() == "" || len(first.Text) != 32<<10 {
		t.Fatalf("released peer first page = %d bytes", len(first.GetText()))
	}
	peerLease(t, l, target.ID, time.Now().UnixMilli())
	peerCode(t, read(first.NextPageToken, "s1", l.epoch), pb.AgentReply_Rejected_CODE_SESSION_ALIVE, "Session "+target.Name+" has a live CLI.")
	must(t, l.st.SetSessionsArchived(ctx, target.UserID, []string{target.ID}, true, time.Now().UnixMilli()))
	if second := read(first.NextPageToken, "s1", l.epoch).GetTranscript(); second.GetNextPageToken() != "" ||
		!strings.HasSuffix(second.GetText(), "[completed]\n") {
		t.Fatal("archived peer second page did not complete")
	}
	must(t, l.st.MarkSessionDeleting(ctx, target.ID, time.Now().UnixMilli()))
	peerCode(t, read("", "s1", l.epoch), pb.AgentReply_Rejected_CODE_NOT_FOUND, "Session "+target.Name+" was not found.")
}

func TestConcurrentPeerSendsRespectQuota(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	now := time.Now().UnixMilli()
	other := peerMain(t, l, "other", "", now, false)
	target := peerMain(t, l, "target", "", now, true)
	lease := peerLease(t, l, other.ID, now)
	for range store.MaxPeerNotes - 1 {
		if r := peerSend(t, l, target.Name, "queued"); r.GetPeerSent() == nil {
			t.Fatalf("SendPeer before quota = %v", r)
		}
	}
	ctx := wait.Ctx(t)
	type result struct {
		reply *pb.AgentReply
		err   error
	}
	start, results := make(chan struct{}), make(chan result, 2)
	for _, sender := range []struct {
		id    string
		epoch uint64
	}{{"s1", l.epoch}, {other.ID, uint64(lease.Epoch)}} {
		go func() {
			<-start
			reply, err := l.c.SendPeer(ctx, sender.id, sender.epoch, target.Name, "racing for the last slot")
			results <- result{reply, err}
		}()
	}
	close(start)
	var accepted int
	for range 2 {
		r := <-results
		must(t, r.err)
		if r.reply.GetPeerSent() != nil {
			accepted++
		} else {
			peerCode(t, r.reply, pb.AgentReply_Rejected_CODE_LIMIT, "Session "+target.Name+" has reached its limit of 31 pending peer messages.")
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted %d concurrent sends, want 1", accepted)
	}
}

func TestPeerSentWithAllDeliverySlotsTaken(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	target := peerMain(t, l, "target", "", now, false)
	lease := peerLease(t, l, target.ID, now)
	for i := range store.MaxOpenInputs {
		_, err := l.st.SubmitInput(ctx, peerUserInput(target.ID, fmt.Sprintf("user-%02d", i), now))
		must(t, err)
	}
	take := func() []*pb.SessionReply_Inputs_Input {
		return peerSessionOp(t, l, wc.TakeInputs(target.ID, uint64(lease.Epoch))).GetInputs().GetInputs()
	}
	original := take()
	if len(original) != store.MaxOpenInputs {
		t.Fatalf("took %d inputs, want %d", len(original), store.MaxOpenInputs)
	}
	pending, err := l.st.PendingSessionInputs(ctx, target.ID)
	must(t, err)
	if pending {
		t.Fatal("unexpected pending input before sending the peer message")
	}
	checkPeerSent(t, peerSend(t, l, target.Name, "wait for a slot"), pb.AgentReply_PeerSent_DISPOSITION_HELD,
		pb.AgentReply_PeerSent_HOLD_REASON_EARLIER_INPUTS, pb.Session_STATE_IDLE)
	batch := take()
	if len(batch) != store.MaxOpenInputs || batch[0].InputId != original[0].InputId ||
		batch[len(batch)-1].InputId != original[len(original)-1].InputId {
		t.Fatalf("full reply changed after SendPeer: %v", batch)
	}
}

func TestPeerSentIgnoresDeferredNotes(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	target := peerMain(t, l, "target", "", now, false)
	_, err := l.st.SubmitInput(ctx, store.Input{SessionID: target.ID, InputID: "ledger", ClientMsgID: "ledger", Kind: store.InputNote,
		Note: "ledger_merged", Text: "merged", Priority: store.InputNormal, Deferred: true, CreatedAt: now})
	must(t, err)
	checkPeerSent(t, peerSend(t, l, target.Name, "start a turn"), pb.AgentReply_PeerSent_DISPOSITION_STARTS_TURN, 0, pb.Session_STATE_IDLE)
}

func TestPeerInputKeepsQueueOrderWithinBatch(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	target := peerMain(t, l, "target", "", now, false)
	for i, id := range []string{"first", "second"} {
		_, err := l.st.SubmitInput(ctx, peerUserInput(target.ID, id, now-2+int64(i)))
		must(t, err)
	}
	checkPeerSent(t, peerSend(t, l, target.Name, "third"), pb.AgentReply_PeerSent_DISPOSITION_HELD,
		pb.AgentReply_PeerSent_HOLD_REASON_EARLIER_INPUTS, pb.Session_STATE_QUEUED)
	lease := peerLease(t, l, target.ID, now)
	batch := peerSessionOp(t, l, wc.TakeInputs(target.ID, uint64(lease.Epoch))).GetInputs().GetInputs()
	if len(batch) != 3 || batch[0].InputId != "first" || batch[1].InputId != "second" || batch[2].Note != "peer_message" {
		t.Fatalf("expected the two earlier user inputs before the peer note, got %v", batch)
	}
}

func TestPeerSentCountsWrappedNoteAgainstTextBudget(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 4<<20)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	target := peerMain(t, l, "target", "", now, false)
	lease := peerLease(t, l, target.ID, now)
	for i := range 8 {
		in := peerUserInput(target.ID, fmt.Sprintf("large-%d", i), now)
		in.Text = strings.Repeat("u", store.MaxInputTextBytes-4)
		_, err := l.st.SubmitInput(ctx, in)
		must(t, err)
	}
	batch := peerSessionOp(t, l, wc.TakeInputs(target.ID, uint64(lease.Epoch))).GetInputs().GetInputs()
	if len(batch) != 8 {
		t.Fatalf("took %d inputs, want 8", len(batch))
	}
	pending, err := l.st.PendingSessionInputs(ctx, target.ID)
	must(t, err)
	if pending {
		t.Fatal("unexpected pending work before sending the peer message")
	}
	// The text alone would fit in the 32 remaining bytes.
	checkPeerSent(t, peerSend(t, l, target.Name, "x"), pb.AgentReply_PeerSent_DISPOSITION_HELD,
		pb.AgentReply_PeerSent_HOLD_REASON_EARLIER_INPUTS, pb.Session_STATE_IDLE)
}

func TestNonOrchestratorKeepsCollaborationThroughWorkerLink(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	ctx := wait.Ctx(t)
	now := time.Now().UnixMilli()
	peer := peerMain(t, l, "other", "/work", now, false)
	main, err := l.st.GetSession(ctx, "s1", now)
	must(t, err)
	call := func(op *pb.AgentRequest) *pb.AgentReply {
		op.SessionId, op.Epoch = main.ID, l.epoch
		r, err := l.c.Agent(ctx, op)
		must(t, err)
		return r
	}
	for _, req := range []*pb.AgentRequest{
		{Op: &pb.AgentRequest_Create_{Create: &pb.AgentRequest_Create{Name: "child", Model: main.Model, Prompt: "Work"}}},
		{Op: &pb.AgentRequest_Send_{Send: &pb.AgentRequest_Send{Name: "child", Text: "Work"}}},
		{Op: &pb.AgentRequest_Stop_{Stop: &pb.AgentRequest_Stop{Name: "child"}}},
		{Op: &pb.AgentRequest_Shutdown_{Shutdown: &pb.AgentRequest_Shutdown{Name: "child"}}},
		{Op: &pb.AgentRequest_List_{List: &pb.AgentRequest_List{}}},
		{Op: &pb.AgentRequest_Usage_{Usage: &pb.AgentRequest_Usage{}}},
	} {
		r := call(req).GetRejected()
		if r.GetCode() != pb.AgentReply_Rejected_CODE_NOT_ALLOWED || r.GetMessage() != "This session does not run agents." {
			t.Fatalf("%T rejection = %v", req.Op, r)
		}
	}
	if r := call(&pb.AgentRequest{Op: &pb.AgentRequest_Team_{Team: &pb.AgentRequest_Team{}}}); r.GetTeam() == nil {
		t.Fatalf("team = %v", r)
	}
	if r := peerSend(t, l, peer.Name, "Hello"); r.GetPeerSent() == nil {
		t.Fatalf("session_send = %v", r)
	}
}

func TestAgentCannotCollaborateThroughWorkerLink(t *testing.T) {
	l := newPeerLink(t, clock.Real{}, 0)
	now := time.Now().UnixMilli()
	peer := peerMain(t, l, "other", "/work", now, false)
	agent, lease := issueAgent(t, l, now, "/work/agent")
	for _, req := range []*pb.AgentRequest{
		{Op: &pb.AgentRequest_Read_{Read: &pb.AgentRequest_Read{Name: peer.Name}}},
		{Op: &pb.AgentRequest_SendPeer_{SendPeer: &pb.AgentRequest_SendPeer{Name: peer.Name, Text: "Hello"}}},
		{Op: &pb.AgentRequest_Team_{Team: &pb.AgentRequest_Team{}}},
	} {
		req.SessionId, req.Epoch = agent.ID, uint64(lease.Epoch)
		reply, err := l.c.Agent(wait.Ctx(t), req)
		must(t, err)
		peerCode(t, reply, pb.AgentReply_Rejected_CODE_NOT_ALLOWED, "Only main sessions can use session_read, session_send and team.")
	}
	pending, err := l.st.PendingSessionInputs(t.Context(), peer.ID)
	must(t, err)
	if pending {
		t.Fatal("rejected agent message reached the peer")
	}
}
