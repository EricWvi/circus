package library

import (
	"crypto/rand"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"golang.org/x/sys/unix"
)

const cacheDir = ".cache"

const (
	workspaceIgnore     = ".gitignore"
	workspaceIgnoreData = "*"
)

func noFollow(root *os.Root, path string, flags int, mode os.FileMode) (*os.File, error) {
	if flags&(os.O_CREATE|os.O_EXCL) == os.O_CREATE|os.O_EXCL {
		return root.OpenFile(path, flags|unix.O_NONBLOCK, mode)
	}
	before, err := root.Lstat(path)
	if err != nil {
		return nil, err
	}
	if before.Mode()&os.ModeSymlink != 0 {
		return nil, &os.PathError{Op: "open Library path", Path: path, Err: syscall.ELOOP}
	}
	f, err := root.OpenFile(path, flags|unix.O_NONBLOCK, mode)
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	if err == nil && !os.SameFile(before, after) {
		err = failure(pb.LibraryDeviceError_CODE_IO, "Library path %q changed while opening it", path)
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

func privateDirectory(root *os.Root, path string) error {
	if err := root.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	f, err := noFollow(root, path, os.O_RDONLY|unix.O_DIRECTORY, 0)
	if errors.Is(err, os.ErrPermission) {
		info, statErr := root.Lstat(path)
		if statErr == nil && info.IsDir() && owns(info) {
			// A restrictive umask may have stripped the owner's access.
			if err := root.Chmod(path, 0700); err != nil {
				return err
			}
			f, err = noFollow(root, path, os.O_RDONLY|unix.O_DIRECTORY, 0)
		}
	}
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !owns(info) {
		return failure(pb.LibraryDeviceError_CODE_IO, "Library directory %q must belong to the daemon user", path)
	}
	if info.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0700 {
		return f.Chmod(0700)
	}
	return nil
}

func owns(info os.FileInfo) bool { return info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid()) }

// PrepareWorkspace makes .circus ready for worktree creation. The ignore
// file is required because the new worktree lives inside the source tree.
func PrepareWorkspace(cwd string) (*os.Root, error) {
	return prepareWorkspaceRoot(cwd, true)
}

func prepareWorkspace(cwd string) (*os.Root, error) {
	return prepareWorkspaceRoot(cwd, false)
}

func prepareWorkspaceRoot(cwd string, requireIgnore bool) (*os.Root, error) {
	root, err := os.OpenRoot(cwd)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := privateDirectory(root, ".circus"); err != nil {
		return nil, failure(pb.LibraryDeviceError_CODE_IO, "prepare %q: %v", filepath.Join(cwd, ".circus"), err)
	}
	circus, err := root.OpenRoot(".circus")
	if err != nil {
		return nil, failure(pb.LibraryDeviceError_CODE_IO, "open %q: %v", filepath.Join(cwd, ".circus"), err)
	}
	pinned, err := circus.Open(".")
	if err == nil {
		err = errors.Join(EnsureWorkspaceIgnoreAt(pinned), pinned.Close())
	}
	if err != nil && requireIgnore {
		_ = circus.Close()
		return nil, err
	}
	_ = privateDirectory(circus, "local")
	return circus, nil
}

// EnsureWorkspaceIgnore installs the workspace ignore file in an open .circus
// directory. An existing entry, including a symlink, is preserved, except an
// empty regular file (left by an earlier failed install), which is replaced.
// A file this call created is removed when writing it fails.
func EnsureWorkspaceIgnore(circus *os.Root) error {
	return ensureWorkspaceIgnore(
		func() (*os.File, error) {
			return noFollow(circus, workspaceIgnore, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		},
		func() error {
			info, err := circus.Lstat(workspaceIgnore)
			if err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
				return err
			}
			return atomicRecord(circus, ".", workspaceIgnore, []byte(workspaceIgnoreData))
		},
		func() { _ = circus.Remove(workspaceIgnore) },
	)
}

func ensureWorkspaceIgnore(create func() (*os.File, error), existing func() error, cleanup func()) error {
	f, err := create()
	if errors.Is(err, os.ErrExist) {
		return existing()
	}
	if err != nil {
		return err
	}
	_, err = f.WriteString(workspaceIgnoreData)
	if err = errors.Join(err, f.Close()); err != nil {
		cleanup()
	}
	return err
}

func workspace(cwd string) (*os.Root, error) {
	circus, err := prepareWorkspace(cwd)
	if err != nil {
		return nil, err
	}
	defer circus.Close()
	if err := privateDirectory(circus, "library"); err != nil {
		return nil, err
	}
	library, err := circus.OpenRoot("library")
	if err != nil {
		return nil, err
	}
	if err := privateDirectory(library, cacheDir); err != nil {
		_ = library.Close()
		return nil, err
	}
	return library, nil
}

func smallRecord(root *os.Root, path string, limit int64) ([]byte, error) {
	f, err := noFollow(root, path, os.O_RDONLY, 0)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ELOOP) || errors.Is(err, os.ErrPermission) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !owns(info) || !info.Mode().IsRegular() || info.Size() > limit {
		return nil, nil
	}
	if info.Mode().Perm() != 0600 {
		if err := f.Chmod(0600); err != nil {
			return nil, err
		}
	}
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if int64(len(raw)) > limit {
		return nil, nil
	}
	return raw, err
}

