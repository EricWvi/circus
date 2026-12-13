//go:build e2e && linux

package e2e

import (
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
)

func snapshotProject(t *testing.T, h *harness, browser *http.Client, name string, ledgerOn, memoryOn bool) (project, root string) {
	t.Helper()
	root = filepath.Join(h.dir, "project")
	must(t, os.Mkdir(root, 0o700))
	initAgentRepo(t, root)
	projects := circusv1connect.NewProjectServiceClient(browser, h.base)
	created, err := projects.CreateProject(t.Context(), connect.NewRequest(&pb.CreateProjectRequest{
		Name: name, Locations: []*pb.Project_Location{{Device: "desk", Path: root}},
	}))
	must(t, err)
	project = created.Msg.GetProject().GetProjectId()
	_, err = projects.UpdateProject(t.Context(), connect.NewRequest(&pb.UpdateProjectRequest{
		ProjectId: project, LedgerAndIssues: &ledgerOn, AutoMemory: &memoryOn,
	}))
	must(t, err)
	return project, root
}

func (s *sessionLedgerHarness) snapshot(kind store.RepositoryKind) store.SessionLedger {
	s.t.Helper()
	row, err := s.h.st.GetSessionLedger(s.ctx, s.id, kind)
	must(s.t, err)
	return row
}

func (s *sessionLedgerHarness) waitSnapshotHead(kind store.RepositoryKind, head string) {
	s.t.Helper()
	s.waitFor(kind.String()+" snapshot at "+head, func() bool {
		row := s.snapshot(kind)
		return row.State == store.SessionLedgerReady && row.ViewCommit == head && row.BaseCommit == head &&
			row.Pending == "" && row.ChangesetID == "" && !row.HasInstallPlan
	})
}

func snapshotContents(t *testing.T, dir string) map[string]string {
	t.Helper()
	got := make(map[string]string)
	must(t, filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		body, err := os.ReadFile(path)
		if err == nil {
			got[rel] = string(body)
		}
		return err
	}))
	return got
}

func requireSnapshotContents(t *testing.T, dir string, want map[string]string) {
	t.Helper()
	if got := snapshotContents(t, dir); !maps.Equal(got, want) {
		t.Fatalf("snapshot files = %q, want %q", got, want)
	}
}

func requireSnapshotNote(t *testing.T, note store.SessionEvent, entries ...string) {
	t.Helper()
	for _, entry := range entries {
		if !strings.Contains(string(note.Payload), entry) {
			t.Fatalf("snapshot note is missing %q: %s", entry, note.Payload)
		}
	}
}

func (h *harness) mergeSnapshotAsIntegrator(browser *http.Client, kind pb.RepositoryKind, changeset, path, resolution string) *pb.MergeChangesetResponse {
	h.t.Helper()
	ctx := h.t.Context()
	_, err := circusv1connect.NewMachineServiceClient(browser, h.base).SetWorkerGrant(ctx,
		connect.NewRequest(&pb.SetWorkerGrantRequest{WorkerId: h.worker.PrincipalID, Integrator: true}))
	must(h.t, err)
	api := snapshotChangesetsClient(h.base)
	req := connect.NewRequest(&pb.MergeChangesetRequest{Kind: &kind, ChangesetId: changeset,
		Resolved: []*pb.FileChange{{Path: path, Change: &pb.FileChange_Content{Content: resolution}}},
	})
	req.Header().Set("Authorization", "Bearer "+h.worker.Token)
	merged, err := api.MergeChangeset(ctx, req)
	must(h.t, err)
	if merged.Msg.GetChangeset().GetState() != pb.Changeset_STATE_MERGED || merged.Msg.GetChangeset().GetMergedCommit() == "" {
		h.t.Fatalf("integrator merge = %v", merged.Msg)
	}
	return merged.Msg
}

