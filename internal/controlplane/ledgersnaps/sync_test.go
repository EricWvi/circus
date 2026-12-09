package ledgersnaps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func snapshotFixture(t *testing.T, kind store.RepositoryKind) *fixture {
	t.Helper()
	var f *fixture
	if kind == store.MemoryKind {
		f = memoryFixture(t, nil)
	} else {
		f = newFixture(t)
		f.stop()
	}
	f.worker()
	return f
}

func (f *fixture) addSnapshot(id string, kind store.RepositoryKind) store.SessionLedger {
	f.t.Helper()
	ctx := f.t.Context()
	res, err := f.st.CreateSession(ctx, store.Session{ID: id, ClientRequestID: id, UserID: "u1", ProjectID: "p1",
		ClaudeSessionID: "claude-" + id, Model: providertest.Model, DefaultDeviceID: "d1", StartDirectory: f.dev.root,
		CreatedAt: f.m.now()}, nil, 100)
	check(f.t, err)
	if !kind.Valid() {
		return store.SessionLedger{}
	}
	head, err := f.m.repository(kind).Head(ctx, "p1")
	check(f.t, err)
	check(f.t, f.st.CreateSessionLedger(ctx, NewSessionLedger(res.Session, head, kind)))
	f.m.process(ctx, id)
	return f.readSnapshot(id, kind)
}

func (f *fixture) readSnapshot(id string, kind store.RepositoryKind) store.SessionLedger {
	f.t.Helper()
	row, err := f.st.GetSessionLedger(f.t.Context(), id, kind)
	check(f.t, err)
	return row
}

func (f *fixture) collectSnapshotForTest(id string, kind store.RepositoryKind) store.SessionLedger {
	f.t.Helper()
	ctx := f.t.Context()
	l := f.readSnapshot(id, kind)
	expect := l.UpdatedAt
	l.DueAt, l.UpdatedAt = f.m.now(), max(expect+1, f.m.now())
	ok, err := f.st.UpdateSessionLedger(ctx, l, expect)
	check(f.t, err)
	if !ok {
		f.t.Fatal("snapshot did not become due")
	}
	f.m.process(ctx, id)
	return f.readSnapshot(id, kind)
}

func (f *fixture) mergeSnapshotForTest(id string, kind store.RepositoryKind) store.SessionLedger {
	f.t.Helper()
	ctx := f.t.Context()
	l := f.collectSnapshotForTest(id, kind)
	if kind == store.LedgerKind {
		_, err := f.m.MergeSession(ctx, id, l.ChangesetID)
		check(f.t, err)
	}
	f.m.process(ctx, id)
	return f.readSnapshot(id, kind)
}

func incomingFile(kind store.RepositoryKind) (local, installed, contents, label, category string) {
	if kind == store.MemoryKind {
		return "Topic.md", "Topic.md", "Shared topic.\n", "Topic.md", "memory_synced"
	}
	return "D?a-Topic.md", "D1-Topic.md", decision("D?a", "Topic", "Shared topic.\n"), "D1 Topic", "ledger_synced"
}

func TestSyncOnMainLineAdvance(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			a, b := f.addSnapshot("a", kind), f.addSnapshot("b", kind)
			f.addSnapshot("without", 0)
			local, installed, contents, label, category := incomingFile(kind)
			writeFile(t, b.Path, local, contents)
			b = f.mergeSnapshotForTest("b", kind)
			if l := f.readSnapshot("a", kind); Status(l).GetApplying() != pb.SessionLedgerStatus_APPLYING_SYNC || l.ViewCommit != a.ViewCommit {
				t.Fatalf("idle session was not scheduled: %+v", l)
			}
			f.m.process(t.Context(), "a")
			a = f.readSnapshot("a", kind)
			got, ok := readFile(t, a.Path, installed)
			notes := f.notes("a", category)
			if !ok || !strings.Contains(got, "Shared topic.") || a.ViewCommit != b.ViewCommit || a.BaseCommit != b.ViewCommit ||
				len(notes) != 1 || !notes[0].Deferred || !strings.Contains(notes[0].Text, "added "+label+" ("+b.SessionName+")") {
				t.Fatalf("sync installed %q: %+v, notes %+v", got, a, notes)
			}
			for _, call := range f.dev.requests {
				if req := call.GetRebaseLedger(); req != nil && req.GetLocator().GetSessionId() == "without" {
					t.Fatal("rebase of a session without a snapshot")
				}
			}
		})
	}
}

