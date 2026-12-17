package webapi

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"syscall"
	"time"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/klauspost/compress/zstd"
	"google.golang.org/protobuf/encoding/protojson"
)

const libraryZstdWindow = 256 << 10

var (
	errLibraryFileSize       = errors.New("file exceeds 2 GiB")
	errLibraryUploadRequests = errors.New("too many concurrent uploads")
	errLibraryDownloadLimit  = errors.New("too many concurrent downloads")
)

const libraryErrorReason = "Circus-Error-Reason"

func libraryRefuse(w http.ResponseWriter, code int, reason, message string) {
	w.Header().Set(libraryErrorReason, reason)
	http.Error(w, message, code)
}

func libraryQuery(r *http.Request, key string) (string, error) {
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(values[key]) != 1 {
		return "", fmt.Errorf("%w: expected one %s query parameter", store.ErrInvalid, key)
	}
	return values.Get(key), nil
}

func (l *Library) httpError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, store.ErrAttachmentCleared):
		libraryRefuse(w, http.StatusGone, "ATTACHMENT_CLEARED", err.Error())
	case errors.Is(err, store.ErrAttachmentLimit), errors.Is(err, store.ErrPendingAttachmentLimit):
		libraryRefuse(w, http.StatusConflict, "TOO_MANY_ATTACHMENTS", err.Error())
	case errors.Is(err, store.ErrInvalid):
		http.Error(w, err.Error(), http.StatusBadRequest)
	case errors.Is(err, store.ErrNotFound):
		http.Error(w, "Library entry not found", http.StatusNotFound)
	case errors.Is(err, store.ErrLibraryUploadCommitted):
		http.Error(w, err.Error(), http.StatusConflict)
	case errors.Is(err, store.ErrStorageFull):
		libraryRefuse(w, http.StatusRequestEntityTooLarge, "STORAGE_FULL", err.Error())
	case errors.Is(err, errLibraryFileSize):
		libraryRefuse(w, http.StatusRequestEntityTooLarge, "FILE_TOO_LARGE", err.Error())
	case errors.Is(err, errLibraryUploadRequests), errors.Is(err, store.ErrLibraryUploadLimit):
		libraryRefuse(w, http.StatusTooManyRequests, "TOO_MANY_UPLOADS", err.Error())
	case errors.Is(err, errLibraryDownloadLimit):
		libraryRefuse(w, http.StatusTooManyRequests, "TOO_MANY_DOWNLOADS", err.Error())
	case errors.Is(err, store.ErrLibraryItemLimit):
		libraryRefuse(w, http.StatusConflict, "TOO_MANY_ITEMS", err.Error())
	case errors.Is(err, store.ErrDiskFull), errors.Is(err, syscall.ENOSPC):
		libraryRefuse(w, http.StatusInsufficientStorage, "DISK_FULL", store.ErrDiskFull.Error())
	case errors.Is(err, objstore.ErrUnavailable):
		l.cfg.Logger.WarnContext(r.Context(), "Library backend unavailable", "error", err)
		http.Error(w, objstore.ErrUnavailable.Error(), http.StatusServiceUnavailable)
	case errors.Is(err, store.ErrBusy):
		http.Error(w, "busy; retry", http.StatusServiceUnavailable)
	default:
		l.cfg.Logger.ErrorContext(r.Context(), "library transfer failed", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
	}
}

func (l *Library) putFile(w http.ResponseWriter, r *http.Request) {
	l.putNamedFile(w, r, false)
}

func (l *Library) putAttachment(w http.ResponseWriter, r *http.Request) {
	l.putNamedFile(w, r, true)
}

func (l *Library) putNamedFile(w http.ResponseWriter, r *http.Request, attachment bool) {
	name, err := libraryQuery(r, "name")
	if err == nil {
		err = store.CheckLibraryName(name)
	}
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	l.put(w, r, name, "", "", attachment)
}

func (l *Library) putUploadFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("upload")
	if err := store.CheckLibraryID(id, "upl_"); err != nil {
		l.httpError(w, r, err)
		return
	}
	path, err := libraryQuery(r, "path")
	if err == nil {
		err = store.CheckLibraryPath(path)
	}
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	l.put(w, r, "", id, path, false)
}

