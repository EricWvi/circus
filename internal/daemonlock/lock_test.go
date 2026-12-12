package daemonlock

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/machineid"
)

const cp = "https://circus.example.com:8443"

// fakeHome points the lock directory at a temporary passwd home.
func fakeHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	old := passwdHome
	passwdHome = func() (string, error) { return home, nil }
	t.Setenv(TestHomeEnv, "")
	t.Cleanup(func() { passwdHome = old })
	t.Setenv(machineid.InstanceEnv, "")
	return home
}

func lockPath(home, url, instance string) string {
	return filepath.Join(home, ".local", "state", "circus", "locks", FileName("daemon", url, instance))
}

func TestLockOwnerAndRelease(t *testing.T) {
	home := fakeHome(t)
	t.Setenv("CIRCUS_HOME", "")
	if got, err := Holder(cp); err != nil || got != nil {
		t.Fatalf("initial owner = %v, %v", got, err)
	}
	first, err := Acquire(cp, Foreground)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if first != nil {
			_ = first.Close()
		}
	}()
	path := lockPath(home, cp, "")
	if data, err := os.ReadFile(path); err != nil || string(data) != strconv.Itoa(os.Getpid())+" foreground\n" {
		t.Fatalf("owner record = %q, %v", data, err)
	}
	if fi, err := os.Stat(filepath.Dir(path)); err != nil || fi.Mode().Perm() != 0700 {
		t.Fatalf("lock directory: %v, %v", fi, err)
	}
	second, err := Acquire(cp, Service)
	if second != nil {
		_ = second.Close()
		t.Fatal("a second daemon acquired the lock")
	}
	var held *HeldError
	if !errors.As(err, &held) || held.PID != os.Getpid() || held.Mode != Foreground || held.ControlPlane != cp {
		t.Fatalf("conflicting owner = %v", err)
	}
	if want := "another circus daemon of this OS user is running for " + cp + " (pid " + strconv.Itoa(os.Getpid()) + ", foreground)"; err.Error() != want {
		t.Fatalf("message %q, want %q", err, want)
	}
	if owner, err := Holder(cp); err != nil || owner == nil || *owner != *held {
		t.Fatalf("owner = %v, %v", owner, err)
	}

	// Neither CIRCUS_HOME nor $HOME nor XDG_STATE_HOME moves the lock.
	t.Setenv("CIRCUS_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	if again, err := Acquire(cp, Foreground); !errors.As(err, &held) {
		if again != nil {
			_ = again.Close()
		}
		t.Fatalf("CIRCUS_HOME bypassed the lock: %v", err)
	}

	// Another control plane, or another instance, is another daemon.
	other, err := Acquire("https://other.example.com", Service)
	if err != nil {
		t.Fatalf("daemon for another control plane: %v", err)
	}
	if err := other.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv(machineid.InstanceEnv, "dev2")
	dev, err := Acquire(cp, Service)
	if err != nil {
		t.Fatalf("daemon of another instance: %v", err)
	}
	if _, err := Acquire(cp, Foreground); !errors.As(err, &held) || held.Instance != "dev2" ||
		!strings.Contains(err.Error(), "(CIRCUS_INSTANCE=dev2)") {
		t.Fatalf("second daemon of the instance: %v", err)
	}
	if err := dev.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv(machineid.InstanceEnv, "bad instance")
	if _, err := Acquire(cp, Foreground); err == nil || !strings.Contains(err.Error(), machineid.InstanceEnv) {
		t.Fatalf("invalid instance: %v", err)
	}
	t.Setenv(machineid.InstanceEnv, "")

	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	first = nil
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lock file left after release: %v", err)
	}
	if owner, err := Holder(cp); err != nil || owner != nil {
		t.Fatalf("released owner = %v, %v", owner, err)
	}
	second, err = Acquire(cp, Service)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if owner, err := Holder(cp); err != nil || owner == nil || owner.Mode != Service {
		t.Fatalf("next owner = %v, %v", owner, err)
	}
}

func TestLockDescriptorIsCloseOnExec(t *testing.T) {
	if path := os.Getenv("CIRCUS_TEST_LOCK_PATH"); path != "" {
		fd, err := strconv.ParseUint(os.Getenv("CIRCUS_TEST_LOCK_FD"), 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		expected, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if file := os.NewFile(uintptr(fd), path); file != nil {
			if actual, err := file.Stat(); err == nil && os.SameFile(actual, expected) {
				t.Fatal("child inherited the daemon lock descriptor")
			}
		}
		return
	}
	fakeHome(t)
	lock, err := Acquire(cp, Service)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestLockDescriptorIsCloseOnExec$")
	cmd.Env = append(os.Environ(), "CIRCUS_TEST_LOCK_PATH="+lock.file.Name(), "CIRCUS_TEST_LOCK_FD="+strconv.FormatUint(uint64(lock.file.Fd()), 10))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("child: %v\n%s", err, out)
	}
}