func TestMainSessionsSyncProjectMemory(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	browser := h.browser()
	project, root := snapshotProject(t, h, browser, "Shared memory", false, true)
	startScriptedWorkerAtCapacity(t, h, nil, 2)
	a := openSnapshotSession(t, h, ctx, browser, project)
	b := openSnapshotSession(t, h, ctx, browser, project)
	aDir := a.checkSnapshots(root, false, true)
	bDir := b.checkSnapshots(root, false, true)
	bMemory := filepath.Join(bDir, "memory")
	const kind = store.MemoryKind
	const prefix = "[circus memory] "
	publish := func(s *sessionLedgerHarness, dir, old, path, body string) string {
		t.Helper()
		s.writeMemory(dir, map[string]string{path: body})
		api := circusv1connect.NewMemoryServiceClient(browser, h.base)
		var head string
		s.waitFor("automatic memory publication", func() bool {
			res, err := api.ListMemoryFiles(ctx, connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project}))
			must(t, err)
			head = res.Msg.GetHeadCommit()
			return head != "" && head != old
		})
		s.waitSnapshotHead(kind, head)
		return head
	}
	first := publish(a, aDir, "", "Alpha.md", "From A.\n")
	b.waitSnapshotHead(kind, first)
	requireSnapshotContents(t, bMemory, map[string]string{"Alpha.md": "From A.\n"})
	note := b.turnWithSnapshotNote("memory_synced", prefix, 1, "Read the new shared notes.")
	requireSnapshotNote(t, note, "added Alpha.md ("+a.session().GetName()+")")
	second := publish(b, bDir, first, "Shared.md", "Original.\n")
	a.waitSnapshotHead(kind, second)

	// A local edit found during sync opens a changeset on B's old view.
	writeLedgerFile(t, filepath.Join(bMemory, "Shared.md"), "B's edit.\n")
	third := publish(a, aDir, second, "Shared.md", "A's edit.\n")
	frozen := b.waitMemory("open divergent memory changeset", func(row store.SessionLedger) bool {
		return row.ChangesetID != "" && row.Pending == ""
	})
	if frozen.ViewCommit != second || frozen.ChangeCount != 1 || frozen.ProblemCount != 0 {
		t.Fatalf("divergent memory snapshot = %+v", frozen)
	}
	latest := publish(a, aDir, third, "Guide.md", "Guide from A.\n")
	if row := b.snapshot(kind); row.ViewCommit != second || row.ChangesetID != frozen.ChangesetID || row.Pending != "" || row.HasInstallPlan {
		t.Fatalf("open memory changeset moved at %s: %+v", latest, row)
	}
	requireSnapshotContents(t, bMemory, map[string]string{"Alpha.md": "From A.\n", "Shared.md": "B's edit.\n"})
	const resolution = "Both edits.\n"
	merged := h.mergeSnapshotAsIntegrator(browser, pb.RepositoryKind_REPOSITORY_KIND_MEMORY, frozen.ChangesetID, "Shared.md", resolution)
	head := merged.GetChangeset().GetMergedCommit()
	b.waitSnapshotHead(kind, head)
	files := map[string]string{"Alpha.md": "From A.\n", "Shared.md": resolution, "Guide.md": "Guide from A.\n"}
	requireSnapshotContents(t, bMemory, files)
	api := circusv1connect.NewMemoryServiceClient(browser, h.base)
	main, err := api.ListMemoryFiles(ctx, connect.NewRequest(&pb.ListMemoryFilesRequest{ProjectId: project}))
	must(t, err)
	if main.Msg.GetHeadCommit() != head || len(main.Msg.GetFiles()) != len(files) {
		t.Fatalf("main-line memory files = %v", main.Msg)
	}
	for path, body := range files {
		res, err := api.GetMemoryFile(ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: project, Path: path}))
		must(t, err)
		if res.Msg.GetCommit() != head || res.Msg.GetContent() != body {
			t.Fatalf("main-line %s = %v", path, res.Msg)
		}
	}
	note = b.turnWithSnapshotNote("ledger_merged", prefix, 1, "Read the integrated notes.")
	requireSnapshotNote(t, note, "modified Shared.md", "added Guide.md ("+a.session().GetName()+")")
	if notes := b.snapshotNotes("memory_synced", prefix); len(notes) != 1 {
		t.Fatalf("the merge delivered a separate memory sync note: %v", notes)
	}
}

