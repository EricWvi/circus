package codextunnel

import (
	"context"
	"errors"
	"os/exec"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func launchExecutor(_ context.Context, cmd *exec.Cmd) (executor, error) {
	if err := cmd.Start(); err != nil {
		return executor{}, err
	}
	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exited)
	}()
	session := cmd.Process.Pid
	var groups map[int]struct{}
	return executor{
		exited:      exited,
		status:      func() syscall.WaitStatus { return cmd.ProcessState.Sys().(syscall.WaitStatus) },
		beforeClose: func() { groups = sessionGroups(session) },
		cleanup: func() {
			for group := range sessionGroups(session) {
				groups[group] = struct{}{}
			}
			for group := range groups {
				_ = syscall.Kill(-group, syscall.SIGTERM)
			}
			waitGroups(groups, termGrace)
			// Commands may create new groups during the grace period.
			for group := range sessionGroups(session) {
				groups[group] = struct{}{}
			}
			for group := range groups {
				_ = syscall.Kill(-group, syscall.SIGKILL)
			}
			waitGroups(groups, reapGrace)
			waitForExit(exited, reapGrace)
		},
	}, nil
}

// Inspect the session only during close. macOS has no subreaper and a
// descendant that daemonizes itself into another session can escape.
func sessionGroups(session int) map[int]struct{} {
	groups := map[int]struct{}{session: {}}
	entries, _ := unix.SysctlKinfoProcSlice("kern.proc.all")
	children := make(map[int][]unix.KinfoProc)
	var owned []unix.KinfoProc
	for _, entry := range entries {
		pid := int(entry.Proc.P_pid)
		children[int(entry.Eproc.Ppid)] = append(children[int(entry.Eproc.Ppid)], entry)
		if sid, err := unix.Getsid(pid); pid == session || err == nil && sid == session {
			owned = append(owned, entry)
		}
	}
	seen := make(map[int]bool)
	for len(owned) > 0 {
		entry := owned[len(owned)-1]
		owned = owned[:len(owned)-1]
		pid := int(entry.Proc.P_pid)
		if seen[pid] {
			continue
		}
		seen[pid] = true
		if group := int(entry.Eproc.Pgid); group > 0 {
			groups[group] = struct{}{}
		}
		owned = append(owned, children[pid]...)
	}
	return groups
}

func waitGroups(groups map[int]struct{}, grace time.Duration) {
	deadline := time.Now().Add(grace)
	for len(groups) > 0 {
		for group := range groups {
			if errors.Is(syscall.Kill(-group, 0), syscall.ESRCH) {
				delete(groups, group)
			}
		}
		if len(groups) == 0 || !time.Now().Before(deadline) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}
