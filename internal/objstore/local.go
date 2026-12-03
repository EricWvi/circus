package objstore

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Local stores objects relative to a directory handle. os.Root also confines
// lookups when a directory component is changed between operations.
type Local struct{ root *os.Root }

const pending = ".pending"

// OpenLocal creates the storage root and removes unpublished files left by
// the previous process. The root belongs to a single control plane.
func OpenLocal(dir string) (*Local, error) {
	if err := createStorageDir(filepath.Clean(dir)); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	l := &Local{root: root}
	if err := l.prepare(); err != nil {
		return nil, errors.Join(err, root.Close())
	}
	return l, nil
}

// Sync each newly added directory entry, including ancestors of a
// custom root which did not exist when the server started.
func createStorageDir(dir string) error {
	info, err := os.Stat(dir)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("%q is not a directory", dir)
		}
		return nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	parent := filepath.Dir(dir)
	if err := createStorageDir(parent); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	f, err := os.Open(parent)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

func (l *Local) prepare() error {
	if err := l.root.RemoveAll(pending); err != nil {
		return err
	}
	if err := l.root.Mkdir(pending, 0700); err != nil {
		return err
	}
	if err := l.root.Mkdir("objects", 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	return l.syncDir(".")
}

func (l *Local) Close() error { return l.root.Close() }

func (l *Local) syncDir(name string) error {
	dir, err := l.root.Open(name)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

// StagingDir identifies the filesystem to reserve before accepting bytes.
func (l *Local) StagingDir() string { return filepath.Join(l.root.Name(), pending) }

// LocalStage is an unpublished file on the object's filesystem. Close
// discards it if publication did not move it into place.
type LocalStage struct {
	*os.File
	local *Local
	name  string
}

func (l *Local) NewStage() (*LocalStage, error) {
	name := pending + "/" + rand.Text()
	f, err := l.root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	return &LocalStage{File: f, local: l, name: name}, nil
}

func (f *LocalStage) Close() error {
	err := f.File.Close()
	if f.name != "" {
		err = errors.Join(err, f.local.root.Remove(f.name))
	}
	return err
}

func (f *LocalStage) Publish(ctx context.Context, key string) error {
	if !validKey(key) {
		return errors.New("invalid object key")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	l := f.local
	dir := path.Dir(key)
	if err := l.root.MkdirAll(dir, 0700); err != nil {
		return err
	}
	// Sync both parents even if another Put created them concurrently.
	for d := path.Dir(dir); d != "."; d = path.Dir(d) {
		if err := l.syncDir(d); err != nil {
			return err
		}
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := l.root.Rename(f.name, key); err != nil {
		return err
	}
	f.name = ""
	return errors.Join(l.syncDir(dir), l.syncDir(pending))
}

func (l *Local) Put(ctx context.Context, key string, body io.Reader, size int64) error {
	if !validKey(key) || size < 0 {
		return errors.New("invalid object key or size")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	f, err := l.NewStage()
	if err != nil {
		return err
	}
	defer f.Close()
	n, err := io.Copy(f, io.LimitReader(contextReader{ctx, body}, size))
	if err != nil {
		return err
	}
	if n != size {
		return io.ErrUnexpectedEOF
	}
	return f.Publish(ctx, key)
}

type contextReader struct {
	ctx context.Context
	io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func (l *Local) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	if !validKey(key) {
		return nil, errors.New("invalid object key")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f, err := l.root.Open(key)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		return nil, errors.Join(err, f.Close())
	}
	if !info.Mode().IsRegular() {
		return nil, errors.Join(fmt.Errorf("object %q is not a regular file", key), f.Close())
	}
	return f, nil
}

func (l *Local) Delete(ctx context.Context, key string) error {
	if !validKey(key) {
		return errors.New("invalid object key")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	err := l.root.Remove(key)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	// A prior Remove may have succeeded but failed its directory sync.
	err = l.syncDir(path.Dir(key))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func (l *Local) List(ctx context.Context, prefix string, visit func(string) error) error {
	dir := "objects"
	if i := strings.LastIndexByte(prefix, '/'); i >= len(dir) {
		dir = prefix[:i]
		if !strings.HasPrefix(dir+"/", "objects/") || !fs.ValidPath(dir) {
			return errors.New("invalid object prefix")
		}
	}
	return fs.WalkDir(l.root.FS(), dir, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			if name == dir && errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.Type().IsRegular() && validKey(name) && strings.HasPrefix(name, prefix) {
			return visit(name)
		}
		return nil
	})
}
