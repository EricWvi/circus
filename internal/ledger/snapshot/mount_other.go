//go:build !linux

package snapshot

import "golang.org/x/sys/unix"

// CheckMount refuses crossing a mount from parent to name. An empty name
// checks an open descriptor, allowing callers to check the object they use.
func CheckMount(parent, child int, name string) error {
	var a, b unix.Stat_t
	if err := unix.Fstat(parent, &a); err != nil {
		return err
	}
	var err error
	if name == "" {
		err = unix.Fstat(child, &b)
	} else {
		err = unix.Fstatat(child, name, &b, unix.AT_SYMLINK_NOFOLLOW)
	}
	if err != nil {
		return err
	}
	if a.Dev != b.Dev {
		return unix.EXDEV
	}
	return nil
}
