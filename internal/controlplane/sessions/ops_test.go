package sessions_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"google.golang.org/protobuf/proto"
)

// held returns a connection holding session s1 at the returned epoch,
// once the scheduler is done with what led there: the input's Wake may be
// evaluated after the acquisition (the Offer came from a rescan, or the
// Wake was deferred while the acquisition held the entry), and the Lease
// reply's delivery may run after the reply reached c; both can nudge INPUT.
// held returns after both, so a later TakeInputs clears INPUT for good and
// nothing of the acquisition acts later (such Nudges may still be unread
// on the returned events).
func held(t *testing.T, f *fixture) (*wc.Client, wc.Events, uint64) {
	t.Helper()
	f.session("s1", -1)
	c := f.dial(0, "boot-a")
	ev := f.attach(c, 1)
	f.input("s1", "go", store.InputNormal)
	offerTo(t, ev, "s1")
	epoch := acquire(t, c, "s1")
	wait.For(t, func() bool { return !sessions.Pending(f.svc, "s1") })
	f.settle()
	return c, ev, epoch
}

// TestApprovalsAndGrants: a pending approval is merged by key; resolving it
// nudges APPROVAL and the holder takes the approval input and consumes the
// grant once.
func TestApprovalsAndGrants(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	call(t, c, wc.TakeInputs("s1", epoch))
	req := &circusv1.RequestApproval{ToolUseId: "t1", Tool: "bash", Device: "desk", MatchKey: matchKey, Display: "ls", Reason: "denied"}
	r := call(t, c, wc.Op("s1", epoch, req))
	id := r.GetApproval().GetApprovalId()
	if id == "" || r.GetApproval().GetDeduplicated() {
		t.Fatalf("approval %v", r)
	}
	if r := call(t, c, wc.Op("s1", epoch, req)); r.GetApproval().GetApprovalId() != id || !r.GetApproval().GetDeduplicated() {
		t.Fatalf("merged approval %v", r)
	}
	wantRejected(t, call(t, c, wc.Op("s1", epoch, &circusv1.RequestApproval{ToolUseId: "t1", Tool: "bash", Device: "nope", MatchKey: matchKey})), circusv1.SessionReply_Rejected_CODE_NOT_FOUND)
	wantRejected(t, call(t, c, wc.Op("s1", epoch, &circusv1.RequestApproval{Tool: "bash", Device: "desk", MatchKey: matchKey})), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Op("s1", epoch, &circusv1.RequestApproval{ToolUseId: "t1", Tool: "bash", Device: "desk", MatchKey: "ABC"})), circusv1.SessionReply_Rejected_CODE_INVALID)
	grant := &circusv1.ConsumeGrant{ToolUseId: "t2", Tool: "bash", Device: "desk", MatchKey: matchKey}
	if call(t, c, wc.Op("s1", epoch, grant)).GetGrant().GetAllowed() {
		t.Fatal("grant before approval")
	}
	res, err := f.st.ResolveApproval(t.Context(), store.ApprovalResolution{ApprovalID: id, Approve: true, At: ms(f),
		Input: store.Input{InputID: "approved", Text: "approved, retry"}})
	must(t, err)
	if !res.Changed {
		t.Fatal("not resolved")
	}
	f.svc.Wake("s1", circusv1.WorkerEvent_Nudge_REASON_APPROVAL)
	if n := nudge(t, ev, "s1", circusv1.WorkerEvent_Nudge_REASON_APPROVAL); !hasReason(n, circusv1.WorkerEvent_Nudge_REASON_APPROVAL) {
		t.Fatalf("nudge %v", n)
	}
	in := call(t, c, wc.TakeInputs("s1", epoch)).GetInputs().GetInputs()
	kinds := map[circusv1.SessionReply_Inputs_Input_Kind]int{}
	for _, i := range in {
		kinds[i.GetKind()]++
	}
	if len(in) != 2 || kinds[circusv1.SessionReply_Inputs_Input_KIND_APPROVAL] != 1 {
		t.Fatalf("inputs %v", in)
	}
	st := call(t, c, wc.State("s1", epoch, circusv1.GetSessionState_SECTION_GRANTS)).GetState().GetState()
	if len(st.GetGrants()) != 1 || st.GetGrants()[0].GetDevice() != "desk" || st.GetGrants()[0].GetMatchKey() != matchKey {
		t.Fatalf("grants %v", st)
	}
	start := wc.Started("s1", epoch, 1, circusv1.TurnOrigin_TURN_ORIGIN_INPUT)
	grant.TurnNo = call(t, c, start).GetTurn().GetTurnNo()
	if call(t, c, wc.Op("s1", epoch, grant)).GetGrant().GetAllowed() {
		t.Fatal("taking input activated grant")
	}
	start.GetReportTurn().ApprovalInputIds = []string{"approved"}
	call(t, c, start)
	grant.ToolUseId = "t3"
	if !call(t, c, wc.Op("s1", epoch, grant)).GetGrant().GetAllowed() {
		t.Fatal("grant not consumed")
	}
	if !call(t, c, wc.Op("s1", epoch, grant)).GetGrant().GetAllowed() {
		t.Fatal("grant replay")
	}
	grant.ToolUseId = "t4"
	if call(t, c, wc.Op("s1", epoch, grant)).GetGrant().GetAllowed() {
		t.Fatal("grant used twice")
	}
	unknown := &circusv1.ConsumeGrant{ToolUseId: "t5", Tool: "bash", Device: "nope", MatchKey: matchKey}
	if call(t, c, wc.Op("s1", epoch, unknown)).GetGrant().GetAllowed() {
		t.Fatal("grant for an unknown device")
	}
}

