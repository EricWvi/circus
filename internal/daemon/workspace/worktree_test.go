package workspace_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon"
	"github.com/EricWvi/circus/internal/daemon/workspace"
)

const (
	agentName      = "postgres-agent"
	worktreeMade   = circusv1.PrepareWorkspaceResult_ACTION_WORKTREE_CREATED
	notRepository  = circusv1.PrepareWorkspaceResult_ACTION_NOT_REPOSITORY
	baseNotFound   = circusv1.WorkspaceError_WORKSPACE_ERROR_BASE_NOT_FOUND
	setupFailed    = circusv1.WorkspaceError_WORKSPACE_ERROR_SETUP_FAILED
	worktreeExists = circusv1.WorkspaceError_WORKSPACE_ERROR_WORKTREE_EXISTS
)

func newWorktreeFixture(t *testing.T, configure ...func(*workspace.Options)) *fixture {
	return newFixture(t, append([]func(*workspace.Options){func(opts *workspace.Options) {
		// Use a locale Bash supports on every test host. The clone fixture
		// injects a different locale to exercise git's environment filtering.
		env := opts.Environment.(staticEnv)
		env.env = append(env.env, "LC_ALL=C")
		opts.Environment = env
	}}, configure...)...)
}

func worktreeRequest(dir, base, script string) *circusv1.PrepareWorkspaceRequest {
	return &circusv1.PrepareWorkspaceRequest{Worktree: &circusv1.PrepareWorkspaceRequest_Worktree{
		Dir: dir, Name: agentName, Base: base, SetupScript: script,
	}}
}

func (f *fixture) worktreeCall(req *circusv1.PrepareWorkspaceRequest) *circusv1.DeviceCall {
	call := f.call(req)
	call.SessionId = "worktree-agent-session"
	return call
}

func (f *fixture) prepareWorktree(req *circusv1.PrepareWorkspaceRequest) *circusv1.PrepareWorkspaceResult {
	f.t.Helper()
	return f.wait(f.submit(f.worktreeCall(req))).GetPrepareWorkspace()
}

func (f *fixture) worktreeRepo() string {
	f.t.Helper()
	return f.worktreeRepoAt(filepath.Join(f.root, "repo"))
}

func (f *fixture) worktreeRepoAt(top string) string {
	f.t.Helper()
	mustWrite(f.t, filepath.Join(top, "subdir", "file"), "tracked\n")
	f.git(top, "init", "-q")
	f.git(top, "symbolic-ref", "HEAD", "refs/heads/main")
	f.git(top, "add", ".")
	f.git(top, "commit", "-qm", "first commit")
	return top
}

func (f *fixture) worktreeStatePath(top string) string {
	f.t.Helper()
	common := f.git(top, "rev-parse", "--git-common-dir")
	if !filepath.IsAbs(common) {
		common = filepath.Join(top, common)
	}
	return filepath.Join(common, "circus", "worktrees", fmt.Sprintf("%s-%x.state", agentName, sha256.Sum256([]byte(top))))
}

func agentTarget(top string) string {
	return filepath.Join(top, ".circus", "worktrees", agentName)
}

func expectMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected %s to be absent, stat returned %v", path, err)
	}
}

func (f *fixture) expectWorktreeCleaned(top string) {
	f.t.Helper()
	expectMissing(f.t, agentTarget(top))
	state := f.worktreeStatePath(top)
	expectMissing(f.t, state)
	expectMissing(f.t, state+".tmp")
	if branch := f.git(top, "branch", "--list", "agent/"+agentName); branch != "" {
		f.t.Fatalf("agent branch still exists: %q", branch)
	}
	if list := f.git(top, "worktree", "list", "--porcelain"); strings.Count(list, "worktree ") != 1 {
		f.t.Fatalf("unexpected worktree registrations: %q", list)
	}
}

func TestWorktreePreservesUpstream(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	f.git(top, "remote", "add", "origin", top)
	f.git(top, "fetch", "origin")
	base := f.git(top, "rev-parse", "origin/main")
	r := f.prepareWorktree(worktreeRequest(top, "origin/main", ""))
	expectReady(t, r, worktreeMade)
	if r.BaseCommit != base || f.git(r.Path, "rev-parse", "--abbrev-ref", "@{upstream}") != "origin/main" {
		t.Fatalf("expected worktree at %s tracking origin/main: %v", base, r)
	}
}

func TestWorktreeIgnoreWriteFailure(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	mustMkdir(t, filepath.Join(top, ".circus", ".gitignore"))
	r := f.prepareWorktree(worktreeRequest(top, "", `touch "$CIRCUS_TEST_CTL/setup-ran"`))
	expectFailed(t, r, ioError)
	expectMissing(t, filepath.Join(f.ctl, "setup-ran"))
	f.expectWorktreeCleaned(top)
}