func TestOpenChangesetFreezesSyncUntilIntegratorMerge(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			ctx := t.Context()
			if kind == store.MemoryKind {
				f.publishMemory(nil)
			}
			a, b := f.addSnapshot("a", kind), f.addSnapshot("b", kind)
			local, installed, incoming, label, category := incomingFile(kind)
			shared := "D0-Storage.md"
			sharedContents := func(body string) string { return decision("D0", "Storage", body) }
			if kind == store.MemoryKind {
				shared = "MEMORY.md"
				sharedContents = func(body string) string { return body }
			}
			f.startTurn("a", 1)
			writeFile(t, a.Path, shared, sharedContents("Local.\n"))
			writeFile(t, b.Path, shared, sharedContents("From B.\n"))
			writeFile(t, b.Path, local, incoming)
			b = f.mergeSnapshotForTest("b", kind)
			f.endTurn("a", 1)
			f.m.process(ctx, "a")
			open := f.readSnapshot("a", kind)
			if open.ChangesetID == "" || open.ViewCommit != a.ViewCommit || open.Pending != "" {
				t.Fatalf("turn end should freeze an open changeset: %+v", open)
			}
			writeFile(t, b.Path, shared, sharedContents("Latest from B.\n"))
			b = f.mergeSnapshotForTest("b", kind)
			f.m.process(ctx, "a")
			got := f.readSnapshot("a", kind)
			if got.ViewCommit != a.ViewCommit || got.ChangesetID != open.ChangesetID || len(f.notes("a", category)) != 0 {
				t.Fatalf("main advanced over an open changeset: %+v", got)
			}
			c, err := f.st.GetLedgerChangeset(ctx, open.ChangesetID)
			check(t, err)
			merged, err := f.m.MergeChangeset(ctx, "u1", c, ledger.MergeOptions{Integrator: func() string { return "integrator" },
				Resolved: []ledger.Change{{Path: shared, Content: []byte(sharedContents("Resolved.\n"))}}})
			check(t, err)
			f.m.process(ctx, "a")
			got = f.readSnapshot("a", kind)
			resolved, _ := readFile(t, a.Path, shared)
			_, hasIncoming := readFile(t, a.Path, installed)
			notes := f.notes("a", noteMerged)
			if got.ViewCommit != merged.Merge.Commit || got.BaseCommit != got.ViewCommit || !hasIncoming || !strings.Contains(resolved, "Resolved.") ||
				len(notes) != 1 || !strings.Contains(notes[0].Text, "added "+label+" ("+b.SessionName+")") ||
				!strings.Contains(notes[0].Text, "("+a.SessionName+", "+b.SessionName+")") {
				t.Fatalf("integrator installation: %+v, notes %+v, resolved %q, incoming %v", got, notes, resolved, hasIncoming)
			}
		})
	}
}

func (f *fixture) takeWithSyncHold(id string) (batch []store.Input, held bool) {
	f.t.Helper()
	ctx := f.t.Context()
	fence := f.fence(id)
	err := f.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		_, held, err = f.m.HoldTurn(ctx, tx, id)
		if err == nil && !held {
			batch, err = tx.TakeInputs(ctx, fence)
		}
		return err
	})
	check(f.t, err)
	return batch, held
}

func TestTurnStartWaitsForSyncOrCollection(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		for _, mode := range []string{"clean", "uncollected", "offline", "disconnect", "absent"} {
			t.Run(kind.String()+"/"+mode, func(t *testing.T) {
				f := snapshotFixture(t, kind)
				ctx := t.Context()
				var a store.SessionLedger
				if mode == "absent" {
					f.addSnapshot("a", 0)
				} else {
					a = f.addSnapshot("a", kind)
					// A previous clean collection permits a planned sync.
					// A later uncollected write must be detected as stale.
					f.collectSnapshotForTest("a", kind)
				}
				b := f.addSnapshot("b", kind)
				local, installed, data, _, category := incomingFile(kind)
				writeFile(t, b.Path, local, data)
				if mode == "uncollected" {
					// The input-taking transaction can start the hold
					// even when publication did not schedule a sync.
					f.m.repository(kind).OnMainLineAdvanced(nil)
				}
				b = f.mergeSnapshotForTest("b", kind)
				if mode == "uncollected" {
					name, body := "Local.md", "Local.\n"
					if kind == store.LedgerKind {
						name, body = "D?b-Local.md", decision("D?b", "Local", body)
					}
					writeFile(t, a.Path, name, body)
				}
				if mode == "offline" {
					f.dev.online.Store(false)
				}
				f.message("a", "start")
				got, held := f.takeWithSyncHold("a")
				if mode == "offline" || mode == "absent" {
					if held || len(got) != 1 || got[0].Text != "start" {
						t.Fatalf("input should start immediately: held=%v, %+v", held, got)
					}
					if mode == "absent" {
						if _, err := f.st.GetSessionLedger(ctx, "a", kind); !errors.Is(err, store.ErrNotFound) {
							t.Fatalf("snapshot of absent kind: %v", err)
						}
					}
					return
				}
				if !held || len(got) != 0 {
					t.Fatalf("input escaped the hold: held=%v, %+v", held, got)
				}
				if mode == "disconnect" {
					f.dev.online.Store(false)
					f.m.scan(ctx, "d1", "", kind)
					got, held = f.takeWithSyncHold("a")
					if held || len(got) != 1 || got[0].Text != "start" {
						t.Fatalf("disconnected while held: held=%v, %+v", held, got)
					}
					return
				}
				f.m.process(ctx, "a")
				f.m.process(ctx, "a")
				l := f.readSnapshot("a", kind)
				got, held = f.takeWithSyncHold("a")
				if held || len(got) == 0 || got[len(got)-1].Text != "start" {
					t.Fatalf("input did not leave the hold: held=%v, %+v", held, got)
				}
				_, exists := readFile(t, a.Path, installed)
				if mode == "uncollected" {
					if exists || l.ChangesetID == "" || l.ViewCommit != a.ViewCommit || len(got) != 1 {
						t.Fatalf("sync overwrote uncollected edits: %+v, %+v", l, got)
					}
				} else if !exists || l.ViewCommit != b.ViewCommit || len(got) != 2 || got[0].Note != category {
					t.Fatalf("sync did not precede input: %+v, %+v", l, got)
				}
			})
		}
	}
}

