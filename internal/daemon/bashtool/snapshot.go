package bashtool

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/EricWvi/circus/internal/circushome"
)

// Options isolates shell startup and daemon files, primarily for embedded users
// and tests. Empty fields use the current user's environment and state directory.
type Options struct {
	// BackgroundTimeout overrides BASH_DEFAULT_BACKGROUND_TIMEOUT_MS.
	BackgroundTimeout time.Duration
	Home              string
	StateDir          string
	Shell             string
	// TempDir overrides output storage for tests, retaining circus-<uid> below it.
	TempDir string
	// OutputLimitBytes overrides the inferred 1 GiB output limit when positive.
	OutputLimitBytes int64
	// TotalOutputLimitBytes overrides the inferred 4 GiB running-output budget.
	TotalOutputLimitBytes int64
	// CollectorTimeout bounds each collector attempt; default ten seconds.
	CollectorTimeout time.Duration
	// Collector overrides execution of the bounded snapshot collector.
	// It must respect ctx and wait for cmd before returning.
	Collector func(ctx context.Context, cmd *exec.Cmd) error
}

type snapshotOptions struct {
	Home, StateDir, Shell string
	CollectorTimeout      time.Duration
	Collector             func(context.Context, *exec.Cmd) error
}

func snapshotConfig(o Options) snapshotOptions {
	return snapshotOptions{o.Home, o.StateDir, o.Shell, o.CollectorTimeout, o.Collector}
}
func userHome(override string) (string, error) {
	if override != "" {
		return override, nil
	}
	return os.UserHomeDir()
}

// snapshotLease identifies the actual snapshot, independently of cwd scratch.
// A capture retains its own handle while Run releases its preparation handle.
type snapshotLease struct {
	store *snapshotStore
	path  string
	once  sync.Once
}

func (l *snapshotLease) retain() *snapshotLease {
	l.store.retainSnapshot(filepath.Dir(l.path))
	return &snapshotLease{store: l.store, path: l.path}
}
func (l *snapshotLease) release() { l.once.Do(func() { l.store.releaseSnapshot(l.path) }) }

type snapshotStore struct {
	mu           sync.Mutex
	options      snapshotOptions
	effects      *effects
	snapshot     string
	env          []string
	loading      *collection
	startup      [4]startupStamp
	instanceDir  string
	instanceLock *os.File
	warmDone     chan struct{}
	warmCancel   context.CancelFunc
	leases       map[string]int
	// releasing defers releaseInstance until leases and collection end.
	releasing bool
}

// collection publishes one immutable outcome to all callers waiting on it.
// The close of done makes err and stamps safe to read without the state lock.
type collection struct {
	done   chan struct{}
	stamps [4]startupStamp
	err    error
}

func (e *snapshotStore) collectorTimeout() time.Duration {
	if e.options.CollectorTimeout > 0 {
		return e.options.CollectorTimeout
	}
	return 10 * time.Second
}

func quote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }

type startupStamp struct {
	exists bool
	mtime  time.Time
}

func (e *snapshotStore) startupFiles() ([4]startupStamp, error) {
	var stamps [4]startupStamp
	home, err := userHome(e.options.Home)
	if err != nil {
		return stamps, err
	}
	for i, name := range []string{".bashrc", ".bash_profile", ".bash_login", ".profile"} {
		info, err := os.Stat(filepath.Join(home, name))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return stamps, err
		}
		stamps[i] = startupStamp{true, info.ModTime()}
	}
	return stamps, nil
}

// privateDir refuses symlinks and checks ownership before changing modes.
// Callers check each directory they own; system ancestors (for example macOS's
// /var symlink or /tmp) keep their own ownership and permissions.
func privateDir(path string) error {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		parent := filepath.Dir(path)
		if _, err := os.Stat(parent); os.IsNotExist(err) {
			if err := privateDir(parent); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		if err := os.Mkdir(path, 0700); err != nil && !os.IsExist(err) {
			return err
		}
		info, err = os.Lstat(path)
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("unsafe directory %s", path)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Getuid()) {
		return fmt.Errorf("directory %s is not owned by current uid", path)
	}
	if info.Mode().Perm() != 0700 || info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return os.Chmod(path, 0700)
	}
	return nil
}

