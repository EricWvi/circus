package storetest

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func testSessionRead(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seedProjects(t, s)
	owner := f.user.ID
	for _, id := range []string{"a", "deleting", "empty"} {
		createSession(t, s, f.fixture, id)
	}
	must(t, errOf(s.CreateProject(ctx, newProject("bob-project", f.bob.ID, "Bob"))))
	foreign := newSession("foreign", f.fixture)
	foreign.ProjectID, foreign.UserID, foreign.DefaultDeviceID = "bob-project", f.bob.ID, "d9"
	must(t, errOf(s.CreateSession(ctx, foreign, nil, 100)))
	must(t, s.MarkSessionDeleting(ctx, "deleting", t0+1))
	ids := []string{"a", "empty"}
	must(t, s.SetSessionsArchived(ctx, owner, ids, true, t0+2))
	acquire(t, s, "a", "w1", "b1", t0+2)
	must(t, MakeReadOnly(ctx, s, "a", t0+3))

	appendEvent := func(kind string) {
		t.Helper()
		must(t, errOf(s.AppendEvents(ctx, "a", nil, []store.EventInput{{Kind: kind, At: t0 + 4}}, store.DefaultMaxViewBytes)))
	}
	for _, kind := range []string{"USER", "TURN_STARTED", "RESULT", "USER", "TURN_STARTED", "RESULT"} {
		appendEvent(kind)
	}
	a := getSession(t, s, "a")
	empty := getSession(t, s, "empty")
	mustEqual(t, "new session read position", a.ReadSeq, int64(0))
	must(t, s.SetSessionsRead(ctx, owner, ids, true))
	a.ReadSeq = 6
	mustEqual(t, "already-read session advances", getSession(t, s, "a"), a)

	for _, invalid := range []string{"foreign", "deleting", "missing"} {
		must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			mustIs(t, tx.SetSessionsRead(ctx, owner, []string{"a", invalid}, false), store.ErrNotFound)
			return nil
		}))
		mustEqual(t, "batch was atomic for "+invalid, getSession(t, s, "a"), a)
	}

	must(t, s.SetSessionsRead(ctx, owner, ids, false))
	a.Unread, a.ReadSeq = true, 4
	empty.Unread = true
	mustEqual(t, "position before last turn and other fields preserved", getSession(t, s, "a"), a)
	mustEqual(t, "no turn", getSession(t, s, "empty"), empty)
	appendEvent("TURN_STARTED")
	a = getSession(t, s, "a")
	must(t, s.SetSessionsRead(ctx, owner, ids, false))
	mustEqual(t, "already unread keeps the same position", getSession(t, s, "a"), a)
	must(t, s.SetSessionsRead(ctx, owner, ids, true))
	a.Unread, a.ReadSeq = false, a.LastEventSeq
	mustEqual(t, "read advances to the last event and preserves all other fields", getSession(t, s, "a"), a)

	mustIs(t, s.SetSessionsRead(ctx, owner, nil, false), store.ErrInvalid)
	mustIs(t, s.SetSessionsRead(ctx, owner, []string{"a", "a"}, false), store.ErrInvalid)
	mustIs(t, s.SetSessionsRead(ctx, owner, []string{strings.Repeat("s", store.MaxIDBytes+1)}, false), store.ErrInvalid)
	batch := make([]string, store.MaxSessionBatch+1)
	for i := range batch {
		batch[i] = fmt.Sprintf("missing-%d", i)
	}
	mustIs(t, s.SetSessionsRead(ctx, owner, batch[:store.MaxSessionBatch], false), store.ErrNotFound)
	mustIs(t, s.SetSessionsRead(ctx, owner, batch, false), store.ErrInvalid)
}