func TestWorktreeNotRepository(t *testing.T) {
	for _, mode := range []string{"directory", "bare", "git missing"} {
		t.Run(mode, func(t *testing.T) {
			f := newWorktreeFixture(t, func(opts *workspace.Options) {
				if mode == "git missing" {
					opts.Git = "/nonexistent/circus-test-git"
				}
			})
			dir := f.home
			switch mode {
			case "bare":
				f.git(dir, "init", "--bare")
			case "git missing":
				dir = f.worktreeRepo()
			}
			r := f.prepareWorktree(worktreeRequest(dir+"/.", "", `printf ran > "$CIRCUS_TEST_CTL/ran"; exit 1`))
			expectReady(t, r, notRepository)
			if r.Path != dir || r.Branch != "" || r.BaseCommit != "" || r.SetupOutput != "" {
				t.Fatalf("wrong shared-directory result: %v", r)
			}
			expectMissing(t, filepath.Join(dir, ".circus"))
			expectMissing(t, filepath.Join(f.ctl, "ran"))
		})
	}
}

func TestWorktreeBaseAndTopLevel(t *testing.T) {
	for _, base := range []string{"", "earlier", ":/first commit"} {
		t.Run(base, func(t *testing.T) {
			f := newWorktreeFixture(t)
			top := f.worktreeRepo()
			first := f.git(top, "rev-parse", "HEAD")
			f.git(top, "tag", "-am", "annotated", "earlier")
			f.git(top, "commit", "-qm", "second", "--allow-empty")
			want := first
			if base == "" {
				want = f.git(top, "rev-parse", "HEAD")
			}
			r := f.prepareWorktree(worktreeRequest(filepath.Join(top, "subdir"), base, ""))
			expectReady(t, r, worktreeMade)
			if r.Path != agentTarget(top) || r.Branch != "agent/"+agentName || r.BaseCommit != want {
				t.Fatalf("wrong prepared worktree: %v, want base %s", r, want)
			}
			if head := f.git(r.Path, "rev-parse", "HEAD"); head != want {
				t.Fatalf("worktree HEAD = %s, want %s", head, want)
			}
			ignore, err := os.ReadFile(filepath.Join(top, ".circus", ".gitignore"))
			if err != nil || string(ignore) != "*" {
				t.Fatalf(".circus/.gitignore = %q, %v", ignore, err)
			}
			if status := f.git(top, "status", "--porcelain", "--untracked-files=all"); status != "" {
				t.Fatalf("main worktree dirty: %q", status)
			}
		})
	}
}

func TestWorktreeRecoversIncompletePreparation(t *testing.T) {
	for _, leftover := range []string{"branch only", "directory only", "registered", "locked", "half removed"} {
		t.Run(leftover, func(t *testing.T) {
			f := newWorktreeFixture(t)
			top := f.worktreeRepo()
			target := agentTarget(top)
			branch := "agent/" + agentName
			old := f.git(top, "rev-parse", "HEAD")
			mustWrite(t, f.worktreeStatePath(top), "pending\n"+old+"\n")
			switch leftover {
			case "branch only":
				f.git(top, "branch", branch)
			case "directory only":
				mustWrite(t, filepath.Join(target, "partial"), "old files")
			default:
				f.git(top, "worktree", "add", "-b", branch, target)
				mustWrite(t, filepath.Join(target, "partial"), "old files")
				if leftover == "locked" {
					f.git(top, "worktree", "lock", "--reason", "initializing", target)
				}
				if leftover == "half removed" {
					if err := os.Remove(filepath.Join(target, ".git")); err != nil {
						t.Fatal(err)
					}
				}
			}
			f.git(top, "commit", "-qm", "new base after restart", "--allow-empty")
			want := f.git(top, "rev-parse", "HEAD")
			r := f.prepareWorktree(worktreeRequest(top, "", `test ! -e partial && printf 'setup ran\n'`))
			expectReady(t, r, worktreeMade)
			if r.BaseCommit != want || r.SetupOutput != "setup ran\n" || f.git(target, "rev-parse", "HEAD") != want {
				t.Fatalf("recovery did not recreate the worktree: %v, want base %s", r, want)
			}
		})
	}
}