func (l *Library) put(w http.ResponseWriter, r *http.Request, name, uploadID, path string, attachment bool) {
	ctx := r.Context()
	u, _ := auth.WebUser(ctx)
	size := r.ContentLength
	if size < 0 || r.Header.Get("Content-Length") == "" {
		l.httpError(w, r, fmt.Errorf("%w: Content-Length is required", store.ErrInvalid))
		return
	}
	if size > store.MaxLibraryFileBytes {
		l.httpError(w, r, errLibraryFileSize)
		return
	}
	if !l.uploads.take(u.ID) {
		l.httpError(w, r, errLibraryUploadRequests)
		return
	}
	defer l.uploads.release(u.ID)
	if err := l.checkBackend(ctx); err != nil {
		l.httpError(w, r, err)
		return
	}
	sid := r.PathValue("session")
	if attachment {
		if err := l.cfg.Store.CheckAttachmentQuota(ctx, u.ID, sid, size, l.cfg.Quota, l.cfg.Now().UnixMilli()); err != nil {
			l.httpError(w, r, err)
			return
		}
	} else if uploadID == "" {
		if err := l.cfg.Store.CheckLibraryFileQuota(ctx, u.ID, size, l.cfg.Quota, l.cfg.Now().UnixMilli()); err != nil {
			l.httpError(w, r, err)
			return
		}
	} else {
		requestID, err := newID()
		if err == nil {
			file := store.LibraryUploadRequest{ID: requestID, UserID: u.ID, UploadID: uploadID, Path: path, Size: size}
			err = l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
				return tx.BeginLibraryUploadFile(ctx, file, l.cfg.Now().UnixMilli())
			})
		}
		if err != nil {
			l.httpError(w, r, err)
			return
		}
		defer l.finishFolderUploadFile(ctx, requestID)
	}

	var item store.LibraryItem
	err := l.receiveAndPublish(w, r, u.ID, func(key store.LibraryObjectKey) error {
		return l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			now := l.cfg.Now().UnixMilli()
			if uploadID != "" {
				return tx.SetLibraryUploadFile(ctx, u.ID, uploadID, path, key.SHA256, size, now)
			}
			prefix := "lib_"
			if attachment {
				prefix = "att_"
			}
			id, err := libraryID(prefix)
			if err != nil {
				return err
			}
			item = store.LibraryItem{ID: id, UserID: u.ID, Name: name, SHA256: key.SHA256,
				Kind: store.LibraryFile, Size: size, CreatedAt: now, FileCount: 1}
			if attachment {
				item, err = tx.CreateAttachmentFile(ctx, sid, item, l.cfg.Quota)
				return err
			}
			return tx.CreateLibraryFile(ctx, item, l.cfg.Quota)
		})
	})
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	if uploadID != "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if size > 0 {
		l.cfg.StorageChanged(u.ID)
	}
	payload, err := protojson.Marshal(libraryProtoItem(item))
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(payload)
}

// Even a disconnected client finishes its activity and releases the idle
// expiry protection. Retry SQLite contention within a fresh, bounded context.
func (l *Library) finishFolderUploadFile(ctx context.Context, requestID string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var err error
	for range 2 {
		err = l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			return tx.FinishLibraryUploadFile(ctx, requestID, l.cfg.Now().UnixMilli())
		})
		if !errors.Is(err, store.ErrBusy) {
			break
		}
	}
	if err != nil {
		l.cfg.Logger.ErrorContext(ctx, "finish Library upload activity", "error", err)
	}
	return err
}

// receiveAndPublish hashes the original bytes and spools the stored form
// in one pass. Publish owns the key lock until the reference is committed.
func (l *Library) receiveAndPublish(w http.ResponseWriter, r *http.Request, userID string, attach func(store.LibraryObjectKey) error) error {
	reservation, err := l.disk.admit(r.ContentLength)
	if err != nil {
		return err
	}
	defer func() { reservation.release(reservation.remaining) }()

	var put func(context.Context, string, int64) error
	if local, ok := l.cfg.Objects.(*objstore.Local); ok {
		f, err := local.NewStage()
		if err != nil {
			return err
		}
		defer f.Close()
		reservation.dest = f
		put = func(ctx context.Context, key string, _ int64) error { return f.Publish(ctx, key) }
	} else {
		f, err := os.CreateTemp(l.cfg.SpoolDir, ".circus-library-")
		if err != nil {
			return err
		}
		// Unlink the spool while open so a crash leaves no temporary file.
		if err := os.Remove(f.Name()); err != nil {
			defer os.Remove(f.Name())
		}
		defer f.Close()
		reservation.dest = f
		put = func(ctx context.Context, key string, size int64) error {
			if _, err := f.Seek(0, io.SeekStart); err != nil {
				return err
			}
			return l.cfg.Objects.Put(ctx, key, f, size)
		}
	}
	reader := &uploadBody{reader: r.Body, control: http.NewResponseController(w), stall: l.uploadStall}
	meta, err := spoolLibraryFile(reader, reservation, r.ContentLength)
	if err != nil {
		if reader.bodyErr != nil {
			return fmt.Errorf("%w: read request body: %v", store.ErrInvalid, reader.bodyErr)
		}
		return err
	}
	w.Header().Del("Connection") // The HTTP/1 body was fully consumed.
	meta.UserID = userID
	return l.publish(r.Context(), meta, put, attach)
}