func testSessionUnreadEvents(t *testing.T, b Backend) {
	run := func(name string, check func(*testing.T, store.Store, store.Fence)) {
		t.Run(name, func(t *testing.T) {
			s, _ := open(t, b)
			f := seed(t, s)
			createSession(t, s, f, "s1")
			_, err := s.AppendEvents(t.Context(), "s1", nil, []store.EventInput{{Kind: "USER", At: t0}}, store.DefaultMaxViewBytes)
			must(t, err)
			must(t, s.SetSessionsRead(t.Context(), f.user.ID, []string{"s1"}, true))
			fence := acquire(t, s, "s1", "w1", "b1", t0)
			check(t, s, fence)
		})
	}
	start := func(t *testing.T, s store.Store, f store.Fence, seq int64) {
		t.Helper()
		report(t, s, f, store.TurnReport{LocalSeq: seq, Phase: store.TurnStarted, Origin: store.TurnFromCLI})
	}
	for _, outcome := range []store.TurnOutcome{store.TurnCompleted, store.TurnError, store.TurnStopped, store.TurnInterrupted} {
		run(string(outcome), func(t *testing.T, s store.Store, f store.Fence) {
			start(t, s, f, 1)
			checkUnread(t, s, false, 1)
			end := store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: outcome, At: t0 + 1}
			mustIs(t, s.Tx(t.Context(), func(ctx context.Context, tx store.Ops) error {
				must(t, errOf(tx.ReportTurn(ctx, f, end)))
				checkUnread(t, tx, true, 1)
				return errRollback
			}), errRollback)
			checkUnread(t, s, false, 1)
			must(t, errOf(s.ReportTurn(t.Context(), f, end)))
			checkUnread(t, s, true, 1)
			must(t, s.SetSessionsRead(t.Context(), "u1", []string{"s1"}, true))
			seq := getSession(t, s, "s1").LastEventSeq
			must(t, errOf(s.ReportTurn(t.Context(), f, end)))
			checkUnread(t, s, false, seq)
		})
	}
	run("lease-loss", func(t *testing.T, s store.Store, f store.Fence) {
		start(t, s, f, 1)
		must(t, errOf(s.ExpireLeases(t.Context(), t0+ttl, 10)))
		checkUnread(t, s, true, 1)
	})
	run("successor-turn", func(t *testing.T, s store.Store, f store.Fence) {
		start(t, s, f, 1)
		start(t, s, f, 2)
		checkUnread(t, s, true, 1)
	})
	run("mirror-failure", func(t *testing.T, s store.Store, f store.Fence) {
		start(t, s, f, 1)
		start(t, s, f, 2)
		must(t, s.SetSessionsRead(t.Context(), "u1", []string{"s1"}, true))
		seq := getSession(t, s, "s1").LastEventSeq
		// A late report can break the session without closing a turn.
		must(t, errOf(s.ReportTurn(t.Context(), f, store.TurnReport{
			LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnError, At: t0 + 1, TranscriptIncomplete: true,
		})))
		mustEqual(t, "broken", getSession(t, s, "s1").State, store.SessionBroken)
		checkUnread(t, s, true, seq)
		must(t, s.SetSessionsRead(t.Context(), "u1", []string{"s1"}, true))
		checkUnread(t, s, false, seq)
	})
	run("corrupt-pack", func(t *testing.T, s store.Store, f store.Fence) {
		ctx := t.Context()
		must(t, errOf(s.ReleaseLease(ctx, f)))
		key := store.LibraryObjectKey{UserID: "u1", SHA256: strings.Repeat("a", 64)}
		must(t, errOf(s.StageLibraryObject(ctx, store.LibraryObject{LibraryObjectKey: key, Encoding: store.LibraryRaw, Size: 1, StoredSize: 1}, t0)))
		snapshot := store.ColdSession{ID: "s1", UserID: "u1", Stage: store.StorageActive, LastActivityAt: t0, LastEventSeq: 1, LeaseEpoch: f.Epoch}
		packed, err := s.PackSession(ctx, snapshot, key, 1, t0, false)
		must(t, err)
		mustEqual(t, "packed", packed, true)
		checkUnread(t, s, false, 1)
		snapshot.Stage, snapshot.Pack = store.StoragePacked, key.SHA256
		broken, err := s.BreakSessionPack(ctx, snapshot, t0+1)
		must(t, err)
		mustEqual(t, "broke pack", broken, true)
		checkUnread(t, s, true, 1)
	})
	for _, approval := range []store.Approval{newApproval("approval", "deploy"), newQuestion("question", "tool-use", t0+1)} {
		run(approval.ApprovalID, func(t *testing.T, s store.Store, f store.Fence) {
			ctx := t.Context()
			requested, err := s.RequestApproval(ctx, f, approval)
			must(t, err)
			mustEqual(t, "approval created", requested.Created, true)
			checkUnread(t, s, true, 1)
			must(t, s.SetSessionsRead(ctx, "u1", []string{"s1"}, true))
			approval.ApprovalID += "-duplicate"
			requested, err = s.RequestApproval(ctx, f, approval)
			must(t, err)
			mustEqual(t, "approval deduplicated", requested.Created, false)
			checkUnread(t, s, false, 1)
			resolved, err := s.ResolveApproval(ctx, store.ApprovalResolution{
				ApprovalID: requested.Approval.ApprovalID, Approve: true, At: t0 + 10, GrantExpiresAt: t0 + 100,
				Input: store.Input{InputID: "answer", Text: "The user's response"},
			})
			must(t, err)
			mustEqual(t, "approval resolved", resolved.Changed, true)
			checkUnread(t, s, false, 1)
		})
	}
	run("user-message", func(t *testing.T, s store.Store, f store.Fence) {
		submit(t, s, newInput(f.SessionID, 1))
		must(t, errOf(s.AppendEvents(t.Context(), f.SessionID, nil, []store.EventInput{{Kind: "USER", At: t0 + 1}}, store.DefaultMaxViewBytes)))
		checkUnread(t, s, false, 1)
	})
}

func checkUnread(t *testing.T, s store.Ops, unread bool, seq int64) {
	t.Helper()
	got := getSession(t, s, "s1")
	mustEqual(t, "unread", got.Unread, unread)
	mustEqual(t, "read position", got.ReadSeq, seq)
}