func TestWorktreeExistingWithoutRecord(t *testing.T) {
	for _, existing := range []string{"branch", "directory", "registration"} {
		t.Run(existing, func(t *testing.T) {
			f := newWorktreeFixture(t)
			top := f.worktreeRepo()
			target := agentTarget(top)
			branch := "agent/" + agentName
			switch existing {
			case "branch":
				f.git(top, "branch", branch)
				f.git(top, "commit", "-qm", "different base", "--allow-empty")
			case "directory":
				mustWrite(t, filepath.Join(target, "keep"), "user data")
			case "registration":
				f.git(top, "worktree", "add", "--detach", target, "HEAD")
				if err := os.RemoveAll(target); err != nil {
					t.Fatal(err)
				}
			}
			branches := f.git(top, "branch", "-v", "--list", branch)
			list := f.git(top, "worktree", "list", "--porcelain")
			r := f.prepareWorktree(worktreeRequest(top, "bad-base", `touch "$CIRCUS_TEST_CTL/setup-ran"`))
			expectFailed(t, r, worktreeExists)
			if f.git(top, "branch", "-v", "--list", branch) != branches || f.git(top, "worktree", "list", "--porcelain") != list {
				t.Fatal("collision changed a branch or registration")
			}
			if existing == "directory" {
				if data, err := os.ReadFile(filepath.Join(target, "keep")); err != nil || string(data) != "user data" {
					t.Fatalf("existing directory changed: %q, %v", data, err)
				}
			} else {
				expectMissing(t, target)
			}
			expectMissing(t, filepath.Join(top, ".circus", ".gitignore"))
			expectMissing(t, filepath.Dir(f.worktreeStatePath(top)))
			expectMissing(t, filepath.Join(f.ctl, "setup-ran"))
		})
	}
}

func TestWorktreeRecoveryPreservesChangedBranchTip(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	target := agentTarget(top)
	base := f.git(top, "rev-parse", "HEAD")
	f.git(top, "worktree", "add", "-b", "agent/"+agentName, target)
	f.git(target, "commit", "-qm", "agent change", "--allow-empty")
	tip := f.git(target, "rev-parse", "HEAD")
	state := f.worktreeStatePath(top)
	mustWrite(t, state, "pending\n"+base+"\n")
	expectFailed(t, f.prepareWorktree(worktreeRequest(top, "", "")), worktreeExists)
	expectMissing(t, target)
	expectMissing(t, state)
	if got := f.git(top, "rev-parse", "refs/heads/agent/"+agentName); got != tip {
		t.Fatalf("recovery changed branch tip: got %s, want %s", got, tip)
	}
}

func TestWorktreeRejectsNewlineInTopLevel(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepoAt(filepath.Join(f.root, "repo\nname"))
	expectFailed(t, f.prepareWorktree(worktreeRequest(filepath.Join(top, "subdir"), "", "")), invalidRequest)
	expectMissing(t, filepath.Join(top, ".circus"))
	expectMissing(t, filepath.Join(top, ".git", "circus"))
}

func TestWorktreeBadRequest(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	for _, test := range []struct {
		name   string
		change func(*circusv1.PrepareWorkspaceRequest)
	}{
		{"option base", func(r *circusv1.PrepareWorkspaceRequest) { r.Worktree.Base = "--help" }},
		{"long base", func(r *circusv1.PrepareWorkspaceRequest) { r.Worktree.Base = strings.Repeat("a", 257) }},
		{"long name", func(r *circusv1.PrepareWorkspaceRequest) { r.Worktree.Name = strings.Repeat("a", 49) }},
		{"bad name", func(r *circusv1.PrepareWorkspaceRequest) { r.Worktree.Name = "agent--two" }},
		{"relative dir", func(r *circusv1.PrepareWorkspaceRequest) { r.Worktree.Dir = "repo/subdir" }},
		{"nonexistent dir", func(r *circusv1.PrepareWorkspaceRequest) { r.Worktree.Dir = filepath.Join(top, "absent") }},
		{"path set", func(r *circusv1.PrepareWorkspaceRequest) { r.Path = top }},
		{"url set", func(r *circusv1.PrepareWorkspaceRequest) { r.RepoUrl = "file://" + top }},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := worktreeRequest(top, "", "")
			test.change(r)
			expectFailed(t, f.prepareWorktree(r), invalidRequest)
			expectMissing(t, filepath.Join(top, ".circus"))
		})
	}
}

func TestWorktreeBaseNotFound(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	for _, base := range []string{"unknown", "HEAD^{tree}"} {
		expectFailed(t, f.prepareWorktree(worktreeRequest(top, base, "")), baseNotFound)
		f.expectWorktreeCleaned(top)
	}
}