func TestCheckpointedLedgerSyncRecoversLostReply(t *testing.T) {
	for _, mode := range []string{"count", "bytes"} {
		t.Run(mode, func(t *testing.T) {
			f := snapshotFixture(t, store.LedgerKind)
			kind := store.LedgerKind
			ctx := t.Context()
			a := f.addSnapshot("a", kind)
			if mode == "count" {
				f.m.cfg.rebaseEditLimit = 1
			} else {
				f.m.cfg.rebaseByteLimit = 160
			}
			f.dev.loseRebase = func(n int) bool { return n == 1 }
			var main []ledger.Decision
			for i := range 3 {
				main = append(main, ledger.Decision{Number: uint32(i), Title: fmt.Sprintf("Entry %d", i), Body: []byte(strings.Repeat("x", 100) + "\n")})
			}
			head, err := f.ledger.CommitMain(ctx, "p1", main, ledger.CommitOptions{Author: "writer", Message: "Replace files"})
			check(t, err)
			f.m.process(ctx, "a")
			lost := f.readSnapshot("a", kind)
			if lost.ViewCommit != a.ViewCommit || lost.Pending != store.SessionLedgerSync || !lost.InstallDispatched || !lost.HasInstallPlan || lost.RetryAt == 0 {
				t.Fatalf("lost checkpoint: %+v", lost)
			}
			f.setRow("a", func(l *store.SessionLedger) { l.RetryAt = 0 })
			f.m.MainLineAdvanced(ctx, "p1", kind, head)
			submit := f.m.cfg.Submit
			started := false
			f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
				if !started && call.GetCollectLedger() != nil {
					// The retry passed its outer idle check and is reading
					// the manifest. Report a turn before the next dispatch.
					f.startTurn("a", 1)
					started = true
				}
				return submit(ctx, user, device, call)
			}
			f.m.process(ctx, "a")
			f.m.cfg.Submit = submit
			if row := f.readSnapshot("a", kind); !started || row.ViewCommit != a.ViewCommit || f.dev.rebases != 1 {
				t.Fatalf("retried checkpoint during a turn: %+v, requests %d", row, f.dev.rebases)
			}
			f.endTurn("a", 1)
			f.m.process(ctx, "a")
			got := f.readSnapshot("a", kind)
			if got.Pending != "" || got.ViewCommit != head || got.BaseCommit != head {
				t.Fatalf("checkpointed sync: %+v", got)
			}
			var targets []string
			for _, call := range f.dev.requests {
				if req := call.GetRebaseLedger(); req != nil {
					targets = append(targets, req.GetBaseCommit())
					if len(req.GetEdits()) > f.m.cfg.rebaseEditLimit {
						t.Fatalf("checkpoint edit count: %d", len(req.GetEdits()))
					}
					var size int
					for _, e := range req.GetEdits() {
						if e.GetPath() != "INDEX.md" {
							size += len(e.GetContent())
						}
					}
					if size > f.m.cfg.rebaseByteLimit {
						t.Fatalf("checkpoint content size: %d", size)
					}
				}
			}
			if len(targets) < 4 || targets[len(targets)-1] != head || targets[0] != targets[1] || slices.Contains(targets[2:], targets[0]) {
				t.Fatalf("checkpoint order: %v", targets)
			}
			notes := f.notes("a", "ledger_synced")
			if len(notes) != 1 || !strings.Contains(notes[0].Text, "added D2 Entry 2 (writer)") {
				t.Fatalf("checkpoint note: %+v", notes)
			}
		})
	}
}

func (f *fixture) savedInstallation(l store.SessionLedger) ledger.SnapshotInstallation {
	f.t.Helper()
	var inst ledger.SnapshotInstallation
	data, err := f.st.ReadSnapshotInstallation(f.t.Context(), l.SessionID, l.Kind)
	check(f.t, err)
	check(f.t, json.Unmarshal([]byte(data), &inst))
	return inst
}

func TestStaleCheckpointLeavesLocalEditsAndDefersIncomingFiles(t *testing.T) {
	f := snapshotFixture(t, store.LedgerKind)
	ctx := t.Context()
	a := f.addSnapshot("a", store.LedgerKind)
	f.collectSnapshotForTest("a", store.LedgerKind)
	f.m.cfg.rebaseEditLimit = 1
	f.dev.beforeRebase = func(n int) {
		if n == 2 {
			writeFile(t, a.Path, "D?c-Local.md", decision("D?c", "Local", "Local work.\n"))
		}
	}
	_, err := f.ledger.CommitMain(ctx, "p1", []ledger.Decision{
		{Number: 0, Title: "Storage", Body: []byte("Incoming edit.\n")},
		{Number: 1, Title: "New", Body: []byte("Incoming file.\n")},
	}, ledger.CommitOptions{Author: "writer", Message: "Publish updates"})
	check(t, err)
	f.m.process(ctx, "a")
	f.m.process(ctx, "a")
	f.m.process(ctx, "a")
	got := f.readSnapshot("a", store.LedgerKind)
	storage, _ := readFile(t, a.Path, "D0-Storage.md")
	local, _ := readFile(t, a.Path, "D?c-Local.md")
	_, incoming := readFile(t, a.Path, "D1-New.md")
	if got.ViewCommit != a.ViewCommit || got.Pending != "" || got.ChangesetID == "" ||
		!strings.Contains(storage, "SQLite.") || !strings.Contains(local, "Local work.") || incoming || len(f.notes("a", "ledger_synced")) != 0 {
		t.Fatalf("stale checkpoint: %+v, storage %q, local %q, incoming exists %v", got, storage, local, incoming)
	}
}

