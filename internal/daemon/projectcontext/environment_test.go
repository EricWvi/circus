package projectcontext

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/gitenv"
)

func TestDeviceTimeZone(t *testing.T) {
	dir := contextDir(t)
	link := filepath.Join(dir, "localtime")
	if got := timeZone("Invalid/Zone", link); got != "" {
		t.Fatalf("unknown zone = %q", got)
	}
	if err := os.Symlink("/usr/share/zoneinfo/Asia/Shanghai", link); err != nil {
		t.Fatal(err)
	}
	for tz, want := range map[string]string{
		"UTC": "UTC", ":Asia/Shanghai": "Asia/Shanghai", "/usr/share/zoneinfo/Europe/Paris": "Europe/Paris", "America/New_York": "America/New_York", "": "Asia/Shanghai",
		"Local": "Asia/Shanghai", "Invalid/Zone": "Asia/Shanghai", "/etc/localtime": "Asia/Shanghai",
	} {
		if got := timeZone(tz, link); got != want {
			t.Errorf("TZ=%q got %q, want %q", tz, got, want)
		}
	}
}

func TestDeviceGit(t *testing.T) {
	root := contextDir(t)
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(root))
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("TZ", "Asia/Shanghai")
	if got, _ := gitSnapshot(t.Context(), root, false); got != nil {
		t.Fatalf("outside checkout = %v", got)
	}
	git := func(args ...string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), "git", args...)
		cmd.Dir = root
		cmd.Env = gitenv.WithoutRepository(os.Environ())
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	git("init", "--template=", "-b", "topic")
	if got, _ := gitSnapshot(t.Context(), root, false); got == nil || !got.StatusUnavailable {
		t.Fatalf("failed git log must preserve repository membership: %v", got)
	}
	writeContext(t, filepath.Join(root, "file"), "before")
	git("add", "file")
	git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "initial")
	git("update-ref", "refs/remotes/origin/master", "HEAD")
	t.Setenv("GIT_DIR", filepath.Join(root, "unrelated"))
	first := runContext(t, root, root).GetProjectContext()
	got := first.GetGit()
	if first.GetEnvironment().GetTimeZone() != "Asia/Shanghai" || got == nil || got.IsWorktree ||
		got.CurrentBranch != "topic" || got.MainBranch != "master" || got.UserName != "" ||
		got.Status != "" || !strings.HasSuffix(got.RecentCommits, " initial") {
		t.Fatalf("first snapshot = %v", first)
	}
	git("config", "user.name", "Alex")
	git("update-ref", "refs/remotes/origin/main", "HEAD")
	git("update-ref", "refs/remotes/origin/release/stable", "HEAD")
	git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release/stable")
	linked := filepath.Join(root, "linked")
	git("worktree", "add", "--detach", linked)
	writeContext(t, filepath.Join(linked, "file"), "after")
	sub := filepath.Join(linked, "sub")
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	got, _ = gitSnapshot(t.Context(), sub, false)
	if got == nil || !got.IsWorktree || got.CurrentBranch != "HEAD" ||
		got.MainBranch != "release/stable" || got.UserName != "Alex" || got.Status != " M ../file" {
		t.Fatalf("worktree = %v", got)
	}
	writeContext(t, filepath.Join(root, "CLAUDE.md"), "main")
	writeContext(t, filepath.Join(linked, "CLAUDE.md"), "linked")
	writeContext(t, filepath.Join(sub, ".claude", "CLAUDE.md"), "sub")
	files := runContext(t, root, sub).GetProjectContext().GetFiles()
	if len(files) != 2 || files[0].Content != "linked" || files[1].Content != "sub" {
		t.Fatalf("worktree instructions = %v", files)
	}
}

func TestGitTimeout(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script")
	}
	dir := contextDir(t)
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\nexec /bin/sleep 30\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if got, _ := gitSnapshot(ctx, dir, false); got != nil || ctx.Err() != context.DeadlineExceeded {
		t.Fatalf("snapshot = %v, error = %v", got, ctx.Err())
	}
}

func TestShortStatus(t *testing.T) {
	full := strings.Repeat("😀", 1000)
	if got := shortStatus(full + "\n"); got != full {
		t.Fatal("truncated at the limit")
	}
	want := full + "\n" + `... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)`
	if got := shortStatus(full + "x\n"); got != want {
		t.Fatalf("truncated status = %q", got)
	}
}

func TestGitSnapshotConfiguration(t *testing.T) {
	parent := contextDir(t)
	root := filepath.Join(parent, "checkout")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	git := func(args ...string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), "git", args...)
		cmd.Env = gitenv.WithoutRepository(os.Environ())
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	git("init", "--template=", "-b", "main")
	writeContext(t, filepath.Join(root, "file"), "before")
	git("add", "file")
	long := strings.Repeat("x", 2000)
	git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", long)
	git("config", "user.name", long)
	writeContext(t, filepath.Join(root, ".gitattributes"), "file filter=My.Driver\n")
	writeContext(t, filepath.Join(root, "file"), "changed\n")
	git("config", "filter.My.Driver.clean", "touch ran-clean; cat")
	git("config", "filter.My.Driver.required", "true")
	git("config", "core.fsmonitor", "touch ran-monitor")
	for _, driver := range []string{"clean", "process"} {
		if driver == "process" {
			git("config", "filter.My.Driver.process", "touch ran-process")
		}
		got, _ := gitSnapshot(t.Context(), root, false)
		if got == nil || got.StatusUnavailable || got.IsWorktree || !strings.Contains(got.Status, " M file") ||
			len(got.RecentCommits) != 512 || len(got.UserName) != 512 {
			t.Fatalf("unexpected filtered snapshot: %v", got)
		}
		for _, name := range []string{"ran-clean", "ran-monitor", "ran-process"} {
			if _, err := os.Stat(filepath.Join(root, name)); !os.IsNotExist(err) {
				t.Fatalf("unexpected driver marker %s: %v", name, err)
			}
		}
	}
	for _, item := range []struct{ key, value string }{
		{"include.path", "extra"}, {"includeIf.onbranch:main.path", "extra"},
		{"filter.unsafe=name.clean", "cat"}, {"core.worktree", parent},
	} {
		git("config", item.key, item.value)
		if got, _ := gitSnapshot(t.Context(), root, false); got == nil || !got.StatusUnavailable || got.Status != "" {
			t.Fatalf("%s must suppress the snapshot: %v", item.key, got)
		}
		git("config", "--unset", item.key)
	}
}

func TestGitProbeAndTimeoutAfterDiscovery(t *testing.T) {
	dir := contextDir(t)
	if err := os.Mkdir(filepath.Join(dir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	const script = `#!/bin/sh
case "$*" in
  *--path-format*) exit 1;;
  *rev-parse*) printf '%s\n.git\ntrue\n%s\n' "$PWD/.git" "$PWD";;
  *--name-only*) exit 0;;
  *status*) echo started > status-started; /bin/sleep 30;;
  *) echo main;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	if got, _ := gitSnapshot(t.Context(), dir, true); got == nil || got.IsWorktree || !got.StatusUnavailable {
		t.Fatalf("probe = %v", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "status-started")); !os.IsNotExist(err) {
		t.Fatal("probe ran status")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	if got, _ := gitSnapshot(ctx, dir, false); got == nil || !got.StatusUnavailable || got.IsWorktree || ctx.Err() != context.DeadlineExceeded {
		t.Fatalf("snapshot = %v, error = %v", got, ctx.Err())
	}
	if _, err := os.Stat(filepath.Join(dir, "status-started")); err != nil {
		t.Fatal(err)
	}
}
