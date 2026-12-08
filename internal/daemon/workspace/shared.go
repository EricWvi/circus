package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// ErrLockBusy reports a DirLock held by another caller, in this daemon or
// another one on the device.
var ErrLockBusy = errBusy

// DirLock is the lock beside a directory that the workspace tools take,
// for other daemon tools that manage directories of their own.
type DirLock struct{ l *dirLock }

// LockBeside takes the non-blocking lock file ".<name>.circus-lock" inside
// dir, never following a symlink; ErrLockBusy when it is held. The kernel
// releases it when the process dies.
func LockBeside(dir *os.File, name string) (*DirLock, error) {
	l, err := lockIn(dir, name)
	if err != nil {
		return nil, err
	}
	return &DirLock{l: l}, nil
}

// LockSharedBeside waits for a shared lock on the same file as LockBeside.
func LockSharedBeside(ctx context.Context, dir *os.File, name string) (*DirLock, error) {
	retry := time.NewTicker(10 * time.Millisecond)
	defer retry.Stop()
	for ctx.Err() == nil {
		lock, err := lockInMode(dir, name, unix.LOCK_SH)
		if err == nil {
			return &DirLock{l: lock}, nil
		}
		if !errors.Is(err, errBusy) {
			return nil, err
		}
		select {
		case <-ctx.Done():
		case <-retry.C:
		}
	}
	return nil, ctx.Err()
}

// Release unlocks the file and removes it for an exclusive lock.
func (l *DirLock) Release() { l.l.release() }

// RemoveTree removes the directory name inside parentFd and everything in
// it as Remove does: never following a symlink, never entering another
// mount, stopping when ctx ends. Nothing at name is not an error; a
// symlink or anything but a directory at name is refused.
func RemoveTree(ctx context.Context, parentFd int, name string) error {
	return newRemoval(ctx, false).removeDir(parentFd, name, 0, true)
}

// IsNotRemovable reports the error of RemoveTree for something at name
// that is not a directory.
func IsNotRemovable(err error) bool { return errors.Is(err, errNotRemovable) }

// RemovePinnedTree removes an already opened directory if its name still
// resolves to that directory. It refuses mount crossings throughout the walk.
func RemovePinnedTree(ctx context.Context, parentFd int, dir *os.File, name string) error {
	return RemovePinnedTreeLimited(ctx, parentFd, dir, name, nil)
}

// ErrRemovalBudget indicates that a bounded removal can resume later.
var ErrRemovalBudget = errors.New("directory removal entry budget exhausted")

// RemovePinnedTreeLimited shares an entry budget with other maintenance work.
func RemovePinnedTreeLimited(ctx context.Context, parentFd int, dir *os.File, name string, remaining *int) error {
	var st unix.Stat_t
	if err := unix.Fstat(int(dir.Fd()), &st); err != nil {
		return err
	}
	r := newRemoval(ctx, true)
	r.expected = &st
	r.remaining = remaining
	err := r.removeDir(parentFd, name, 0, true)
	if errors.Is(err, errMountPoint) {
		return errors.Join(unix.EXDEV, err)
	}
	return err
}

// CheckTreeMounts refuses a mount known to be below the directory. A
// removal still checks every open, in case the mount layout changes.
func CheckTreeMounts(dir string) error {
	if point := mountBelow(dir); point != "" {
		return fmt.Errorf("%s: %w", point, unix.EXDEV)
	}
	return nil
}

// ErrDirectoryChanged reports a directory replaced during removal.
var ErrDirectoryChanged = errors.New("directory changed during removal")
