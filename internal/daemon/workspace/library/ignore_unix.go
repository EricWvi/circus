//go:build unix

package library

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"

	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

// EnsureWorkspaceIgnoreAt ensures the wildcard in an already pinned .circus.
// It refuses symlinks, special files and mount crossings at .gitignore.
func EnsureWorkspaceIgnoreAt(circus *os.File) error {
	dir := int(circus.Fd())
	create := func(name string) (*os.File, error) {
		fd, err := unix.Openat(dir, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
		if err != nil {
			return nil, err
		}
		return os.NewFile(uintptr(fd), name), nil
	}
	for range 3 {
		err := ensureWorkspaceIgnore(
			func() (*os.File, error) { return create(workspaceIgnore) },
			func() error {
				var st unix.Stat_t
				if err := unix.Fstatat(dir, workspaceIgnore, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
					return err
				}
				if st.Mode&unix.S_IFMT != unix.S_IFREG {
					return unix.EINVAL
				}
				fd, err := unix.Openat(dir, workspaceIgnore, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
				if err != nil {
					return err
				}
				file := os.NewFile(uintptr(fd), workspaceIgnore)
				defer file.Close()
				if err := snapshot.CheckMount(dir, fd, ""); err != nil {
					return err
				}
				var opened unix.Stat_t
				if err := unix.Fstat(fd, &opened); err != nil {
					return err
				}
				if opened.Dev != st.Dev || opened.Ino != st.Ino || opened.Mode&unix.S_IFMT != unix.S_IFREG {
					return unix.EINVAL
				}
				effective, separator, err := ignoreWildcard(file)
				if err != nil || effective {
					return err
				}
				if _, err := file.Seek(0, io.SeekStart); err != nil {
					return err
				}
				var suffix [16]byte
				_, _ = rand.Read(suffix[:])
				tmp := ".gitignore-" + hex.EncodeToString(suffix[:])
				f, err := create(tmp)
				if err != nil {
					return err
				}
				defer unix.Unlinkat(dir, tmp, 0) //nolint:errcheck // removed by rename on success
				if err := f.Chmod(os.FileMode(opened.Mode & 0777)); err != nil {
					_ = f.Close()
					return err
				}
				_, err = io.Copy(f, file)
				if err == nil {
					if separator {
						_, err = f.WriteString("\n")
					}
					if err == nil {
						_, err = f.WriteString(workspaceIgnoreData + "\n")
					}
				}
				if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
					return err
				}
				var named unix.Stat_t
				if err := unix.Fstatat(dir, workspaceIgnore, &named, unix.AT_SYMLINK_NOFOLLOW); err != nil {
					return err
				}
				if named.Dev != opened.Dev || named.Ino != opened.Ino || named.Ctim != opened.Ctim || named.Size != opened.Size {
					return unix.EAGAIN
				}
				if err := snapshot.CheckMount(dir, dir, workspaceIgnore); err != nil {
					return err
				}
				if err := unix.Renameat(dir, tmp, dir, workspaceIgnore); err != nil {
					return err
				}
				return snapshot.SyncDir(dir)
			},
			func() {}, // A retry can append the wildcard to a short or empty file.
		)
		if !errors.Is(err, unix.EAGAIN) && !errors.Is(err, unix.ENOENT) {
			return err
		}
	}
	return unix.EAGAIN
}

// ignoreWildcard finds a wildcard that covers later negations. ReadSlice
// keeps even a file with an unusually long line bounded in memory.
func ignoreWildcard(file io.Reader) (effective, separator bool, err error) {
	reader := bufio.NewReader(file)
	continued := false
	for {
		line, err := reader.ReadSlice('\n')
		if len(line) != 0 {
			separator = line[len(line)-1] != '\n'
		}
		if !continued {
			trimmed := bytes.TrimRight(line, "\r\n ")
			switch {
			case !errors.Is(err, bufio.ErrBufferFull) && bytes.Equal(trimmed, []byte(workspaceIgnoreData)):
				effective = true
			case len(trimmed) > 1 && trimmed[0] == '!':
				effective = false
			}
		}
		continued = errors.Is(err, bufio.ErrBufferFull)
		if errors.Is(err, io.EOF) {
			return effective, separator, nil
		}
		if err != nil && !continued {
			return false, false, err
		}
	}
}