// Concurrent callers share collection, but retain their own cancellation budget.
func (e *snapshotStore) load(ctx context.Context) (string, []string, *snapshotLease, error) {
	for {
		if err := ctx.Err(); err != nil {
			return "", nil, nil, err
		}
		e.mu.Lock()
		stamps, stampErr := e.startupFiles()
		if stampErr != nil {
			e.mu.Unlock()
			return "", nil, nil, stampErr
		}
		if e.snapshot != "" {
			if stamps == e.startup && usableSnapshot(e.snapshot) {
				path, env := e.snapshot, append([]string(nil), e.env...)
				if e.leases == nil {
					e.leases = make(map[string]int)
				}
				e.effects.pause("lease-retain")
				e.leases[filepath.Dir(path)]++
				e.mu.Unlock()
				return path, env, &snapshotLease{store: e, path: path}, nil
			}
		}
		if pending := e.loading; pending != nil {
			e.mu.Unlock()
			select {
			case <-ctx.Done():
				return "", nil, nil, ctx.Err()
			case <-pending.done:
				if pending.err != nil && pending.stamps == stamps {
					return "", nil, nil, pending.err
				}
				continue
			}
		}
		pending := &collection{done: make(chan struct{}), stamps: stamps}
		e.loading = pending
		refreshing := e.snapshot != ""
		e.mu.Unlock()
		path, env, err := e.collect(ctx, refreshing)
		e.mu.Lock()
		if err != nil && e.snapshot != "" && ctx.Err() == nil {
			if usableSnapshot(e.snapshot) {
				slog.Warn("bash snapshot refresh failed; retaining previous snapshot", "error", err)
				// Remember this failed stamp set; retry only after another startup change.
				path, env, err = e.snapshot, e.env, nil
			}
		}
		if err == nil {
			previous := e.snapshot
			e.snapshot, e.env, e.startup = path, env, stamps
			if e.leases == nil {
				e.leases = make(map[string]int)
			}
			e.effects.pause("lease-retain")
			e.leases[filepath.Dir(path)]++
			if previous != "" && previous != path && e.leases[filepath.Dir(previous)] == 0 {
				_ = os.RemoveAll(filepath.Dir(previous))
			}
		}
		// A caller's cancellation is not a failure of these startup stamps.
		// Waiters retain their own cancellation budget and can collect again.
		if ctx.Err() == nil {
			pending.err = err
		}
		close(pending.done)
		e.loading = nil
		e.releaseIfIdleLocked()
		e.mu.Unlock()
		if err != nil {
			return path, env, nil, err
		}
		return path, env, &snapshotLease{store: e, path: path}, nil
	}
}

