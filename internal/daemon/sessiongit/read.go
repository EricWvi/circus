// Package sessiongit reads the checkout containing a session directory.
package sessiongit

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/gitexec"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
)

var (
	errMalformed        = errors.New("unexpected Git output")
	errUnsafeRepository = errors.New("Git refused repository ownership")
)

// Read runs in the link's ordinary five-second device query slot.
// Keep Git diagnostics off the link, including paths and credentials.
func Read(ctx context.Context, q *pb.DeviceQuery) *pb.DeviceQueryResult {
	fail := func(code pb.DeviceQueryError_Code) *pb.DeviceQueryResult {
		if ctx.Err() != nil {
			code = pb.DeviceQueryError_CODE_GIT_TIMEOUT
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: code}}}
	}
	status, diff := q.GetSessionGitStatus(), q.GetSessionGitDiff()
	cwd := status.GetRoot()
	if diff != nil {
		if !wire.ValidSessionGitDiff(diff.Path, diff.Side) {
			return fail(pb.DeviceQueryError_CODE_GIT_INVALID_PATH)
		}
		cwd = diff.Root
	}
	if !filepath.IsAbs(cwd) || len(cwd) > 4096 || strings.ContainsRune(cwd, 0) || !utf8.ValidString(cwd) {
		return fail(pb.DeviceQueryError_CODE_GIT_INVALID_PATH)
	}
	repo, err := discover(ctx, cwd)
	if errors.Is(err, errUnsafeRepository) {
		return fail(pb.DeviceQueryError_CODE_GIT_UNSAFE_REPOSITORY)
	}
	if errors.Is(err, exec.ErrNotFound) {
		return fail(pb.DeviceQueryError_CODE_GIT_UNAVAILABLE)
	}
	if err != nil {
		return fail(pb.DeviceQueryError_CODE_GIT_IO)
	}
	if repo == nil {
		if diff != nil {
			return fail(pb.DeviceQueryError_CODE_GIT_NOT_REPOSITORY)
		}
		return statusResult(&pb.SessionGitStatus{})
	}
	s, match, err := repo.status(status.GetSummaryOnly(), diff)
	if err != nil {
		return fail(pb.DeviceQueryError_CODE_GIT_IO)
	}
	if diff == nil {
		return statusResult(s)
	}
	if match == nil {
		return fail(pb.DeviceQueryError_CODE_GIT_PATH_NOT_CHANGED)
	}
	d, err := repo.diff(s.Head.Commit, match)
	if err != nil {
		return fail(pb.DeviceQueryError_CODE_GIT_IO)
	}
	return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_SessionGitDiff{SessionGitDiff: d}}
}

func statusResult(s *pb.SessionGitStatus) *pb.DeviceQueryResult {
	return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_SessionGitStatus{SessionGitStatus: &pb.GetSessionGitStatusResponse{Status: s}}}
}

type repository struct {
	ctx            context.Context
	root, relative string
}

func (r *repository) command(args ...string) *exec.Cmd {
	cmd := gitexec.ReadCommand(r.ctx, r.root, append([]string{"-c", "credential.helper=", "-c", "core.askPass="}, args...)...)
	cmd.Env = append(cmd.Env, "LC_ALL=C", "GIT_ASKPASS=", "SSH_ASKPASS=", "GIT_LITERAL_PATHSPECS=1", "GIT_GLOB_PATHSPECS=0", "GIT_NOGLOB_PATHSPECS=0", "GIT_ICASE_PATHSPECS=0", "GIT_DIFF_OPTS=--unified=3")
	return cmd
}

func (r *repository) read(args ...string) (string, error) {
	cmd := r.command(args...)
	var out gitexec.Output
	cmd.Stdout = &out
	if err := gitexec.Run(cmd); err != nil {
		return "", err
	}
	if out.Truncated {
		return "", errMalformed
	}
	return strings.TrimSuffix(out.Buffer.String(), "\n"), nil
}

// Stream variable-length output. Close the pipe on a parse error so a
// writer cannot keep the worker alive after cancellation.
func stream(cmd *exec.Cmd, parse func(io.Reader) error) error {
	in, out := io.Pipe()
	cmd.Stdout = out
	done := make(chan error, 1)
	go func() {
		err := parse(in)
		in.CloseWithError(err)
		done <- err
	}()
	err := gitexec.Run(cmd)
	out.Close()
	if parseErr := <-done; parseErr != nil {
		return parseErr
	}
	return err
}