func TestFileVisibilityPerReader(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	path := "/" + strings.Repeat("x", 4095)
	main := &circusv1.PatchSessionState_FileRecord{Device: "desk", Path: path, Sha256: strings.Repeat("ab", 32), Visibility: circusv1.FileVisibility_FILE_VISIBILITY_FULL}
	child := &circusv1.PatchSessionState_FileRecord{Device: "desk", AgentId: "child", Path: path, Sha256: strings.Repeat("cd", 32), Visibility: circusv1.FileVisibility_FILE_VISIBILITY_PARTIAL}
	wantOk(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{Files: []*circusv1.PatchSessionState_FileRecord{child, main}})), false)
	check := func() {
		t.Helper()
		got := call(t, c, wc.State("s1", epoch)).GetState().GetState().GetFiles()
		if len(got) != 2 || !proto.Equal(got[0], main) || !proto.Equal(got[1], child) {
			t.Fatalf("file records = %v", got)
		}
	}
	check()
	wantOk(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{ResetFileVisibilityForAgent: proto.String("")})), false)
	main.Visibility = circusv1.FileVisibility_FILE_VISIBILITY_UNSPECIFIED
	check()
}

// TestPatchAndState: patches round-trip through GetSessionState with
// device names, which they may spell in any ASCII case (reads give the
// stored one), and their refusals write nothing.
func TestPatchAndState(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	sha := strings.Repeat("ab", 32)
	p := &circusv1.PatchSessionState{
		Cwds:           []*circusv1.PatchSessionState_Cwd{{AgentId: "agent", Cwd: "/sub"}},
		Files:          []*circusv1.PatchSessionState_FileRecord{{Device: "DESK", Path: "/a", Sha256: sha, MtimeUnixMs: 7}},
		BgtasksStarted: []*circusv1.PatchSessionState_BackgroundTask{{TaskId: "task", ToolUseId: "tu", Kind: "agent", Description: "d"}},
	}
	wantOk(t, call(t, c, wc.Patch("s1", epoch, p)), false)
	st := call(t, c, wc.State("s1", epoch)).GetState().GetState()
	all := call(t, c, wc.State("s1", epoch,
		circusv1.GetSessionState_SECTION_CWDS, circusv1.GetSessionState_SECTION_FILES, circusv1.GetSessionState_SECTION_JOBS,
		circusv1.GetSessionState_SECTION_CALLS, circusv1.GetSessionState_SECTION_GRANTS, circusv1.GetSessionState_SECTION_BGTASK_STOPS,
		circusv1.GetSessionState_SECTION_SETTINGS)).GetState().GetState()
	if all.GetSettings() == nil || !proto.Equal(st, all) {
		t.Fatalf("explicit sections = %v, implicit = %v", all, st)
	}
	if len(st.GetCwds()) != 2 || st.GetCwds()[0].GetAgentId() != "" || st.GetCwds()[0].GetCwd() != "/work" ||
		st.GetCwds()[1].GetAgentId() != "agent" || st.GetCwds()[1].GetCwd() != "/sub" ||
		len(st.GetFiles()) != 1 || st.GetFiles()[0].GetSha256() != sha || st.GetFiles()[0].GetDevice() != "desk" || st.GetReadOnly() {
		t.Fatalf("state %v", st)
	}
	wantRejected(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{Files: []*circusv1.PatchSessionState_FileRecord{{Device: "desk", Path: "/b", Sha256: "xyz"}}})), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{Files: []*circusv1.PatchSessionState_FileRecord{{Device: "nope", Path: "/x", Sha256: sha}}})), circusv1.SessionReply_Rejected_CODE_NOT_FOUND)
	wantRejected(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{Cwds: []*circusv1.PatchSessionState_Cwd{{Cwd: strings.Repeat("x", 4097)}}})), circusv1.SessionReply_Rejected_CODE_INVALID)
	tasks := func(from, n int) []*circusv1.PatchSessionState_BackgroundTask {
		var out []*circusv1.PatchSessionState_BackgroundTask
		for i := range n {
			out = append(out, &circusv1.PatchSessionState_BackgroundTask{TaskId: fmt.Sprintf("t%d", from+i), Kind: "agent"})
		}
		return out
	}
	wantOk(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{BgtasksStarted: tasks(0, 63)})), false)
	wantRejected(t, call(t, c, wc.Patch("s1", epoch, &circusv1.PatchSessionState{BgtasksStarted: tasks(63, 2)})), circusv1.SessionReply_Rejected_CODE_LIMIT)
	for _, bad := range [][]circusv1.GetSessionState_Section{
		{circusv1.GetSessionState_SECTION_UNSPECIFIED},
		{circusv1.GetSessionState_SECTION_NONE, circusv1.GetSessionState_SECTION_CWDS},
		{circusv1.GetSessionState_SECTION_CWDS, circusv1.GetSessionState_SECTION_CWDS},
	} {
		wantRejected(t, call(t, c, wc.State("s1", epoch, bad...)), circusv1.SessionReply_Rejected_CODE_INVALID)
	}
	st = call(t, c, wc.State("s1", epoch, circusv1.GetSessionState_SECTION_CALLS)).GetState().GetState()
	if len(st.GetCwds()) != 0 || len(st.GetCalls()) != 0 {
		t.Fatalf("calls only %v", st)
	}
}

