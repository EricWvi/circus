package webapi

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/klauspost/compress/zstd"
)

func (l *Library) downloadFile(w http.ResponseWriter, r *http.Request) {
	l.serveLibraryFile(w, r, "")
}

func (l *Library) downloadFolderFile(w http.ResponseWriter, r *http.Request) {
	path, err := libraryQuery(r, "path")
	if err == nil {
		err = store.CheckLibraryPath(path)
	}
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	l.serveLibraryFile(w, r, path)
}

func (l *Library) serveLibraryFile(w http.ResponseWriter, r *http.Request, path string) {
	u, _ := auth.WebUser(r.Context())
	item, file, err := l.pinLibraryFile(r.Context(), u.ID, r.PathValue("item"), path)
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	defer l.unpin(file.LibraryObjectKey)
	name := item.Name
	if path != "" {
		name = path[strings.LastIndexByte(path, '/')+1:]
	}
	if r.Method == http.MethodHead {
		libraryAttachment(w, name)
		w.Header().Set("Content-Length", strconv.FormatInt(file.Size, 10))
		return
	}
	body, err := l.openLibraryObject(r.Context(), file.LibraryObject)
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	defer body.Close()
	libraryAttachment(w, name)
	w.Header().Set("Content-Length", strconv.FormatInt(file.Size, 10))
	w.WriteHeader(http.StatusOK)
	if err := copyLibraryFile(w, body, file.Size, make([]byte, 32<<10)); err != nil {
		l.abortDownload(r, err)
	}
	if err := http.NewResponseController(w).Flush(); err != nil {
		l.abortDownload(r, err)
	}
}

// pinLibraryFile keeps the object readable while the transfer is in progress.
func (l *Library) pinLibraryFile(ctx context.Context, userID, id, path string) (store.LibraryItem, store.LibraryDownload, error) {
	if err := store.CheckLibraryID(id, "lib_"); err != nil {
		return store.LibraryItem{}, store.LibraryDownload{}, err
	}
	l.pinsMu.Lock()
	defer l.pinsMu.Unlock()
	item, file, err := l.cfg.Store.GetLibraryDownload(ctx, userID, id, path)
	if err == nil {
		l.pins[file.LibraryObjectKey]++
	}
	return item, file, err
}

func (l *Library) downloadZip(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("item")
	if err := store.CheckLibraryID(id, "lib_"); err != nil {
		l.httpError(w, r, err)
		return
	}
	u, _ := auth.WebUser(r.Context())
	l.pinsMu.Lock()
	item, files, err := l.cfg.Store.ListLibraryDownloads(r.Context(), u.ID, id)
	if err == nil {
		for _, file := range files {
			l.pins[file.LibraryObjectKey]++
		}
	}
	l.pinsMu.Unlock()
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	defer func() {
		l.pinsMu.Lock()
		defer l.pinsMu.Unlock()
		for _, file := range files {
			l.unpinLocked(file.LibraryObjectKey)
		}
	}()
	if r.Method == http.MethodHead {
		libraryAttachment(w, item.Name+".zip")
		return
	}
	first, err := l.openLibraryObject(r.Context(), files[0].LibraryObject)
	if err != nil {
		l.httpError(w, r, err)
		return
	}
	defer func() {
		if first != nil {
			_ = first.Close()
		}
	}()
	libraryAttachment(w, item.Name+".zip")
	// Commit after opening the first object. Flush also stops net/http
	// from inferring a length for a small archive.
	if err := http.NewResponseController(w).Flush(); err != nil {
		l.abortDownload(r, err)
	}
	archive := zip.NewWriter(w)
	buffer := make([]byte, 32<<10)
	modified := time.UnixMilli(item.CreatedAt).UTC()
	for i, file := range files {
		entry, err := archive.CreateHeader(&zip.FileHeader{Name: file.Path, Method: zip.Store, Modified: modified})
		if err != nil {
			l.abortDownload(r, err)
		}
		if i == 0 {
			err = copyLibraryFile(entry, first, file.Size, buffer)
			_ = first.Close()
			first = nil
		} else {
			err = l.writeZipFile(r.Context(), entry, file, buffer)
		}
		if err != nil {
			l.abortDownload(r, err)
		}
	}
	if err := archive.Close(); err != nil {
		l.abortDownload(r, err)
	}
	if err := http.NewResponseController(w).Flush(); err != nil {
		l.abortDownload(r, err)
	}
}

func (l *Library) writeZipFile(ctx context.Context, w io.Writer, file store.LibraryDownload, buffer []byte) error {
	body, err := l.openLibraryObject(ctx, file.LibraryObject)
	if err != nil {
		return err
	}
	defer body.Close()
	return copyLibraryFile(w, body, file.Size, buffer)
}

func (l *Library) unpin(key store.LibraryObjectKey) {
	l.pinsMu.Lock()
	defer l.pinsMu.Unlock()
	l.unpinLocked(key)
}

func (l *Library) unpinLocked(key store.LibraryObjectKey) {
	l.pins[key]--
	if l.pins[key] == 0 {
		delete(l.pins, key)
	}
}

func (l *Library) abortDownload(r *http.Request, err error) {
	if r.Context().Err() == nil {
		l.cfg.Logger.ErrorContext(r.Context(), "library download interrupted", "error", err)
	}
	panic(http.ErrAbortHandler)
}

func libraryAttachment(w http.ResponseWriter, name string) {
	const hex = "0123456789ABCDEF"
	var filename strings.Builder
	filename.WriteString("attachment; filename*=UTF-8''")
	for i := 0; i < len(name); i++ {
		b := name[i]
		if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || strings.ContainsRune("-._~", rune(b)) {
			filename.WriteByte(b)
			continue
		}
		filename.WriteByte('%')
		filename.WriteByte(hex[b>>4])
		filename.WriteByte(hex[b&15])
	}
	w.Header().Set("Content-Disposition", filename.String())
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "application/octet-stream")
}

func copyLibraryFile(dst io.Writer, src io.Reader, size int64, buffer []byte) error {
	n, err := io.CopyBuffer(dst, io.LimitReader(src, size+1), buffer)
	if err == nil && n != size {
		err = fmt.Errorf("object length %d differs from metadata length %d", n, size)
	}
	return err
}

func (l *Library) openLibraryObject(ctx context.Context, object store.LibraryObject) (io.ReadCloser, error) {
	reader, err := l.cfg.Objects.Get(ctx, objstore.Key(object.UserID, object.SHA256))
	if err != nil {
		return nil, err
	}
	if object.Encoding == store.LibraryRaw {
		return reader, nil
	}
	decoder, err := zstd.NewReader(reader, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true),
		zstd.WithDecoderMaxWindow(libraryZstdWindow))
	if err != nil {
		return nil, errors.Join(err, reader.Close())
	}
	return &libraryDecoder{Decoder: decoder, source: reader}, nil
}

type libraryDecoder struct {
	*zstd.Decoder
	source io.Closer
}

func (d *libraryDecoder) Close() error {
	d.Decoder.Close()
	return d.source.Close()
}
