package storetest

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func testSessionAgentNames(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	main, err := s.CreateSession(ctx, newSession("main", f), store.DefaultMaxSessionsPerUser)
	must(t, err)
	must(t, store.CheckSessionName(main.Session.Name))
	child := func(id, name string) store.Session {
		s := newSession(id, f)
		s.ParentSessionID, s.Name, s.ClientRequestID = main.Session.ID, name, ""
		s.StartDirectory = "/work"
		return s
	}
	create := func(ses store.Session) (store.SessionCreated, error) {
		return s.CreateSession(ctx, ses, store.DefaultMaxSessionsPerUser)
	}
	other := store.Identity{Kind: store.KindDevice, ID: "d2", UserID: f.user.ID, Name: "desktop", MachineID: "m2", CreatedAt: t0}
	must(t, s.CreateIdentity(ctx, other))
	mismatched := child("wrong-device", "red-otter")
	mismatched.DeviceID = other.ID
	_, err = create(mismatched)
	mustIs(t, err, store.ErrInvalid)

	if _, err := create(child("conflict", main.Session.Name)); !errors.Is(err, store.ErrSessionNameTaken) {
		t.Fatalf("create with main's name: %v", err)
	}

	for _, name := range []string{"worktrees", "tmp", "local", "library", "attachments", ".hidden"} {
		_, err := create(child("reserved", name))
		mustIs(t, err, store.ErrInvalid)
	}

	const workers = 3
	var wg sync.WaitGroup
	type draw struct {
		result store.SessionCreated
		err    error
	}
	names := make(chan draw, workers)
	for i := range workers {
		wg.Go(func() {
			result, err := create(newSession(fmt.Sprintf("main-race-%d", i), f))
			names <- draw{result, err}
		})
	}
	wg.Wait()
	close(names)
	seen := map[string]bool{main.Session.Name: true}
	for d := range names {
		must(t, d.err)
		must(t, store.CheckSessionName(d.result.Session.Name))
		if seen[d.result.Session.Name] {
			t.Fatalf("duplicate generated name %q", d.result.Session.Name)
		}
		seen[d.result.Session.Name] = true
	}

	results := make(chan error, workers)
	for i := range workers {
		wg.Go(func() {
			_, err := create(child(fmt.Sprintf("race-%d", i), "quick-fox-42"))
			results <- err
		})
	}
	wg.Wait()
	close(results)
	success := 0
	for err := range results {
		switch {
		case err == nil:
			success++
		case !errors.Is(err, store.ErrSessionNameTaken):
			t.Fatal(err)
		}
	}
	if success != 1 {
		t.Fatalf("created %d agents with the same name", success)
	}
	first, err := s.GetAgentSession(ctx, main.Session.ID, "quick-fox-42", t0)
	must(t, err)
	must(t, s.MarkSessionDeleting(ctx, first.ID, t0))
	must(t, s.DeleteSession(ctx, first.ID, t0))
	if _, err := create(child("after-delete", "quick-fox-42")); !errors.Is(err, store.ErrSessionNameTaken) {
		t.Fatalf("name reused after deletion: %v", err)
	}

	cascade, err := create(child("cascade", "blue-otter"))
	must(t, err)
	must(t, s.MarkSessionDeleting(ctx, main.Session.ID, t0))
	must(t, s.DeleteSession(ctx, main.Session.ID, t0))
	if _, err := s.GetSessionIncludingDeleting(ctx, cascade.Session.ID, t0); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("child remained after cascade: %v", err)
	}
}

func testAgentNoteDeliveryBatch(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	for i := range store.MaxOpenInputs + 1 {
		in := newInput("main", i)
		in.Kind, in.Note, in.Priority = store.InputNote, "agent_stopped", store.InputNormal
		submit(t, s, in)
	}
	fence := acquire(t, s, "main", f.worker.ID, "b1", t0+100)
	batch, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "agent note batch size", len(batch), store.MaxOpenInputs)
	report(t, s, fence, store.TurnReport{Phase: store.TurnStarted, Origin: store.TurnFromInput, LocalSeq: 1, At: t0 + 101})
	ended := report(t, s, fence, store.TurnReport{Phase: store.TurnEnded, Outcome: store.TurnCompleted, LocalSeq: 1, At: t0 + 102})
	mustEqual(t, "pending notes need another take after the turn", ended.PendingInputs, true)
}

