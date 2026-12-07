package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"syscall"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	"github.com/EricWvi/circus/internal/daemon/toolcontext"
	"github.com/EricWvi/circus/internal/daemon/workspace/library"
)

const (
	errWorktreeExists = circusv1.WorkspaceError_WORKSPACE_ERROR_WORKTREE_EXISTS
	errBaseNotFound   = circusv1.WorkspaceError_WORKSPACE_ERROR_BASE_NOT_FOUND
	errSetupFailed    = circusv1.WorkspaceError_WORKSPACE_ERROR_SETUP_FAILED
)

var agentName = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

var errWorktreeLifetime = errors.New("worktree background lifetime exceeded")

func (p *Prepare) runWorktree(ctx context.Context, call *circusv1.DeviceCall, req *circusv1.PrepareWorkspaceRequest) *prepareResult {
	w := req.Worktree
	if !filepath.IsAbs(w.Dir) || len(w.Dir) > 4096 || !utf8.ValidString(w.Dir) || strings.ContainsRune(w.Dir, 0) {
		return failed("", errInvalidRequest, "")
	}
	dir := filepath.Clean(w.Dir)
	if req.Path != "" || req.RepoUrl != "" || len(w.Name) > 48 || !agentName.MatchString(w.Name) ||
		len(w.Base) > 256 || strings.HasPrefix(w.Base, "-") || strings.ContainsRune(w.Base, 0) ||
		len(w.SetupScript) > 16<<10 || !utf8.ValidString(w.SetupScript) || strings.ContainsRune(w.SetupScript, 0) {
		return failed(dir, errInvalidRequest, "")
	}
	key := preparationKey{path: dir, agent: w.Name}
	if req.ResumeJobId != "" {
		if result := p.resume(ctx, call, req.ResumeJobId, key); result != nil {
			return result
		}
	}
	info, err := os.Stat(dir)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) || (err == nil && !info.IsDir()) {
		return failed(dir, errInvalidRequest, "")
	}
	if err != nil {
		return failed(dir, fsErrorCode(err), "")
	}
	select {
	case p.slots <- struct{}{}:
	default:
		return failed(dir, errBusyCode, "")
	}
	a := &attempt{p: p, path: dir, slot: true}
	env, err := p.opts.Environment.Environment(ctx)
	if err != nil {
		a.release()
		if ctx.Err() != nil {
			return failed(dir, errCancelled, "")
		}
		p.opts.Logger.Warn("worktree preparation could not collect the environment", "error", err)
		return failed(dir, errIO, "")
	}
	if !toolcontext.RequireCompletion(ctx) || errors.Is(ctx.Err(), context.Canceled) {
		a.release()
		return failed(dir, errCancelled, "")
	}
	a.env = gitEnvironment(env)
	toolcontext.StartTimeout(ctx)

	// The caller owns cancellation until the deadline. After promotion the
	// job owns it, using the same operation and its existing lock.
	workCtx, cancel := context.WithCancelCause(context.WithoutCancel(ctx))
	var path atomic.Pointer[string]
	path.Store(&dir)
	result := make(chan *prepareResult, 1)
	go func() {
		defer cancel(nil)
		r := a.prepareWorktree(workCtx, w, env, &path)
		a.release()
		result <- r
	}()
	select {
	case r := <-result:
		return r
	case <-ctx.Done():
	}
	if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		cancel(nil)
		return <-result
	}
	select {
	case r := <-result:
		return r
	default:
	}
	currentPath := func() string { return *path.Load() }
	lifetime := p.opts.Clock.After(BackgroundLifetime)
	job, err := p.background(call, key, currentPath, "prepare agent worktree "+w.Name, func(stop <-chan struct{}) (*prepareResult, workspaceError) {
		select {
		case r := <-result:
			return r, 0
		case <-stop:
			cancel(nil)
		case <-lifetime:
			cancel(errWorktreeLifetime)
		}
		return <-result, errCancelled
	})
	if err == nil {
		return inBackground(currentPath(), job.id)
	}
	// A failed promotion must join the worker and its rollback before answering.
	cancel(nil)
	if job != nil {
		<-job.done
		return job.result
	}
	r := <-result
	if r.Error == errCancelled && !errors.Is(err, jobs.ErrShutdown) && !errors.Is(err, errClosed) {
		p.opts.Logger.Warn("worktree preparation could not move to the background", "path", r.Path, "error", err)
		r.Error = errIO
	}
	return r
}