func (e *snapshotStore) collect(ctx context.Context, refreshing bool) (string, []string, error) {
	home, err := userHome(e.options.Home)
	if err != nil {
		return "", nil, err
	}
	state := e.options.StateDir
	if state == "" {
		state, err = circushome.DaemonState(home)
		if err != nil {
			return "", nil, err
		}
	}
	if e.options.StateDir == "" {
		if err := privateDir(filepath.Dir(state)); err != nil {
			return "", nil, err
		}
	}
	if err := privateDir(state); err != nil {
		return "", nil, err
	}
	if e.instanceDir == "" {
		if err := e.openInstance(state); err != nil {
			return "", nil, err
		}
	}
	shell := e.options.Shell
	if shell == "" {
		shell = os.Getenv("SHELL")
	}
	if shell == "" {
		// os/user has no shell field on Unix; the passwd entry is the fallback.
		if data, err := os.ReadFile("/etc/passwd"); err == nil {
			uid := fmt.Sprint(os.Getuid())
			for line := range strings.SplitSeq(string(data), "\n") {
				fields := strings.Split(line, ":")
				if len(fields) >= 7 && fields[2] == uid {
					shell = fields[6]
					break
				}
			}
		}
	}
	if filepath.Base(shell) != "bash" {
		slog.Warn("only bash is supported; using /bin/bash", "shell", shell)
		shell = "/bin/bash"
	}
	name := os.Getenv("USER")
	if u, err := user.Current(); err == nil {
		name = u.Username
	}
	// Login files run with an empty PS1, as in native's noninteractive
	// collector, so every section they gate on a non-empty PS1 is skipped. On
	// Debian, Ubuntu and Arch this keeps /etc/profile from sourcing
	// /etc/bash.bashrc (and its command_not_found_handle); it equally skips
	// PS1-gated sections of the user's ~/.bash_profile or ~/.profile. Systems
	// whose interactive system file is reached through ~/.bashrc, such as
	// Fedora's /etc/bashrc, still run it, because the collector restores the
	// default prompt before sourcing ~/.bashrc.
	clean := []string{"HOME=" + home, "USER=" + name, "LOGNAME=" + name, "SHELL=" + shell, "PATH=/usr/local/bin:/usr/bin:/bin", "TERM=dumb", "PS1="}
	if lang, ok := os.LookupEnv("LANG"); ok {
		clean = append(clean, "LANG="+lang)
	}
	dir, err := privateTempDir(e.instanceDir, "snapshot-")
	if err != nil {
		return "", nil, err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(dir)
		}
	}()
	snapshot, exports := filepath.Join(dir, "snapshot.sh"), filepath.Join(dir, "environment")
	// Source .bashrc independently: login profiles need not source it. Serialize
	// non-exported user variables too, without restoring Bash's process-local state.
	// Unsetting PS1 drops the export attribute it got from the environment; an
	// interactive collector then gets Bash's default prompt back.
	collector := `unset PS1; case $- in *i*) PS1='\s-\v\$ ';; esac
if [ -f "$HOME/.bashrc" ]; then source "$HOME/.bashrc"; fi
command env -0 > ` + quote(exports) + `
{
printf '%s\n' '# Snapshot file' 'unalias -a 2>/dev/null || true' 'shopt -s expand_aliases' 'shopt -s extglob'
declare -f
while IFS= read -r _circus_name; do
 case $_circus_name in BASH*|CLAUDECODE|GIT_EDITOR|COREPACK_ENABLE_AUTO_PIN|EUID|UID|PPID|SHELLOPTS|SHLVL|PWD|OLDPWD|_|PIPESTATUS|FUNCNAME|GROUPS|DIRSTACK|RANDOM|SRANDOM|SECONDS|LINENO|HIST*|PS*|PROMPT_COMMAND|_circus_*) continue;; esac
 _circus_decl=$(declare -p "$_circus_name" 2>/dev/null) || continue
 _circus_flags=${_circus_decl#declare -}
 _circus_flags=${_circus_flags%% *}
 case $_circus_flags in *r*|*x*) continue;; esac
 printf '%s\n' "$_circus_decl"
done < <(compgen -v)
shopt -p
set +o
alias -p
printf '%s\n' 'shopt -s expand_aliases'
} > ` + quote(snapshot) + `
`
	for attempt := range 2 {
		args := []string{"-l", "-i", "-c", collector}
		if attempt == 1 {
			args = []string{"-l", "-c", collector}
		}
		cmd := exec.Command(shell, args...)
		cmd.Env = clean
		cmd.Dir = home
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		// A failed interactive collector must not leave files that can make
		// an early-exiting fallback appear successful.
		_ = os.Remove(snapshot)
		_ = os.Remove(exports)
		// Output goes to the null device itself, not through a copying pipe:
		// a member the collector leaves running, which in an interactive shell
		// always holds stderr as fd 255, would hold Wait until the timeout.
		cmd.Stdout, cmd.Stderr = nil, nil
		withTimeout := context.WithTimeout
		if e.effects != nil && e.effects.collectorTimeout != nil {
			withTimeout = e.effects.collectorTimeout
		}
		collectCtx, cancel := withTimeout(ctx, e.collectorTimeout())
		if e.options.Collector != nil {
			err = e.options.Collector(collectCtx, cmd)
		} else if err = cmd.Start(); err == nil {
			_, err = waitProcess(collectCtx, cmd)
		}
		cancel()
		if err == nil {
			_, err = os.Stat(snapshot)
			if err == nil {
				_, err = os.Stat(exports)
			}
		}
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			return "", nil, ctx.Err()
		}
		if attempt == 0 {
			// load warns once if a refresh fails; retry details must not add a
			// second warning for that same startup stamp set.
			logRetry := slog.Warn
			if refreshing {
				logRetry = slog.Debug
			}
			logRetry("interactive shell snapshot failed; retrying noninteractive login shell", "error", err)
		}
	}
	if err != nil {
		return "", nil, fmt.Errorf("collect bash environment: %w", err)
	}
	data, err := os.ReadFile(exports)
	if err != nil {
		return "", nil, err
	}
	env := make([]string, 0)
	for _, value := range bytes.Split(data, []byte{0}) {
		key, _, found := strings.Cut(string(value), "=")
		if !found {
			continue
		}
		switch key {
		case "PWD", "OLDPWD", "SHLVL", "_", "CLAUDECODE", "GIT_EDITOR", "COREPACK_ENABLE_AUTO_PIN":
			continue
		}
		env = append(env, string(value))
	}
	env = append(env, "CLAUDECODE=1", "GIT_EDITOR=true", "COREPACK_ENABLE_AUTO_PIN=0")
	if err := os.Chmod(snapshot, 0600); err != nil {
		return "", nil, err
	}
	if err := os.Chmod(exports, 0600); err != nil {
		return "", nil, err
	}
	if err := installGuard(dir, home); err != nil {
		return "", nil, err
	}
	ok = true
	return snapshot, append([]string(nil), env...), nil
}

