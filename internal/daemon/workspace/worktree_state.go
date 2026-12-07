package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

type worktreeRecord struct {
	base      string
	completed bool
}

type worktreeState struct {
	dir  *os.File
	name string
}

func newWorktreeState(dir *os.File, top, agent string) worktreeState {
	// Each starting checkout has its own target and record. The lock is
	// shared by agent name because the branch is shared across checkouts.
	return worktreeState{dir: dir, name: fmt.Sprintf("%s-%x.state", agent, sha256.Sum256([]byte(top)))}
}

func (s worktreeState) write(record worktreeRecord) error {
	dir := int(s.dir.Fd())
	tmp := s.name + ".tmp"
	// A daemon killed before rename can leave only this temporary file.
	if err := unix.Unlinkat(dir, tmp, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	fd, err := unix.Openat(dir, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(dir, tmp, 0)
	f := os.NewFile(uintptr(fd), tmp)
	status := "pending"
	if record.completed {
		status = "ready"
	}
	_, err = io.WriteString(f, status+"\n"+record.base+"\n")
	if err := errors.Join(err, f.Close()); err != nil {
		return err
	}
	return unix.Renameat(dir, tmp, dir, s.name)
}

func (s worktreeState) read() (worktreeRecord, error) {
	fd, err := unix.Openat(int(s.dir.Fd()), s.name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) {
		return worktreeRecord{}, nil
	}
	if err != nil {
		return worktreeRecord{}, err
	}
	f := os.NewFile(uintptr(fd), s.name)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return worktreeRecord{}, err
	}
	if !info.Mode().IsRegular() {
		return worktreeRecord{}, errors.New("worktree record is not a regular file")
	}
	raw, err := io.ReadAll(io.LimitReader(f, int64(len("pending\n")+64+2)))
	if err != nil {
		return worktreeRecord{}, err
	}
	status, value, _ := strings.Cut(string(raw), "\n")
	base, newline := strings.CutSuffix(value, "\n")
	if (status != "pending" && status != "ready") || !newline || !objectID(base) {
		return worktreeRecord{}, errors.New("invalid worktree record")
	}
	return worktreeRecord{base: base, completed: status == "ready"}, nil
}

func (s worktreeState) remove() error {
	dir := int(s.dir.Fd())
	for _, name := range []string{s.name + ".tmp", s.name} {
		if err := unix.Unlinkat(dir, name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return err
		}
	}
	return nil
}

func (a *attempt) worktreeCommonDir(ctx context.Context, top string) (string, *prepareResult) {
	git, failure := a.runGit(ctx, top, "rev-parse", "--git-common-dir")
	if failure != nil {
		return "", failure
	}
	common := strings.TrimSuffix(string(git.stdout), "\n")
	if git.code != 0 || common == "" || strings.ContainsRune(common, 0) {
		return "", a.gitFailure(git)
	}
	if !filepath.IsAbs(common) {
		common = filepath.Join(top, common)
	}
	return common, nil
}

// openWorktreeDir opens each component below root without following symlinks.
func openWorktreeDir(root string, create bool, parts ...string) (*os.File, error) {
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC
	fd, err := unix.Open(root, flags, 0)
	if err != nil {
		return nil, err
	}
	for _, part := range parts {
		if create {
			if err := unix.Mkdirat(fd, part, 0o700); err != nil && !errors.Is(err, unix.EEXIST) {
				_ = unix.Close(fd)
				return nil, err
			}
		}
		next, err := unix.Openat(fd, part, flags|unix.O_NOFOLLOW, 0)
		_ = unix.Close(fd)
		if err != nil {
			return nil, err
		}
		fd = next
		root = filepath.Join(root, part)
	}
	return os.NewFile(uintptr(fd), root), nil
}

// inspectWorktreeTarget checks the checkout and its ancestors inside top.
// When the parent exists the caller owns its descriptor, which can be used
// for removal without following a replaced parent.
func (a *attempt) inspectWorktreeTarget(top string) (parent *os.File, kind uint32, err error) {
	parent, err = openWorktreeDir(top, false, ".circus", "worktrees")
	if errors.Is(err, unix.ENOENT) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	var st unix.Stat_t
	err = unix.Fstatat(int(parent.Fd()), filepath.Base(a.path), &st, unix.AT_SYMLINK_NOFOLLOW)
	switch {
	case errors.Is(err, unix.ENOENT):
		return parent, 0, nil
	case err == nil && st.Mode&unix.S_IFMT != unix.S_IFLNK:
		return parent, uint32(st.Mode & unix.S_IFMT), nil
	case err == nil:
		err = unix.ELOOP
	}
	_ = parent.Close()
	return nil, 0, err
}

func (a *attempt) existingWorktree(ctx context.Context, top, common, branch, completedBase string) *prepareResult {
	parent, kind, err := a.inspectWorktreeTarget(top)
	if err != nil {
		return a.fsFailure("inspect worktree target", err)
	}
	if parent != nil {
		_ = parent.Close()
	}
	exists := kind != 0
	if exists && completedBase == "" {
		return failed(a.path, errWorktreeExists, "")
	}
	registered, failure := a.worktreeRegistered(ctx, top)
	if failure != nil {
		return failure
	}
	if registered && completedBase != "" && kind == unix.S_IFDIR {
		// A stale registration can point to an ordinary directory or to a
		// checkout from a different repository.
		checkout, failure := a.runGit(ctx, a.path, "rev-parse", "--show-toplevel", "--git-common-dir")
		if failure != nil {
			return failure
		}
		checkoutTop, checkoutCommon, _ := strings.Cut(string(checkout.stdout), "\n")
		checkoutCommon = strings.TrimSuffix(checkoutCommon, "\n")
		if !filepath.IsAbs(checkoutCommon) {
			checkoutCommon = filepath.Join(a.path, checkoutCommon)
		}
		if checkout.code == 0 && checkoutTop == a.path && filepath.Clean(checkoutCommon) == filepath.Clean(common) {
			if failure := a.makeWorktreeParent(top); failure != nil {
				return failure
			}
			return worktreeReady(a.path, branch, completedBase, "")
		}
	}
	if exists || registered {
		return failed(a.path, errWorktreeExists, "")
	}
	tip, failure := a.branchTip(ctx, top, "refs/heads/"+branch)
	if failure != nil {
		return failure
	}
	if tip != "" {
		return failed(a.path, errWorktreeExists, "")
	}
	return nil
}

func (a *attempt) rollbackWorktree(ctx context.Context, top, branch, tip string, state worktreeState, result *prepareResult) bool {
	ctx, cancel := context.WithTimeout(ctx, cleanupLimit)
	defer cancel()
	ok := true
	report := func(step, detail string) {
		ok = false
		a.p.opts.Logger.Warn("worktree rollback failed", "path", a.path, "step", step, "detail", detail)
		message := strings.TrimSpace(detail + "\ncleanup failed (" + step + ")")
		result.ErrorDetail = clipDetail(strings.TrimSpace(result.ErrorDetail + "\n" + message))
	}
	checkTarget := func() *os.File {
		parent, _, err := a.inspectWorktreeTarget(top)
		if err != nil {
			report("inspect worktree target", err.Error())
			if fsErrorCode(err) == errPathConflict {
				result.Error = errPathConflict
				result.SetupOutput = ""
			}
		}
		return parent
	}
	git := func(args ...string) (string, bool) {
		out, err := runGitOutput(ctx, a.git, a.env, top, nil, args...)
		if err == nil && out.code == 0 {
			return "", true
		}
		detail := stderrDetail(out.stderr, out.stderrDropped, "")
		if err != nil {
			detail = strings.TrimSpace(detail + "\n" + stderrDetail([]byte(err.Error()), false, ""))
		}
		return detail, false
	}
	registered, failure := a.worktreeRegistered(ctx, top)
	parent := checkTarget()
	if !ok {
		return false
	}
	if parent != nil {
		defer parent.Close()
	}
	removeArgs := []string{"worktree", "remove", "--force", "--force", "--", a.path}
	var removeDetail string
	var retryRemove bool
	if failure != nil {
		report("git worktree list", failure.ErrorDetail)
	} else if registered {
		detail, removed := git(removeArgs...)
		removeDetail, retryRemove = detail, !removed
	}
	var removeErr error
	if parent != nil {
		removeErr = newRemoval(ctx, false).removeAt(int(parent.Fd()), filepath.Base(a.path), 0)
	}
	if removeErr != nil {
		report("remove worktree directory", stderrDetail([]byte(removeErr.Error()), false, ""))
		if retryRemove {
			report("git worktree remove", removeDetail)
		}
	} else if retryRemove {
		// Git refuses to remove a damaged checkout whose .git link is gone.
		// Once the directory is gone it can drop the registration.
		if parent := checkTarget(); parent != nil {
			_ = parent.Close()
		}
		if !ok {
			return false
		}
		if detail, removed := git(removeArgs...); !removed {
			report("git worktree remove", strings.TrimSpace(removeDetail+"\n"+detail))
		}
	}
	ref := "refs/heads/" + branch
	current, failure := a.branchTip(ctx, top, ref)
	if failure != nil {
		report("resolve branch tip", failure.ErrorDetail)
	} else if current == tip {
		if detail, removed := git("branch", "-D", "--", branch); !removed {
			report("git branch -D", detail)
		}
	}
	if ok {
		if err := state.remove(); err != nil {
			report("remove worktree record", err.Error())
		}
	}
	return ok
}

func (a *attempt) worktreeRegistered(ctx context.Context, top string) (bool, *prepareResult) {
	list := worktreeList{target: "worktree " + a.path, first: true}
	result, err := runGitOutput(ctx, a.git, a.env, top, &list, "worktree", "list", "--porcelain")
	if ctx.Err() != nil {
		return false, failed(a.path, worktreeStopCode(ctx), "")
	}
	if err != nil || result.code != 0 {
		return false, a.gitFailure(result)
	}
	return list.found, nil
}

// worktreeList matches the first line of a porcelain record. The requested
// target cannot contain a newline. Other lines are skipped with bounded memory.
type worktreeList struct {
	target    string
	line      []byte
	truncated bool
	first     bool
	found     bool
}

func (w *worktreeList) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) > 0 && !w.found {
		line, rest, complete := bytes.Cut(p, []byte{'\n'})
		keep := min(len(line), len(w.target)-len(w.line))
		w.line = append(w.line, line[:keep]...)
		w.truncated = w.truncated || keep < len(line)
		if complete {
			w.found = w.first && !w.truncated && string(w.line) == w.target
			w.first = len(w.line) == 0
			w.line, w.truncated = w.line[:0], false
		}
		p = rest
	}
	return n, nil
}