// TestTurnRules: ReportTurn validation and usage.
func TestTurnRules(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	wantRejected(t, call(t, c, wc.Ended("s1", epoch, 1, circusv1.TurnOutcome_TURN_OUTCOME_COMPLETED, nil)), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Started("s1", epoch, 2, circusv1.TurnOrigin_TURN_ORIGIN_INPUT)), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Started("s1", epoch, 1, circusv1.TurnOrigin_TURN_ORIGIN_UNSPECIFIED)), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Op("s1", epoch, &circusv1.ReportTurn{LocalSeq: 1})), circusv1.SessionReply_Rejected_CODE_INVALID)
	call(t, c, wc.Started("s1", epoch, 1, circusv1.TurnOrigin_TURN_ORIGIN_INPUT))
	wantRejected(t, call(t, c, wc.Op("s1", epoch, &circusv1.ReportTurn{LocalSeq: 1, Phase: circusv1.ReportTurn_PHASE_ENDED,
		Outcome: circusv1.TurnOutcome_TURN_OUTCOME_COMPLETED, UsageJson: strings.Repeat(" ", 4097)})), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Ended("s1", epoch, 1, circusv1.TurnOutcome_TURN_OUTCOME_UNSPECIFIED, nil)), circusv1.SessionReply_Rejected_CODE_INVALID)
	r := call(t, c, wc.Op("s1", epoch, &circusv1.ReportTurn{LocalSeq: 1, Phase: circusv1.ReportTurn_PHASE_ENDED, Outcome: circusv1.TurnOutcome_TURN_OUTCOME_COMPLETED,
		UsageJson: `{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":3,"cache_creation_input_tokens":2,"total_cost_usd":0.0125,"duration_ms":900}`}))
	if r.GetTurn().GetTurnNo() != 1 {
		t.Fatalf("ended %v", r)
	}
	u := f.get("s1").Usage
	if u != (store.TurnUsage{InputTokens: 10, OutputTokens: 5, CacheReadInputTokens: 3, CacheCreationInputTokens: 2, CostMicroUSD: 12500, DurationMs: 900}) {
		t.Fatalf("usage %+v", u)
	}
	// A repeat keeps the turn number and counts nothing twice.
	if r := call(t, c, wc.Ended("s1", epoch, 1, circusv1.TurnOutcome_TURN_OUTCOME_COMPLETED, nil)); r.GetTurn().GetTurnNo() != 1 || f.get("s1").TurnCount != 1 {
		t.Fatalf("repeat %v", r)
	}
	// A successor without ENDED interrupts its predecessor.
	call(t, c, wc.Started("s1", epoch, 2, circusv1.TurnOrigin_TURN_ORIGIN_CLI))
	before := f.bus.seq("s1")
	call(t, c, wc.Started("s1", epoch, 3, circusv1.TurnOrigin_TURN_ORIGIN_NOTIFICATION))
	if f.bus.seq("s1") <= before {
		t.Fatal("TURN_INTERRUPTED not announced")
	}
}