// testSessionReadUnaffected exercises operations that can change a session
// or append view events while leaving its read position alone.
func testSessionReadUnaffected(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	const id, taskID = "s1", "task"
	createSession(t, s, f, id)
	fence := acquire(t, s, id, f.worker.ID, "b1", t0)
	appendEntries(t, s, fence, "", 1, entry("entry", `{"type":"assistant"}`))
	must(t, s.PatchSessionRecords(ctx, fence, store.RecordsPatch{BgTasksStarted: []store.BgTask{{TaskID: taskID, Kind: "local_bash"}}}))
	must(t, errOf(s.AppendEvents(ctx, id, &store.EventPublish{Fence: fence, BatchSeq: 1},
		[]store.EventInput{{Kind: "BGTASK_STARTED", At: t0, Payload: []byte(`{"task_id":"task"}`)}}, store.DefaultMaxViewBytes)))
	ids := []string{id}
	must(t, s.SetSessionsRead(ctx, f.user.ID, ids, true))
	before := getSession(t, s, id)
	mustEqual(t, "fixture has a nonzero read position", before.ReadSeq, int64(1))
	check := func(operation string) store.Session {
		t.Helper()
		got, err := s.GetSessionIncludingDeleting(ctx, id, t0)
		must(t, err)
		mustEqual(t, operation+" unread", got.Unread, false)
		mustEqual(t, operation+" read position", got.ReadSeq, before.ReadSeq)
		mustEqual(t, operation+" idle without a new turn", got.State, store.SessionIdle)
		mustEqual(t, operation+" turn count", got.TurnCount, before.TurnCount)
		return got
	}

	check("initial session")
	must(t, s.PatchSessionRecords(ctx, at(fence, t0+1), store.RecordsPatch{BgTasksEnded: []string{taskID}}))
	must(t, errOf(s.AppendEvents(ctx, id, &store.EventPublish{Fence: at(fence, t0+1), BatchSeq: 2},
		[]store.EventInput{{Kind: "BGTASK_ENDED", At: t0 + 1, Payload: []byte(`{"task_id":"task","status":"completed"}`)}}, store.DefaultMaxViewBytes)))
	mustEqual(t, "background task end published", check("background task ended").LastEventSeq, int64(2))
	rec, err := s.GetSessionRecords(ctx, at(fence, t0+1), records(store.RecordBgTasks))
	must(t, err)
	mustEqual(t, "background task removed", len(rec.BgTasks), 0)
	must(t, errOf(s.ReleaseLease(ctx, at(fence, t0+2))))

	must(t, s.SetSessionsArchived(ctx, f.user.ID, ids, true, t0+3))
	mustEqual(t, "archive timestamp", check("archive").ArchivedAt, t0+3)
	must(t, s.SetSessionsArchived(ctx, f.user.ID, ids, false, t0+4))
	mustEqual(t, "unarchive timestamp", check("unarchive").UnarchivedAt, t0+4)
	must(t, s.SetSessionTitle(ctx, id, "New title"))
	mustEqual(t, "new title", check("rename").Title, "New title")

	paths, err := s.ReadPackSubpaths(ctx, id)
	must(t, err)
	stage := func(hash string, now int64) store.LibraryObjectKey {
		t.Helper()
		key := store.LibraryObjectKey{UserID: f.user.ID, SHA256: strings.Repeat(hash, 64)}
		must(t, errOf(s.StageLibraryObject(ctx, store.LibraryObject{LibraryObjectKey: key, Encoding: store.LibraryRaw, Size: 1, StoredSize: 1}, now)))
		return key
	}
	candidate := func(stage store.StorageStage) store.ColdSession {
		t.Helper()
		rows, err := s.ListColdCandidates(ctx, stage, t0+10, nil, 10)
		must(t, err)
		mustEqual(t, "one eligible cold candidate", len(rows), 1)
		return rows[0]
	}
	packed, err := s.PackSession(ctx, candidate(store.StorageActive), stage("a", t0+5), 1, t0+5, false)
	must(t, err)
	mustEqual(t, "packed", packed, true)
	mustEqual(t, "packed stage", check("pack").StorageStage, store.StoragePacked)
	cleared, err := s.ClearSessionPack(ctx, candidate(store.StoragePacked), stage("b", t0+6), 1, t0+6, paths)
	must(t, err)
	mustEqual(t, "cleared", cleared, true)
	mustEqual(t, "cleared stage", check("clear").StorageStage, store.StorageCleared)

	ledger := newSessionLedger(id, f)
	ledger.State, ledger.Path = store.SessionLedgerReady, "/snap"
	must(t, s.CreateSessionLedger(ctx, ledger))
	changeset := newChangeset("changeset", ledger.ProjectID, t0+7)
	changeset.OpenerWorkerID, changeset.SessionID = "", id
	must(t, s.CreateLedgerChangeset(ctx, changeset))
	discarded, err := s.DiscardLedgerChangeset(ctx, changeset.ID, "discarded by user", true, t0+8)
	must(t, err)
	mustEqual(t, "changeset discarded", discarded, true)
	mustEqual(t, "ledger change published", check("ledger change").LastEventSeq, int64(3))

	must(t, s.MarkSessionDeleting(ctx, id, t0+9))
	mustEqual(t, "deleting", check("mark deleting").Deleting, true)
}