func TestMainSessionsSyncLedger(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	browser := h.browser()
	const projectName = "Shared ledger"
	project, root := snapshotProject(t, h, browser, projectName, true, false)
	startScriptedWorkerAtCapacity(t, h, nil, 2)
	a := openSnapshotSession(t, h, ctx, browser, project)
	b := openSnapshotSession(t, h, ctx, browser, project)
	a.checkSnapshots(root, true, false)
	bDir := filepath.Join(b.checkSnapshots(root, true, false), "ledger")
	const kind = store.LedgerKind
	merge := func(s *sessionLedgerHarness, changes *pb.GetSessionLedgerResponse, temporary string, assigned uint32) string {
		t.Helper()
		if !changes.GetFastForward() || changes.GetStatus().GetProblemCount() != 0 {
			t.Fatalf("expected a fast-forward Ledger changeset: %v", changes)
		}
		res, err := s.ledger.MergeSessionLedger(ctx, connect.NewRequest(&pb.MergeSessionLedgerRequest{
			SessionId: s.id, ExpectedChangesetId: changes.GetStatus().GetChangesetId(),
		}))
		must(t, err)
		head := res.Msg.GetChangeset().GetMergedCommit()
		if number, ok := res.Msg.GetNumbers()[temporary]; !ok || number != assigned || head == "" {
			t.Fatalf("fast-forward Ledger merge = %v", res.Msg)
		}
		s.waitSnapshotHead(kind, head)
		return head
	}
	first := merge(a, a.edit(write("D?a-Storage.md", ledgerDecision("D?a", "Storage", "Store the data.\n"))), "D?a", 0)
	b.waitSnapshotHead(kind, first)
	if body, ok := b.file("D0-Storage.md"); !ok || body != ledgerDecision("D0", `"Storage"`, "Store the data.\n") {
		t.Fatalf("synced storage entry = %q", body)
	}
	note := b.heldNote("ledger_synced", 1, "Read the updated ledger.")
	requireSnapshotNote(t, note, "added D0 Storage ("+a.session().GetName()+")")
	second := merge(b, b.edit(write("D?b-Backups.md", ledgerDecision("D?b", "Backups", "Back up nightly.\n"))), "D?b", 1)
	a.waitSnapshotHead(kind, second)

	const later = "D?c-Later.md"
	const backups = "D1-Backups.md"
	open := b.edit(edit(backups, "nightly", "hourly"), write(later, ledgerDecision("D?c", "Later", "Review D1.\n")))
	changeset := open.GetStatus().GetChangesetId()
	if changeset == "" || open.GetStatus().GetChangeCount() != 2 || open.GetStatus().GetProblemCount() != 0 {
		t.Fatalf("Ledger changeset open before A publishes = %v", open)
	}
	merge(a, a.edit(edit(backups, "nightly", "weekly"),
		write("D?d-Restore.md", ledgerDecision("D?d", "Restore", "Practice restoring.\n"))), "D?d", 2)
	if r := b.get(); r.GetFastForward() {
		t.Fatalf("B's Ledger changeset still fast-forwards: %v", r)
	}
	latest := merge(a, a.edit(write("D?e-Verify.md", ledgerDecision("D?e", "Verify", "Check the restored data.\n"))), "D?e", 3)
	if row := b.snapshot(kind); row.ViewCommit != second || row.ChangesetID != changeset || row.Pending != "" || row.HasInstallPlan {
		t.Fatalf("open Ledger changeset moved at %s: %+v", latest, row)
	}
	if body, ok := b.file(backups); !ok || !strings.Contains(body, "Back up hourly.") {
		t.Fatalf("B's change to backups = %q", body)
	}
	if _, ok := b.file(later); !ok {
		t.Fatal("B lost its temporary entry while the changeset was open")
	}
	for _, path := range []string{"D2-Restore.md", "D3-Verify.md"} {
		if _, ok := b.file(path); ok {
			t.Fatalf("B received %s while the changeset was open", path)
		}
	}
	resolved := ledgerDecision("D1", `"Backups"`, "Back up hourly and keep a weekly copy.\n")
	merged := h.mergeSnapshotAsIntegrator(browser, pb.RepositoryKind_REPOSITORY_KIND_LEDGER, changeset, backups, resolved)
	if merged.GetNumbers()["D?c"] != 4 {
		t.Fatalf("integrator assigned numbers = %v", merged.GetNumbers())
	}
	b.waitSnapshotHead(kind, merged.GetChangeset().GetMergedCommit())
	exported := filepath.Join(h.dir, "main-ledger")
	h.ledgerCLI(nil, 0, "export", projectName, "--dir", exported)
	want := snapshotContents(t, exported)
	requireSnapshotContents(t, bDir, want)
	if want[backups] != resolved || want["D4-Later.md"] != ledgerDecision("D4", `"Later"`, "Review D1.\n") {
		t.Fatalf("resolved and renumbered entries = %q, %q", want[backups], want["D4-Later.md"])
	}
	note = b.heldNote("ledger_merged", 2, "Read the integrated ledger.")
	aName := a.session().GetName()
	requireSnapshotNote(t, note, "modified D1 Backups", "added D2 Restore ("+aName+")", "added D3 Verify ("+aName+")", "D4 Later")
	if n := len(b.notes("ledger_synced")); n != 1 {
		t.Fatalf("the merge delivered a separate Ledger sync note, total sync notes = %d", n)
	}
}

