package projectcontext

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/gitexec"
	"github.com/EricWvi/circus/internal/gitenv"
)

func timeZone(tz, localtime string) string {
	valid := func(name string) bool {
		if name == "" || name == "Local" || name == "localtime" || name == "posixrules" ||
			strings.HasPrefix(name, "posix/") || strings.HasPrefix(name, "right/") {
			return false
		}
		_, err := time.LoadLocation(name)
		return err == nil
	}
	tz = strings.TrimPrefix(tz, ":")
	if _, name, ok := strings.Cut("/"+tz, "/zoneinfo/"); ok {
		tz = name
	}
	if valid(tz) {
		return tz
	}
	target, err := os.Readlink(localtime)
	if err == nil {
		_, name, ok := strings.Cut("/"+filepath.ToSlash(target), "/zoneinfo/")
		if ok && valid(name) {
			return name
		}
	}
	return ""
}

type repository struct {
	cwd string
}

func (r repository) run(ctx context.Context, args ...string) (*gitexec.Output, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	flags := []string{"--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
		"-c", "log.showSignature=false", "-c", "submodule.recurse=false", "-c", "core.untrackedCache=false"}
	cmd := exec.CommandContext(ctx, "git", append(flags, args...)...)
	cmd.Dir = r.cwd
	cmd.Env = append(gitenv.WithoutRepository(os.Environ()), "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0",
		"GCM_INTERACTIVE=never", "GIT_PAGER=cat", "GIT_ALLOW_PROTOCOL=", "GIT_NO_LAZY_FETCH=1")
	out := &gitexec.Output{}
	cmd.Stdout = out
	err := gitexec.Run(cmd)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return out, err
}

// Configuration, refs and discovery must be complete before we can use them.
func (r repository) read(ctx context.Context, args ...string) (string, bool) {
	out, err := r.run(ctx, args...)
	if err != nil || out.Truncated || !utf8.Valid(out.Buffer.Bytes()) {
		return "", false
	}
	return strings.TrimSuffix(out.Buffer.String(), "\n"), true
}

