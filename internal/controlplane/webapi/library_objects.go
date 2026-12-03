package webapi

import (
	"context"
	"io"
	"os"

	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
)

// PublishObject shares Library's upload/collection lock and stages a zero-ref
// object. attach adds the reference in the same transaction as its owner.
// If attach declines or fails, the staged object is eligible for collection.
func (l *Library) PublishObject(ctx context.Context, key store.LibraryObjectKey, size int64, body io.Reader, attach func() error) error {
	meta := store.LibraryObject{LibraryObjectKey: key, Size: size, StoredSize: size, Encoding: store.LibraryRaw}
	return l.publish(ctx, meta, func(ctx context.Context, _ string, _ int64) error {
		objectKey := objstore.Key(key.UserID, key.SHA256)
		if spool, ok := body.(*libraryObjectSpool); ok && spool.local != nil {
			return spool.local.Publish(ctx, objectKey)
		}
		return l.cfg.Objects.Put(ctx, objectKey, body, size)
	}, func(store.LibraryObjectKey) error { return attach() })
}

// OpenObject opens the original bytes of an object whose reference the caller
// owns. Objects always use the same content hash, whatever their encoding.
func (l *Library) OpenObject(ctx context.Context, key store.LibraryObjectKey) (io.ReadCloser, int64, error) {
	obj, err := l.cfg.Store.GetLibraryObject(ctx, key)
	if err != nil {
		return nil, 0, err
	}
	body, err := l.openLibraryObject(ctx, obj)
	return body, obj.Size, err
}

// NewObjectSpool shares the upload disk budget. A negative size streams
// through that budget in increments as compressed bytes become available.
func (l *Library) NewObjectSpool(size int64) (objstore.Spool, error) {
	return l.newLibraryObjectSpool(size)
}

func (l *Library) newLibraryObjectSpool(size int64) (*libraryObjectSpool, error) {
	reservation, err := l.disk.admit(max(size, 0))
	if err != nil {
		return nil, err
	}
	var f *os.File
	var local *objstore.LocalStage
	if backend, ok := l.cfg.Objects.(*objstore.Local); ok {
		local, err = backend.NewStage()
		if err == nil {
			f = local.File
		}
	} else {
		f, err = os.CreateTemp(l.disk.path, ".circus-object-")
		if err == nil {
			// An open descriptor keeps the spool usable and leaves no crash residue.
			if err = os.Remove(f.Name()); err != nil {
				f.Close()
			}
		}
	}
	if err != nil {
		reservation.release(reservation.remaining)
		return nil, err
	}
	reservation.dest = f
	return &libraryObjectSpool{File: f, local: local, reservation: reservation, incremental: size < 0}, nil
}

type libraryObjectSpool struct {
	*os.File
	local       *objstore.LocalStage
	reservation *libraryDiskReservation
	incremental bool
	progress    func()
}

func (s *libraryObjectSpool) Read(p []byte) (int, error) {
	return (libraryProgressReader{s.File, s.progress}).Read(p)
}

func (s *libraryObjectSpool) Write(p []byte) (int, error) {
	if !s.incremental {
		return s.reservation.Write(p)
	}
	batch, err := s.reservation.disk.admit(int64(len(p)))
	if err != nil {
		return 0, err
	}
	defer func() { batch.release(batch.remaining) }()
	batch.dest = s.File
	return batch.Write(p)
}

func (s *libraryObjectSpool) Close() error {
	defer func() { s.reservation.release(s.reservation.remaining) }()
	if s.local != nil {
		return s.local.Close()
	}
	return s.File.Close()
}

func (s *libraryObjectSpool) put(objects objstore.Store) func(context.Context, string, int64) error {
	return func(ctx context.Context, key string, size int64) error {
		if s.local != nil {
			return s.local.Publish(ctx, key)
		}
		if _, err := s.Seek(0, io.SeekStart); err != nil {
			return err
		}
		return objects.Put(ctx, key, s, size)
	}
}
