package ledgersnaps

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
)

func memoryFixture(t *testing.T, ops func(store.LedgerOps) store.LedgerOps) *fixture {
	t.Helper()
	f := newFixture(t)
	f.stop()
	var st store.LedgerOps = f.st
	if ops != nil {
		st = ops(st)
	}
	var err error
	f.memory, err = ledger.NewRepository(f.dbPath, st, store.MemoryKind, nil, nil)
	check(t, err)
	t.Cleanup(func() { check(t, f.memory.Close(context.Background())) })
	f.m = New(Config{Store: f.st, Ledger: f.ledger, Memory: f.memory, Submit: f.dev.submit,
		Online: f.dev.isOnline, Slots: f.slots})
	return f
}

func (f *fixture) createMemory(workspace, withLedger bool) store.Session {
	f.t.Helper()
	ctx := f.t.Context()
	res, err := f.st.CreateSession(ctx, store.Session{ID: "s1", ClientRequestID: "s1", UserID: "u1", ProjectID: "p1",
		ClaudeSessionID: "claude-s1", DefaultDeviceID: "d1", StartDirectory: f.dev.root,
		Workspace: workspace, Model: providertest.Model, CreatedAt: f.m.now()}, nil, 100)
	check(f.t, err)
	head, err := f.memory.Head(ctx, "p1")
	check(f.t, err)
	check(f.t, f.st.CreateSessionLedger(ctx, NewSessionLedger(res.Session, head, store.MemoryKind)))
	if withLedger {
		head, err = f.ledger.Head(ctx, "p1")
		check(f.t, err)
		check(f.t, f.st.CreateSessionLedger(ctx, NewSessionLedger(res.Session, head)))
	}
	return res.Session
}

func (f *fixture) memoryRow() store.SessionLedger {
	f.t.Helper()
	l, err := f.st.GetSessionLedger(f.t.Context(), "s1", store.MemoryKind)
	check(f.t, err)
	return l
}

