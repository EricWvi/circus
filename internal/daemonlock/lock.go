// Package daemonlock makes the device daemon a single instance: one per OS
// user, control plane and CIRCUS_INSTANCE. The daemon holds an exclusive
// flock on
//
//	<passwd home>/.local/state/circus/locks/<key>.daemon.lock
//
// where <key> is the first 32 hex digits of the SHA-256 of the control
// plane URL (followed by a NUL byte and CIRCUS_INSTANCE when that is set)
// and the home is the one the passwd database records (Home), so neither
// $HOME, CIRCUS_HOME nor XDG_* can start a second daemon beside the first. The
// worker locks <key>.worker.lock in the same directory the same way
// (worker/src/instance-lock.ts). A daemon in listen mode has no control
// plane URL and locks the key of the empty URL.
package daemonlock

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"syscall"

	"github.com/EricWvi/circus/internal/machineid"
)

// Mode identifies how a daemon was started.
type Mode string

const (
	// Foreground is a daemon launched directly by the user.
	Foreground Mode = "foreground"
	// Service is a daemon launched by a service manager.
	Service Mode = "service"
)

// HeldError identifies the daemon (or, from WorkerHolder, the worker) that
// currently holds the lock.
type HeldError struct {
	// Role is "worker" for a worker's lock; empty for the daemon's.
	Role string
	PID  int
	Mode Mode
	// ControlPlane is the control plane URL of the lock ("" in listen
	// mode) and Instance its CIRCUS_INSTANCE.
	ControlPlane, Instance string
}

func (e *HeldError) Error() string {
	role := "daemon"
	if e.Role != "" {
		role = e.Role
	}
	target := "this control plane"
	if e.ControlPlane != "" {
		target = e.ControlPlane
	}
	if e.Instance != "" {
		target += fmt.Sprintf(" (CIRCUS_INSTANCE=%s)", e.Instance)
	}
	if e.PID == 0 {
		return fmt.Sprintf("another circus %s of this OS user is running for %s (lock owner unavailable)", role, target)
	}
	mode := e.Mode
	if mode == "" {
		mode = "mode unknown"
	}
	message := fmt.Sprintf("another circus %s of this OS user is running for %s (pid %d, %s)", role, target, e.PID, mode)
	if e.Mode == Service {
		message += fmt.Sprintf("; `circus %s stop` it first", role)
	}
	return message
}

// Lock holds an exclusive flock for the daemon's lifetime.
type Lock struct {
	file *os.File
	dir  string
}

// TestHomeEnv, when set (to an absolute path), replaces the home of the lock
// directory, so tests that start daemons and workers never lock under the
// developer's home. Only tests set it.
const TestHomeEnv = "CIRCUS_TEST_LOCK_HOME"

// passwdHome locates the lock directory's home and fallbackBase the
// directory of the home used without a passwd entry; tests replace them.
var (
	passwdHome   = machineid.PasswdHome
	fallbackBase = "/tmp"
)

// Home returns the home of the lock directory: TestHomeEnv when set, else
// the OS user's home as the passwd database records it, else (a uid without
// a passwd entry, as in a container run with --user) /tmp/circus-<uid>,
// created 0700 and used only while it is this user's alone.
func Home() (string, error) {
	if v := os.Getenv(TestHomeEnv); v != "" {
		if !filepath.IsAbs(v) {
			return "", fmt.Errorf("%s must be an absolute path", TestHomeEnv)
		}
		return v, nil
	}
	if home, err := passwdHome(); err == nil {
		return home, nil
	}
	dir := filepath.Join(fallbackBase, "circus-"+strconv.Itoa(os.Getuid()))
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", fmt.Errorf("no passwd entry for this user, and %s: %w", dir, err)
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !fi.IsDir() || !ok || st.Uid != uint32(os.Getuid()) || fi.Mode().Perm()&0o077 != 0 {
		return "", fmt.Errorf("no passwd entry for this user, and %s is not a directory that only this user can access", dir)
	}
	return dir, nil
}

// FileName is the lock file name of role ("daemon" or "worker") for the
// control plane controlPlaneURL and the CIRCUS_INSTANCE instance.
func FileName(role, controlPlaneURL, instance string) string {
	key := controlPlaneURL
	if instance != "" {
		key += "\x00" + instance
	}
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])[:32] + "." + role + ".lock"
}

// Dir returns the directory of the single-instance locks.
func Dir() (string, error) {
	home, err := Home()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "state", "circus", "locks"), nil
}

