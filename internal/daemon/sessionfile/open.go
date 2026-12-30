// Package sessionfile opens device files for session previews and transfers.
package sessionfile

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

var (
	ErrChanged    = errors.New("resolved path changed during file access")
	ErrNotRegular = errors.New("target must be a regular file")
)

// Open follows a validated preview path. Relative paths start at the pinned
// root, so the combined path need not fit in a single system call.
func Open(root, path string) (*os.File, *unix.Stat_t, error) {
	dir, name := unix.AT_FDCWD, path
	if !filepath.IsAbs(name) {
		fd, err := unix.Open(root, DirFlags, 0)
		if err != nil {
			return nil, nil, err
		}
		defer unix.Close(fd)
		dir = fd
		if name == "" {
			name = "."
		}
	}
	var info unix.Stat_t
	if err := unix.Fstatat(dir, name, &info, 0); err != nil {
		return nil, nil, err
	}
	if info.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, nil, ErrNotRegular
	}
	file, err := OpenAt(dir, name, &info)
	if err != nil {
		return nil, nil, err
	}
	return file, &info, nil
}

// Matches checks the descriptor against the identity observed before open.
func Matches(opened os.FileInfo, before *unix.Stat_t) bool {
	st := opened.Sys().(*syscall.Stat_t)
	return opened.Mode().IsRegular() && before.Dev == st.Dev && before.Ino == st.Ino && opened.Size() >= 0
}