// TestEventAndTranscriptRules: batch sequence rules, control-plane-only
// kinds, and the transcript quota refusal.
func TestEventAndTranscriptRules(t *testing.T) {
	f := newFixture(t, func(c *sessions.Config) { c.MaxSessionTranscriptBytes = 1000 })
	c, ev, epoch := held(t, f)
	assistant := &circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_ASSISTANT, Json: `{}`}
	wantRejected(t, call(t, c, wc.Publish("s1", epoch, 2, assistant)), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantOk(t, call(t, c, wc.Publish("s1", epoch, 1, assistant)), false)
	// A control-plane kind, durable or live-only, drops the batch and
	// consumes its sequence; the next one continues.
	for i, bad := range []*circusv1.PublishEvents_Event{
		{Kind: circusv1.SessionEvent_KIND_TURN_STOPPED, Json: `{}`},
		{Kind: circusv1.SessionEvent_KIND_APPROVAL_PENDING, Json: `{}`},
		{Kind: circusv1.SessionEvent_KIND_TURN_INTERRUPTED, Json: `{}`, Ephemeral: true},
		{Kind: circusv1.SessionEvent_KIND_UNSPECIFIED, Json: `{}`},
		{Kind: circusv1.SessionEvent_Kind(99), Json: `{}`, Ephemeral: true},
		{Kind: circusv1.SessionEvent_KIND_QUEUE, Json: `{"queue_reason":"unspecified"}`, Ephemeral: true},
		{Kind: circusv1.SessionEvent_KIND_QUEUE, Json: `{"queue_reason":"unspecified"}`},
		{Kind: circusv1.SessionEvent_KIND_WORKER, Json: `{"disconnected_at_unix_ms":"0"}`, Ephemeral: true},
		{Kind: circusv1.SessionEvent_KIND_WORKER, Json: `{"disconnected_at_unix_ms":"0"}`},
	} {
		seq := uint64(i + 2)
		wantRejected(t, call(t, c, wc.Publish("s1", epoch, seq, assistant, bad)), circusv1.SessionReply_Rejected_CODE_INVALID)
		wantOk(t, call(t, c, wc.Publish("s1", epoch, seq, assistant)), true)
	}
	if len(f.bus.live()) != 0 || f.get("s1").DroppedEventBatches != 9 {
		t.Fatal("a dropped batch published")
	}

	wantRejected(t, call(t, c, wc.Append("s1", epoch, "", 2, &circusv1.TranscriptEntry{Json: `{}`})), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Append("s1", epoch, "", 1, &circusv1.TranscriptEntry{Uuid: strings.Repeat("u", 129), Json: `{}`})), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Append("s1", epoch, strings.Repeat("p", 1025), 1, &circusv1.TranscriptEntry{Json: `{}`})), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Load("s1", epoch, "", 0, 0)), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantRejected(t, call(t, c, wc.Load("s1", epoch, "", 0, 8<<20+1)), circusv1.SessionReply_Rejected_CODE_INVALID)
	wantOk(t, call(t, c, wc.Append("s1", epoch, "agent-1", 1, &circusv1.TranscriptEntry{Json: `{"sub":1}`})), false)
	if k := call(t, c, wc.Op("s1", epoch, &circusv1.ListTranscriptKeys{})).GetTranscriptKeys().GetSubpaths(); len(k) != 1 || k[0] != "agent-1" {
		t.Fatalf("keys %v", k)
	}
	// A pending question, which the read-only transition expires.
	q := call(t, c, wc.Op("s1", epoch, &circusv1.RequestApproval{Kind: circusv1.ApprovalKind_APPROVAL_KIND_QUESTION, ToolUseId: "tu-q",
		Tool: "AskUserQuestion", InputJson: askInput})).GetApproval().GetApprovalId()
	// Past the session quota: TRANSCRIPT_FULL, the session becomes read-only, its
	// holder is nudged and its jobs are stopped.
	wantRejected(t, call(t, c, wc.Append("s1", epoch, "", 1, &circusv1.TranscriptEntry{Json: strings.Repeat("x", 2000)})), circusv1.SessionReply_Rejected_CODE_TRANSCRIPT_FULL)
	sess := f.get("s1")
	if sess.State != store.SessionReadOnly {
		t.Fatal("not read-only")
	}
	// The question expires before the read-only event in the same
	// transaction.
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: "s1", AfterSeq: sess.LastEventSeq - 2, Limit: 2, MaxBytes: 1 << 20})
	must(t, err)
	if len(page.Events) != 2 || page.Events[0].Kind != store.EventKindApprovalResolved ||
		string(page.Events[0].Payload) != `{"approval_id":"`+q+`","kind":"question","state":"expired"}` ||
		page.Events[1].Kind != store.EventKindSessionState || string(page.Events[1].Payload) != `{"state":"read_only","reason":"transcript_full"}` ||
		f.bus.seq("s1") != uint64(sess.LastEventSeq) {
		t.Fatalf("read-only event %+v, announced %d", page.Events, f.bus.seq("s1"))
	}
	// A second refusal appends no state event.
	wantRejected(t, call(t, c, wc.Append("s1", epoch, "", 1, &circusv1.TranscriptEntry{Json: strings.Repeat("y", 2000)})), circusv1.SessionReply_Rejected_CODE_TRANSCRIPT_FULL)
	if f.get("s1").LastEventSeq != sess.LastEventSeq {
		t.Fatal("a second state event")
	}
	if n := nudge(t, ev, "s1", circusv1.WorkerEvent_Nudge_REASON_RELEASE); !hasReason(n, circusv1.WorkerEvent_Nudge_REASON_RELEASE) {
		t.Fatalf("nudge %v", n)
	}
	wait.For(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.jobStops) == 1 && f.jobStops[0] == "s1"
	})
	wantOk(t, call(t, c, wc.Release("s1", epoch, circusv1.ReleaseLease_REASON_RELEASED)), false)
}