func TestWorktreeSetupOutputAndRepeat(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	target := agentTarget(top)
	before := f.git(top, "rev-parse", "HEAD")
	script := `
if read -r input; then exit 91; fi
printf '%s\n' "$CIRCUS_AGENT_NAME" "$CIRCUS_WORKTREE" "$CIRCUS_PROJECT_DIR" "$PWD" "$SSH_AUTH_SOCK" "$GIT_TERMINAL_PROMPT" > setup-env
printf 'ran\n' >> runs
printf 'discarded%09000d' 0
printf 'stdout\n'
printf 'stderr:\377\n' >&2
`
	r := f.prepareWorktree(worktreeRequest(top, "", script))
	expectReady(t, r, worktreeMade)
	if r.BaseCommit != before || len(r.SetupOutput) != 8192 || !strings.HasSuffix(r.SetupOutput, "stdout\nstderr:�\n") || !utf8.ValidString(r.SetupOutput) {
		t.Fatalf("unexpected setup result: base = %s, output len = %d, tail = %q", r.BaseCommit, len(r.SetupOutput), r.SetupOutput[max(0, len(r.SetupOutput)-30):])
	}
	vars, err := os.ReadFile(filepath.Join(target, "setup-env"))
	want := strings.Join([]string{agentName, target, top, target, "/run/agent.sock", "1", ""}, "\n")
	if err != nil || string(vars) != want {
		t.Fatalf("setup environment = %q, %v; want %q", vars, err, want)
	}
	f.git(target, "commit", "-qm", "agent commit", "--allow-empty")
	if after := f.git(target, "rev-parse", "HEAD"); after == before {
		t.Fatalf("agent commit did not change HEAD: %s", after)
	}
	f.git(target, "checkout", "--detach", "HEAD")
	f.git(top, "worktree", "lock", target)
	r = f.prepareWorktree(worktreeRequest(top, "ignored-unknown-base", script))
	expectReady(t, r, worktreeMade)
	if r.BaseCommit != before || r.SetupOutput != "" {
		t.Fatalf("wrong repeated result: %v, want original base %s", r, before)
	}
	if runs, err := os.ReadFile(filepath.Join(target, "runs")); err != nil || string(runs) != "ran\n" {
		t.Fatalf("setup runs = %q, %v", runs, err)
	}
}

func TestWorktreeRepeatAfterCheckoutCleaned(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	first := f.prepareWorktree(worktreeRequest(top, "", ""))
	expectReady(t, first, worktreeMade)
	f.git(top, "clean", "-ffdx")
	expectMissing(t, first.Path)

	registration := f.git(top, "worktree", "list", "--porcelain")
	if !strings.Contains(registration, "worktree "+first.Path+"\n") {
		t.Fatalf("git clean removed the registration: %q", registration)
	}
	tip := f.git(top, "rev-parse", "refs/heads/"+first.Branch)
	state := f.worktreeStatePath(top)
	before, err := os.ReadFile(state)
	if err != nil {
		t.Fatal(err)
	}
	expectFailed(t, f.prepareWorktree(worktreeRequest(top, "", "exit 5")), worktreeExists)
	expectMissing(t, first.Path)
	expectMissing(t, filepath.Join(top, ".circus", ".gitignore"))
	if f.git(top, "worktree", "list", "--porcelain") != registration || f.git(top, "rev-parse", "refs/heads/"+first.Branch) != tip {
		t.Fatal("repeat changed the registration or branch")
	}
	if after, err := os.ReadFile(state); err != nil || string(after) != string(before) {
		t.Fatalf("repeat changed the completion record: %q, %v", after, err)
	}
}

func TestWorktreeRepeatRestoresIgnoreAfterClean(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	first := f.prepareWorktree(worktreeRequest(top, "", "printf 'setup ran\\n'"))
	expectReady(t, first, worktreeMade)
	ignore := filepath.Join(top, ".circus", ".gitignore")
	f.git(top, "clean", "-fdx", "--", ".circus/.gitignore")
	expectMissing(t, ignore)
	if info, err := os.Stat(first.Path); err != nil || !info.IsDir() {
		t.Fatalf("git clean removed the checkout: %v", err)
	}

	r := f.prepareWorktree(worktreeRequest(top, "", "exit 5"))
	expectReady(t, r, worktreeMade)
	if r.Path != first.Path || r.BaseCommit != first.BaseCommit || r.SetupOutput != "" {
		t.Fatalf("unexpected repeated result: %v", r)
	}
	if got, err := os.ReadFile(ignore); err != nil || string(got) != "*" {
		t.Fatalf(".circus/.gitignore was not restored: %q, %v", got, err)
	}
	if status := f.git(top, "status", "--porcelain", "--untracked-files=all"); status != "" {
		t.Fatalf("main worktree dirty after reuse: %q", status)
	}
}

