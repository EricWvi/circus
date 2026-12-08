package snapshot

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

// StageFile installs a synced file in tree without replacing an existing
// entry. An identical file from an earlier attempt is already staged.
func StageFile(tree, staging *os.File, path, content string) error {
	if !ValidPath(path) || len(content) > MaxBytes(path) {
		return ErrInvalidPath
	}
	parent, name, err := openParent(tree, path, true)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	var suffix [16]byte
	_, _ = rand.Read(suffix[:])
	tmp := ".file-" + hex.EncodeToString(suffix[:])
	stage := int(staging.Fd())
	fd, err := unix.Openat(stage, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0644)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(stage, tmp, 0) //nolint:errcheck // removed by rename on success
	f := os.NewFile(uintptr(fd), tmp)
	_, err = io.WriteString(f, content)
	if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err := checkStagedFile(parent, name, content, renameExclusive(stage, tmp, parent, name)); err != nil {
		return err
	}
	return syncFd(parent)
}

func checkStagedFile(parent int, name, content string, err error) error {
	if !errors.Is(err, unix.EEXIST) {
		return err
	}
	st, data, err := readRegular(parent, name, nil, len(content))
	if errors.Is(err, errNotRegular) {
		return unix.ENOTDIR
	}
	if err != nil {
		return err
	}
	if st.Nlink != 1 || string(data) != content {
		return fmt.Errorf("%w: an unexpected entry is staged at %q", ErrInvalidPath, name)
	}
	return nil
}
