//go:build !linux

package ledgersnap

// filesystemID uses inode only on macOS and other Unix platforms, where
// f_fsid can incorporate a device or mount number assigned at mount time.
func filesystemID(int) ([2]int32, error) {
	return [2]int32{}, nil
}