// Keep snapshots used by live shells until they finish sourcing and writing cwd.
func (e *snapshotStore) retainSnapshot(dir string) {
	e.effects.pause("lease-retain")
	e.mu.Lock()
	e.leases[dir]++
	e.mu.Unlock()
}
func (e *snapshotStore) releaseSnapshot(snapshot string) {
	e.effects.pause("lease-release")
	e.mu.Lock()
	defer e.mu.Unlock()
	dir := filepath.Dir(snapshot)
	e.leases[dir]--
	if e.leases[dir] == 0 {
		delete(e.leases, dir)
		if dir != filepath.Dir(e.snapshot) {
			_ = os.RemoveAll(dir)
		}
	}
	e.releaseIfIdleLocked()
}

// releaseInstance ends this instance: once no live shell holds a snapshot
// lease and no collection runs, it removes the instance directory, whose
// snapshots can contain secrets, and closes its lock. Background jobs still
// running keep the instance until they finish. A later load collects into a
// new locked instance.
func (e *snapshotStore) releaseInstance() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.releasing = true
	e.releaseIfIdleLocked()
}

// unlockAndClose releases a flock before closing its descriptor. A flock
// belongs to the open file description, and a child forked concurrently by
// another goroutine shares that description until it execs (O_CLOEXEC only
// acts at exec). Close alone could therefore leave the lock held for that
// window, and another instance's startup would skip a released instance.
func unlockAndClose(f *os.File) error {
	unlockErr := syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	if err := f.Close(); err != nil {
		return err
	}
	return unlockErr
}

func (e *snapshotStore) releaseIfIdleLocked() {
	if !e.releasing || len(e.leases) > 0 || e.loading != nil {
		return
	}
	e.releasing = false
	if e.instanceLock != nil {
		// Remove while still locked, so no other instance's startup races us.
		_ = os.RemoveAll(e.instanceDir)
		_ = unlockAndClose(e.instanceLock)
	}
	e.instanceDir, e.instanceLock = "", nil
	e.snapshot, e.env, e.startup = "", nil, [4]startupStamp{}
}

// openInstance serializes creation and cleanup so another startup cannot remove
// the new directory between mkdir and locking its lifetime lease.
func (e *snapshotStore) openInstance(state string) error {
	guard, err := os.OpenFile(filepath.Join(state, ".instances.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	defer guard.Close()
	if err := syscall.Flock(int(guard.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(int(guard.Fd()), syscall.LOCK_UN)
	entries, err := os.ReadDir(state)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(state, entry.Name())
		if strings.HasPrefix(entry.Name(), "snapshot-") {
			// Legacy versions stored snapshots directly under the state root.
			_ = os.RemoveAll(dir)
			continue
		}
		if !strings.HasPrefix(entry.Name(), "instance-") {
			continue
		}
		lock, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
		if err != nil {
			continue
		}
		if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil {
			_ = os.RemoveAll(dir)
		}
		_ = unlockAndClose(lock)
	}
	dir, err := privateTempDir(state, "instance-")
	if err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err == nil {
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	}
	if err != nil {
		if lock != nil {
			_ = lock.Close()
		}
		_ = os.RemoveAll(dir)
		return err
	}
	// Held until the owning Bash shuts down (releaseInstance) or the process
	// exits, when the OS releases the lock. No PID heuristics.
	e.instanceDir, e.instanceLock = dir, lock
	return nil
}

// A daemon started under a restrictive umask still needs to traverse
// both the instance directory and the directory containing the rm shim.
func privateTempDir(parent, pattern string) (string, error) {
	dir, err := os.MkdirTemp(parent, pattern)
	if err != nil {
		return "", err
	}
	if err := privateDir(dir); err != nil {
		_ = os.Remove(dir)
		return "", err
	}
	return dir, nil
}