func TestWorktreeRejectsSymlinksDuringRollback(t *testing.T) {
	for _, replaceParent := range []bool{false, true} {
		t.Run(fmt.Sprintf("parent=%v", replaceParent), func(t *testing.T) {
			f := newWorktreeFixture(t)
			top := f.worktreeRepo()
			target := agentTarget(top)
			req := worktreeRequest(top, "", `
touch "$CIRCUS_TEST_CTL/started"
while [ ! -e "$CIRCUS_TEST_CTL/go" ]; do sleep 0.01; done
exit 5
`)
			id := f.submit(f.worktreeCall(req))
			f.waitForWorktreeFile("started")
			path := target
			if replaceParent {
				path = filepath.Dir(target)
			}
			outside := filepath.Join(f.root, "outside")
			if err := os.Rename(path, outside); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, path); err != nil {
				t.Fatal(err)
			}
			file := filepath.Join(target, "subdir", "file")
			tip := f.git(top, "rev-parse", "refs/heads/agent/"+agentName)
			registration := f.git(top, "worktree", "list", "--porcelain")
			mustWrite(t, filepath.Join(f.ctl, "go"), "")
			expectFailed(t, f.wait(id).GetPrepareWorkspace(), pathConflict)
			expectFailed(t, f.prepareWorktree(req), pathConflict)
			if got, err := os.Readlink(path); err != nil || got != outside {
				t.Fatalf("symlink changed: got %q, %v", got, err)
			}
			if got, err := os.ReadFile(file); err != nil || string(got) != "tracked\n" {
				t.Fatalf("outside checkout changed: got %q, %v", got, err)
			}
			if f.git(top, "rev-parse", "refs/heads/agent/"+agentName) != tip || f.git(top, "worktree", "list", "--porcelain") != registration {
				t.Fatal("symlink conflict changed the branch or registration")
			}
			if record, err := os.ReadFile(f.worktreeStatePath(top)); err != nil || string(record) != "pending\n"+tip+"\n" {
				t.Fatalf("symlink conflict changed the pending record: %q, %v", record, err)
			}
		})
	}
}

func TestWorktreePendingRecordAndLockSurviveClean(t *testing.T) {
	f := newWorktreeFixture(t)
	f.wrapWorktreeGit(`
if [ "$1 $2" = 'worktree add' ]; then
    touch "$CIRCUS_TEST_CTL/before-add"
    while [ ! -e "$CIRCUS_TEST_CTL/go" ]; do sleep 0.01; done
fi
`)
	top := f.worktreeRepo()
	linked := filepath.Join(f.root, "linked checkout")
	f.git(top, "worktree", "add", "-b", "linked", linked)
	req := worktreeRequest(linked, "", "")
	id := f.submit(f.worktreeCall(req))
	f.waitForWorktreeFile("before-add")
	state := f.worktreeStatePath(linked)
	wantDir := filepath.Join(top, ".git", "circus", "worktrees")
	if filepath.Dir(state) != wantDir {
		t.Fatalf("state directory = %q, want %q", filepath.Dir(state), wantDir)
	}
	f.git(linked, "clean", "-fdx")
	expectMissing(t, filepath.Join(linked, ".circus"))
	base := f.git(linked, "rev-parse", "HEAD")
	if got, err := os.ReadFile(state); err != nil || string(got) != "pending\n"+base+"\n" {
		t.Fatalf("record after git clean = %q, %v", got, err)
	}
	lock := filepath.Join(wantDir, "."+agentName+".circus-lock")
	if _, err := os.Stat(lock); err != nil {
		t.Fatalf("lock was not in common git directory: %v", err)
	}
	expectFailed(t, f.prepareWorktree(worktreeRequest(top, "", "")), busy)
	f.d.Cancel(id)
	expectFailed(t, f.wait(id).GetPrepareWorkspace(), cancelled)
	expectMissing(t, state)
	expectMissing(t, lock)
	mustWrite(t, filepath.Join(f.ctl, "go"), "")
	expectReady(t, f.prepareWorktree(req), worktreeMade)
	if got, err := os.ReadFile(state); err != nil || string(got) != "ready\n"+base+"\n" {
		t.Fatalf("completed record = %q, %v", got, err)
	}
	expectReady(t, f.prepareWorktree(req), worktreeMade)
}

func TestWorktreeSetupFailureRollsBack(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	for _, end := range []string{"exit 5", "kill -KILL $$"} {
		r := f.prepareWorktree(worktreeRequest(top, "", "touch setup-file; printf 'setup said why\\n' >&2; "+end))
		expectFailed(t, r, setupFailed)
		if r.SetupOutput != "setup said why\n" || r.ErrorDetail != "" {
			t.Fatalf("setup failure details: %v", r)
		}
		f.expectWorktreeCleaned(top)
	}
	expectReady(t, f.prepareWorktree(worktreeRequest(top, "", "")), worktreeMade)
}