// TestListDevices lists the user's devices.
func TestListDevices(t *testing.T) {
	f := newFixture(t)
	c := f.dial(0, "boot-a")
	r, err := c.ListDevices(wait.Ctx(t))
	must(t, err)
	d := r.GetDevices().GetDevices()
	if len(d) != 1 || d[0].GetName() != "desk" || !d[0].GetOnline() || d[0].GetOs() != "linux" || d[0].GetHostname() != "host-desk" {
		t.Fatalf("devices %v", r)
	}
}

// closed waits for the server to close c.
func closed(t *testing.T, c *wc.Client) {
	t.Helper()
	select {
	case <-c.Done():
	case <-wait.Ctx(t).Done():
		t.Fatal("link stayed open")
	}
}

// TestAttachRules: an Attach that breaks a rule closes the link. Each case
// waits until the server has released the closed link, so the cases never
// add up to the per-credential connection cap.
func TestAttachRules(t *testing.T) {
	f := newFixture(t)
	for name, a := range map[string]*circusv1.Attach{
		"zero":          {MaxSessions: 0},
		"65":            {MaxSessions: 65},
		"string":        {MaxSessions: 1, SdkVersion: strings.Repeat("v", 257)},
		"email":         {MaxSessions: 1, Account: &circusv1.Attach_Account{Email: strings.Repeat("e", 257)}},
		"agent twice":   {MaxSessions: 1, Agents: append(wc.ClaudeInstalled(), wc.ClaudeInstalled()...)},
		"unknown agent": {MaxSessions: 1, Agents: []*circusv1.AgentStatus{{Agent: 99, State: circusv1.AgentStatus_STATE_INSTALLED}}},
		"no agent kind": {MaxSessions: 1, Agents: []*circusv1.AgentStatus{{State: circusv1.AgentStatus_STATE_INSTALLED}}},
		"no state":      {MaxSessions: 1, Agents: []*circusv1.AgentStatus{wc.ClaudeCode(0, "", "1")}},
		"long version":  {MaxSessions: 1, Agents: []*circusv1.AgentStatus{wc.ClaudeCode(circusv1.AgentStatus_STATE_INSTALLED, strings.Repeat("v", 65), "1")}},
		"long error": {MaxSessions: 1, Agents: []*circusv1.AgentStatus{{Agent: circusv1.AgentKind_AGENT_KIND_CLAUDE_CODE,
			State: circusv1.AgentStatus_STATE_FAILED, Error: strings.Repeat("e", 1025)}}},
	} {
		t.Run(name, func(t *testing.T) {
			c := f.dial(0, "boot-a")
			_, err := c.Attach(wait.Ctx(t), a)
			must(t, err)
			closed(t, c)
			f.released()
		})
	}
	t.Run("twice", func(t *testing.T) {
		c := f.dial(0, "boot-a")
		ev := f.attach(c, 1)
		must(t, ev.Unwatch(wait.Ctx(t)))
		f.attach(c, 1)
		closed(t, c)
		f.released()
	})
	t.Run("no boot", func(t *testing.T) {
		c := f.dial(0, "")
		f.attach(c, 1)
		closed(t, c)
		f.released()
	})
	t.Run("long boot", func(t *testing.T) {
		_, err := wc.Dial(wait.Ctx(t), wc.Options{URL: f.srv.URL, Token: f.workers[0].Token, PrincipalID: f.workers[0].Identity.ID, BootID: strings.Repeat("b", 129)})
		if err == nil || !strings.Contains(err.Error(), "BAD_HELLO") {
			t.Fatalf("dial with a long boot id: %v", err)
		}
	})
}

