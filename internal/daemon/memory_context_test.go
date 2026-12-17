//go:build unix

package daemon_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/bashtool"
	"github.com/EricWvi/circus/internal/memoryfmt"
)

func TestProjectContextReadsOwnedMemoryThroughWorkRootAlias(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CIRCUS_HOME", filepath.Join(root, "circus-home"))
	t.Setenv("GIT_CEILING_DIRECTORIES", root)
	work := filepath.Join(root, "real", "work")
	cwd := filepath.Join(root, "agent")
	for _, dir := range []string{work, cwd} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(cwd, "CLAUDE.md"), []byte("Agent instructions"), 0600); err != nil {
		t.Fatal(err)
	}
	symlink := func(name, target string) {
		t.Helper()
		if err := os.Symlink(target, name); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(root, "alias")
	symlink(alias, filepath.Dir(work))
	opts := bashtool.Options{Home: root}
	findTool := func(name string) daemon.Tool {
		t.Helper()
		for _, tool := range daemon.DefaultTools(nil, opts) {
			if tool.Name() == name {
				return tool
			}
		}
		t.Fatalf("daemon registry has no %s tool", name)
		return nil
	}
	loc := &pb.SnapshotLocator{
		SessionId: "main-id", SessionName: "main-session", WorkRoot: filepath.Join(alias, "work"),
		Kind: pb.RepositoryKind_REPOSITORY_KIND_MEMORY,
	}
	const index = "Owned project memory"
	prepared, err := findTool("prepare_ledger").Run(t.Context(), &pb.DeviceCall{
		Tool: &pb.DeviceCall_PrepareLedger{PrepareLedger: &pb.PrepareLedgerRequest{
			Locator: loc, BaseCommit: strings.Repeat("1", 40), Last: true, TotalFiles: 1,
			Files: []*pb.SnapshotFile{{Path: memoryfmt.Index, Content: index}},
		}},
	})
	path := filepath.Join(loc.WorkRoot, ".circus", "main-session", "memory")
	if err != nil || prepared.GetPrepareLedger().GetPath() != path {
		t.Fatalf("prepare through alias: %v, %v", prepared, err)
	}

	// A new registry must resolve the lease path from durable ownership.
	project := findTool("project_context")
	read := func(path string) *pb.ProjectContextResult_MemoryIndex {
		t.Helper()
		result, err := project.Run(t.Context(), &pb.DeviceCall{
			Tool: &pb.DeviceCall_ProjectContext{ProjectContext: &pb.ProjectContextRequest{Cwd: cwd, MemoryDir: path}},
		})
		detail := result.GetProjectContext()
		if err != nil || result.GetOutput().GetIsError() || detail.GetEnvironment() == nil ||
			len(detail.GetFiles()) != 1 || detail.GetFiles()[0].GetContent() != "Agent instructions" {
			t.Fatalf("project context: %v, %v", result, err)
		}
		return detail.GetMemoryIndex()
	}
	if got := read(path); got.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ || string(got.GetContent()) != index {
		t.Fatalf("owned locator path: %v", got)
	}

	unbound := filepath.Join(root, "unbound")
	symlink(unbound, filepath.Dir(work))
	unboundPath := filepath.Join(unbound, "work", ".circus", "main-session", "memory")
	if got := read(unboundPath); got.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED {
		t.Fatalf("unregistered spelling of the same path: %v", got)
	}

	realMemory := filepath.Join(work, ".circus", "main-session", "memory")
	if err := os.Rename(realMemory, realMemory+"-owned"); err != nil {
		t.Fatal(err)
	}
	writeReplacementIndex := func(dir string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, memoryfmt.Index), []byte("Foreign memory"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	standalone := filepath.Join(root, "standalone", ".circus", "main-session", "memory")
	writeReplacementIndex(standalone)
	if got := read(standalone); got.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ ||
		string(got.GetContent()) != "Foreign memory" {
		t.Fatalf("ordinary directory with no ownership record: %v", got)
	}
	writeReplacementIndex(realMemory)
	if got := read(path); got.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED ||
		!strings.Contains(got.GetErrorDetail(), "ownership") {
		t.Fatalf("replacement directory: %v", got)
	}

	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "other")
	writeReplacementIndex(filepath.Join(other, "work", ".circus", "main-session", "memory"))
	symlink(alias, other)
	if got := read(path); got.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED ||
		!strings.Contains(got.GetErrorDetail(), "no longer resolves") {
		t.Fatalf("retargeted work-root alias: %v", got)
	}
}