func testAgentFast(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	main := newSession("fast-main", f)
	main.Speed = "fast"
	created, err := s.CreateSession(ctx, main, store.DefaultMaxSessionsPerUser)
	must(t, err)
	mustEqual(t, "initial main speed", created.Session.EffectiveSpeed, ptr("fast"))
	create := func(name, fast string) store.Fence {
		t.Helper()
		child := newSession(name, f)
		child.ClientRequestID, child.ParentSessionID, child.Name = "", "main", name
		child.StartDirectory = "/work"
		child.Speed = fast
		created, err := s.CreateSession(ctx, child, store.DefaultMaxSessionsPerUser)
		must(t, err)
		mustEqual(t, "created fast config", created.Session.Speed, fast)
		mustEqual(t, "initial fast state", created.Session.AgentInfo.Speed, nil)
		mustEqual(t, "stored fast config", getSession(t, s, child.ID).Speed, fast)
		return acquire(t, s, child.ID, f.worker.ID, "b1", t0+1)
	}
	fast := create("fast-agent", "fast")
	regular := create("regular-agent", "standard")
	on := &store.FastState{State: "fast"}
	off := &store.FastState{State: "standard"}
	reason := "< &" + strings.Repeat("é", 30) + "!"
	cooldown := &store.FastState{State: "standard", Reason: reason}
	turns := []struct {
		fence    store.Fence
		seq      int64
		reported *store.FastState
		stored   *store.FastState
		fastLine string
	}{
		{fast, 1, on, on, ""},
		{fast, 2, off, off, "<speed>standard</speed>\n"},
		{fast, 3, cooldown, cooldown, "<speed>standard (" + reason + ")</speed>\n"},
		{fast, 4, nil, cooldown, ""},
		{regular, 1, off, nil, ""},
		{regular, 2, &store.FastState{}, nil, ""},
	}
	for i, turn := range turns {
		fence := at(turn.fence, t0+2+int64(i))
		report(t, s, fence, store.TurnReport{LocalSeq: turn.seq, Phase: store.TurnStarted, Speed: off})
		if i == 0 {
			mustEqual(t, "STARTED ignores fast state", getSession(t, s, fence.SessionID).AgentInfo.Speed, nil)
			_, err := s.ReportTurn(ctx, fence, store.TurnReport{LocalSeq: turn.seq, Phase: store.TurnEnded, Outcome: store.TurnCompleted,
				At: fence.Now, Speed: &store.FastState{State: "standard", Reason: "\xff"}})
			mustIs(t, err, store.ErrInvalid)
		}
		ended := report(t, s, fence, store.TurnReport{LocalSeq: turn.seq, Phase: store.TurnEnded, Speed: turn.reported})
		mustEqual(t, "note inserted", ended.AgentNoteInserted, true)
		mustEqual(t, "state at end", ended.Session.AgentInfo.Speed, turn.stored)
		stored, err := s.GetAgentSession(ctx, "main", fence.SessionID, fence.Now)
		must(t, err)
		mustEqual(t, "stored fast state", stored.AgentInfo.Speed, turn.stored)
	}
	duplicate := report(t, s, at(fast, t0+9), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Speed: off})
	mustEqual(t, "duplicate", duplicate.Duplicate, true)
	mustEqual(t, "duplicate preserves current fast state", duplicate.Session.AgentInfo.Speed, cooldown)

	late := create("late-agent", "fast")
	report(t, s, at(late, t0+10), store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	report(t, s, at(late, t0+11), store.TurnReport{LocalSeq: 2, Phase: store.TurnStarted})
	report(t, s, at(late, t0+12), store.TurnReport{LocalSeq: 2, Phase: store.TurnEnded, Speed: on})
	ended := report(t, s, at(late, t0+13), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Speed: off})
	mustEqual(t, "late ENDED preserves interrupted outcome", ended.Turn.Outcome, store.TurnInterrupted)
	mustEqual(t, "late ENDED preserves current fast state", getSession(t, s, late.SessionID).AgentInfo.Speed, on)
	parent := acquire(t, s, "main", f.worker.ID, "b1", t0+14)
	notes, err := s.TakeInputs(ctx, parent)
	must(t, err)
	mustEqual(t, "note count", len(notes), len(turns)+2)
	for i, turn := range turns {
		mustEqual(t, "note category", notes[i].Note, "agent_stopped")
		want := fmt.Sprintf("<agent-notification>\n<name>%s</name>\n<status>completed</status>\n%s<result></result>\n</agent-notification>",
			turn.fence.SessionID, turn.fastLine)
		mustEqual(t, "note text", notes[i].Text, want)
	}
	mustEqual(t, "interrupted note category", notes[len(turns)].Note, "agent_stopped")
	mustEqual(t, "interrupted note text", notes[len(turns)].Text,
		"<agent-notification>\n<name>late-agent</name>\n<status>interrupted</status>\n<result></result>\n</agent-notification>")
}