func TestLockFollowsSymlinkedStateDirectory(t *testing.T) {
	home := fakeHome(t)
	target := filepath.Join(home, "target")
	for _, dir := range []string{target, filepath.Join(home, ".local", "state", "circus")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(target, filepath.Join(home, ".local", "state", "circus", "locks")); err != nil {
		t.Fatal(err)
	}
	lock, err := Acquire(cp, Foreground)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := os.Stat(filepath.Join(target, FileName("daemon", cp, ""))); err != nil {
		t.Fatal(err)
	}
	if owner, err := Holder(cp); err != nil || owner == nil || owner.Mode != Foreground {
		t.Fatalf("owner = %v, %v", owner, err)
	}
}

// TestSharedLockNames checks the lock names worker/src/instance-lock.ts
// computes too.
func TestSharedLockNames(t *testing.T) {
	data, err := os.ReadFile("../machineid/testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		LockNames []struct{ URL, Instance, Role, Want string } `json:"lock_names"`
	}
	if err := json.Unmarshal(data, &v); err != nil || len(v.LockNames) == 0 {
		t.Fatalf("vectors: %v", err)
	}
	for _, c := range v.LockNames {
		if got := FileName(c.Role, c.URL, c.Instance); got != c.Want {
			t.Errorf("%+v: %q", c, got)
		}
	}
}

// Without a passwd entry the lock home is /tmp/circus-<uid>, used only while
// it is a directory of this user alone; the test override replaces both.
func TestHomeFallback(t *testing.T) {
	t.Setenv(TestHomeEnv, "")
	oldHome, oldBase := passwdHome, fallbackBase
	t.Cleanup(func() { passwdHome, fallbackBase = oldHome, oldBase })
	passwdHome = func() (string, error) { return "", errors.New("uid 1234 is not in the passwd database") }
	fallbackBase = t.TempDir()
	want := filepath.Join(fallbackBase, "circus-"+strconv.Itoa(os.Getuid()))
	if home, err := Home(); err != nil || home != want {
		t.Fatalf("Home = %q, %v; want %q", home, err, want)
	}
	if fi, err := os.Stat(want); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("fallback home: %v, %v", fi, err)
	}
	lock, err := Acquire(cp, Foreground)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(lock.file.Name(), want+string(filepath.Separator)) {
		t.Fatalf("lock at %s", lock.file.Name())
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(want, 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := Home(); err == nil || !strings.Contains(err.Error(), "only this user can access") {
		t.Fatalf("group-accessible fallback home: %v", err)
	}
	if err := os.RemoveAll(want); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), want); err != nil {
		t.Fatal(err)
	}
	if _, err := Home(); err == nil {
		t.Fatal("a symlinked fallback home was used")
	}
	t.Setenv(TestHomeEnv, "relative")
	if _, err := Home(); err == nil {
		t.Fatal("a relative test home was used")
	}
	t.Setenv(TestHomeEnv, fallbackBase)
	if home, err := Home(); err != nil || home != fallbackBase {
		t.Fatalf("test home: %q, %v", home, err)
	}
}

// A releases while B has the old lock file open under the directory's
// flock; C acquires afterwards. B is paused at that point (testHookOpened)
// until A's release is under way, so the interleaving is fixed: B finds the
// lock still held, A then removes the file, and C takes a new one. At no
// point do two processes hold the lock.
func TestLockGuardInterleaving(t *testing.T) {
	home := fakeHome(t)
	a, err := Acquire(cp, Foreground)
	if err != nil {
		t.Fatal(err)
	}
	opened, resume := make(chan struct{}), make(chan struct{})
	testHookOpened = func() { close(opened); <-resume }
	t.Cleanup(func() { testHookOpened = nil })
	bDone := make(chan error, 1)
	go func() {
		b, err := Acquire(cp, Service)
		if b != nil {
			_ = b.Close()
			err = errors.New("B acquired the lock A holds")
		}
		bDone <- err
	}()
	<-opened
	testHookOpened = nil
	aDone := make(chan error, 1)
	go func() { aDone <- a.Close() }()
	select {
	case err := <-aDone:
		t.Fatalf("A released while B held the directory's flock: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(resume)
	var held *HeldError
	if err := <-bDone; !errors.As(err, &held) || held.PID != os.Getpid() || held.Mode != Foreground {
		t.Fatalf("B: %v", err)
	}
	if err := <-aDone; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(lockPath(home, cp, "")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("A's lock file after its release: %v", err)
	}
	c, err := Acquire(cp, Service)
	if err != nil {
		t.Fatalf("C: %v", err)
	}
	defer c.Close()
	if owner, err := Holder(cp); err != nil || owner == nil || owner.Mode != Service {
		t.Fatalf("owner after C = %v, %v", owner, err)
	}
}