func TestWorktreeRollbackPreservesChangedBranchTip(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	base := f.git(top, "rev-parse", "HEAD")
	r := f.prepareWorktree(worktreeRequest(top, "", `
unset GIT_DIR GIT_WORK_TREE
git -c gc.auto=0 -c maintenance.auto=false -c user.name=Test -c user.email=test@example.com commit --allow-empty -qm 'changed branch tip' || exit 0
exit 1
`))
	expectFailed(t, r, setupFailed)
	expectMissing(t, agentTarget(top))
	if tip := f.git(top, "rev-parse", "refs/heads/agent/"+agentName); tip == base {
		t.Fatalf("expected setup to change the branch tip from %s", base)
	}
}

func TestWorktreeGitFailureRollsBackAndRedactsStderr(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	hook := filepath.Join(top, ".git", "hooks", "post-checkout")
	mustWrite(t, hook, "#!/bin/sh\nprintf '%070000d\\n' 0 >&2\nprintf 'visit https://user:private@example.com/repo?token=secret\\n' >&2\nexit 7\n")
	if err := os.Chmod(hook, 0o755); err != nil {
		t.Fatal(err)
	}
	r := f.prepareWorktree(worktreeRequest(top, "", "exit 1"))
	expectFailed(t, r, ioError)
	if !strings.Contains(r.ErrorDetail, "https://example.com/repo?[redacted]") || strings.Contains(r.ErrorDetail, "private") || strings.Contains(r.ErrorDetail, "secret") {
		t.Fatalf("Git error detail = %q", r.ErrorDetail)
	}
	f.expectWorktreeCleaned(top)
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	expectReady(t, f.prepareWorktree(worktreeRequest(top, "", "")), worktreeMade)
}

func TestWorktreeSmudgeRollback(t *testing.T) {
	for _, mode := range []string{"failing filter", "cancelled checkout", "background checkout timeout"} {
		t.Run(mode, func(t *testing.T) {
			f := newWorktreeFixture(t)
			top := f.worktreeRepo()
			mustWrite(t, filepath.Join(top, ".gitattributes"), "subdir/file filter=agent-test\n")
			f.git(top, "add", ".gitattributes")
			f.git(top, "commit", "-qm", "add test filter")
			f.git(top, "config", "filter.agent-test.required", "true")
			filter := "exit 1"
			if mode != "failing filter" {
				filter = `touch "$CIRCUS_TEST_CTL/filter-started"; exec sleep 1000`
			}
			f.git(top, "config", "filter.agent-test.smudge", filter)
			req := worktreeRequest(top, "", "exit 1")
			id := f.submitTimed(f.worktreeCall(req))
			switch mode {
			case "failing filter":
				expectFailed(t, f.wait(id).GetPrepareWorkspace(), ioError)
			case "cancelled checkout":
				f.waitForWorktreeFile("filter-started")
				f.d.Cancel(id)
				expectFailed(t, f.wait(id).GetPrepareWorkspace(), cancelled)
			case "background checkout timeout":
				f.waitForWorktreeFile("filter-started")
				f.clock.Advance(2 * time.Minute)
				job := f.wait(id).GetPrepareWorkspace()
				if job.Outcome != circusv1.PrepareWorkspaceResult_OUTCOME_IN_BACKGROUND || job.JobId == "" {
					t.Fatalf("checkout did not move to background: %v", job)
				}
				f.clock.Advance(workspace.BackgroundLifetime)
				if info := f.jobEnded(job.JobId); info.State != circusv1.JobEvent_STATE_KILLED {
					t.Fatalf("checkout timeout job state = %s, want KILLED", info.State)
				}
				req.ResumeJobId = job.JobId
				expectFailed(t, f.prepareWorktree(req), timedOut)
			}
			f.expectWorktreeCleaned(top)
			f.idle()
			f.git(top, "config", "filter.agent-test.smudge", "cat")
			expectReady(t, f.prepareWorktree(worktreeRequest(top, "", "")), worktreeMade)
		})
	}
}

func (f *fixture) waitForWorktreeFile(name string) string {
	f.t.Helper()
	path := filepath.Join(f.ctl, name)
	var data []byte
	eventually(f.t, name, func() bool {
		var err error
		data, err = os.ReadFile(path)
		return err == nil
	})
	return strings.TrimSpace(string(data))
}