func testAgentStartingInputConsumesBusySlot(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")

	child := func(id string) store.Session {
		c := newSession(id, f)
		c.ClientRequestID, c.ParentSessionID, c.Name = "", "main", id
		c.StartDirectory = "/work"
		return c
	}
	create := func(c store.Session) {
		t.Helper()
		must(t, errOf(s.CreateSession(ctx, c, store.DefaultMaxSessionsPerUser)))
	}
	idle, started := child("idle"), child("starting")
	create(idle)
	create(started)
	input := newInput(started.ID, 1)
	must(t, errOf(s.SendAgentInput(ctx, started, "main", input, false)))
	for i := range store.MaxBusyAgents - 1 {
		queued := child(fmt.Sprintf("queued-%d", i))
		create(queued)
		submit(t, s, newInput(queued.ID, 1))
	}
	fence := acquire(t, s, started.ID, f.worker.ID, "b1", t0+100)
	mustEqual(t, "acquired before STARTED", getSession(t, s, started.ID).State, store.SessionIdle)
	checkLimit := func() {
		t.Helper()
		mustAgentLimit(t, errOf(s.CreateSession(ctx, child("blocked"), store.DefaultMaxSessionsPerUser)), "The main session has reached its limit of 8 busy agents.")
		mustIs(t, errOf(s.SendAgentInput(ctx, idle, "main", newInput(idle.ID, 1), false)), store.ErrLimit)
	}
	checkLimit()
	must(t, errOf(s.TakeInputs(ctx, fence)))
	checkLimit()
	report(t, s, fence, store.TurnReport{Phase: store.TurnStarted, Origin: store.TurnFromInput, LocalSeq: 1, At: t0 + 101})
	report(t, s, fence, store.TurnReport{Phase: store.TurnEnded, Outcome: store.TurnCompleted, LocalSeq: 1, At: t0 + 102,
		Persisted: store.TurnPersisted{InputIDs: []string{input.InputID}}})
	must(t, errOf(s.SendAgentInput(ctx, idle, "main", newInput(idle.ID, 1), false)))
}

func testHeldLedgerNoteDoesNotConsumeAgentBusySlot(t *testing.T, b Backend) {
	for _, operation := range []string{"create", "send"} {
		t.Run(operation, func(t *testing.T) {
			s, _ := open(t, b)
			f := seed(t, s)
			ctx := t.Context()
			createSession(t, s, f, "main")
			create := func(name string) store.Session {
				t.Helper()
				child := newSession(name, f)
				child.ClientRequestID, child.ParentSessionID, child.Name = "", "main", name
				child.StartDirectory = "/work"
				created, err := s.CreateSession(ctx, child, store.DefaultMaxSessionsPerUser)
				must(t, err)
				return created.Session
			}
			idle := create("idle-with-ledger-note")
			for i := range store.MaxBusyAgents - 1 {
				submit(t, s, newInput(create(fmt.Sprintf("queued-%d", i)).ID, 1))
			}
			if operation == "send" {
				submit(t, s, newInput(create("eighth").ID, 1))
			}

			note := newInput(idle.ID, 1)
			note.Kind, note.Note, note.Deferred = store.InputNote, "ledger_merged", true
			submit(t, s, note)
			mustEqual(t, "held note leaves the agent idle", getSession(t, s, idle.ID).State, store.SessionIdle)
			if operation == "create" {
				create("eighth")
				return
			}
			mustIs(t, errOf(s.SendAgentInput(ctx, idle, "main", newInput(idle.ID, 2), false)), store.ErrLimit)
			mustEqual(t, "rejected send leaves the agent idle", getSession(t, s, idle.ID).State, store.SessionIdle)
		})
	}
}