func discover(ctx context.Context, cwd string) (*repository, error) {
	r := &repository{ctx: ctx, root: cwd}
	cmd := r.command("rev-parse", "--is-inside-work-tree", "--show-toplevel")
	var out, diagnostic gitexec.Output
	cmd.Stdout, cmd.Stderr = &out, &diagnostic
	err := gitexec.Run(cmd)
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 128 && strings.Contains(diagnostic.Buffer.String(), "fatal: detected dubious ownership in repository at ") {
			return nil, errUnsafeRepository
		}
		if strings.HasPrefix(diagnostic.Buffer.String(), "fatal: not a git repository") || out.Buffer.String() == "false\n" {
			return nil, nil
		}
		return nil, err
	}
	if strings.HasPrefix(out.Buffer.String(), "false\n") {
		return nil, nil
	}
	root, ok := strings.CutPrefix(strings.TrimSuffix(out.Buffer.String(), "\n"), "true\n")
	if out.Truncated || !ok || !filepath.IsAbs(root) || !utf8.ValidString(root) {
		return nil, errMalformed
	}
	real, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return nil, err
	}
	rel, err := filepath.Rel(root, real)
	if err != nil || !utf8.ValidString(rel) {
		return nil, errMalformed
	}
	if !filepath.IsLocal(rel) {
		return nil, nil
	}
	// core.worktree must not redirect discovery to a parent checkout.
	// A .git file at the nearest boundary is valid for linked worktrees.
	for dir := real; ; dir = filepath.Dir(dir) {
		_, err := os.Lstat(filepath.Join(dir, ".git"))
		if err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		if err == nil || dir == root {
			if err != nil || dir != root {
				return nil, nil
			}
			break
		}
	}
	r.root = root
	if rel != "." {
		r.relative = filepath.ToSlash(rel)
	}
	return r, nil
}

func (r *repository) operation(oidBytes int) (pb.SessionGitOperation, error) {
	markers := []struct {
		name string
		op   pb.SessionGitOperation
	}{
		{"MERGE_HEAD", pb.SessionGitOperation_SESSION_GIT_OPERATION_MERGE},
		{"rebase-merge", pb.SessionGitOperation_SESSION_GIT_OPERATION_REBASE},
		{"rebase-apply/applying", pb.SessionGitOperation_SESSION_GIT_OPERATION_APPLY},
		{"rebase-apply", pb.SessionGitOperation_SESSION_GIT_OPERATION_REBASE},
		{"CHERRY_PICK_HEAD", pb.SessionGitOperation_SESSION_GIT_OPERATION_CHERRY_PICK},
		{"REVERT_HEAD", pb.SessionGitOperation_SESSION_GIT_OPERATION_REVERT},
		{"sequencer/todo", pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE},
		{"BISECT_LOG", pb.SessionGitOperation_SESSION_GIT_OPERATION_BISECT},
	}
	args := []string{"rev-parse"}
	for _, m := range markers {
		args = append(args, "--git-path", m.name)
	}
	raw, err := r.read(args...)
	if err != nil {
		return 0, err
	}
	paths := strings.Split(raw, "\n")
	for i, m := range markers {
		var path string
		if len(paths) == len(markers) {
			path = paths[i]
		} else {
			// A linked checkout's absolute git directory may contain a newline.
			path, err = r.read("rev-parse", "--git-path", m.name)
			if err != nil {
				return 0, err
			}
		}
		if !filepath.IsAbs(path) {
			path = filepath.Join(r.root, path)
		}
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ENOTDIR) {
			continue
		}
		if err != nil {
			return 0, err
		}
		if info.IsDir() && m.op == pb.SessionGitOperation_SESSION_GIT_OPERATION_REBASE {
			return m.op, nil
		}
		if !info.Mode().IsRegular() {
			continue
		}
		switch m.name {
		case "BISECT_LOG", "rebase-apply/applying":
			return m.op, nil
		case "rebase-merge", "rebase-apply":
			continue
		}
		prefix, err := markerPrefix(path)
		if err != nil {
			return 0, err
		}
		if m.name == "sequencer/todo" {
			// git commit clears the single-commit marker even when more
			// commands remain. Only the first command identifies the sequence.
			switch {
			case strings.HasPrefix(prefix, "pick "):
				return pb.SessionGitOperation_SESSION_GIT_OPERATION_CHERRY_PICK, nil
			case strings.HasPrefix(prefix, "revert "):
				return pb.SessionGitOperation_SESSION_GIT_OPERATION_REVERT, nil
			}
			continue
		}
		// MERGE_HEAD can contain several object names, one per line.
		first, _, _ := strings.Cut(prefix, "\n")
		if validOID(first) && (oidBytes == 0 || len(first) == oidBytes) && strings.Trim(first, "0") != "" {
			return m.op, nil
		}
	}
	return pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE, nil
}

// One full SHA-256 name plus newline also covers the sequencer command.
// Do not block if a marker is replaced with a FIFO between stat and open.
func markerPrefix(path string) (string, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 65))
	return string(data), err
}
