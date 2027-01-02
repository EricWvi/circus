// Package gitexec bounds the output and lifetime of device Git commands.
package gitexec

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

const maxGitOutput = 64 << 10

// Output retains a bounded prefix while draining the entire pipe.
type Output struct {
	Buffer    bytes.Buffer
	Limit     int // Zero selects the 64 KiB metadata limit.
	Truncated bool
}

func (o *Output) Write(p []byte) (int, error) {
	limit := o.Limit
	if limit == 0 {
		limit = maxGitOutput
	}
	keep := min(len(p), limit-o.Buffer.Len())
	if keep < len(p) {
		o.Truncated = true
	}
	_, _ = o.Buffer.Write(p[:keep])
	return len(p), nil
}

// KillGroup kills the process group or returns os.ErrProcessDone.
func KillGroup(pgid int) error {
	err := syscall.Kill(-pgid, syscall.SIGKILL)
	if errors.Is(err, syscall.ESRCH) {
		return os.ErrProcessDone
	}
	return err
}

// Run owns a fresh process group, including helpers left behind by the leader.
func Run(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return KillGroup(cmd.Process.Pid) }
	cmd.WaitDelay = 100 * time.Millisecond
	if err := cmd.Start(); err != nil {
		return err
	}
	err := cmd.Wait()
	pgid := cmd.Process.Pid
	// Wait owns the leader. Cancel may not have run if the leader exited
	// while a descendant still held its output pipes or ran independently.
	if killErr := KillGroup(pgid); killErr != nil {
		if errors.Is(killErr, os.ErrProcessDone) {
			return err
		}
		return killErr
	}
	if reapErr := ReapGroup(pgid); reapErr != nil {
		return reapErr
	}
	return err
}

// ReapGroup reaps the killed group's processes this process
// adopted, when it runs as PID 1 or a child subreaper.
func ReapGroup(pgid int) error {
	for {
		_, err := syscall.Wait4(-pgid, nil, 0, nil)
		if errors.Is(err, syscall.ECHILD) {
			return nil
		}
		if err != nil && !errors.Is(err, syscall.EINTR) {
			return err
		}
	}
}