func testArchivedAgentNoteDoesNotScheduleUnleasedMain(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, true, t0+1))
	child := store.Session{ID: "child", Name: "child", ParentSessionID: "main"}
	ready, err := recordLaunchFailure(t, s, f, child, t0+2)
	must(t, err)
	mustEqual(t, "held note is ineligible", ready, false)
	main := getSession(t, s, "main")
	mustEqual(t, "archived main stays idle after the note is written", main.State, store.SessionIdle)
	mustEqual(t, "no turn before unarchiving", main.TurnCount, int64(0))
	lease, err := s.GetLease(ctx, main.ID)
	must(t, err)
	mustEqual(t, "no lease before unarchiving", lease.Epoch, int64(0))

	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, false, t0+3))
	mustEqual(t, "unarchiving queues the held note", getSession(t, s, "main").State, store.SessionQueued)
	fence := acquire(t, s, "main", f.worker.ID, "b1", t0+4)
	taken, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "held note is now an input", len(taken), 1)
	mustEqual(t, "input category", taken[0].Note, "agent_stopped")
	report(t, s, fence, store.TurnReport{Phase: store.TurnStarted, Origin: store.TurnFromInput, LocalSeq: 1, At: t0 + 5})
	mustEqual(t, "first turn starts after unarchiving", getSession(t, s, "main").TurnCount, int64(1))
}

func testAgentAcceptedEventEscaping(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	c := newSession("escaping", f)
	c.ClientRequestID, c.ParentSessionID, c.Name = "", "main", "escaping"
	c.StartDirectory = "/work"
	must(t, errOf(s.CreateSession(ctx, c, store.DefaultMaxSessionsPerUser)))
	in := newInput(c.ID, 1)
	in.Text = strings.Repeat(`"<&\é`, store.MaxInputTextBytes/6)
	const sender = "careful-otter"
	submitted, err := s.SendAgentInput(ctx, c, sender, in, false)
	must(t, err)
	mustEqual(t, "input preserves full text", submitted.Input.Text, in.Text)
	page, err := s.ReadEvents(ctx, store.EventFilter{SessionID: c.ID, Limit: 10, MaxBytes: store.MaxTranscriptPageBytes})
	must(t, err)
	for _, event := range page.Events {
		if event.Kind != store.EventKindInputAccepted {
			continue
		}
		var body struct {
			Text, Sender string
			Truncated    bool `json:"text_truncated"`
		}
		must(t, json.Unmarshal(event.Payload, &body))
		text, marked := strings.CutSuffix(body.Text, "\n[truncated]")
		if !marked || event.Truncated || len(event.Payload) > store.MaxEventPayloadBytes || !body.Truncated ||
			body.Sender != sender || len(text) == 0 || len(text) >= len(in.Text) || !strings.HasPrefix(in.Text, text) {
			t.Fatalf("unexpected accepted body of %d bytes: sender %q, text %d, truncated %t", len(event.Payload), body.Sender, len(text), body.Truncated)
		}
		return
	}
	t.Fatal("missing accepted event")
}

