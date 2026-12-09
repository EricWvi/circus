//go:build e2e && linux

package e2e

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/plumbing"
)

func TestImportNativeProjectMemory(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	browser := h.browser()
	projects := circusv1connect.NewProjectServiceClient(browser, h.base)
	memory := circusv1connect.NewMemoryServiceClient(browser, h.base)
	root := filepath.Join(h.dir, "project")
	must(t, os.Mkdir(root, 0o700))
	initAgentRepo(t, root)
	key := strings.Map(func(r rune) rune {
		if 'A' <= r && r <= 'Z' || 'a' <= r && r <= 'z' || '0' <= r && r <= '9' {
			return r
		}
		return '-'
	}, root)
	native := filepath.Join(h.dir, ".claude", "projects", key, "memory")
	must(t, os.MkdirAll(native, 0o700))
	for name, body := range map[string]string{
		"MEMORY.md": "# Notes\n- [Topic](Topic.md)\n",
		"Topic.md":  strings.Repeat("topic\n", 8000),
		"Other.md":  strings.Repeat("other\n", 8000),
		"skip.txt":  "skip",
	} {
		must(t, os.WriteFile(filepath.Join(native, name), []byte(body), 0o600))
	}
	storedPath := root + "/../project"
	alias := filepath.Join(h.dir, "parent-link")
	must(t, os.Symlink(h.dir, alias))
	linkedPath := filepath.Join(alias, "project")
	created, err := projects.CreateProject(ctx, connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Imported memory", Locations: []*pb.Project_Location{
			{Device: "desk", Path: root}, {Device: "desk", Path: storedPath}, {Device: "desk", Path: linkedPath},
		},
	}))
	must(t, err)
	project := created.Msg.GetProject().GetProjectId()
	a := openSnapshotSession(t, h, ctx, browser, project)
	b := openSnapshotSession(t, h, ctx, browser, project)
	aDir := a.checkSnapshots(root, false, true)
	bDir := b.checkSnapshots(root, false, true)
	for _, dir := range []string{aDir, bDir} {
		requireSnapshotContents(t, filepath.Join(dir, "memory"), nil)
	}
	read, err := projects.GetProject(ctx, connect.NewRequest(&pb.GetProjectRequest{ProjectId: project}))
	must(t, err)
	locations := read.Msg.GetProject().GetLocations()
	location := locations[1].GetLocationId()
	if location == "" || location != created.Msg.GetProject().GetLocations()[1].GetLocationId() {
		t.Fatalf("location id = %q", location)
	}
	preview := func(id, path string) *pb.PreviewMemoryImportResponse_Preview {
		t.Helper()
		out, err := memory.PreviewMemoryImport(ctx, connect.NewRequest(&pb.PreviewMemoryImportRequest{ProjectId: project, LocationId: id}))
		must(t, err)
		p := out.Msg.GetPreview()
		if p.GetNativeDir() != native || p.GetLocationPath() != path || p.GetDevice() != "desk" ||
			len(p.GetFiles()) != 3 || len(p.GetSkipped()) != 1 || p.GetSkipped()[0].GetName() != "skip.txt" {
			t.Fatalf("preview = %v", out.Msg)
		}
		return p
	}
	doImport := func(p *pb.PreviewMemoryImportResponse_Preview) *pb.ImportMemoryResponse {
		t.Helper()
		out, err := memory.ImportMemory(ctx, connect.NewRequest(&pb.ImportMemoryRequest{ProjectId: project, LocationId: location,
			ExpectedFingerprint: p.GetFingerprint(), ExpectedHeadCommit: p.GetHeadCommit()}))
		must(t, err)
		return out.Msg
	}
	p := preview(location, storedPath)
	fromLink := preview(locations[2].GetLocationId(), linkedPath)
	if fromLink.GetFingerprint() != p.GetFingerprint() || locations[1].GetPath() != storedPath || locations[2].GetPath() != linkedPath ||
		locations[2].GetLocationId() == location {
		t.Fatalf("locations did not retain their distinct bindings: %v", locations)
	}
	if !p.GetMemoryEmpty() || p.GetHeadCommit() != "" {
		t.Fatalf("initial preview = %v", p)
	}
	commit := doImport(p).GetCommit()
	if commit == "" {
		t.Fatal("import did not publish a commit")
	}
	repo, err := git.PlainOpen(filepath.Join(filepath.Dir(h.db), "memory", project+".git"))
	must(t, err)
	imported, err := repo.CommitObject(plumbing.NewHash(commit))
	must(t, err)
	first, trailer, _ := strings.Cut(imported.Message, "\n\n")
	if imported.Author.Name != "Admin" || imported.Author.Email != "ledger@circus.invalid" ||
		first != fmt.Sprintf("Import project memory from %q at %q", "desk", native) ||
		trailer != "Circus-Memory-Import: true\n" {
		t.Fatalf("import Git metadata = %v, %q", imported.Author, imported.Message)
	}
	readFile, err := memory.GetMemoryFile(ctx, connect.NewRequest(&pb.GetMemoryFileRequest{ProjectId: project, Path: "Topic.md"}))
	must(t, err)
	if readFile.Msg.GetCommit() != commit || readFile.Msg.GetContent() != strings.Repeat("topic\n", 8000) {
		t.Fatalf("wrong imported file or head")
	}
	p = preview(location, storedPath)
	if p.GetMemoryEmpty() || p.GetHeadCommit() != commit {
		t.Fatalf("preview after import = %v", p)
	}
	if out := doImport(p); out.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_MEMORY_NOT_EMPTY {
		t.Fatalf("second import = %v", out)
	}
	history, err := memory.ListMemoryHistory(ctx, connect.NewRequest(&pb.ListMemoryHistoryRequest{ProjectId: project}))
	must(t, err)
	if commits := history.Msg.GetCommits(); len(commits) != 1 || commits[0].GetCommit() != commit || commits[0].GetSessionId() != "" {
		t.Fatalf("import history = %v", history.Msg)
	}
	a.waitSnapshotHead(store.MemoryKind, commit)
	b.waitSnapshotHead(store.MemoryKind, commit)
	for _, dir := range []string{aDir, bDir} {
		requireSnapshotContents(t, filepath.Join(dir, "memory"), map[string]string{
			"MEMORY.md": "# Notes\n- [Topic](Topic.md)\n",
			"Topic.md":  strings.Repeat("topic\n", 8000),
			"Other.md":  strings.Repeat("other\n", 8000),
		})
	}
	startScriptedWorkerAtCapacity(t, h, nil, 2)
	for _, session := range []*sessionLedgerHarness{a, b} {
		note := session.turnWithSnapshotNote("memory_synced", "[circus memory] ", 1, "Read the imported notes.")
		requireSnapshotNote(t, note, "added MEMORY.md (a memory import)", "added Topic.md (a memory import)", "added Other.md (a memory import)")
	}
}