type uploadBody struct {
	reader  io.Reader
	control *http.ResponseController
	stall   time.Duration
	bodyErr error
}

func (r *uploadBody) Read(p []byte) (int, error) {
	if err := r.control.SetReadDeadline(time.Now().Add(r.stall)); err != nil {
		return 0, err
	}
	n, err := r.reader.Read(p)
	_ = r.control.SetReadDeadline(time.Time{})
	if err != nil && !errors.Is(err, io.EOF) {
		r.bodyErr = err
	}
	return n, err
}

func spoolLibraryFile(input io.Reader, dest io.Writer, size int64) (store.LibraryObject, error) {
	buffered := bufio.NewReaderSize(io.LimitReader(input, size+1), 32<<10)
	head, err := buffered.Peek(16)
	if err != nil && !errors.Is(err, io.EOF) {
		return store.LibraryObject{}, err
	}
	stored := &countWriter{Writer: dest}
	meta := store.LibraryObject{Size: size, Encoding: store.LibraryRaw}
	output := io.Writer(stored)
	var encoder *zstd.Encoder
	if !libraryAlreadyCompressed(head) {
		meta.Encoding = store.LibraryZstd
		encoder, err = zstd.NewWriter(stored, zstd.WithEncoderConcurrency(1), zstd.WithWindowSize(libraryZstdWindow),
			zstd.WithEncoderLevel(zstd.SpeedFastest), zstd.WithLowerEncoderMem(true))
		if err != nil {
			return meta, err
		}
		output = encoder
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(hash, output), buffered)
	if encoder != nil {
		err = errors.Join(err, encoder.Close())
	}
	if err != nil {
		return meta, err
	}
	if n != size {
		return meta, fmt.Errorf("%w: body length differs from Content-Length", store.ErrInvalid)
	}
	meta.StoredSize = stored.n
	meta.SHA256 = hex.EncodeToString(hash.Sum(nil))
	return meta, nil
}

type countWriter struct {
	io.Writer
	n int64
}

func (w *countWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	w.n += int64(n)
	return n, err
}

func libraryAlreadyCompressed(head []byte) bool {
	for _, magic := range [...]string{
		"\x1f\x8b", "\x28\xb5\x2f\xfd", "PK\x03\x04", "PK\x05\x06", "PK\x07\x08", "\xfd7zXZ\x00",
		"BZh", "7z\xbc\xaf\x27\x1c", "Rar!\x1a\x07", "\x89PNG\r\n\x1a\n", "\xff\xd8\xff",
		"GIF87a", "GIF89a", "ID3", "OggS", "%PDF-", "fLaC", "\x1a\x45\xdf\xa3", "\xff\x0a",
	} {
		if bytes.HasPrefix(head, []byte(magic)) {
			return true
		}
	}
	// Zstandard skippable frames, MPEG audio frame sync, RIFF media and
	// ISO base media / QuickTime atom types.
	switch {
	case len(head) >= 4 && head[0]&0xf0 == 0x50 && bytes.Equal(head[1:4], []byte("\x2a\x4d\x18")):
		return true
	case len(head) >= 3 && head[0] == 0xff && head[1]&0xe0 == 0xe0 && head[1]&0x06 != 0 && head[2]&0xf0 != 0xf0:
		return true
	case len(head) >= 12 && string(head[:4]) == "RIFF":
		t := string(head[8:12])
		return t == "WEBP" || t == "AVI "
	case len(head) >= 8:
		t := string(head[4:8])
		return t == "ftyp" || t == "moov" || t == "mdat" || t == "wide"
	default:
		return false
	}
}

func (l *Library) publish(ctx context.Context, meta store.LibraryObject, put func(context.Context, string, int64) error, attach func(store.LibraryObjectKey) error) error {
	unlock, err := l.keys.acquire(ctx, meta.LibraryObjectKey)
	if err != nil {
		return err
	}
	defer unlock()
	ready, err := l.cfg.Store.StageLibraryObject(ctx, meta, l.cfg.Now().UnixMilli())
	if err != nil {
		return err
	}
	if !ready {
		if err := put(ctx, objstore.Key(meta.UserID, meta.SHA256), meta.StoredSize); err != nil {
			return err
		}
	}
	return attach(meta.LibraryObjectKey)
}
