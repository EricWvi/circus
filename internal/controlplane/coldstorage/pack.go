package coldstorage

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/klauspost/compress/zstd"
)

var (
	errCorrupt         = errors.New("corrupt transcript pack")
	errTransferStalled = errors.New("transcript pack transfer stalled")
)

func (m *Manager) publish(ctx context.Context, s store.ColdSession, count int64,
	write func(*packEncoder) ([]store.PackSubpath, error), attach func(store.LibraryObjectKey, int64, []store.PackSubpath) error,
) error {
	f, err := m.objects.NewObjectSpool(-1)
	if err != nil {
		return err
	}
	defer f.Close()
	hash := sha256.New()
	z, err := zstd.NewWriter(io.MultiWriter(f, hash), zstd.WithEncoderConcurrency(1), zstd.WithEncoderCRC(true))
	if err != nil {
		return err
	}
	enc := newPackEncoder(z, count)
	paths, err := write(enc)
	if err == nil {
		err = enc.finish(paths)
	}
	if closeErr := z.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	size, err := f.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	key := store.LibraryObjectKey{UserID: s.UserID, SHA256: fmt.Sprintf("%x", hash.Sum(nil))}
	return m.objects.PublishObject(ctx, key, size, f, func() error { return attach(key, size, paths) })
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

type transferReader struct {
	ctx context.Context
	io.Reader
	cancel context.CancelCauseFunc
	stall  time.Duration
}

func (r transferReader) Read(p []byte) (int, error) {
	if err := context.Cause(r.ctx); err != nil {
		return 0, err
	}
	timer := time.AfterFunc(r.stall, func() { r.cancel(errTransferStalled) })
	defer timer.Stop()
	for {
		n, err := r.Reader.Read(p)
		if cause := context.Cause(r.ctx); cause != nil {
			return n, cause
		}
		if n != 0 || err != nil {
			return n, err
		}
	}
}

// fetch spools the complete object before validating a digest or decoding.
// An unavailable object or an incomplete read is a retryable storage failure.
func (m *Manager) fetch(parent context.Context, s store.ColdSession) (objstore.Spool, error) {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	timer := time.AfterFunc(m.transferStall, func() { cancel(errTransferStalled) })
	body, size, err := m.objects.OpenObject(ctx, store.LibraryObjectKey{UserID: s.UserID, SHA256: s.Pack})
	timer.Stop()
	if err != nil {
		return nil, errors.Join(err, context.Cause(ctx))
	}
	defer body.Close()
	f, err := m.objects.NewObjectSpool(size + 1)
	if err != nil {
		return nil, err
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, hash), io.LimitReader(transferReader{ctx: ctx, Reader: body, cancel: cancel, stall: m.transferStall}, size+1))
	err = errors.Join(err, body.Close())
	if err == nil && n > size {
		err = fmt.Errorf("transcript pack reader exceeded the expected size %d", size)
	}
	if err == nil && (n != size || fmt.Sprintf("%x", hash.Sum(nil)) != s.Pack) {
		err = fmt.Errorf("%w: object size or SHA-256 mismatch", errCorrupt)
	}
	if err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
