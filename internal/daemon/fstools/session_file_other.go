//go:build !linux

package fstools

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const sessionDirFlags = unix.O_SEARCH | unix.O_DIRECTORY | unix.O_NONBLOCK | unix.O_CLOEXEC

// Fstatat already applied the OS link limit. Pin each final link's parent
// so relative targets (including "..") resolve from that directory. Leave
// intermediate links to the kernel and refuse substitutions at openat.
func openSessionFile(dir int, name string, before *unix.Stat_t) (*os.File, error) {
	parent := -1
	defer func() {
		if parent >= 0 {
			unix.Close(parent)
		}
	}()
	for links := 0; ; links++ {
		path, base := filepath.Split(name)
		if path != "" {
			fd, err := unix.Openat(dir, path, sessionDirFlags, 0)
			if err != nil {
				return nil, err
			}
			if parent >= 0 {
				unix.Close(parent)
			}
			parent, dir = fd, fd
		}
		var st unix.Stat_t
		if err := unix.Fstatat(dir, base, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			return nil, err
		}
		if st.Mode&unix.S_IFMT == unix.S_IFLNK {
			if links >= 40 {
				return nil, unix.ELOOP
			}
			var target [rawFileMaxPath + 1]byte
			n, err := unix.Readlinkat(dir, base, target[:])
			if err != nil {
				return nil, err
			}
			if n == len(target) {
				return nil, unix.ENAMETOOLONG
			}
			name = string(target[:n])
			continue
		}
		if st.Mode&unix.S_IFMT != unix.S_IFREG || st.Dev != before.Dev || st.Ino != before.Ino {
			return nil, errRawChanged
		}
		fd, err := unix.Openat(dir, base, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
		if err != nil {
			return nil, err
		}
		return os.NewFile(uintptr(fd), name), nil
	}
}

func virtualSessionFile(int) bool { return false }

func sessionDirectoryPath(dir *os.File, root string) (string, error) {
	return filepath.EvalSymlinks(root + "/" + dir.Name())
}