func TestSnapshotNotesCoalesceActionsAndSources(t *testing.T) {
	f := snapshotFixture(t, store.MemoryKind)
	l := f.addSnapshot("a", store.MemoryKind)
	put := func(category string, commits int, files ...store.SnapshotFileChange) {
		t.Helper()
		err := f.st.Tx(t.Context(), func(ctx context.Context, tx store.Ops) error {
			changes := store.SnapshotChanges{Commits: commits, Files: files}
			_, err := f.m.submitNote(ctx, tx, l, &note{category: category, deferred: true, changes: &changes})
			return err
		})
		check(t, err)
	}
	put("memory_synced", 1, store.SnapshotFileChange{Path: "MEMORY.md", Action: "added", Sources: []string{"a memory import"}})
	put(noteMerged, 1, store.SnapshotFileChange{Path: "MEMORY.md", Action: "modified", Sources: []string{"editor"}})
	put("memory_synced", 1, store.SnapshotFileChange{Path: "MEMORY.md", Action: "removed", Sources: []string{"editor", "reviewer"}})
	notes := f.notes("a", noteMerged)
	if len(notes) != 1 || !strings.Contains(notes[0].Text, "removed MEMORY.md (editor, reviewer, a memory import)") ||
		!strings.Contains(notes[0].Text, "including MEMORY.md") || len(f.notes("a", "memory_synced")) != 0 {
		t.Fatalf("coalesced note %+v", notes)
	}
	put("memory_synced", store.SnapshotSourceLimit, store.SnapshotFileChange{Path: "Topic.md", Action: "added", Sources: []string{"editor"}})
	notes = f.notes("a", noteMerged)
	if len(notes) != 1 || strings.Count(notes[0].Text, store.SeveralSnapshotSources) != 2 {
		t.Fatalf("coalesced history beyond the limit: %+v", notes)
	}
}

func TestFailedSyncCollectionReleasesInput(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			a, b := f.addSnapshot("a", kind), f.addSnapshot("b", kind)
			local, _, contents, _, _ := incomingFile(kind)
			writeFile(t, b.Path, local, contents)
			f.mergeSnapshotForTest("b", kind)
			check(t, os.Chmod(a.Path, 0))
			t.Cleanup(func() { check(t, os.Chmod(a.Path, 0o700)) })
			f.message("a", "start")
			f.m.process(t.Context(), "a")
			inputs, held := f.takeWithSyncHold("a")
			if held || len(inputs) != 1 || inputs[0].Text != "start" {
				t.Fatalf("failed sync kept the input: held=%v, inputs=%v", held, inputs)
			}
		})
	}
}

func TestStaleSyncKeepsMatchingLocalWrite(t *testing.T) {
	f := snapshotFixture(t, store.MemoryKind)
	f.publishMemory([]memoryfmt.File{{Name: "Shared.md", Content: []byte("original")}})
	a, b := f.addSnapshot("a", store.MemoryKind), f.addSnapshot("b", store.MemoryKind)
	f.collectSnapshotForTest("a", store.MemoryKind)
	writeFile(t, b.Path, "Shared.md", "shared edit")
	f.mergeSnapshotForTest("b", store.MemoryKind)
	writeFile(t, a.Path, "Shared.md", "shared edit")
	writeFile(t, a.Path, "Local.md", "local edit")
	for range 4 {
		f.m.process(t.Context(), "a")
	}
	got, _ := readFile(t, a.Path, "Shared.md")
	row := f.readSnapshot("a", store.MemoryKind)
	cs, err := f.memory.ReadSessionChangeset(t.Context(), row.ChangesetID)
	check(t, err)
	var paths []string
	for _, entry := range cs.Entries {
		paths = append(paths, entry.Path)
	}
	if got != "shared edit" || !slices.Equal(paths, []string{"Local.md", "Shared.md"}) {
		t.Fatalf("stale sync changed a local write: Shared.md=%q, paths=%v", got, paths)
	}
}

type pausedSnapshotPublication struct {
	store.LedgerOps
	entered, release chan struct{}
}

func (p pausedSnapshotPublication) SetSnapshotMainHead(ctx context.Context, id string, kind store.RepositoryKind, head string) error {
	close(p.entered)
	select {
	case <-p.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	return p.LedgerOps.SetSnapshotMainHead(ctx, id, kind, head)
}

func TestSnapshotTakeUsesRecordedHeadDuringPublication(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	f := memoryFixture(t, func(s store.LedgerOps) store.LedgerOps {
		return pausedSnapshotPublication{s, entered, release}
	})
	f.worker()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	ctx := t.Context()
	f.addSnapshot("a", store.MemoryKind)
	f.message("a", "start")
	done := make(chan error, 1)
	go func() {
		_, err := f.memory.CommitMemory(ctx, "p1", []memoryfmt.File{{Name: "Incoming.md", Content: []byte("new head")}},
			ledger.CommitOptions{Author: "writer", Message: "Publish snapshot"})
		done <- err
	}()
	wait.Recv(t, entered)
	// The ref already moved, but publication has not committed SQLite's
	// head. The take must finish on the previous view without that lock.
	got, held := f.takeWithSyncHold("a")
	if held || len(got) != 1 {
		t.Fatalf("publication blocked an input using the recorded head: %v, %v", held, got)
	}
	close(release)
	check(t, wait.Recv(t, done))
	a := f.readSnapshot("a", store.MemoryKind)
	if a.ViewCommit != "" || a.Pending != "" {
		t.Fatalf("published head scheduled an installation while input starts: %+v", a)
	}
}

func TestTakenNowInputBlocksInstallThroughNextTurn(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			ctx := t.Context()
			a := f.addSnapshot("a", kind)
			b := f.addSnapshot("b", kind)
			f.startTurn("a", 1)
			_, err := f.st.SubmitInput(ctx, store.Input{
				SessionID: "a", InputID: "now", ClientMsgID: "now", Kind: store.InputUser,
				Priority: store.InputNow, Text: "now", CreatedAt: f.m.now(),
			})
			check(t, err)
			inputs, held := f.takeWithSyncHold("a")
			if held || len(inputs) != 1 || inputs[0].InputID != "now" {
				t.Fatalf("running turn did not get its interrupt: %v %v", inputs, held)
			}
			path, installed, contents, _, category := incomingFile(kind)
			writeFile(t, b.Path, path, contents)
			merged := f.mergeSnapshotForTest("b", kind)
			f.endTurn("a", 1)
			f.m.process(ctx, "a")
			if _, exists := readFile(t, a.Path, installed); exists {
				t.Fatal("installed onto a snapshot whose next turn was already handed an input")
			}
			inputs, held = f.takeWithSyncHold("a")
			if held || len(inputs) != 1 || inputs[0].InputID != "now" {
				t.Fatalf("already delivered input should remain taken: %v %v", inputs, held)
			}
			f.startTurn("a", 2)
			check(t, f.st.PatchSessionRecords(ctx, f.fence("a"), store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: []string{"now"}}}))
			f.m.process(ctx, "a")
			if _, exists := readFile(t, a.Path, installed); exists {
				t.Fatal("installed during the turn started by the interrupt")
			}
			f.endTurn("a", 2)
			f.m.process(ctx, "a")
			f.m.process(ctx, "a")
			row := f.readSnapshot("a", kind)
			if row.ViewCommit != merged.ViewCommit || len(f.notes("a", category)) != 1 {
				t.Fatalf("snapshot did not sync after the next turn: %+v", row)
			}
		})
	}
}

