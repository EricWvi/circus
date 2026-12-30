package fstools

import (
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

const sessionDirFlags = unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC

// O_PATH pins the inode without opening a substituted FIFO or device for
// I/O. Reopen that same inode for reading only after checking its type.
func openSessionFile(dir int, name string, before *unix.Stat_t) (*os.File, error) {
	pin, err := unix.Openat(dir, name, unix.O_PATH|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(pin)
	var info unix.Stat_t
	if err := unix.Fstat(pin, &info); err != nil {
		return nil, err
	}
	if info.Mode&unix.S_IFMT != unix.S_IFREG || before.Dev != info.Dev || before.Ino != info.Ino {
		return nil, errRawChanged
	}
	return os.OpenFile("/proc/self/fd/"+strconv.Itoa(pin), os.O_RDONLY|unix.O_NONBLOCK, 0)
}

// Identify the filesystem by descriptor so aliases and bind mounts work too.
func virtualSessionFile(fd int) bool {
	var fs unix.Statfs_t
	return unix.Fstatfs(fd, &fs) == nil && (fs.Type == unix.PROC_SUPER_MAGIC || fs.Type == unix.SYSFS_MAGIC)
}

func sessionDirectoryPath(dir *os.File, _ string) (string, error) {
	return os.Readlink("/proc/self/fd/" + strconv.Itoa(int(dir.Fd())))
}