func temporary(root *os.Root, dir string) (*os.File, string, error) {
	name := dir + "/.circus-" + rand.Text() + ".tmp"
	f, err := noFollow(root, name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	return f, name, err
}

func atomicRecord(root *os.Root, dir, path string, data []byte) error {
	f, name, err := temporary(root, dir)
	if err != nil {
		return err
	}
	defer f.Close()
	defer root.Remove(name)
	if err := f.Chmod(0600); err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return root.Rename(name, path)
}

type copyKey struct {
	device, inode uint64
	item          string
}

type copyLocks struct {
	mu     sync.Mutex
	byItem map[copyKey]*copyLock
}

type copyLock struct {
	token   chan struct{}
	users   int
	waiters map[*operation]struct{}
}

func (c *copyLocks) acquire(op *operation, key copyKey) (func(), error) {
	c.mu.Lock()
	if c.byItem == nil {
		c.byItem = make(map[copyKey]*copyLock)
	}
	lock := c.byItem[key]
	if lock == nil {
		lock = &copyLock{token: make(chan struct{}, 1), waiters: make(map[*operation]struct{})}
		c.byItem[key] = lock
	}
	lock.users++
	lock.waiters[op] = struct{}{}
	c.mu.Unlock()
	drop := func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(lock.waiters, op)
		lock.users--
		if lock.users == 0 {
			delete(c.byItem, key)
		}
	}
	select {
	case lock.token <- struct{}{}:
		c.mu.Lock()
		delete(lock.waiters, op)
		c.mu.Unlock()
		op.heldCopy = lock
		return func() {
			op.heldCopy = nil
			<-lock.token
			drop()
		}, nil
	case <-op.ctx.Done():
		drop()
		return nil, op.ctx.Err()
	}
}

// statfs and writes take the same lock so reservations and free blocks
// never count a write twice or temporarily miss it.
type diskReservations struct {
	mu        sync.Mutex
	unwritten map[uint64]int64
	space     func(*os.Root) (free, total int64, err error)
}

type diskReservation struct {
	*diskReservations
	device    uint64
	remaining int64
}

func (d *diskReservations) reserve(root *os.Root, device uint64, bytes int64) (*diskReservation, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	space := d.space
	if space == nil {
		space = availableSpace
	}
	free, total, err := space(root)
	if err != nil {
		return nil, err
	}
	if free-d.unwritten[device]-bytes < max(1<<30, (total-1)/20+1) {
		return nil, failure(pb.LibraryDeviceError_CODE_NO_SPACE, "copy needs %d bytes and must leave 1 GiB and 5%% free at %q", bytes, root.Name())
	}
	if d.unwritten == nil {
		d.unwritten = make(map[uint64]int64)
	}
	d.unwritten[device] += bytes
	return &diskReservation{diskReservations: d, device: device, remaining: bytes}, nil
}

func availableSpace(root *os.Root) (free, total int64, err error) {
	dir, err := root.Open(cacheDir)
	if err != nil {
		return 0, 0, err
	}
	defer dir.Close()
	var stat unix.Statfs_t
	if err := unix.Fstatfs(int(dir.Fd()), &stat); err != nil {
		return 0, 0, err
	}
	return blockBytes(stat.Bavail, uint64(stat.Bsize)), blockBytes(stat.Blocks, uint64(stat.Bsize)), nil
}

func blockBytes(blocks, size uint64) int64 {
	if size == 0 {
		return 0
	}
	if blocks > math.MaxInt64/size {
		return math.MaxInt64
	}
	return int64(blocks * size)
}

func (r *diskReservation) write(f *os.File, data []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	n, err := f.Write(data)
	r.remaining -= int64(n)
	r.unwritten[r.device] -= int64(n)
	if errors.Is(err, syscall.ENOSPC) {
		return failure(pb.LibraryDeviceError_CODE_NO_SPACE, "device ran out of space writing %q", f.Name())
	}
	return err
}

func (r *diskReservation) close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.unwritten[r.device] -= r.remaining
	if r.unwritten[r.device] == 0 {
		delete(r.unwritten, r.device)
	}
}