// Acquire records this process as the daemon for controlPlaneURL. A
// conflicting owner is reported as a HeldError.
func Acquire(controlPlaneURL string, mode Mode) (*Lock, error) {
	if mode != Foreground && mode != Service {
		return nil, fmt.Errorf("unknown daemon lock mode %q", mode)
	}
	files, err := open(controlPlaneURL, true)
	if err != nil {
		return nil, err
	}
	defer releaseGuard(files.guard)
	f := files.file
	if err := check(f, files.held); err != nil {
		_ = f.Close()
		return nil, err
	}
	lock := &Lock{file: f, dir: files.dir}
	if err := f.Truncate(0); err != nil {
		_ = lock.close(false)
		return nil, err
	}
	if _, err := fmt.Fprintf(f, "%d %s\n", os.Getpid(), mode); err != nil {
		_ = lock.close(false)
		return nil, err
	}
	return lock, nil
}

// Holder returns the owner for controlPlaneURL, if any, without creating
// the lock directory.
func Holder(controlPlaneURL string) (*HeldError, error) {
	files, err := open(controlPlaneURL, false)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer releaseGuard(files.guard)
	err = check(files.file, files.held)
	if err == nil {
		return nil, errors.Join(syscall.Flock(int(files.file.Fd()), syscall.LOCK_UN), files.file.Close())
	}
	_ = files.file.Close()
	var held *HeldError
	if errors.As(err, &held) {
		return held, nil
	}
	return nil, err
}

// Close removes the lock file and releases the flock. Removing it under the
// directory's flock is safe: every process opens a lock file only while
// holding that flock, so none can have it open now.
func (l *Lock) Close() error { return l.close(true) }

func (l *Lock) close(remove bool) error {
	var errs []error
	if remove {
		if guard, err := lockDir(l.dir); err == nil {
			defer releaseGuard(guard)
			if fi, err := l.file.Stat(); err == nil {
				if cur, err := os.Lstat(l.file.Name()); err == nil && os.SameFile(fi, cur) {
					errs = append(errs, os.Remove(l.file.Name()))
				}
			}
		} else {
			errs = append(errs, err)
		}
	}
	errs = append(errs, syscall.Flock(int(l.file.Fd()), syscall.LOCK_UN), l.file.Close())
	return errors.Join(errs...)
}

type lockFiles struct {
	file  *os.File
	guard *os.File
	dir   string
	held  HeldError
}

func lockDir(dir string) (*os.File, error) {
	guard, err := os.OpenFile(dir, syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	// Serialize opening, publishing, reading and removing the owner
	// records, including after a crash. The directory flock is released as
	// soon as that is done.
	if err := syscall.Flock(int(guard.Fd()), syscall.LOCK_EX); err != nil {
		_ = guard.Close()
		return nil, err
	}
	return guard, nil
}

func open(controlPlaneURL string, create bool) (*lockFiles, error) {
	instance, err := machineid.Instance()
	if err != nil {
		return nil, err
	}
	dir, err := Dir()
	if err != nil {
		return nil, err
	}
	if create {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
	}
	guard, err := lockDir(dir)
	if err != nil {
		return nil, err
	}
	flags := os.O_RDONLY
	if create {
		flags = os.O_CREATE | os.O_RDWR
	}
	path := filepath.Join(dir, FileName("daemon", controlPlaneURL, instance))
	// os.OpenFile also sets close-on-exec so tools cannot inherit this lock.
	f, err := os.OpenFile(path, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		releaseGuard(guard)
		return nil, err
	}
	fi, err := f.Stat()
	if err == nil {
		st := fi.Sys().(*syscall.Stat_t)
		if !fi.Mode().IsRegular() || st.Nlink != 1 || st.Uid != uint32(os.Getuid()) {
			err = fmt.Errorf("unsafe daemon lock %s", path)
		}
	}
	if err != nil {
		_ = f.Close()
		releaseGuard(guard)
		return nil, err
	}
	if testHookOpened != nil {
		testHookOpened()
	}
	return &lockFiles{file: f, guard: guard, dir: dir, held: HeldError{ControlPlane: controlPlaneURL, Instance: instance}}, nil
}

// testHookOpened, when set by a test, runs once a lock file is open under
// the directory's flock, before it is locked or read.
var testHookOpened func()

func releaseGuard(f *os.File) {
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	_ = f.Close()
}

func check(f *os.File, held HeldError) error {
	err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if !errors.Is(err, syscall.EWOULDBLOCK) {
		return err
	}
	if _, err := fmt.Fscan(io.LimitReader(f, 128), &held.PID, &held.Mode); err != nil ||
		held.PID <= 0 || (held.Mode != Foreground && held.Mode != Service) {
		held.PID, held.Mode = 0, ""
	}
	return &held
}
