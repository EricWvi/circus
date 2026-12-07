package workspace

import (
	"context"
	"os/exec"
	"slices"
	"time"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/bashtool"
	"github.com/EricWvi/circus/internal/textutil"
)

const (
	setupTimeLimit  = time.Hour
	setupOutputSize = 8 << 10
)

func (a *attempt) setupWorktree(ctx context.Context, top string, w *circusv1.PrepareWorkspaceRequest_Worktree, env []string) (string, *prepareResult) {
	var output setupTail
	cmd := exec.Command(bashtool.CommandShell, "-c", w.SetupScript)
	cmd.Dir = a.path
	// os/exec keeps the last entry for each key, so the agent values win.
	cmd.Env = append(slices.Clone(env), "CIRCUS_AGENT_NAME="+w.Name, "CIRCUS_WORKTREE="+a.path, "CIRCUS_PROJECT_DIR="+top)
	// A shared writer makes os/exec send both streams through one pipe.
	cmd.Stdout, cmd.Stderr = &output, &output
	deadline := a.p.opts.Clock.After(setupTimeLimit)
	proc, err := startProcess(cmd)
	if err != nil {
		a.p.opts.Logger.Warn("could not start worktree setup script", "path", a.path, "error", err)
		return "", failed(a.path, errIO, "")
	}
	var code workspaceError
	select {
	case <-proc.done:
		if !proc.succeeded() {
			code = errSetupFailed
		}
	case <-ctx.Done():
		code = worktreeStopCode(ctx)
	case <-deadline:
		code = errTimeout
	}
	if ctx.Err() != nil {
		code = worktreeStopCode(ctx)
	}
	if code == errTimeout || code == errCancelled {
		proc.terminate()
		<-proc.done
	}
	if code == 0 {
		return output.text(), nil
	}
	r := failed(a.path, code, "")
	if code == errSetupFailed || code == errTimeout {
		r.SetupOutput = output.text()
	}
	return "", r
}

// setupTail keeps only the newest bytes of the combined output.
type setupTail struct {
	buf  [setupOutputSize]byte
	next int
	used int
}

func (t *setupTail) Write(p []byte) (int, error) {
	n := len(p)
	if n >= len(t.buf) {
		p = p[n-len(t.buf):]
	}
	first := copy(t.buf[t.next:], p)
	copy(t.buf[:], p[first:])
	t.next = (t.next + len(p)) % len(t.buf)
	t.used = min(len(t.buf), t.used+len(p))
	return n, nil
}

func (t *setupTail) text() string {
	start := (t.next + len(t.buf) - t.used) % len(t.buf)
	first := min(t.used, len(t.buf)-start)
	raw := make([]byte, t.used)
	copy(raw, t.buf[start:start+first])
	copy(raw[first:], t.buf[:t.used-first])
	text := textutil.NodeUTF8(raw)
	if len(text) > setupOutputSize {
		cut := len(text) - setupOutputSize
		for !utf8.RuneStart(text[cut]) {
			cut++
		}
		text = text[cut:]
	}
	return text
}
