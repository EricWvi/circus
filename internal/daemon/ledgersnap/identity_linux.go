package ledgersnap

import "golang.org/x/sys/unix"

// filesystemID keeps statfs IDs on Linux filesystems where they are
// derived from the volume, independently of st_dev. Other filesystems
// use inode only. Linux NFS leaves f_fsid unset, XFS derives it from a
// device number, and FUSE and overlay can synthesize it at mount time.
// The statfs interface also cannot distinguish btrfs IDs that incorporate
// the backing device number for cloned volumes.
func filesystemID(fd int) ([2]int32, error) {
	var st unix.Statfs_t
	if err := unix.Fstatfs(fd, &st); err != nil {
		return [2]int32{}, err
	}
	const zfsSuperMagic = 0x2fc12fc1
	switch uint32(st.Type) {
	case unix.EXT4_SUPER_MAGIC, zfsSuperMagic:
		return st.Fsid.Val, nil
	}
	return [2]int32{}, nil
}