func recordLaunchFailure(t *testing.T, s store.Store, f fixture, agent store.Session, at int64) (bool, error) {
	t.Helper()
	child := newSession(agent.ID, f)
	child.Name, child.ParentSessionID, child.StartDirectory, child.ClientRequestID = agent.Name, agent.ParentSessionID, "/work", ""
	_, err := s.CreateSession(t.Context(), child, store.DefaultMaxSessionsPerUser)
	must(t, err)
	ctx := t.Context()
	fence := acquire(t, s, child.ID, f.worker.ID, "b1", at)
	must(t, errOf(s.AppendEvents(ctx, child.ID, &store.EventPublish{Fence: fence, BatchSeq: 1},
		[]store.EventInput{{Kind: "ERROR", At: at, Payload: []byte(`{"message":"failed","scope":"start"}`)}}, store.DefaultMaxViewBytes)))
	must(t, errOf(s.ReleaseLease(ctx, fence)))
	return s.RecordAgentStartFailure(ctx, child, fence.Epoch, at)
}

// An agent's turn that failed names its own error, not one of a step that
// failed inside it and went on; a step's error alone is no launch failure.
func testAgentStepErrorIsNotTheTurnsProblem(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	agent := func(name string) store.Fence {
		t.Helper()
		child := newSession(name, f)
		child.Name, child.ParentSessionID, child.StartDirectory, child.ClientRequestID = name, "main", "/work", ""
		_, err := s.CreateSession(ctx, child, store.DefaultMaxSessionsPerUser)
		must(t, err)
		return acquire(t, s, child.ID, f.worker.ID, "b1", t0+1)
	}
	publish := func(fence store.Fence, payloads ...string) {
		t.Helper()
		var events []store.EventInput
		for _, p := range payloads {
			events = append(events, store.EventInput{Kind: "ERROR", At: fence.Now, Payload: []byte(p)})
		}
		must(t, errOf(s.AppendEvents(ctx, fence.SessionID, &store.EventPublish{Fence: fence, BatchSeq: 1}, events, store.DefaultMaxViewBytes)))
	}
	failed := agent("failed-agent")
	report(t, s, at(failed, t0+2), store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	publish(at(failed, t0+3), `{"message":"the turn's failure","scope":"turn"}`, `{"message":"a step's failure","scope":"step"}`)
	ended := report(t, s, at(failed, t0+4), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnError})
	mustEqual(t, "note inserted", ended.AgentNoteInserted, true)

	// Released with ERROR before any turn, its only error a step's: no launch failure.
	stepOnly := agent("step-agent")
	publish(at(stepOnly, t0+5), `{"message":"a step's failure","scope":"step"}`)
	must(t, errOf(s.ReleaseLease(ctx, at(stepOnly, t0+6))))
	inserted, err := s.RecordAgentStartFailure(ctx, getSession(t, s, stepOnly.SessionID), stepOnly.Epoch, t0+6)
	must(t, err)
	mustEqual(t, "no launch failure from a step's error", inserted, false)

	parent := acquire(t, s, "main", f.worker.ID, "b1", t0+8)
	notes, err := s.TakeInputs(ctx, parent)
	must(t, err)
	mustEqual(t, "note count", len(notes), 1)
	mustEqual(t, "note text", notes[0].Text,
		"<agent-notification>\n<name>failed-agent</name>\n<status>error</status>\n<result>the turn's failure</result>\n</agent-notification>")
}

func testAgentNoteBacklog(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	record := func(i int) {
		t.Helper()
		c := store.Session{ID: fmt.Sprintf("agent-%d", i), Name: fmt.Sprintf("agent-%d", i), ParentSessionID: "main"}
		inserted, err := recordLaunchFailure(t, s, f, c, t0+int64(i))
		must(t, err)
		mustEqual(t, "inserts deliverable notes", inserted, true)
	}
	record(0)
	first := 1
	if b.LargeFixtures != nil && b.LargeFixtures.AgentNotes != nil {
		// The first submission queues the parent. Fill to just below the cap
		// before submitting the cap-reaching note and four that trigger folding.
		b.LargeFixtures.AgentNotes(t, s, "main", t0, first, 255)
		first = 255
	}
	for i := first; i < 260; i++ {
		record(i)
	}
	n, err := s.CountNotesSinceUserInput(ctx, "main")
	must(t, err)
	mustEqual(t, "agent backlog does not count against ledger", n, 0)
	fence := acquire(t, s, "main", f.worker.ID, "b1", t0+500)
	var count int
	var summary string
	for batches := int64(1); batches <= 9; batches++ {
		fence.Now++
		inputs, err := s.TakeInputs(ctx, fence)
		must(t, err)
		if len(inputs) == 0 {
			break
		}
		count += len(inputs)
		marks := store.TurnPersisted{}
		for _, input := range inputs {
			marks.InputIDs = append(marks.InputIDs, input.InputID)
			if strings.HasPrefix(input.Text, "Older agent notifications") {
				if summary != "" {
					t.Fatal("multiple summaries")
				}
				summary = input.Text
			}
		}
		report(t, s, fence, store.TurnReport{Phase: store.TurnStarted, Origin: store.TurnFromInput, LocalSeq: batches, At: fence.Now})
		report(t, s, fence, store.TurnReport{Phase: store.TurnEnded, Outcome: store.TurnCompleted, LocalSeq: batches, At: fence.Now, Persisted: marks})
	}
	mustEqual(t, "bounded pending notes", count, 256)
	for i := range 5 {
		if !strings.Contains(summary, fmt.Sprintf("agent-%d: start_failed", i)) {
			t.Fatalf("missing folded outcome in %q", summary)
		}
	}
}