// TestReadOnlyEventConfiguredViewCap: the read-only event a TRANSCRIPT_FULL refusal
// records is held to the service's configured view cap, like the worker's
// events: past it, only the boundary is stored, without its payload.
func TestReadOnlyEventConfiguredViewCap(t *testing.T) {
	f := newFixture(t, func(c *sessions.Config) { c.MaxSessionTranscriptBytes = 1000; c.MaxViewBytes = 64 })
	c, _, epoch := held(t, f)
	wantOk(t, call(t, c, wc.Publish("s1", epoch, 1, &circusv1.PublishEvents_Event{Kind: circusv1.SessionEvent_KIND_ASSISTANT, Json: `"` + strings.Repeat("a", 40) + `"`})), false)
	wantRejected(t, call(t, c, wc.Append("s1", epoch, "", 1, &circusv1.TranscriptEntry{Json: strings.Repeat("x", 2000)})), circusv1.SessionReply_Rejected_CODE_TRANSCRIPT_FULL)
	sess := f.get("s1")
	if sess.State != store.SessionReadOnly {
		t.Fatal("not read-only")
	}
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: "s1", AfterSeq: sess.LastEventSeq - 1, Limit: 1, MaxBytes: 1 << 20})
	must(t, err)
	if len(page.Events) != 1 || page.Events[0].Kind != store.EventKindSessionState || !page.Events[0].Truncated || page.Events[0].Payload != nil {
		t.Fatalf("read-only event past the configured cap %+v", page.Events)
	}
}

// pagedRecoveryStore returns a short first page so the worker API follows
// the continuation path. All later pages come directly from SQLite.
type pagedRecoveryStore struct{ store.Store }

func (s pagedRecoveryStore) Tx(ctx context.Context, fn func(context.Context, store.Ops) error) error {
	return s.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		return fn(ctx, pagedRecoveryOps{tx})
	})
}

type pagedRecoveryOps struct{ store.Ops }

