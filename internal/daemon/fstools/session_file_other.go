//go:build !linux

package fstools

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// Pin the parent and use openat directly so the final component cannot
// be replaced by a link to a special file. Check the inode again before
// reading, as for RawFile.
func openSessionFile(root *os.Root, name string, _ os.FileInfo) (*os.File, error) {
	dir, err := root.OpenFile(filepath.Dir(name), unix.O_DIRECTORY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	fd, err := unix.Openat(int(dir.Fd()), filepath.Base(name), unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}