func (a *attempt) prepareWorktree(ctx context.Context, w *circusv1.PrepareWorkspaceRequest_Worktree, env []string, path *atomic.Pointer[string]) (result *prepareResult) {
	var top, branch, rollbackTip string
	var state worktreeState
	defer func() {
		if recover() != nil {
			a.p.opts.Logger.Error("worktree preparation panicked", "path", a.path, "stack", string(debug.Stack()))
			result = failed(a.path, errIO, "")
		}
		if result.Outcome == circusv1.PrepareWorkspaceResult_OUTCOME_READY && ctx.Err() == nil {
			return
		}
		if ctx.Err() != nil {
			result.Outcome = circusv1.PrepareWorkspaceResult_OUTCOME_FAILED
			result.Action = 0
			result.Branch, result.BaseCommit = "", ""
			result.Error = worktreeStopCode(ctx)
			if result.Error != errTimeout {
				result.SetupOutput = ""
			}
		}
		if rollbackTip != "" {
			a.rollbackWorktree(context.Background(), top, branch, rollbackTip, state, result)
		}
	}()
	topResult, failure := a.runGit(ctx, a.path, "rev-parse", "--show-toplevel")
	if failure != nil {
		if failure.Error == errGitMissing {
			return ready(a.path, circusv1.PrepareWorkspaceResult_ACTION_NOT_REPOSITORY)
		}
		return failure
	}
	if topResult.code != 0 {
		for line := range strings.SplitSeq(string(topResult.stderr), "\n") {
			if strings.HasPrefix(line, "fatal: not a git repository") || line == "fatal: this operation must be run in a work tree" {
				return ready(a.path, circusv1.PrepareWorkspaceResult_ACTION_NOT_REPOSITORY)
			}
		}
		return a.gitFailure(topResult)
	}
	top = strings.TrimSuffix(string(topResult.stdout), "\n")
	// Older Git can succeed with no output when there is no worktree.
	if top == "" {
		return ready(a.path, circusv1.PrepareWorkspaceResult_ACTION_NOT_REPOSITORY)
	}
	if !filepath.IsAbs(top) || !utf8.ValidString(top) || strings.ContainsRune(top, 0) {
		return a.gitFailure(topResult)
	}
	if strings.ContainsRune(top, '\n') {
		return failed(a.path, errInvalidRequest, "")
	}
	parentPath := filepath.Join(top, ".circus", "worktrees")
	target := filepath.Join(parentPath, w.Name)
	a.path = target
	path.Store(&target)
	branch = "agent/" + w.Name
	ref := "refs/heads/" + branch
	common, failure := a.worktreeCommonDir(ctx, top)
	if failure != nil {
		return failure
	}
	stateDir, err := openWorktreeDir(common, false, "circus", "worktrees")
	if errors.Is(err, os.ErrNotExist) {
		// On a repository's first request, check for conflicts before creating
		// any metadata. Check again once the lock is held.
		if existing := a.existingWorktree(ctx, top, common, branch, ""); existing != nil {
			return existing
		}
		stateDir, err = openWorktreeDir(common, true, "circus", "worktrees")
	}
	if err != nil {
		return a.fsFailure("open worktree state directory", err)
	}
	a.dirs = append(a.dirs, stateDir)
	if failure := a.takeLock(stateDir, w.Name); failure != nil {
		return failure
	}
	state = newWorktreeState(stateDir, top, w.Name)
	record, err := state.read()
	if err != nil {
		return a.fsFailure("read worktree record", err)
	}
	if record.base != "" && !record.completed {
		rollbackTip = record.base
		recovery := failed(target, errIO, "")
		if !a.rollbackWorktree(ctx, top, branch, rollbackTip, state, recovery) {
			if ctx.Err() == nil {
				rollbackTip = ""
				return recovery
			}
			return failed(target, worktreeStopCode(ctx), "")
		}
		rollbackTip = ""
		record = worktreeRecord{}
	}
	if existing := a.existingWorktree(ctx, top, common, branch, record.base); existing != nil {
		return existing
	}

	startPoint := w.Base
	if startPoint == "" {
		startPoint = "HEAD"
	}
	base, failure := a.resolveWorktreeBase(ctx, top, startPoint)
	if failure != nil {
		return failure
	}
	if failure := a.makeWorktreeParent(top); failure != nil {
		return failure
	}
	if tip, failure := a.branchTip(ctx, top, ref); failure != nil {
		return failure
	} else if tip != "" {
		return failed(target, errWorktreeExists, "")
	}
	if err := ctx.Err(); err != nil {
		return failed(target, worktreeStopCode(ctx), "")
	}
	if err := state.write(worktreeRecord{base: base}); err != nil {
		return a.fsFailure("record worktree in progress", err)
	}
	rollbackTip = base
	add, err := runGitOutput(ctx, a.git, a.env, top, nil, "worktree", "add", "-b", branch, "--", target, startPoint)
	if add.code != 0 {
		return a.gitFailure(add)
	}
	if err != nil || ctx.Err() != nil {
		return failed(target, errCancelled, "")
	}
	var output string
	if w.SetupScript != "" {
		output, failure = a.setupWorktree(ctx, top, w, env)
		if failure != nil {
			return failure
		}
	}
	if ctx.Err() != nil {
		return failed(target, errCancelled, "")
	}
	if err := state.write(worktreeRecord{base: base, completed: true}); err != nil {
		return a.fsFailure("record worktree completion", err)
	}
	return worktreeReady(target, branch, base, output)
}

