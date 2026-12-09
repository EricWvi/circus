package codextunnel

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"

	"github.com/EricWvi/circus/internal/execguard"
)

func launchExecutor(ctx context.Context, cmd *exec.Cmd) (executor, error) {
	guard, err := os.Executable()
	if err != nil {
		return executor{}, err
	}
	statusPipe, childStatus, err := os.Pipe()
	if err != nil {
		return executor{}, err
	}
	defer childStatus.Close()
	cmd.Args = append([]string{guard, "internal", "exec-guard", "--stdio", "--parent", strconv.Itoa(os.Getpid()), "--"}, cmd.Args...)
	cmd.Path = guard
	cmd.ExtraFiles = []*os.File{childStatus}
	if err := cmd.Start(); err != nil {
		statusPipe.Close()
		return executor{}, err
	}
	childStatus.Close()
	reaped := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(reaped)
	}()
	stop := func() {
		_ = cmd.Process.Signal(syscall.SIGUSR1)
		if !waitForExit(reaped, execguard.StdioTeardownLimit+reapGrace) {
			_ = cmd.Process.Kill()
			waitForExit(reaped, reapGrace)
		}
	}
	cancelRead := context.AfterFunc(ctx, func() { statusPipe.Close() })
	var ready uint32
	err = binary.Read(statusPipe, binary.LittleEndian, &ready)
	cancelRead()
	if err != nil || ready != execguard.StdioReady {
		statusPipe.Close()
		stop()
		if ctx.Err() != nil {
			return executor{}, ctx.Err()
		}
		return executor{}, fmt.Errorf("exec-guard startup: %w", errors.Join(errors.New("missing ready status"), err))
	}
	exited := make(chan struct{})
	var status syscall.WaitStatus
	go func() {
		defer close(exited)
		defer statusPipe.Close()
		var native uint32
		if err := binary.Read(statusPipe, binary.LittleEndian, &native); err == nil {
			status = syscall.WaitStatus(native)
		} else {
			<-reaped
			status = cmd.ProcessState.Sys().(syscall.WaitStatus)
		}
	}()
	return executor{exited: exited, status: func() syscall.WaitStatus { return status }, cleanup: func() {
		select {
		case <-reaped:
		default:
			stop()
		}
	}}, nil
}