func TestKnownDeletedSnapshotPaths(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			if kind == store.MemoryKind {
				f.publishMemory([]memoryfmt.File{{Name: "Old.md", Content: []byte("old")}})
			}
			l := f.addSnapshot("a", kind)
			old := "Old.md"
			if kind == store.LedgerKind {
				old = "D0-Storage.md"
				check(t, os.Mkdir(l.Path+"/new", 0o700))
				check(t, os.Rename(l.Path+"/"+old, l.Path+"/new/"+old))
			} else {
				check(t, os.Remove(l.Path+"/"+old))
			}
			known := []store.LedgerKnownChange{{Path: old, Deleted: true}}
			actual := f.dev.collectSnapshot(t.Context(), &pb.CollectLedgerRequest{
				Locator: locator(l.SessionID, l.WorkRoot, l.SessionName, l.Kind), Known: knownChanges(known)})
			if !slices.ContainsFunc(actual.GetChanges(), func(ch *pb.CollectLedgerResult_Change) bool {
				return ch.GetPath() == old && ch.GetKnown() && ch.GetSha256() == ""
			}) {
				t.Fatalf("fixture did not return a known deletion: %v", actual)
			}
			got, _, _, err := f.m.collectDevice(t.Context(), l, known)
			check(t, err)
			deleted := func(ch ledger.SnapshotChange) bool { return ch.Path == old && ch.Deleted && !ch.Known }
			if !slices.ContainsFunc(got.changes, deleted) {
				t.Fatalf("known deletion decoded as a blob: %+v", got.changes)
			}

			for _, ch := range actual.GetChanges() {
				if ch.GetPath() == old {
					ch.Sha256 = strings.Repeat("e", 64)
				}
			}
			submit := f.m.cfg.Submit
			recollected := false
			f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
				if len(call.GetCollectLedger().GetKnown()) == 0 {
					recollected = true
					return submit(ctx, user, device, call)
				}
				out := make(subscription, 1)
				out <- &pb.CallUpdate{Update: &pb.CallUpdate_Result{Result: &pb.DeviceResult{
					Detail: &pb.DeviceResult_CollectLedger{CollectLedger: actual},
				}}}
				return out, nil
			}
			got, _, _, err = f.m.collectDevice(t.Context(), l, known)
			check(t, err)
			if !recollected || !slices.ContainsFunc(got.changes, deleted) {
				t.Fatalf("mismatched known deletion was not recollected: %+v", got.changes)
			}
		})
	}
}

func TestRepeatedStaleSyncReleasesInputAtAttemptLimit(t *testing.T) {
	f := snapshotFixture(t, store.MemoryKind)
	ctx := t.Context()
	f.addSnapshot("a", store.MemoryKind)
	f.publishMemory([]memoryfmt.File{{Name: "New.md", Content: []byte("main")}})
	submit := f.m.cfg.Submit
	var attempts int
	f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
		if call.GetRebaseLedger() == nil {
			return submit(ctx, user, device, call)
		}
		attempts++
		out := make(subscription, 1)
		out <- &pb.CallUpdate{CallId: call.CallId, Update: &pb.CallUpdate_Result{Result: &pb.DeviceResult{
			CallId: call.CallId, Detail: &pb.DeviceResult_RebaseLedger{RebaseLedger: &pb.RebaseLedgerResult{
				Outcome: pb.RebaseLedgerResult_OUTCOME_FAILED, Error: pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_STALE,
			}},
		}}}
		return out, nil
	}
	for range maxDeviceFailures + 1 {
		f.m.process(ctx, "a")
	}
	l := f.readSnapshot("a", store.MemoryKind)
	if attempts != maxDeviceFailures || l.Pending != "" || l.ProblemCount == 0 || l.RetryAt <= f.m.now() {
		t.Fatalf("stale attempt limit not applied: attempts=%d row=%+v", attempts, l)
	}
	f.message("a", "start")
	inputs, held := f.takeWithSyncHold("a")
	if held || len(inputs) == 0 || inputs[len(inputs)-1].Text != "start" {
		t.Fatalf("backed-off snapshot blocked its input: %v %v", inputs, held)
	}
}