func TestWorktreeSetupTimeoutKillsProcessGroup(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	req := worktreeRequest(top, "", `
trap '' TERM
sleep 1000 &
printf 'setup started\n'
printf '%s\n' "$!" > "$CIRCUS_TEST_CTL/child.tmp"
mv "$CIRCUS_TEST_CTL/child.tmp" "$CIRCUS_TEST_CTL/child"
wait
`)
	call := f.worktreeCall(req)
	id := f.submitTimed(call)
	child, err := strconv.Atoi(f.waitForWorktreeFile("child"))
	if err != nil || child <= 0 {
		t.Fatalf("invalid child pid: %d, %v", child, err)
	}
	f.clock.Advance(2 * time.Minute)
	background := f.wait(id).GetPrepareWorkspace()
	if background.Outcome != circusv1.PrepareWorkspaceResult_OUTCOME_IN_BACKGROUND || background.JobId == "" {
		t.Fatalf("result = %v, want background job", background)
	}
	f.clock.Advance(58 * time.Minute)
	if info := f.jobEnded(background.JobId); info.State != circusv1.JobEvent_STATE_KILLED {
		t.Fatalf("setup timeout job state = %s, want KILLED", info.State)
	}
	req.ResumeJobId = background.JobId
	r := f.prepareWorktree(req)
	expectFailed(t, r, timedOut)
	if r.SetupOutput != "setup started\n" {
		t.Fatalf("timeout output = %q", r.SetupOutput)
	}
	eventually(t, "the setup child to die", func() bool { return errors.Is(syscall.Kill(child, 0), syscall.ESRCH) })
	f.expectWorktreeCleaned(top)
}

func TestWorktreeSetupExitClosesInheritedPipes(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	id := f.submit(f.worktreeCall(worktreeRequest(top, "", `
sleep 1000 &
printf '%s\n' "$!" > "$CIRCUS_TEST_CTL/child.tmp"
mv "$CIRCUS_TEST_CTL/child.tmp" "$CIRCUS_TEST_CTL/child"
exit 0
`)))
	child, err := strconv.Atoi(f.waitForWorktreeFile("child"))
	if err != nil || child <= 0 {
		t.Fatalf("invalid child pid: %d, %v", child, err)
	}
	// Allow the one-second pipe grace and time to reap the killed child.
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	status, err := f.d.Wait(ctx, id)
	if err != nil {
		t.Fatalf("exited setup still waiting on inherited pipes: %v", err)
	}
	expectReady(t, status.GetResult().GetPrepareWorkspace(), worktreeMade)
	eventually(t, "the setup child to die", func() bool { return errors.Is(syscall.Kill(child, 0), syscall.ESRCH) })
}

func TestWorktreeSetupCancellationRollsBack(t *testing.T) {
	f := newWorktreeFixture(t)
	f.wrapWorktreeGit(`
if [ "$1 $2" = 'worktree remove' ]; then
    touch "$CIRCUS_TEST_CTL/removing"
    while [ ! -e "$CIRCUS_TEST_CTL/go" ]; do sleep 0.01; done
fi
`)
	top := f.worktreeRepo()
	req := worktreeRequest(top, "", `touch "$CIRCUS_TEST_CTL/ready"; exec sleep 1000`)
	id := f.submit(f.worktreeCall(req))
	f.waitForWorktreeFile("ready")
	f.d.Cancel(id)
	f.waitForWorktreeFile("removing")
	f.clock.Advance(daemon.AbandonGrace)
	waitCtx, cancelWait := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancelWait()
	if status, err := f.d.Wait(waitCtx, id); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("call answered before worktree cleanup finished: %v, %v", status, err)
	}
	mustWrite(t, filepath.Join(f.ctl, "go"), "")
	expectFailed(t, f.wait(id).GetPrepareWorkspace(), cancelled)
	f.expectWorktreeCleaned(top)
}

func TestWorktreeBackgroundAndResume(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	req := worktreeRequest(top, "", `
touch "$CIRCUS_TEST_CTL/ready"
while [ ! -e "$CIRCUS_TEST_CTL/go" ]; do sleep 0.01; done
printf 'finished\n'
`)
	id := f.submitTimed(f.worktreeCall(req))
	f.waitForWorktreeFile("ready")
	f.clock.Advance(2 * time.Minute)
	r := f.wait(id).GetPrepareWorkspace()
	if r.Outcome != circusv1.PrepareWorkspaceResult_OUTCOME_IN_BACKGROUND || r.JobId == "" || r.Path != agentTarget(top) {
		t.Fatalf("result = %v, want background job at worktree path", r)
	}
	expectFailed(t, f.prepareWorktree(req), busy)
	req.ResumeJobId = r.JobId
	id = f.submitTimed(f.worktreeCall(req))
	f.clock.Advance(2 * time.Minute)
	if wait := f.wait(id).GetPrepareWorkspace(); wait.Outcome != r.Outcome || wait.JobId != r.JobId || wait.Path != r.Path {
		t.Fatalf("resume = %v, want same background job %v", wait, r)
	}
	id = f.submitTimed(f.worktreeCall(req))
	mustWrite(t, filepath.Join(f.ctl, "go"), "")
	for _, ready := range []*circusv1.PrepareWorkspaceResult{f.wait(id).GetPrepareWorkspace(), f.prepareWorktree(req)} {
		expectReady(t, ready, worktreeMade)
		if ready.SetupOutput != "finished\n" || ready.Path != agentTarget(top) {
			t.Fatalf("wrong resumed result: %v", ready)
		}
	}
}

