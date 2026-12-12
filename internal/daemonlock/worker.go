package daemonlock

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/EricWvi/circus/internal/machineid"
)

// sqliteLockStart and sqliteLockLen are the byte range SQLite's rollback
// journal locks record-lock: the pending byte, the reserved byte and the
// shared range. The worker holds its lock (worker/src/instance-lock.ts) as
// an exclusive SQLite transaction, which write-locks that range.
const (
	sqliteLockStart = 0x40000000
	sqliteLockLen   = 2 + 510
)

// WorkerHolder returns the worker process that holds the worker's
// single-instance lock for controlPlaneURL (and the current
// CIRCUS_INSTANCE), if any, without creating anything. The holder's pid
// comes from the kernel (F_GETLK on SQLite's lock bytes); its mode from
// the owner record the worker publishes, when that names the same pid.
func WorkerHolder(controlPlaneURL string) (*HeldError, error) {
	instance, err := machineid.Instance()
	if err != nil {
		return nil, err
	}
	dir, err := Dir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, FileName("worker", controlPlaneURL, instance))
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// This process holds no record lock on the file, so closing it drops
	// none.
	defer f.Close()
	lk := syscall.Flock_t{Type: syscall.F_WRLCK, Whence: io.SeekStart, Start: sqliteLockStart, Len: sqliteLockLen}
	if err := syscall.FcntlFlock(f.Fd(), syscall.F_GETLK, &lk); err != nil {
		return nil, fmt.Errorf("check worker lock %s: %w", path, err)
	}
	if lk.Type == syscall.F_UNLCK {
		return nil, nil
	}
	held := &HeldError{Role: "worker", PID: int(lk.Pid), ControlPlane: controlPlaneURL, Instance: instance}
	var owner HeldError
	if data, err := os.ReadFile(strings.TrimSuffix(path, ".lock") + ".owner"); err == nil {
		if _, err := fmt.Sscan(string(data), &owner.PID, &owner.Mode); err == nil && owner.PID == held.PID &&
			(owner.Mode == Foreground || owner.Mode == Service) {
			held.Mode = owner.Mode
		}
	}
	return held, nil
}