func TestDispatchedSyncKeepsHoldDuringBackoff(t *testing.T) {
	f := snapshotFixture(t, store.MemoryKind)
	ctx := t.Context()
	a := f.addSnapshot("a", store.MemoryKind)
	b := f.addSnapshot("b", store.MemoryKind)
	path, _, contents, _, _ := incomingFile(store.MemoryKind)
	writeFile(t, b.Path, path, contents)
	f.mergeSnapshotForTest("b", store.MemoryKind)
	f.dev.loseRebase = func(n int) bool { return n >= 2 }
	f.m.process(ctx, "a")
	got := f.readSnapshot("a", store.MemoryKind)
	if got.Pending != store.SessionLedgerSync || !got.InstallDispatched || got.RetryAt <= f.m.now() || got.ViewCommit != a.ViewCommit {
		t.Fatalf("expected an in-progress installation after the lost reply: %+v", got)
	}
	f.message("a", "after loss")
	for _, online := range []bool{true, false} {
		f.dev.online.Store(online)
		if batch, held := f.takeWithSyncHold("a"); !held || len(batch) != 0 {
			t.Fatalf("dispatched plan released its hold during backoff (online=%v): %v %v", online, batch, held)
		}
	}
}

func TestOfflineDuringCheckpointKeepsHold(t *testing.T) {
	for _, phase := range []string{"between checkpoints", "lost reply"} {
		t.Run(phase, func(t *testing.T) {
			f := snapshotFixture(t, store.LedgerKind)
			ctx := t.Context()
			f.addSnapshot("a", store.LedgerKind)
			f.m.cfg.rebaseEditLimit = 1
			f.dev.loseRebase = func(n int) bool { return phase == "lost reply" && n == 1 }
			f.dev.beforeRebase = func(n int) {
				if n == 1 {
					f.dev.online.Store(false)
				}
			}
			_, err := f.ledger.CommitMain(ctx, "p1", []ledger.Decision{
				{Number: 0, Title: "Storage", Body: []byte("new")},
				{Number: 1, Title: "Second", Body: []byte("new")},
			}, ledger.CommitOptions{Author: "writer", Message: "Publish two edits"})
			check(t, err)
			f.m.process(ctx, "a")
			l := f.readSnapshot("a", store.LedgerKind)
			if !l.HasInstallPlan || l.Pending != store.SessionLedgerSync || f.dev.calls("rebase_ledger") != 1 {
				t.Fatalf("snapshot did not pause after the first checkpoint: %+v", l)
			}
			f.message("a", "start")
			inputs, held := f.takeWithSyncHold("a")
			if !held || len(inputs) != 0 {
				t.Fatalf("offline checkpoint let the turn start: %v %v", inputs, held)
			}
			f.dev.online.Store(true)
			f.m.process(ctx, "a")
			inputs, held = f.takeWithSyncHold("a")
			if held || len(inputs) != 2 || inputs[0].Note != "ledger_synced" || inputs[1].Text != "start" {
				t.Fatalf("reconnected install did not release the input: %v %v", inputs, held)
			}
		})
	}
}

func TestSnapshotNoteBoundAndDecisionIdentity(t *testing.T) {
	f := snapshotFixture(t, store.LedgerKind)
	l := f.addSnapshot("a", store.LedgerKind)
	put := func(changes store.SnapshotChanges) {
		t.Helper()
		changes.Bound(l.Kind)
		check(t, f.st.Tx(t.Context(), func(ctx context.Context, tx store.Ops) error {
			_, err := f.m.submitNote(ctx, tx, l, &note{category: "ledger_synced", deferred: true, changes: &changes})
			return err
		}))
	}
	var entries []store.SnapshotFileChange
	for i := store.MaxSnapshotNoteEntries; i >= 0; i-- {
		entries = append(entries, store.SnapshotFileChange{Path: fmt.Sprintf("D%d-old.md", i), Number: fmt.Sprintf("D%d", i),
			Title: "Old", Action: "added", Sources: []string{"older"}})
	}
	put(store.SnapshotChanges{Files: entries, Commits: 1})
	put(store.SnapshotChanges{Commits: 1, Files: []store.SnapshotFileChange{{Path: "new/D2-new.md", Number: "D2", Title: "New",
		Action: "modified", Sources: []string{"newer"}}}})
	notes, err := f.st.ListPendingSnapshotNotes(t.Context(), "a", l.Kind)
	check(t, err)
	if len(notes) != 1 {
		t.Fatalf("pending notes: %v", notes)
	}
	change := notes[0].Changes
	if len(change.Files) != store.MaxSnapshotNoteEntries || change.Dropped != 1 || change.Files[2].Path != "new/D2-new.md" ||
		change.Files[2].Action != "modified" || !slices.Equal(change.Files[2].Sources, []string{"newer", "older"}) {
		t.Fatalf("bounded note: count=%d dropped=%d entry=%v", len(change.Files), change.Dropped, change.Files[2])
	}
	text := snapshotChangesText(l, change)
	if !strings.Contains(text, "1001 entries") || !strings.Contains(text, "901 more") || !strings.Contains(text, "Re-read the whole snapshot") {
		t.Fatal("capped note did not show the total and reread instruction")
	}
}

