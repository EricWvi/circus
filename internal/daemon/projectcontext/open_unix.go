//go:build unix

package projectcontext

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"golang.org/x/sys/unix"
)

// Open the previously resolved path without following any symlinks. A
// component swapped after validation cannot redirect the read, and a file
// swapped for a FIFO cannot block the open.
func openContextFile(path, _ string) (*os.File, error) {
	return openContextPath(path, contextFileFlags)
}

const (
	contextDirFlags  = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	contextFileFlags = unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC
)

func openContextPath(path string, lastFlags int) (*os.File, error) {
	fd, err := unix.Open("/", contextDirFlags, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	if path == "/" {
		return os.NewFile(uintptr(fd), path), nil
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	for i, part := range parts {
		flags := contextDirFlags
		if i == len(parts)-1 {
			flags = lastFlags
		}
		next, err := unix.Openat(fd, part, flags, 0)
		_ = unix.Close(fd)
		if err != nil {
			return nil, &os.PathError{Op: "open", Path: path, Err: err}
		}
		fd = next
	}
	return os.NewFile(uintptr(fd), path), nil
}

func openMemoryDirectory(path string) (*os.File, error) {
	return openContextPath(path, contextDirFlags)
}

func openMemoryFile(dir *os.File) (*os.File, error) {
	fd, err := unix.Openat(int(dir.Fd()), memoryfmt.Index, contextFileFlags, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: filepath.Join(dir.Name(), memoryfmt.Index), Err: err}
	}
	return os.NewFile(uintptr(fd), memoryfmt.Index), nil
}
