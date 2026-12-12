package workerservice

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/EricWvi/circus/internal/daemonlock"
)

const holdWorkerLockEnv = "CIRCUS_TEST_HOLD_WORKER_LOCK"

// TestHoldWorkerLockHelper is the process holdWorkerLock starts: it locks
// SQLite's lock bytes of the worker lock file as the worker's exclusive
// transaction does, publishes its owner record and waits for stdin to end.
func TestHoldWorkerLockHelper(t *testing.T) {
	path := os.Getenv(holdWorkerLockEnv)
	if path == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	lk := syscall.Flock_t{Type: syscall.F_WRLCK, Whence: io.SeekStart, Start: 0x40000000, Len: 512}
	if err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lk); err != nil {
		t.Fatal(err)
	}
	owner := fmt.Sprintf("%d %s\n", os.Getpid(), os.Getenv(holdWorkerLockEnv+"_MODE"))
	if err := os.WriteFile(strings.TrimSuffix(path, ".lock")+".owner", []byte(owner), 0o600); err != nil {
		t.Fatal(err)
	}
	fmt.Println("held")
	_, _ = io.Copy(io.Discard, os.Stdin)
}

// holdWorkerLock starts a process that holds the worker lock for
// controlPlaneURL as a worker run in mode would, until the test ends.
func holdWorkerLock(t *testing.T, controlPlaneURL string, mode daemonlock.Mode) int {
	t.Helper()
	dir, err := daemonlock.Dir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestHoldWorkerLockHelper$")
	cmd.Env = append(os.Environ(), holdWorkerLockEnv+"="+filepath.Join(dir, daemonlock.FileName("worker", controlPlaneURL, "")),
		holdWorkerLockEnv+"_MODE="+string(mode))
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stdin.Close(); _ = cmd.Wait() })
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || line != "held\n" {
		t.Fatalf("lock holder: %q, %v", line, err)
	}
	return cmd.Process.Pid
}

// Install refuses while a foreground worker of this OS user, control plane
// and instance holds the worker lock, as the daemon's install does for a
// foreground daemon; a service's worker is restarted by the install.
func TestInstallRefusesARunningForegroundWorker(t *testing.T) {
	for _, mode := range []daemonlock.Mode{daemonlock.Foreground, daemonlock.Service} {
		t.Run(string(mode), func(t *testing.T) {
			f := newFixture(t)
			f.joinWorker(t)
			pid := holdWorkerLock(t, "https://circus.example", mode)
			_, err := Install(t.Context(), v1, f.options(io.Discard))
			if mode == daemonlock.Service {
				if err != nil {
					t.Fatalf("install with a service's worker running: %v", err)
				}
				return
			}
			if want := fmt.Sprintf("stop the foreground circus worker (pid %d) first", pid); err == nil || err.Error() != want {
				t.Fatalf("install = %v, want %q", err, want)
			}
			if f.exists(f.unit) || f.exists(f.store().root) || len(f.calls(t)) != 0 {
				t.Error("a refused install changed something")
			}
		})
	}
}