func testArchivedAgentNoteBatchIncludesStarter(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	record := func(i int, at int64, wantReady bool) {
		t.Helper()
		child := store.Session{ID: fmt.Sprintf("held-%d", i), Name: fmt.Sprintf("held-%d", i), ParentSessionID: "main"}
		ready, err := recordLaunchFailure(t, s, f, child, at)
		must(t, err)
		mustEqual(t, "notification is eligible to start a turn", ready, wantReady)
	}
	record(0, t0+1, true)
	mustEqual(t, "note schedules an unleased session", getSession(t, s, "main").State, store.SessionQueued)
	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, true, t0+2))
	mustEqual(t, "archiving withdraws a note-only queue entry", getSession(t, s, "main").State, store.SessionIdle)
	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, false, t0+3))
	mustEqual(t, "unarchiving queues the same note", getSession(t, s, "main").State, store.SessionQueued)
	must(t, s.SetSessionsArchived(ctx, f.user.ID, []string{"main"}, true, t0+4))
	for i := 1; i <= store.MaxOpenInputs; i++ {
		record(i, t0+4+int64(i), false)
	}
	fence := acquire(t, s, "main", f.worker.ID, "b1", t0+100)
	taken, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "archive does not take notes alone", len(taken), 0)
	starter := newInput("main", 3)
	submit(t, s, starter)
	taken, err = s.TakeInputs(ctx, at(fence, t0+103))
	must(t, err)
	mustEqual(t, "one bounded batch", len(taken), store.MaxOpenInputs)
	marks := store.TurnPersisted{}
	started := false
	for _, in := range taken {
		marks.InputIDs = append(marks.InputIDs, in.InputID)
		mustEqual(t, "archive is not stored with inputs", in.Deferred, false)
		started = started || in.InputID == starter.InputID
	}
	mustEqual(t, "batch includes the turn starter", started, true)

	report(t, s, fence, store.TurnReport{Phase: store.TurnStarted, Origin: store.TurnFromInput, LocalSeq: 1, At: t0 + 104})
	must(t, s.PatchSessionRecords(ctx, at(fence, t0+105), store.RecordsPatch{Persisted: marks}))
	submit(t, s, newInput("main", 1))
	taken, err = s.TakeInputs(ctx, at(fence, t0+106))
	must(t, err)
	mustEqual(t, "a normal input in a running turn takes no held notes", len(taken), 1)

	now := newInput("main", 2)
	now.Priority = store.InputNow
	submit(t, s, now)
	taken, err = s.TakeInputs(ctx, at(fence, t0+107))
	must(t, err)
	mustEqual(t, "NOW inputs take held notes into the next turn", len(taken), 4)
	mustEqual(t, "the earlier delivery keeps its position", taken[0].InputID, newInput("main", 1).InputID)
	mustEqual(t, "both remaining notes precede the new starter", taken[1].Note == "agent_stopped" && taken[2].Note == "agent_stopped", true)
	mustEqual(t, "the new starter follows its notes", taken[3].InputID, now.InputID)
}