func TestSnapshotNoteSurvivesDeferredNoteFolding(t *testing.T) {
	f := snapshotFixture(t, store.MemoryKind)
	l := f.addSnapshot("a", store.MemoryKind)
	ctx := t.Context()
	makeNote := func(id, category string) store.Input {
		return store.Input{InputID: id, ClientMsgID: id, SessionID: l.SessionID, Kind: store.InputNote,
			Note: category, Text: id, Deferred: true, Priority: store.InputNormal, CreatedAt: f.m.now()}
	}
	for i := range store.MaxDeferredNotes {
		_, err := f.st.SubmitInput(ctx, makeNote(fmt.Sprintf("ordinary-%d", i), noteDiscarded))
		check(t, err)
	}
	check(t, f.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		_, err := f.m.submitNote(ctx, tx, l, &note{category: "memory_synced", deferred: true,
			changes: &store.SnapshotChanges{Files: []store.SnapshotFileChange{{Path: "Shared.md", Action: "added"}}}})
		return err
	}))
	if n := len(f.notes("a", noteDiscarded)); n != store.MaxDeferredNotes {
		t.Fatalf("snapshot note counted against ordinary held notes: %d", n)
	}
	n, err := f.st.FoldDeferredNotes(ctx, makeNote("folded", noteDiscarded))
	check(t, err)
	pending, err := f.st.ListPendingSnapshotNotes(ctx, l.SessionID, l.Kind)
	check(t, err)
	if n != store.MaxDeferredNotes || len(pending) != 1 || len(f.notes("a", noteDiscarded)) != 1 || len(f.notes("a", "memory_synced")) != 1 {
		t.Fatalf("folded %d ordinary notes, retained snapshot metadata %+v", n, pending)
	}
	if inputs, held := f.takeWithSyncHold("a"); held || len(inputs) != 0 {
		t.Fatalf("deferred notes started a turn: %v %v", inputs, held)
	}
}

type reconnectSnapshotPages struct {
	store.Store
	rows []store.SessionLedger
}

func (s reconnectSnapshotPages) ListSessionLedgers(_ context.Context, f store.SessionLedgerFilter) ([]store.SessionLedger, error) {
	i := 0
	for i < len(s.rows) && s.rows[i].SessionID <= f.After {
		i++
	}
	return s.rows[i:min(len(s.rows), i+f.Limit)], nil
}

func TestReconnectScansPastPeriodicLimit(t *testing.T) {
	f := snapshotFixture(t, store.LedgerKind)
	var rows []store.SessionLedger
	for i := range scanLimit + 1 {
		rows = append(rows, store.SessionLedger{SessionID: fmt.Sprintf("session-%04d", i), State: store.SessionLedgerReady})
	}
	f.m.cfg.Store = reconnectSnapshotPages{Store: f.st, rows: rows}
	f.m.scan(t.Context(), "d1", "", store.LedgerKind)
	if !f.m.queued[rows[scanLimit].SessionID] {
		t.Fatal("reconnection did not reach the last ready snapshot")
	}
}

func TestSyncOfflineScanDoesNotWakeInputs(t *testing.T) {
	f := snapshotFixture(t, store.LedgerKind)
	ctx := t.Context()
	f.addSnapshot("a", store.LedgerKind)
	f.setRow("a", func(l *store.SessionLedger) {
		l.Pending = store.SessionLedgerSync
		l.RetryAt = 0
	})
	f.dev.online.Store(false)
	before := f.wake.count("a")
	f.m.scan(ctx, "", "", store.LedgerKind)
	f.m.process(ctx, "a")
	if n := f.wake.count("a"); n != before {
		t.Fatalf("periodic scan woke offline inputs: %d times", n-before)
	}
	f.m.scan(ctx, "d1", "", store.LedgerKind)
	if n := f.wake.count("a"); n != before+1 {
		t.Fatalf("offline link change woke inputs %d times", n-before)
	}
}

func TestStaleLaterCheckpointKeepsSkippedLocalWrite(t *testing.T) {
	for _, loseReply := range []bool{false, true} {
		t.Run(fmt.Sprintf("lose reply %t", loseReply), func(t *testing.T) {
			f := snapshotFixture(t, store.LedgerKind)
			ctx := t.Context()
			a := f.addSnapshot("a", store.LedgerKind)
			f.collectSnapshotForTest("a", store.LedgerKind)
			f.m.cfg.rebaseEditLimit = 2
			f.dev.loseRebase = func(n int) bool { return loseReply && n == 1 }
			f.dev.beforeRebase = func(n int) {
				switch {
				case n == 1:
					req := f.dev.requests[len(f.dev.requests)-1].GetRebaseLedger()
					i := slices.IndexFunc(req.GetEdits(), func(e *pb.RebaseLedgerRequest_Edit) bool { return e.GetPath() == "D0-Storage.md" })
					if i < 0 {
						t.Fatal("the first checkpoint did not include the shared file")
					}
					writeFile(t, a.Path, "D0-Storage.md", req.GetEdits()[i].GetContent())
				case n == 2 && !loseReply || n == 3 && loseReply:
					writeFile(t, a.Path, "D?a-Local.md", decision("D?a", "Local", "Local work.\n"))
				}
			}
			_, err := f.ledger.CommitMain(ctx, "p1", []ledger.Decision{
				{Number: 0, Title: "Storage", Body: []byte("Shared edit.\n")},
				{Number: 1, Title: "First", Body: []byte("Installed and rolled back.\n")},
				{Number: 2, Title: "Second", Body: []byte("Never installed.\n")},
			}, ledger.CommitOptions{Author: "writer", Message: "Publish two checkpoints"})
			check(t, err)
			f.m.process(ctx, "a")
			if loseReply {
				f.setRow("a", func(l *store.SessionLedger) { l.RetryAt = 0 })
				f.m.process(ctx, "a")
			}
			f.m.process(ctx, "a")
			f.m.process(ctx, "a")
			got := f.readSnapshot("a", a.Kind)
			shared, _ := readFile(t, a.Path, "D0-Storage.md")
			_, first := readFile(t, a.Path, "D1-First.md")
			_, second := readFile(t, a.Path, "D2-Second.md")
			if got.ViewCommit != a.ViewCommit || got.ChangesetID == "" || !strings.Contains(shared, "Shared edit.") || first || second {
				t.Fatalf("rollback did not preserve the skipped edit: row=%+v shared=%q first=%t second=%t", got, shared, first, second)
			}
			if changes := f.changes(got.ChangesetID); !slices.Equal(changes, []string{"D0-Storage.md", "D?a-Local.md added"}) {
				local, exists := readFile(t, a.Path, "D?a-Local.md")
				t.Fatalf("local changeset has %v, local=%q exists=%t row=%+v", changes, local, exists, got)
			}
		})
	}
}