func worktreeStopCode(ctx context.Context) workspaceError {
	if errors.Is(context.Cause(ctx), errWorktreeLifetime) {
		return errTimeout
	}
	return errCancelled
}

func (a *attempt) makeWorktreeParent(top string) *prepareResult {
	root, err := library.PrepareWorkspace(top)
	if err != nil {
		return a.fsFailure("prepare .circus", err)
	}
	defer root.Close()
	if err := root.Mkdir("worktrees", 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return a.fsFailure("create worktree parent", err)
	}
	return nil
}

func (a *attempt) branchTip(ctx context.Context, top, ref string) (string, *prepareResult) {
	result, failure := a.runGit(ctx, top, "rev-parse", "--verify", "--quiet", ref)
	if failure != nil {
		return "", failure
	}
	if result.code == 1 {
		return "", nil
	}
	tip := strings.TrimSuffix(string(result.stdout), "\n")
	if result.code != 0 || !objectID(tip) {
		return "", a.gitFailure(result)
	}
	return tip, nil
}

func (a *attempt) resolveWorktreeBase(ctx context.Context, top, base string) (string, *prepareResult) {
	// Resolve the expression first so revision searches such as :/pattern
	// keep their meaning. Then peel the object to a commit.
	for _, suffix := range []string{"", "^{commit}"} {
		result, failure := a.runGit(ctx, top, "rev-parse", "--verify", "--quiet", base+suffix)
		if failure != nil {
			return "", failure
		}
		if result.code == 1 {
			return "", failed(a.path, errBaseNotFound, "")
		}
		base = strings.TrimSuffix(string(result.stdout), "\n")
		if result.code != 0 || !objectID(base) {
			return "", a.gitFailure(result)
		}
	}
	return base, nil
}

func objectID(hash string) bool {
	if len(hash) != 40 && len(hash) != 64 {
		return false
	}
	for _, c := range hash {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func worktreeReady(path, branch, base, output string) *prepareResult {
	r := ready(path, circusv1.PrepareWorkspaceResult_ACTION_WORKTREE_CREATED)
	r.Branch, r.BaseCommit, r.SetupOutput = branch, base, output
	return r
}

func (a *attempt) gitFailure(result gitResult) *prepareResult {
	return failed(a.path, errIO, stderrDetail(result.stderr, result.stderrDropped, ""))
}
