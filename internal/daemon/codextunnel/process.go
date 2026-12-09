package codextunnel

import (
	"context"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"syscall"
	"time"
)

const (
	exitGrace   = 2 * time.Second
	termGrace   = 2 * time.Second
	reapGrace   = time.Second
	stderrLimit = 64 << 10
)

type process struct {
	stdin  io.WriteCloser
	stdout io.ReadCloser
	exited <-chan struct{}
	status func() syscall.WaitStatus // valid after exited
	stop   func()                    // closes stdin and waits for cleanup
}

type executor struct {
	exited      <-chan struct{}
	status      func() syscall.WaitStatus
	beforeClose func()
	cleanup     func()
}

func startProcess(ctx context.Context, binary, home string, logger *slog.Logger) (*process, error) {
	cmd := exec.Command(binary, "exec-server", "--listen", "stdio")
	cmd.Dir, cmd.Env = home, os.Environ()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	stdin, input, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer stdin.Close()
	output, stdout, err := os.Pipe()
	if err != nil {
		input.Close()
		return nil, err
	}
	defer stdout.Close()
	stderr, logPipe, err := os.Pipe()
	if err != nil {
		input.Close()
		output.Close()
		return nil, err
	}
	defer logPipe.Close()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, stdout, logPipe
	stderrDone := make(chan struct{})
	log := &stderrLog{logger: logger}
	go func() {
		defer close(stderrDone)
		defer stderr.Close()
		_, _ = io.CopyBuffer(log, stderr, make([]byte, 4096))
	}()
	child, err := launchExecutor(ctx, cmd)
	if err != nil {
		input.Close()
		output.Close()
		logPipe.Close()
		<-stderrDone
		return nil, err
	}

	return &process{
		stdin: input, stdout: output, exited: child.exited, status: child.status,
		stop: func() {
			if child.beforeClose != nil {
				child.beforeClose()
			}
			input.Close()
			waitForExit(child.exited, exitGrace)
			child.cleanup()
			output.Close()
			if !waitForExit(stderrDone, reapGrace) {
				stderr.Close()
				<-stderrDone
			}
			if len(log.tail) != 0 {
				logger.Debug("codex exec-server stderr tail", "output", string(log.tail))
			}
		},
	}, nil
}

func waitForExit(done <-chan struct{}, grace time.Duration) bool {
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

type stderrLog struct {
	logger *slog.Logger
	tail   []byte
}

func (s *stderrLog) Write(p []byte) (int, error) {
	n := len(p)
	if s.tail == nil {
		s.tail = make([]byte, 0, stderrLimit)
	}
	s.logger.Info("codex exec-server stderr", "output", string(p))
	if len(p) >= stderrLimit {
		s.tail = append(s.tail[:0], p[len(p)-stderrLimit:]...)
	} else {
		if overflow := len(s.tail) + len(p) - stderrLimit; overflow > 0 {
			s.tail = append(s.tail[:0], s.tail[overflow:]...)
		}
		s.tail = append(s.tail, p...)
	}
	return n, nil
}