func (r repository) canonical(path string) string {
	if path == "" {
		return ""
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(r.cwd, path)
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	return real
}

// RepositoryRoot returns the checkout root containing cwd, or an empty
// string if Git cannot identify a safe root for this directory.
func RepositoryRoot(ctx context.Context, cwd string) string {
	r := repository{cwd}
	path, ok := r.read(ctx, "rev-parse", "--show-toplevel")
	if !ok {
		return ""
	}
	root := r.canonical(path)
	if !r.safeRoot(root) {
		return ""
	}
	return root
}

func gitSnapshot(ctx context.Context, cwd string, probe bool) (*pb.ProjectContextResult_Git, string) {
	budget := 25 * time.Second // Leave time for the rest of the 30 s project_context call.
	if probe {
		budget = 2 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	r := repository{cwd}
	// --path-format=absolute is unavailable before Git 2.31. The common
	// directory can be relative to cwd, even with --absolute-git-dir.
	raw, ok := r.read(ctx, "rev-parse", "--absolute-git-dir", "--git-common-dir", "--is-inside-work-tree", "--show-toplevel")
	parts := strings.Split(raw, "\n")
	if !ok || len(parts) != 4 || parts[2] != "true" {
		return nil, ""
	}
	root := ""
	if top := r.canonical(parts[3]); r.safeRoot(top) {
		root = top
	}
	result := &pb.ProjectContextResult_Git{StatusUnavailable: true}
	dir, common := r.canonical(parts[0]), r.canonical(parts[1])
	if dir == "" || common == "" {
		return result, root
	}
	result.IsWorktree = dir != common
	if probe || root == "" {
		return result, root
	}
	filters, ok := r.filterOverrides(ctx)
	if !ok {
		return result, root
	}
	branch, ok := r.read(ctx, "branch", "--show-current")
	if !ok {
		return result, root
	}
	if branch == "" {
		branch = "HEAD"
	}
	refs, ok := r.read(ctx, "for-each-ref", "--format=%(refname) %(symref)", "refs/remotes/origin")
	if !ok {
		return result, root
	}
	user, err := r.run(ctx, "config", "--default", "", "--get", "user.name")
	if err != nil {
		return result, root
	}
	status, err := r.run(ctx, append(filters, "status", "--short", "--ignore-submodules=all")...)
	if err != nil {
		return result, root
	}
	log, err := r.run(ctx, "log", "--oneline", "-n", "5")
	if err != nil {
		return result, root
	}
	commits := strings.Split(strings.TrimSpace(log.Buffer.String()), "\n")
	commits = commits[:min(len(commits), 5)]
	for i := range commits {
		commits[i] = field(commits[i])
	}
	result.CurrentBranch = field(branch)
	result.MainBranch = field(mainBranch(refs))
	result.UserName = field(strings.TrimSpace(user.Buffer.String()))
	result.Status = shortStatus(strings.ToValidUTF8(status.Buffer.String(), "\uFFFD"))
	result.RecentCommits = strings.Join(commits, "\n")
	result.StatusUnavailable = false
	return result, root
}

// A normal subdirectory is fine. core.worktree must not move the root
// above the nearest .git or outside the checkout.
func (r repository) safeRoot(root string) bool {
	for dir := r.canonical(r.cwd); dir != ""; dir = filepath.Dir(dir) {
		_, err := os.Lstat(filepath.Join(dir, ".git"))
		if err == nil {
			return dir == root
		}
		if !os.IsNotExist(err) || filepath.Dir(dir) == dir {
			break
		}
	}
	return false
}

func (r repository) filterOverrides(ctx context.Context) ([]string, bool) {
	// Never follow repository includes when enumerating filter names.
	drivers := make(map[string]bool)
	var overrides []string
	size := 0
	worktreeConfig := false
	for _, scope := range []string{"--local", "--worktree"} {
		if scope == "--worktree" && !worktreeConfig {
			break
		}
		keys, ok := r.read(ctx, "config", scope, "--no-includes", "--null", "--name-only", "--list")
		if !ok {
			return nil, false
		}
		for key := range strings.SplitSeq(keys, "\x00") {
			if key == "extensions.worktreeconfig" {
				worktreeConfig = true
			}
			if key == "include.path" || strings.HasPrefix(key, "includeif.") {
				return nil, false
			}
			if !strings.HasPrefix(key, "filter.") {
				continue
			}
			i := strings.LastIndexByte(key, '.')
			if i <= len("filter.") || strings.ContainsAny(key, "=\r\n") {
				return nil, false
			}
			name := key[:i]
			if drivers[name] {
				continue
			}
			drivers[name] = true
			for _, setting := range []string{".clean=", ".smudge=", ".process=", ".required=false"} {
				size += len(name) + len(setting) + 4
				if size > 32<<10 {
					return nil, false
				}
				overrides = append(overrides, "-c", name+setting)
			}
		}
	}
	return overrides, true
}

// Bound names and each oneline record independently of the command cap.
func field(s string) string {
	return string([]rune(s)[:min(utf8.RuneCountInString(s), 512)])
}

func mainBranch(refs string) string {
	const prefix = "refs/remotes/origin/"
	branches := make(map[string]bool)
	var head string
	for line := range strings.Lines(refs) {
		ref, target, _ := strings.Cut(strings.TrimSuffix(line, "\n"), " ")
		if ref == prefix+"HEAD" {
			head, _ = strings.CutPrefix(target, prefix)
		} else {
			branches[strings.TrimPrefix(ref, prefix)] = true
		}
	}
	for _, branch := range []string{head, "main", "master"} {
		if branches[branch] {
			return branch
		}
	}
	return "main"
}

func shortStatus(raw string) string {
	// Keep the first column. Claude Code counts UTF-16 code units.
	status := strings.TrimRightFunc(raw, unicode.IsSpace)
	units := 0
	for i, r := range status {
		units += utf16.RuneLen(r)
		if units > 2000 {
			return status[:i] + "\n" + `... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)`
		}
	}
	return status
}
