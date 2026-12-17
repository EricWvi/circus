package library

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
)

func TestInstallSetupScript(t *testing.T) {
	base := resolvedTempDir(t)
	t.Setenv("GIT_CEILING_DIRECTORIES", base)
	root := filepath.Join(base, "repo's root")
	cwd := filepath.Join(root, "sub")
	must(t, os.MkdirAll(cwd, 0700))
	install := func(script string) string {
		t.Helper()
		path, err := installSetupScript(t.Context(), cwd, script)
		must(t, err)
		return path
	}
	if got := install("exit 1"); got != "" {
		t.Fatalf("non-repository script: %q", got)
	}
	must(t, exec.Command("git", "init", "-q", root).Run())
	path := install("exit 42")
	if path != filepath.Join(root, ".circus", "worktree-setup.sh") {
		t.Fatalf("setup path: %q", path)
	}
	if got := install(`false; echo ok; printf '%s|%s' "$CIRCUS_PROJECT_DIR" "$CIRCUS_WORKTREE"`); got != path {
		t.Fatalf("replaced script: %q", got)
	}
	cmd := exec.Command("/bin/bash", path)
	cmd.Dir = cwd
	out, err := cmd.Output()
	must(t, err)
	if string(out) != "ok\n"+root+"|"+cwd {
		t.Fatalf("wrapper output: %q", out)
	}
	if got := install(""); got != "" {
		t.Fatalf("empty script path: %q", got)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("script after removal: %v", err)
	}
	install("")
}

func TestPrepareReportsWorkspaceAndSetupIndependently(t *testing.T) {
	base := resolvedTempDir(t)
	t.Setenv("GIT_CEILING_DIRECTORIES", base)
	root := filepath.Join(base, "repo")
	cwd := filepath.Join(root, "sub")
	must(t, os.MkdirAll(cwd, 0700))
	must(t, exec.Command("git", "init", "-q", root).Run())
	d := newTestDevice(t, wire.DefaultMaxFragmentBytes)
	prepare := func(script string) *pb.AttachmentTransferResult_Prepared {
		t.Helper()
		d.Start(&pb.AttachmentTransfer{TransferId: "prepare", SessionId: "session", Cwd: cwd, Op: &pb.AttachmentTransfer_Prepare_{Prepare: &pb.AttachmentTransfer_Prepare{SetupScript: &script}}})
		result := d.exchange(nil)
		if result.GetPrepared() == nil {
			t.Fatalf("unexpected result: %v", result)
		}
		return result.GetPrepared()
	}
	blocked := filepath.Join(cwd, ".circus")
	must(t, os.WriteFile(blocked, nil, 0600))
	path := filepath.Join(root, ".circus", "worktree-setup.sh")
	if got := prepare("echo ready"); got.WorkspaceError == "" || got.SetupError != "" || got.SetupPath != path {
		t.Fatalf("install: %v", got)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	if got := prepare(""); got.WorkspaceError == "" || got.SetupError != "" || got.SetupPath != "" {
		t.Fatalf("remove: %v", got)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("script after removal: %v", err)
	}
	must(t, os.Remove(blocked))
	must(t, os.Mkdir(path, 0700))
	if got := prepare("echo ready"); got.WorkspaceError != "" || got.DevicePath != blocked || got.SetupError == "" || got.SetupPath != "" {
		t.Fatalf("blocked script: %v", got)
	}
}

// resolvedTempDir resolves symlinks in the temporary directory (macOS /var is
// /private/var), so paths compare with what Git reports for the repository.
func resolvedTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	return dir
}
