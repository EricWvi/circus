package terminal

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

func loginShell(ctx context.Context) string {
	uid := strconv.Itoa(os.Getuid())
	if runtime.GOOS == "darwin" {
		if data, err := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-search", "/Users", "UniqueID", uid).Output(); err == nil {
			if fields := strings.Fields(string(data)); len(fields) > 0 {
				b, _ := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+fields[0], "UserShell").Output()
				if _, s, ok := strings.Cut(string(b), ": "); ok && strings.TrimSpace(s) != "" {
					return strings.TrimSpace(s)
				}
			}
		}
	} else {
		data, err := exec.CommandContext(ctx, "getent", "passwd", uid).Output()
		if err != nil {
			data, _ = os.ReadFile("/etc/passwd")
		}
		for line := range strings.SplitSeq(string(data), "\n") {
			f := strings.Split(line, ":")
			if len(f) == 7 && f[2] == uid && f[6] != "" {
				return f[6]
			}
		}
	}
	if s := os.Getenv("SHELL"); s != "" {
		return s
	}
	return "/bin/sh"
}

func (t *term) resize(cols, rows uint32) error {
	raw, err := t.master.SyscallConn()
	if err != nil {
		return err
	}
	var result error
	if err = raw.Control(func(fd uintptr) {
		result = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{Col: uint16(cols), Row: uint16(rows)})
	}); err != nil {
		return err
	}
	return result
}

func (t *term) busy() bool {
	if t.stopping {
		return false
	}
	var group int
	raw, err := t.master.SyscallConn()
	if err != nil {
		return false
	}
	_ = raw.Control(func(fd uintptr) { group, _ = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP) })
	return group > 0 && group != t.pid
}

func (t *term) start(ctx context.Context, cwd, shell string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	master, slave, err := pty.Open()
	if err != nil {
		return err
	}
	defer slave.Close()
	// Use a pollable descriptor so Close interrupts both reads and writes.
	fd, err := unix.FcntlInt(master.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	master.Close()
	if err != nil {
		return err
	}

	if err = unix.SetNonblock(fd, true); err != nil {
		unix.Close(fd)
		return err
	}
	t.master = os.NewFile(uintptr(fd), "terminal")
	ok := false
	defer func() {
		if !ok {
			t.master.Close()
		}
	}()
	info := t.record.Terminal
	if err = t.resize(info.Cols, info.Rows); err != nil {
		return err
	}
	r, w, err := os.Pipe()
	if err != nil {
		return err
	}
	defer r.Close()
	defer w.Close()
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, "internal", "exec-guard", "--pty", "--parent", strconv.Itoa(os.Getpid()), "--", shell)
	cmd.Dir = cwd
	cmd.Stdin = slave
	cmd.ExtraFiles = []*os.File{w}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var reasons bytes.Buffer
	cmd.Stderr = &reasons
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if os.Getenv("LANG") == "" && os.Getenv("LC_ALL") == "" && os.Getenv("LC_CTYPE") == "" {
		cmd.Env = append(cmd.Env, "LANG=en_US.UTF-8")
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	w.Close()
	stop := context.AfterFunc(ctx, func() { _ = r.Close() })
	defer stop()
	var pid uint32
	if err = binary.Read(r, binary.LittleEndian, &pid); err != nil {
		if ctx.Err() != nil {
			_ = cmd.Process.Signal(syscall.SIGUSR1)
		}
		_ = cmd.Wait()
		return fmt.Errorf("start %s: %s", shell, strings.TrimSpace(reasons.String()))
	}
	t.cmd = cmd
	t.pid = int(pid)
	info.Shell = filepath.Base(shell)
	info.Reachable = true
	ok = true
	return nil
}