func TestUndispatchedSyncAllowsOfflineTurn(t *testing.T) {
	f := snapshotFixture(t, store.MemoryKind)
	ctx := t.Context()
	a := f.addSnapshot("a", store.MemoryKind)
	f.publishMemory([]memoryfmt.File{{Name: "Main.md", Content: []byte("incoming")}})
	submit := f.m.cfg.Submit
	f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
		if call.GetRebaseLedger() != nil {
			out := make(subscription, 2)
			out <- &pb.CallUpdate{Update: &pb.CallUpdate_Dispatched_{Dispatched: &pb.CallUpdate_Dispatched{}}}
			out <- &pb.CallUpdate{Update: &pb.CallUpdate_Rejected_{Rejected: &pb.CallUpdate_Rejected{
				Code: pb.CallUpdate_Rejected_CODE_OVERLOADED,
			}}}
			return out, nil
		}
		return submit(ctx, user, device, call)
	}
	f.m.process(ctx, "a")
	l := f.readSnapshot("a", a.Kind)
	if !l.HasInstallPlan || l.InstallDispatched || l.Pending != store.SessionLedgerNoWork {
		t.Fatalf("expected an undispatched plan after the refusal: %+v", l)
	}
	// Rearming the sync while online does not make an undispatched plan
	// hold if the link then goes offline before the next request.
	prev := l.UpdatedAt
	l.RetryAt, l.UpdatedAt = 0, prev+1
	ok, err := f.st.UpdateSessionLedger(ctx, l, prev)
	check(t, err)
	if !ok {
		t.Fatal("could not clear the retry time")
	}
	head, err := f.memory.Head(ctx, "p1")
	check(t, err)
	f.m.MainLineAdvanced(ctx, "p1", a.Kind, head)
	f.dev.online.Store(false)
	f.message("a", "start offline")
	if batch, held := f.takeWithSyncHold("a"); held || len(batch) != 1 {
		t.Fatalf("undispatched plan held an offline turn: %v %v", batch, held)
	}
}

func TestSyncFailureNoteIsHeldAndQuotesTheDeviceError(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			ctx := t.Context()
			f.addSnapshot("a", kind)
			b := f.addSnapshot("b", kind)
			path, _, contents, _, _ := incomingFile(kind)
			writeFile(t, b.Path, path, contents)
			merged := f.mergeSnapshotForTest("b", kind)
			submit := f.m.cfg.Submit
			f.m.cfg.Submit = func(ctx context.Context, user, device string, call *pb.DeviceCall) (workspaces.Subscription, error) {
				if call.GetRebaseLedger() != nil {
					out := make(subscription, 1)
					out <- &pb.CallUpdate{Update: &pb.CallUpdate_Result{Result: &pb.DeviceResult{
						Detail: &pb.DeviceResult_RebaseLedger{RebaseLedger: &pb.RebaseLedgerResult{
							Error: pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_BUSY, ErrorDetail: "another process\nheld the lock",
						}},
					}}}
					return out, nil
				}
				return submit(ctx, user, device, call)
			}
			for range maxDeviceFailures {
				f.m.process(ctx, "a")
				row := f.readSnapshot("a", kind)
				prev := row.UpdatedAt
				row.RetryAt, row.UpdatedAt = 0, prev+1
				ok, err := f.st.UpdateSessionLedger(ctx, row, prev)
				check(t, err)
				if !ok {
					t.Fatal("could not clear the retry time")
				}
				f.m.MainLineAdvanced(ctx, "p1", kind, merged.ViewCommit)
			}
			if batch, _ := f.takeWithSyncHold("a"); len(batch) != 0 {
				t.Fatalf("sync diagnostic started a turn: %v", batch)
			}
			notes := f.notes("a", noteProblems)
			if len(notes) != 1 || !notes[0].Deferred || !strings.Contains(notes[0].Text, "Circus will retry later") ||
				!strings.Contains(notes[0].Text, `"BUSY (another process\nheld the lock)"`) || strings.Contains(notes[0].Text, "Fix them") {
				t.Fatalf("unexpected sync diagnostic: %+v", notes)
			}
		})
	}
}

func TestForcedCollectionRecoversLostInstallationFirst(t *testing.T) {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		t.Run(kind.String(), func(t *testing.T) {
			f := snapshotFixture(t, kind)
			ctx := t.Context()
			a := f.addSnapshot("a", kind)
			b := f.addSnapshot("b", kind)
			path, _, contents, _, category := incomingFile(kind)
			writeFile(t, b.Path, path, contents)
			merged := f.mergeSnapshotForTest("b", kind)
			f.dev.loseRebase = func(n int) bool { return n == 2 }
			f.m.process(ctx, "a")
			if got := f.readSnapshot("a", kind); !got.InstallDispatched || got.ViewCommit != a.ViewCommit {
				t.Fatalf("expected a paused sync: %+v", got)
			}
			result, err := f.m.force(ctx, "a", kind)
			check(t, err)
			if result.Offline || result.Ledger.ViewCommit != merged.ViewCommit ||
				result.Ledger.HasInstallPlan || result.Ledger.ChangesetID != "" || len(f.notes("a", category)) != 1 {
				t.Fatalf("forced collection did not recover first: %+v", result)
			}
		})
	}
}
