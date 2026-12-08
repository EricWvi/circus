package snapshot

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// CheckMount refuses crossing a mount from parent to name. An empty name
// checks an open descriptor, allowing callers to check the object they use.
func CheckMount(parent, child int, name string) error {
	a, err := mountID(parent, "")
	if err != nil {
		return err
	}
	b, err := mountID(child, name)
	if err != nil {
		return err
	}
	if a != b {
		return unix.EXDEV
	}
	return nil
}

func mountID(fd int, name string) (uint64, error) {
	const flags = unix.AT_SYMLINK_NOFOLLOW | unix.AT_NO_AUTOMOUNT | unix.AT_EMPTY_PATH
	var st unix.Statx_t
	err := unix.Statx(fd, name, flags, unix.STATX_MNT_ID, &st)
	switch {
	case err == nil && st.Mask&unix.STATX_MNT_ID != 0:
		return st.Mnt_id, nil
	case err != nil && !errors.Is(err, unix.ENOSYS) && !errors.Is(err, unix.EINVAL) &&
		!errors.Is(err, unix.EPERM) && !errors.Is(err, unix.ENOTSUP):
		return 0, err
	}
	// Older kernels can report the mount of an open descriptor through proc.
	if name != "" {
		fd, err = unix.Openat(fd, name, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			return 0, err
		}
		defer unix.Close(fd)
	}
	info, err := os.Open("/proc/self/fdinfo/" + strconv.Itoa(fd))
	if err != nil {
		return 0, err
	}
	defer info.Close()
	lines := bufio.NewScanner(info)
	for lines.Scan() {
		if id, ok := strings.CutPrefix(lines.Text(), "mnt_id:"); ok {
			return strconv.ParseUint(strings.TrimSpace(id), 10, 64)
		}
	}
	if err := lines.Err(); err != nil {
		return 0, err
	}
	return 0, fmt.Errorf("cannot identify the mount of descriptor %d: %w", fd, unix.ENOTSUP)
}