type gatedWorktreeResume struct {
	*workspace.Prepare
	entered, release, returned chan struct{}
}

func (tool gatedWorktreeResume) Run(ctx context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	close(tool.entered)
	<-tool.release
	defer close(tool.returned)
	return tool.Prepare.Run(ctx, call)
}

func TestWorktreeAbandonedResumeDoesNotStopJob(t *testing.T) {
	f := newWorktreeFixture(t)
	top := f.worktreeRepo()
	req := worktreeRequest(top, "", `
touch "$CIRCUS_TEST_CTL/ready"
while [ ! -e "$CIRCUS_TEST_CTL/go" ]; do sleep 0.01; done
`)
	id := f.submitTimed(f.worktreeCall(req))
	f.waitForWorktreeFile("ready")
	f.clock.Advance(2 * time.Minute)
	job := f.wait(id).GetPrepareWorkspace()
	if job.Outcome != circusv1.PrepareWorkspaceResult_OUTCOME_IN_BACKGROUND || job.JobId == "" {
		t.Fatalf("setup did not move to background: %v", job)
	}
	tool := gatedWorktreeResume{f.prepare, make(chan struct{}), make(chan struct{}), make(chan struct{})}
	dispatcher, err := daemon.NewDispatcher(daemon.Options{Tools: []daemon.Tool{tool}, Clock: f.clock})
	if err != nil {
		t.Fatal(err)
	}
	var release sync.Once
	unblock := func() { release.Do(func() { close(tool.release) }) }
	t.Cleanup(func() {
		unblock()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := dispatcher.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	})
	req.ResumeJobId = job.JobId
	resume := f.worktreeCall(req)
	if _, err := dispatcher.Submit(resume); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	select {
	case <-tool.entered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	dispatcher.Cancel(resume.CallId)
	f.clock.Advance(daemon.AbandonGrace)
	status, err := dispatcher.Wait(ctx, resume.CallId)
	if err != nil || status.GetResult().GetFault().GetCode() != circusv1.DaemonFault_CODE_ABANDONED_AFTER_CANCEL {
		t.Fatalf("resume was not abandoned: %v, %v", status, err)
	}
	unblock()
	select {
	case <-tool.returned:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if info, ok := f.jobs.Get(job.JobId); !ok || info.State != circusv1.JobEvent_STATE_RUNNING {
		t.Fatalf("abandoned resume stopped the background job: %+v", info)
	}
	mustWrite(t, filepath.Join(f.ctl, "go"), "")
	expectReady(t, f.prepareWorktree(req), worktreeMade)
}

func (f *fixture) wrapWorktreeGit(script string) {
	f.t.Helper()
	wrapper := filepath.Join(f.root, "bin", "git")
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\n"+script+"\nexec "+strconv.Quote(f.realGit)+` "$@"`+"\n"), 0o755); err != nil {
		f.t.Fatal(err)
	}
}

func TestWorktreeCleanupReportsErrors(t *testing.T) {
	f := newWorktreeFixture(t)
	fail := filepath.Join(f.ctl, "fail-cleanup")
	mustWrite(t, fail, "")
	f.wrapWorktreeGit(`
if [ "$1 $2" = 'worktree remove' ] && [ -e "$CIRCUS_TEST_CTL/fail-cleanup" ]; then
    printf 'forced cleanup failure\n' >&2
    exit 1
fi
if [ "$1 $2" = 'branch -D' ]; then
    touch "$CIRCUS_TEST_CTL/deleting-branch"
fi
`)
	top := f.worktreeRepo()
	r := f.prepareWorktree(worktreeRequest(top, "", "exit 5"))
	expectFailed(t, r, setupFailed)
	if !strings.Contains(r.ErrorDetail, "forced cleanup failure") || !strings.Contains(r.ErrorDetail, "cleanup failed (git worktree remove)") {
		t.Fatalf("missing cleanup error: %q", r.ErrorDetail)
	}
	if _, err := os.Stat(filepath.Join(f.ctl, "deleting-branch")); err != nil {
		t.Fatalf("branch deletion was not attempted: %v", err)
	}
	base := f.git(top, "rev-parse", "HEAD")
	state := f.worktreeStatePath(top)
	if got, err := os.ReadFile(state); err != nil || string(got) != "pending\n"+base+"\n" {
		t.Fatalf("failed cleanup lost its pending record: %q, %v", got, err)
	}
	if err := os.Remove(fail); err != nil {
		t.Fatal(err)
	}
	expectReady(t, f.prepareWorktree(worktreeRequest(top, "", "")), worktreeMade)
}
