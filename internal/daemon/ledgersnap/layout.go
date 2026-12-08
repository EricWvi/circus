package ledgersnap

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

var errIdentityChanged = errors.New("directory identity changed")

const dirFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

type identity struct {
	Device uint64
	Inode  uint64
}

// persistentIdentity survives a filesystem being assigned a different
// device number. identity is used only for checks within an open call.
type persistentIdentity struct {
	Inode uint64
	FSID  [2]int32
}

func (d *directory) persistentID() (persistentIdentity, error) {
	fsid, err := filesystemID(d.fd())
	return persistentIdentity{Inode: d.id.Inode, FSID: fsid}, err
}

func identify(fd int) (identity, error) {
	var st unix.Stat_t
	err := unix.Fstat(fd, &st)
	return identity{uint64(st.Dev), uint64(st.Ino)}, err //nolint:unconvert // widths vary by platform
}

// directory pins a path component and retains its link to the pinned parent.
// Revalidation walks the chain from / before a path is published or removed.
type directory struct {
	*os.File
	parent    *directory
	name      string
	id        identity
	sameMount bool
}

func (d *directory) fd() int { return int(d.Fd()) }

func openDirectory(parent *directory, name string, create, sameMount bool) (*directory, error) {
	parentFD, path := unix.AT_FDCWD, name
	if parent != nil {
		parentFD, path = parent.fd(), filepath.Join(parent.Name(), name)
	}
	fd, err := unix.Openat(parentFD, name, dirFlags, 0)
	if create && errors.Is(err, unix.ENOENT) {
		if err = unix.Mkdirat(parentFD, name, 0700); err == nil {
			err = snapshot.SyncDir(parentFD)
		}
		if err == nil || errors.Is(err, unix.EEXIST) {
			fd, err = unix.Openat(parentFD, name, dirFlags, 0)
		}
	}
	if err != nil {
		return nil, &os.PathError{Op: "open directory", Path: path, Err: err}
	}
	f := os.NewFile(uintptr(fd), path)
	id, err := identify(fd)
	if err == nil && sameMount {
		err = snapshot.CheckMount(parentFD, fd, "")
	}
	if err != nil {
		_ = f.Close()
		return nil, &os.PathError{Op: "check directory", Path: path, Err: err}
	}
	return &directory{File: f, parent: parent, name: name, id: id, sameMount: sameMount}, nil
}

func optionalDirectory(parent *directory, name string, create bool) (*directory, error) {
	if parent == nil {
		return nil, nil
	}
	d, err := openDirectory(parent, name, create, true)
	if errors.Is(err, unix.ENOENT) && !create {
		return nil, nil
	}
	return d, err
}

func (d *directory) revalidate() error {
	if d.parent != nil {
		if err := d.parent.revalidate(); err != nil {
			return err
		}
	}
	return d.checkName()
}

func (d *directory) checkName() error {
	named, err := openDirectory(d.parent, d.name, false, d.sameMount)
	if err != nil {
		return err
	}
	defer named.Close()
	if named.id != d.id {
		return fmt.Errorf("%s: %w", d.Name(), errIdentityChanged)
	}
	return nil
}

func (d *directory) close() {
	if d != nil {
		_ = d.Close()
	}
}

func closeChain(d *directory) {
	for d != nil {
		d.close()
		d = d.parent
	}
}

func openAbsolute(path string, mayCreate func(string) bool) (*directory, error) {
	dir, err := openDirectory(nil, "/", false, false)
	if err != nil || path == "/" {
		return dir, err
	}
	for _, part := range strings.Split(strings.TrimPrefix(path, "/"), "/") {
		create := mayCreate != nil && mayCreate(filepath.Join(dir.Name(), part))
		next, err := openDirectory(dir, part, create, false)
		if err != nil {
			closeChain(dir)
			return nil, err
		}
		dir = next
	}
	return dir, nil
}