func (s pagedRecoveryOps) GetRecovery(ctx context.Context, f store.Fence) (store.Recovery, error) {
	rec, err := s.Ops.GetRecovery(ctx, f)
	if err == nil && len(rec.Calls) > store.MaxPageSize {
		rec.Calls, rec.CallsTruncated = rec.Calls[:store.MaxPageSize], true
	}
	return rec, err
}

func TestRecoveryLaterPagesFilterByUser(t *testing.T) {
	f := newFixture(t, func(cfg *sessions.Config) { cfg.Store = pagedRecoveryStore{cfg.Store} })
	c, _, epoch := held(t, f)
	ctx, now := t.Context(), ms(f)
	foreign := store.User{ID: "other", Email: "other@example.com", Role: store.RoleUser, CreatedAt: now}
	device := store.Identity{Kind: store.KindDevice, ID: "other-device", Name: "other-device",
		UserID: foreign.ID, MachineID: "other-machine", CreatedAt: now}
	const count = 2*store.MaxPageSize + 1
	must(t, f.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if err := tx.CreateUser(ctx, foreign); err != nil {
			return err
		}
		if err := tx.CreateIdentity(ctx, device); err != nil {
			return err
		}
		for i := range count {
			// Place foreign rows between the first page and subsequent
			// rows of the session's owner.
			at := now
			if i >= store.MaxPageSize {
				at += 2
			}
			for _, row := range []store.Call{
				{CallID: fmt.Sprintf("own-%04d", i), UserID: f.user.ID, DeviceID: f.device.ID, SubmittedAt: at},
				{CallID: fmt.Sprintf("foreign-%04d", i), UserID: foreign.ID, DeviceID: device.ID, SubmittedAt: now + 1},
			} {
				row.SessionID, row.Tool, row.State = "s1", "bash", store.CallAccepted
				row.RequestHash = []byte("hash")
				if err := tx.CreateCall(ctx, row); err != nil {
					return err
				}
			}
		}
		return nil
	}))

	reply := call(t, c, wc.State("s1", epoch, circusv1.GetSessionState_SECTION_CALLS))
	rows := reply.GetState().GetState().GetCalls()
	if len(rows) != count {
		t.Fatalf("recovered %d calls, want %d", len(rows), count)
	}
	for i, row := range rows {
		if want := fmt.Sprintf("own-%04d", i); row.GetCallId() != want {
			t.Fatalf("recovered call %d = %q, want %q", i, row.GetCallId(), want)
		}
	}
}

func TestTakeInputsSelection(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := running(t, f)
	f.workerModels(f.stored(baseProvider), 1, "m", "claude-opus-5-5[1m]")
	f.attach(f.dial(1, "other"), 2)
	otherModel := "claude-opus-5-5[1m]"
	_, err := f.st.SubmitInput(t.Context(), store.Input{InputID: "other-model", ClientMsgID: "other-model", SessionID: "s1", Kind: store.InputUser,
		Text: "other model", Priority: store.InputNormal, CreatedAt: ms(f), Model: &otherModel})
	if !errors.Is(err, store.ErrModelNotOffered) {
		t.Fatalf("model offered only by a different worker: %v", err)
	}
	if got := f.get("s1").Model; got != "m" {
		t.Fatalf("rejected selection changed the session model to %q", got)
	}
	model, effort := "claude-opus-5-5", "medium"
	_, err = f.st.SubmitInput(t.Context(), store.Input{InputID: "select", ClientMsgID: "select", SessionID: "s1", Kind: store.InputUser,
		Text: "select", Priority: store.InputNormal, CreatedAt: ms(f), Model: &model, Effort: &effort})
	must(t, err)
	inputs := call(t, c, wc.TakeInputs("s1", epoch)).GetInputs().GetInputs()
	if len(inputs) != 2 {
		t.Fatalf("inputs %v", inputs)
	}
	for _, in := range inputs {
		if in.GetInputId() == "select" {
			if in.GetModel() != model || in.Effort == nil || *in.Effort != effort {
				t.Fatalf("missing selection: %v", in)
			}
		} else if in.Model != nil || in.Effort != nil {
			t.Fatalf("unexpected selection: %v", in)
		}
	}
}