func TestMemorySyncBeforeFirstTurn(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	browser := h.browser()
	project, root := snapshotProject(t, h, browser, "Memory at turn start", false, true)
	startScriptedWorker(t, h, nil)
	b := openSnapshotSession(t, h, ctx, browser, project)
	dir := b.checkSnapshots(root, false, true)
	// Publish through another repository manager to record the head in
	// SQLite without notifying the server's snapshot manager.
	memory, err := ledger.NewRepository(h.db, h.st, store.MemoryKind, nil, nil)
	must(t, err)
	defer func() { must(t, memory.Close(ctx)) }()
	const index = "Read the newly installed turn-start memory."
	head, err := memory.CommitMemory(ctx, project, []memoryfmt.File{{Name: "MEMORY.md", Content: []byte(index)}},
		ledger.CommitOptions{Author: "Publisher", Message: "Publish project memory"})
	must(t, err)
	if row := b.snapshot(store.MemoryKind); row.ViewCommit != "" || row.Pending != "" || row.HasInstallPlan {
		t.Fatalf("the idle snapshot was already syncing: %+v", row)
	}
	if s := b.session(); s.GetState() != pb.Session_STATE_IDLE || s.GetTurnCount() != 0 {
		t.Fatalf("session before its first message = %v", s)
	}
	requireAgentPathMissing(t, filepath.Join(dir, "memory", "MEMORY.md"))
	note := b.turnWithSnapshotNote("memory_synced", "[circus memory] ", 1, "/fake memory-index")
	requireSnapshotNote(t, note, "added MEMORY.md (Publisher)")
	for _, event := range b.events() {
		if event.Kind == "ASSISTANT" && strings.Contains(string(event.Payload), "memory index: "+index) {
			b.waitSnapshotHead(store.MemoryKind, head)
			return
		}
	}
	t.Fatal("the first turn did not read the installed MEMORY.md from the daemon")
}