func (f *fixture) waitForMemory(what string, ready func(store.SessionLedger) bool) {
	f.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		row := f.memoryRow()
		if ready(row) {
			return
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("timed out waiting for %s: %+v", what, row)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (f *fixture) updateMemoryRow(fn func(*store.SessionLedger)) store.SessionLedger {
	f.t.Helper()
	l := f.memoryRow()
	prev := l.UpdatedAt
	fn(&l)
	l.UpdatedAt = max(f.m.now(), prev+1)
	ok, err := f.st.UpdateSessionLedger(f.t.Context(), l, prev)
	check(f.t, err)
	if !ok {
		f.t.Fatal("memory row changed")
	}
	return l
}

func (f *fixture) editMemory() store.SessionLedger {
	f.t.Helper()
	f.m.process(f.t.Context(), "s1")
	row := f.memoryRow()
	if row.State != store.SessionLedgerReady {
		f.t.Fatalf("memory was not prepared: %+v", row)
	}
	writeFile(f.t, row.Path, "Topic.md", "topic\n")
	writeFile(f.t, row.Path, "Extra.md", "extra\n")
	return f.updateMemoryRow(func(l *store.SessionLedger) { l.DueAt = f.m.now() })
}

func (f *fixture) publishMemory(files []memoryfmt.File) string {
	f.t.Helper()
	head, err := f.memory.CommitMemory(f.t.Context(), "p1", files, ledger.CommitOptions{Author: "other", Message: "Update memory"})
	check(f.t, err)
	return head
}

func TestMemoryAutoMergeRechecksHeadAfterCollection(t *testing.T) {
	f := memoryFixture(t, nil)
	sess := f.createMemory(false, false)
	row := f.editMemory()
	ctx := t.Context()
	got, err := f.m.collect(ctx, row)
	check(t, err)
	if !autoMergeCandidate(got.Ledger, got.Check) {
		t.Fatal("collection was not a fast-forward candidate")
	}
	// Advance main after releasing the collection lock and before taking
	// the publish lock. Even disjoint edits must stay open as a whole.
	main := f.publishMemory([]memoryfmt.File{{Name: "Main.md", Content: []byte("main\n")}})
	f.m.autoMerge(ctx, sess, got.Ledger)
	f.m.process(ctx, sess.ID)
	row = f.memoryRow()
	c, err := f.st.GetLedgerChangeset(ctx, got.Ledger.ChangesetID)
	check(t, err)
	head, files, err := f.memory.ListMemoryFiles(ctx, "p1")
	check(t, err)
	if head != main || len(files) != 1 || files[0].Path != "Main.md" ||
		c.State != store.LedgerChangesetOpen || c.Pending() || row.ChangeCount != 2 || row.CollectionDue() {
		t.Fatalf("divergent auto merge: head=%s files=%v changeset=%+v snapshot=%+v", head, files, c, row)
	}
	for _, name := range []string{"Topic.md", "Extra.md"} {
		if got, ok := readFile(t, row.Path, name); !ok || got == "" {
			t.Fatalf("snapshot lost %s", name)
		}
	}
}

func TestMemoryAutoMergeRestartsFromCollectedRowWithoutNote(t *testing.T) {
	f := memoryFixture(t, nil)
	f.worker()
	f.createMemory(false, false)
	row := f.editMemory()
	ctx := t.Context()
	got, err := f.m.collect(ctx, row)
	check(t, err)
	if !autoMergeCandidate(got.Ledger, got.Check) || !f.memoryRow().CollectionDue() {
		t.Fatalf("no durable work after collecting: %+v", got.Ledger)
	}
	// The first manager stops here, before publication. Start with no kick
	// and lose the rebase reply as well, to check recovery of the silent merge.
	f.dev.loseRebase = func(n int) bool { return n == 1 }
	f.start(f.st)
	t.Cleanup(f.stop)
	f.waitForMemory("lost rebase reply", func(row store.SessionLedger) bool {
		return row.Pending == store.SessionLedgerRebase && row.HasInstallPlan && row.RetryAt > 0
	})
	f.stop()
	f.updateMemoryRow(func(row *store.SessionLedger) { row.RetryAt = 0 })
	f.start(f.st)
	f.waitForMemory("rebase completed", func(row store.SessionLedger) bool {
		return row.Pending == "" && !row.CollectionDue() && row.BaseCommit != got.Ledger.BaseCommit
	})
	c, err := f.st.GetLedgerChangeset(ctx, got.Ledger.ChangesetID)
	check(t, err)
	if c.State != store.LedgerChangesetMerged || !c.Merge.Automatic {
		t.Fatalf("recovered merge: %+v", c)
	}
	if notes := f.notes("s1", noteMerged); len(notes) != 0 {
		t.Fatalf("automatic rebase without edits sent notes: %+v", notes)
	}
}

func TestMemoryAutoMergeLeavesProblematicCollectionOpen(t *testing.T) {
	f := memoryFixture(t, nil)
	f.createMemory(false, false)
	row := f.editMemory()
	check(t, os.Symlink("Topic.md", filepath.Join(row.Path, "Unsafe.md")))
	f.m.process(t.Context(), "s1")
	row = f.memoryRow()
	changesets, _, err := f.st.ListLedgerChangesets(t.Context(), store.LedgerChangesetFilter{
		ProjectID: "p1", Kind: store.MemoryKind, SessionID: "s1", Limit: 2,
	})
	check(t, err)
	head, err := f.memory.Head(t.Context(), "p1")
	check(t, err)
	if head != row.BaseCommit || len(changesets) != 1 || changesets[0].State != store.LedgerChangesetOpen ||
		row.ChangeCount != 2 || row.ProblemCount == 0 {
		t.Fatalf("collection with a problem was not kept open: %+v %+v", row, changesets)
	}
}

type failedMemoryMerge struct {
	store.LedgerOps
	err error
}

func (s failedMemoryMerge) PrepareLedgerMerge(context.Context, string, store.LedgerMerge, int64) (bool, error) {
	return false, s.err
}

func TestMemoryAutoMergeFailureKeepsBackoff(t *testing.T) {
	f := memoryFixture(t, func(ops store.LedgerOps) store.LedgerOps {
		return failedMemoryMerge{ops, errors.New("transient store error")}
	})
	f.createMemory(false, false)
	f.editMemory()
	for n := int64(1); n <= 2; n++ {
		f.m.process(t.Context(), "s1")
		row := f.memoryRow()
		if row.Attempts != n || row.RetryAt <= f.m.now() || !row.CollectionDue() {
			t.Fatalf("auto merge failure %d: %+v", n, row)
		}
		f.updateMemoryRow(func(l *store.SessionLedger) { l.RetryAt = 0 })
	}
}

func TestMemoryAutoMergeTurnRunningKeepsDueWithoutBackoff(t *testing.T) {
	f := memoryFixture(t, nil)
	f.worker()
	sess := f.createMemory(false, false)
	row := f.editMemory()
	ctx := t.Context()
	got, err := f.m.collect(ctx, row)
	check(t, err)
	f.startTurn("s1", 1)
	var log bytes.Buffer
	f.m.cfg.Logger = slog.New(slog.NewTextHandler(&log, nil))
	f.m.autoMerge(ctx, sess, got.Ledger)
	row = f.memoryRow()
	if row.Attempts != 0 || row.RetryAt != 0 || !row.CollectionDue() || log.Len() != 0 {
		t.Fatalf("turn start should only defer auto merge: %+v, logs %s", row, log.String())
	}
	f.endTurn("s1", 1)
	f.m.process(ctx, "s1")
	c, err := f.st.GetLedgerChangeset(ctx, row.ChangesetID)
	check(t, err)
	if c.State != store.LedgerChangesetMerged {
		t.Fatalf("turn end did not resume the merge: %+v", c)
	}
}

func TestMemoryCollectionChecksTurnAfterLedgerCollection(t *testing.T) {
	f := memoryFixture(t, nil)
	f.worker()
	f.createMemory(false, true)
	f.editMemory()
	f.markDue("s1")
	submit := f.m.cfg.Submit
	f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
		if call.GetCollectLedger().GetLocator().GetKind() == pb.RepositoryKind_REPOSITORY_KIND_LEDGER {
			f.startTurn("s1", 1)
		}
		return submit(ctx, user, device, call)
	}
	f.m.process(t.Context(), "s1")
	if f.dev.calls("collect_ledger") != 1 || !f.memoryRow().CollectionDue() {
		t.Fatalf("memory collection ran during a turn: %+v", f.memoryRow())
	}
}

func TestMemoryDeletionOnlyGuardsUnmergedChanges(t *testing.T) {
	f := memoryFixture(t, nil)
	f.worker()
	f.createMemory(false, false)
	f.m.process(t.Context(), "s1")
	_ = f.fence("s1")
	ctx := t.Context()
	check(t, CheckRecordedDeletion(ctx, f.st, "s1", f.m.now()))
	f.editMemory()
	if row := f.memoryRow(); !row.CollectionDue() || row.ChangesetID != "" {
		t.Fatalf("test needs a due memory collection without an open changeset: %+v", row)
	}
	check(t, CheckRecordedDeletion(ctx, f.st, "s1", f.m.now()))
	f.publishMemory([]memoryfmt.File{{Name: "Main.md", Content: []byte("main")}})
	f.m.process(ctx, "s1")
	if row := f.memoryRow(); row.CollectionDue() || row.ChangesetID == "" || row.ChangeCount != 2 {
		t.Fatalf("test should reach the collected, divergent state: %+v", row)
	}
	var refusal *Refusal
	if err := CheckRecordedDeletion(ctx, f.st, "s1", f.m.now()); !errors.As(err, &refusal) ||
		refusal.Type != RefuseLedgerChanges || !strings.Contains(refusal.Description, "memory") {
		t.Fatalf("memory deletion refusal: %v", err)
	}
}

func TestSnapshotPreparationWaitsForWorkspaceAndUsesHeadOnRetry(t *testing.T) {
	f := memoryFixture(t, nil)
	f.createMemory(true, false)
	ctx := t.Context()
	assertWaiting := func() {
		t.Helper()
		f.m.process(ctx, "s1")
		row := f.memoryRow()
		at := f.m.retries["s1"]
		rows, err := f.st.ListSessionLedgers(ctx, store.SessionLedgerFilter{Kind: store.MemoryKind, Limit: 10})
		check(t, err)
		if row.Attempts != 0 || row.RetryAt != 0 || f.dev.calls("prepare_ledger") != 0 || at != 0 || len(rows) != 0 {
			t.Fatalf("workspace wait scheduled preparation: %+v, retry %d, scan %+v", row, at, rows)
		}
	}
	assertWaiting()
	w, _, err := f.st.EnsureWorkspace(ctx, store.Workspace{ID: "ws", UserID: "u1", ProjectID: "p1", DeviceID: "d1", CreatedAt: f.m.now()})
	check(t, err)
	failed, err := f.st.TransitionWorkspace(ctx, w.ID, w.Expect(), store.WorkspacePatch{
		State: store.WorkspaceFailed, ErrorCode: pb.WorkspaceError_WORKSPACE_ERROR_PATH_CONFLICT, UpdatedAt: f.m.now(),
	})
	check(t, err)
	assertWaiting()
	pending, err := f.st.TransitionWorkspace(ctx, w.ID, failed.Workspace.Expect(), store.WorkspacePatch{State: store.WorkspacePending, UpdatedAt: f.m.now()})
	check(t, err)
	preparing, err := f.st.TransitionWorkspace(ctx, w.ID, pending.Workspace.Expect(), store.WorkspacePatch{State: store.WorkspacePreparing,
		CallID: "workspace-call", Attempt: 1, TimeoutMs: 120000, UpdatedAt: f.m.now()})
	check(t, err)
	change, err := f.st.MarkWorkspaceReady(ctx, w.ID, preparing.Workspace.Expect(), f.dev.root, "cloned", f.m.now())
	check(t, err)
	rows, err := f.st.ListSessionLedgers(ctx, store.SessionLedgerFilter{Kind: store.MemoryKind, Limit: 10})
	check(t, err)
	if len(rows) != 1 || rows[0].SessionID != "s1" {
		t.Fatalf("scan missed the ready workspace: %+v", rows)
	}
	workspaces.New(workspaces.Config{WorkspaceReady: f.m.Kick}).Publish(change)
	select {
	case id := <-f.m.hints:
		if id != "s1" {
			t.Fatalf("workspace kicked %q", id)
		}
	default:
		t.Fatal("ready workspace did not kick its session")
	}
	submit := f.m.cfg.Submit
	f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
		// Prepare successfully on the device but lose the reply.
		if _, err := submit(ctx, user, device, call); err != nil {
			return nil, err
		}
		return nil, errors.New("lost reply")
	}
	f.m.process(ctx, "s1")
	row := f.memoryRow()
	if row.State != store.SessionLedgerPreparing || row.Attempts != 1 {
		t.Fatalf("first prepare did not fail: %+v", row)
	}
	head := f.publishMemory([]memoryfmt.File{{Name: "Main.md", Content: []byte("new head")}})
	f.m.cfg.Submit = submit
	f.updateMemoryRow(func(row *store.SessionLedger) { row.RetryAt = 0 })
	f.m.process(ctx, "s1")
	row = f.memoryRow()
	got, _ := readFile(t, row.Path, "Main.md")
	if row.State != store.SessionLedgerReady || row.BaseCommit != head || got != "new head" {
		t.Fatalf("reprepare did not use current main: %+v %q", row, got)
	}
}