// A queued session starts under the newly offered model. Its oldest input
// must carry that model too, or pushing it would switch the CLI back.
func TestQueuedInputSelections(t *testing.T) {
	f := newFixture(t)
	c := f.dial(0, "boot")
	events := f.attach(c, 8)
	f.session("s", 0)
	send := func(id string, model, effort *string) store.InputSubmitted {
		t.Helper()
		r, err := f.st.SubmitInput(t.Context(), store.Input{InputID: id, ClientMsgID: id, SessionID: "s",
			Kind: store.InputUser, Text: id, Priority: store.InputNormal, CreatedAt: ms(f), Model: model, Effort: effort})
		must(t, err)
		if r.Created {
			f.svc.Wake("s", circusv1.WorkerEvent_Nudge_REASON_INPUT)
		}
		return r
	}
	unavailable, offered, high, medium := "unavailable", "claude-opus-5-5", "high", "medium"
	send("first", &unavailable, &high)
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	_, err := f.st.SubmitInput(t.Context(), store.Input{InputID: "note", ClientMsgID: "note", SessionID: "s",
		Kind: store.InputNote, Note: "test", Text: "note", Priority: store.InputNormal, CreatedAt: ms(f)})
	must(t, err)
	send("second", nil, nil)
	send("third", &offered, nil)
	offerTo(t, events, "s")
	epoch := acquire(t, c, "s")
	take := func() map[string]*circusv1.SessionReply_Inputs_Input {
		t.Helper()
		inputs := call(t, c, wc.TakeInputs("s", epoch)).GetInputs().GetInputs()
		got := make(map[string]*circusv1.SessionReply_Inputs_Input)
		for _, in := range inputs {
			got[in.GetInputId()] = in
		}
		return got
	}
	got := take()
	if len(got) != 4 || got["note"].Model != nil || got["note"].Effort != nil || got["first"].GetModel() != offered || got["first"].GetEffort() != high ||
		got["second"].GetModel() != offered || got["second"].Effort != nil || got["third"].Effort != nil {
		t.Fatalf("first delivery: %v", got)
	}
	if r := send("first", &unavailable, &high); r.Created || r.Session.Model != offered {
		t.Fatalf("retry reapplied selection: %+v", r)
	}

	// A model-only update followed by an effort-only reset affects both
	// fields of the fourth input while the first batch keeps its values.
	send("fourth", nil, &high)
	send("model-only", &offered, nil)
	send("fifth", nil, &medium)
	got = take()
	if len(got) != 7 || got["first"].GetEffort() != high || got["second"].Effort != nil ||
		got["fourth"].GetModel() != offered || got["fourth"].Effort == nil || *got["fourth"].Effort != medium ||
		got["fifth"].Model != nil || got["fifth"].Effort == nil || *got["fifth"].Effort != medium {
		t.Fatalf("second delivery: %v", got)
	}

	// Lease loss returns unpersisted inputs to pending for redelivery.
	wantOk(t, call(t, c, wc.Release("s", epoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	send("sixth", nil, &medium)
	offerTo(t, events, "s")
	epoch = acquire(t, c, "s")
	if got = take(); len(got) != 8 || got["first"].GetEffort() != high || got["second"].Effort != nil {
		t.Fatalf("redelivery: %v", got)
	}
}

func TestToolApprovalDisplacement(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	call(t, c, wc.TakeInputs("s1", epoch))
	for i := range store.MaxPendingApprovals + 1 {
		req := &circusv1.RequestApproval{ToolUseId: fmt.Sprint("tu", i), Tool: "bash", Device: "desk", MatchKey: fmt.Sprintf("%064x", i)}
		if call(t, c, wc.Op("s1", epoch, req)).GetApproval().GetApprovalId() == "" {
			t.Fatal("missing approval")
		}
	}
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: "s1", Limit: store.MaxPageSize, MaxBytes: store.MaxTranscriptPageBytes})
	must(t, err)
	events := page.Events
	if len(events) < 2 || events[len(events)-2].Kind != store.EventKindApprovalResolved || !strings.Contains(string(events[len(events)-2].Payload), `"kind":"tool","state":"superseded"`) || events[len(events)-1].Kind != store.EventKindApprovalPending {
		t.Fatal("expected tool supersession before the new request")
	}
}