func TestLedgerMergeNoteListsFirstHundredIncludingRenumbering(t *testing.T) {
	f := newFixture(t)
	f.stop()
	f.worker()
	ctx := t.Context()
	var base, main []ledger.Decision
	var paths []string
	var resolved []ledger.Change
	for i := range 101 {
		title := fmt.Sprintf("Topic %03d", i)
		id := fmt.Sprintf("D%d", i)
		path := ledger.FileName(uint32(i), title)
		base = append(base, ledger.Decision{Number: uint32(i), Title: title, Body: []byte("base\n")})
		main = append(main, ledger.Decision{Number: uint32(i), Title: title, Body: []byte("main\n")})
		paths = append(paths, path)
		resolved = append(resolved, ledger.Change{Path: path, Content: []byte(decision(id, title, "main\n"))})
	}
	_, err := f.ledger.CommitMain(ctx, "p1", base, ledger.CommitOptions{Author: "seed", Message: "Base"})
	check(t, err)
	f.create("s1")
	f.m.process(ctx, "s1")
	row := f.get("s1")
	for i, path := range paths {
		writeFile(t, row.Path, path, decision(fmt.Sprintf("D%d", i), base[i].Title, "session\n"))
	}
	writeFile(t, row.Path, "D?a-New.md", decision("D?a", "New", "renumber this\n"))
	f.markDue("s1")
	f.m.process(ctx, "s1")
	row = f.get("s1")
	_, err = f.ledger.CommitMain(ctx, "p1", main, ledger.CommitOptions{Author: "main", Message: "Update"})
	check(t, err)
	c, err := f.st.GetLedgerChangeset(ctx, row.ChangesetID)
	check(t, err)
	merged, err := f.m.MergeChangeset(ctx, "u1", c, ledger.MergeOptions{Author: "integrator", Resolved: resolved})
	check(t, err)
	slices.Sort(paths)
	if !slices.Equal(merged.Merge.ConflictFiles, paths) || len(merged.Merge.Numbers) != 1 {
		t.Fatalf("persisted conflict paths or renumbering: %+v", merged.Merge)
	}
	f.m.process(ctx, "s1")
	notes := f.notes("s1", noteMerged)
	if len(notes) != 1 || !strings.Contains(notes[0].Text, "2 more files changed") {
		t.Fatalf("bounded conflict note: %+v", notes)
	}
	for i := range 102 {
		if got := strings.Contains(notes[0].Text, fmt.Sprintf("\n- modified D%d ", i)); got != (i < 100) {
			t.Errorf("entry %d listed=%v", i, got)
		}
	}
	stored, err := f.st.ListPendingSnapshotNotes(ctx, "s1", store.LedgerKind)
	check(t, err)
	if len(stored) != 1 || len(stored[0].Changes.Files) != 102 || stored[0].Changes.Files[101].Title != "New" {
		t.Fatalf("the assigned decision was not stored: %+v", stored)
	}
}

func TestMemoryIntegratorMergeAndDiscardNotes(t *testing.T) {
	f := memoryFixture(t, nil)
	f.worker()
	f.createMemory(false, false)
	ctx := t.Context()
	checkNote := func(category, wording string) {
		t.Helper()
		notes := f.notes("s1", category)
		if len(notes) != 1 || !strings.HasPrefix(notes[0].Text, "[circus memory] ") ||
			!strings.Contains(notes[0].Text, wording) || strings.Contains(strings.ToLower(notes[0].Text), "ledger") {
			t.Fatalf("memory %s note: %+v", wording, notes)
		}
	}

	f.editMemory()
	f.publishMemory([]memoryfmt.File{{Name: "Topic.md", Content: []byte("main topic")}})
	f.m.process(ctx, "s1")
	row := f.memoryRow()
	c, err := f.st.GetLedgerChangeset(ctx, row.ChangesetID)
	check(t, err)
	_, err = f.m.MergeChangeset(ctx, "u1", c, ledger.MergeOptions{Author: "integrator", Resolved: []ledger.Change{
		{Path: "Topic.md", Content: []byte("resolved topic")},
	}})
	check(t, err)
	f.dev.loseRebase = func(n int) bool { return n == 1 }
	f.m.process(ctx, "s1")
	row = f.memoryRow()
	if len(f.savedInstallation(row).Changes.Files) != 1 || row.Pending != store.SessionLedgerRebase || row.RetryAt == 0 {
		t.Fatalf("rebase edit status was not recorded before the lost reply: %+v", row)
	}
	f.updateMemoryRow(func(row *store.SessionLedger) { row.RetryAt = 0 })
	f.m.process(ctx, "s1")
	checkNote(noteMerged, "modified Topic.md ("+row.SessionName+", other)")

	row = f.memoryRow()
	writeFile(t, row.Path, "Topic.md", "a different topic")
	f.updateMemoryRow(func(l *store.SessionLedger) { l.DueAt = f.m.now() })
	got, err := f.m.collect(ctx, f.memoryRow())
	check(t, err)
	c, err = f.st.GetLedgerChangeset(ctx, got.Ledger.ChangesetID)
	check(t, err)
	_, err = f.m.DiscardChangeset(ctx, c, "old information", "integrator")
	check(t, err)
	f.m.process(ctx, "s1")
	checkNote(noteDiscarded, "discarded")
}
