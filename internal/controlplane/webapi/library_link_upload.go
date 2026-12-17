package webapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// One unlinked sparse spool holds disjoint ranges for every declared file.
// This bounds open descriptors when a transfer interleaves files.
type linkUpload struct {
	meta store.LibraryLinkUpload

	files         map[string]*linkUploadFile
	paths         []string // sorted for prefix checks and deterministic commit
	declared      int64
	spool         *os.File
	finishPending bool
}

type linkUploadFile struct {
	start, size, written int64
	published            bool
}

func linkUploadOwner(f store.Fence, userID, id string) store.LibraryLinkUpload {
	return store.LibraryLinkUpload{ID: id, UserID: userID, SessionID: f.SessionID, Epoch: f.Epoch}
}

func (l *Library) libraryLinkTx(ctx context.Context, f store.Fence, userID string, fn func(context.Context, store.Ops, int64) error) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return l.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		f.Now = l.cfg.Now().UnixMilli()
		if err := tx.CheckLibraryLinkFence(ctx, f, userID); err != nil {
			return err
		}
		return fn(ctx, tx, f.Now)
	})
}

func (l *Library) linkBeginUpload(ctx context.Context, f store.Fence, userID, id, name, update string, req *pb.AttachmentTransferRequest_BeginUpload) (*linkUpload, error) {
	count, size := req.GetFileCount(), req.GetTotalBytes()
	isFile := req.GetKind() == pb.LibraryItem_KIND_FILE
	if size < 0 || count == 0 || isFile && count != 1 || !isFile && req.GetKind() != pb.LibraryItem_KIND_FOLDER {
		return nil, store.ErrInvalid
	}
	if count > store.MaxLibraryFiles {
		return nil, errFileCount
	}
	if size > int64(count)*store.MaxLibraryFileBytes {
		return nil, errLibraryFileSize
	}
	spool, err := os.CreateTemp(l.disk.path, ".circus-library-link-")
	if err != nil {
		return nil, err
	}
	if err := os.Remove(spool.Name()); err != nil {
		_ = spool.Close()
		return nil, err
	}
	meta := linkUploadOwner(f, userID, id)
	meta.AttachmentID = update
	meta.Name, meta.Count, meta.Size, meta.File = name, int(count), size, isFile
	u := &linkUpload{meta: meta, spool: spool, files: make(map[string]*linkUploadFile)}
	if isFile {
		u.files[""] = &linkUploadFile{size: size}
		u.paths, u.declared = []string{""}, size
	}
	if err := l.libraryLinkTx(ctx, f, userID, func(ctx context.Context, tx store.Ops, now int64) error {
		return tx.CreateLibraryLinkUpload(ctx, meta, l.cfg.Quota, now)
	}); err != nil {
		_ = spool.Close()
		return nil, err
	}
	l.cfg.StorageChanged(userID)
	return u, nil
}

func (l *Library) linkDeclareFiles(ctx context.Context, f store.Fence, u *linkUpload, batch []*pb.CreateFolderUploadRequest_File) error {
	if u.meta.File || len(batch) == 0 || len(batch) > 1000 || len(u.files)+len(batch) > u.meta.Count {
		return store.ErrInvalid
	}
	specs := make([]store.LibraryFileSpec, len(batch))
	for i, entry := range batch {
		path, size := entry.GetPath(), entry.GetSizeBytes()
		if err := checkLinkPath(path); err != nil {
			return err
		}
		if size > store.MaxLibraryFileBytes {
			return errLibraryFileSize
		}
		if u.conflicts(path) {
			return fmt.Errorf("%w: conflicting path %q", store.ErrInvalid, path)
		}
		specs[i] = store.LibraryFileSpec{Path: path, Size: size}
	}
	size, _, err := store.CheckLibraryFiles(specs)
	if err != nil {
		return err
	}
	if size > u.meta.Size-u.declared {
		return fmt.Errorf("%w: declarations exceed total_bytes", store.ErrInvalid)
	}
	if err := l.libraryLinkTx(ctx, f, u.meta.UserID, func(ctx context.Context, tx store.Ops, now int64) error {
		return tx.TouchLibraryLinkUpload(ctx, u.meta, specs, false, now)
	}); err != nil {
		return err
	}
	for _, file := range specs {
		u.files[file.Path] = &linkUploadFile{start: u.declared, size: file.Size}
		u.paths = append(u.paths, file.Path)
		u.declared += file.Size
	}
	slices.Sort(u.paths)
	return nil
}

func (u *linkUpload) conflicts(path string) bool {
	for end := len(path); end >= 0; end = strings.LastIndexByte(path[:end], '/') {
		if u.files[path[:end]] != nil {
			return true
		}
	}
	prefix := path + "/"
	i, _ := slices.BinarySearch(u.paths, prefix)
	return i < len(u.paths) && strings.HasPrefix(u.paths[i], prefix)
}

func (l *Library) linkWriteChunk(ctx context.Context, f store.Fence, u *linkUpload, req *pb.AttachmentTransferRequest_WriteChunk) error {
	path, offset, data := req.GetPath(), req.GetOffset(), req.GetData()
	if path != "" {
		if err := checkLinkPath(path); err != nil {
			return err
		}
	}
	file := u.files[path]
	if file == nil || offset != file.written || len(data) == 0 || len(data) > libraryChunkBytes || int64(len(data)) > file.size-file.written {
		return fmt.Errorf("%w: undeclared path, wrong offset or chunk size", store.ErrInvalid)
	}
	if err := l.libraryLinkTx(ctx, f, u.meta.UserID, func(ctx context.Context, tx store.Ops, now int64) error {
		return tx.TouchLibraryLinkUpload(ctx, u.meta, nil, false, now)
	}); err != nil {
		return err
	}
	if !l.uploads.take(u.meta.UserID) {
		return store.ErrLimit
	}
	defer l.uploads.release(u.meta.UserID)
	reservation, err := l.disk.admit(int64(len(data)))
	if err != nil {
		return err
	}
	defer func() { reservation.release(reservation.remaining) }()
	if _, err := u.spool.WriteAt(data, file.start+offset); err != nil {
		return err
	}
	file.written += int64(len(data))
	return nil
}

func (l *Library) publishLinkUpload(ctx context.Context, f store.Fence, u *linkUpload, progress func()) (*pb.LibraryItem, error) {
	userID := u.meta.UserID
	if u.finishPending {
		l.finishLinkCommit(ctx, u)
		if u.finishPending {
			return nil, store.ErrBusy
		}
	}
	if err := l.libraryLinkTx(ctx, f, userID, func(ctx context.Context, tx store.Ops, now int64) error {
		return tx.TouchLibraryLinkUpload(ctx, u.meta, nil, true, now)
	}); err != nil {
		return nil, err
	}
	u.finishPending = true
	defer l.finishLinkCommit(ctx, u)
	if len(u.files) != u.meta.Count || u.declared != u.meta.Size {
		return nil, fmt.Errorf("%w: declared %d of %d files and %d of %d bytes", store.ErrInvalid, len(u.files), u.meta.Count, u.declared, u.meta.Size)
	}
	for _, path := range u.paths {
		file := u.files[path]
		if file.written != file.size {
			return nil, &store.MissingLibraryFile{Path: path}
		}
	}
	if !l.uploads.take(userID) {
		return nil, store.ErrLimit
	}
	defer l.uploads.release(userID)
	for _, path := range u.paths {
		file := u.files[path]
		if file.published {
			continue
		}
		if err := l.publishLinkFile(ctx, f, u, path, file, progress); err != nil {
			return nil, err
		}
		file.published = true
		if progress != nil {
			progress()
		}
	}
	itemID, err := libraryID("att_")
	if err != nil {
		return nil, err
	}
	var item store.LibraryItem
	if err := l.libraryLinkTx(ctx, f, userID, func(ctx context.Context, tx store.Ops, now int64) error {
		var err error
		item, err = tx.CommitLibraryLinkUpload(ctx, u.meta, itemID, now)
		return err
	}); err != nil {
		return nil, err
	}
	return libraryProtoItem(item), nil
}

func (l *Library) publishLinkFile(ctx context.Context, f store.Fence, u *linkUpload, path string, file *linkUploadFile, progress func()) error {
	out, err := l.newLibraryObjectSpool(file.size)
	if err != nil {
		return err
	}
	defer out.Close()
	src := libraryProgressReader{libraryContextReader{ctx, io.NewSectionReader(u.spool, file.start, file.size)}, progress}
	meta, err := spoolLibraryFile(src, out, file.size)
	if err != nil {
		return err
	}
	meta.UserID = u.meta.UserID
	out.progress = progress
	return l.publish(ctx, meta, out.put(l.cfg.Objects), func(key store.LibraryObjectKey) error {
		return l.libraryLinkTx(ctx, f, u.meta.UserID, func(ctx context.Context, tx store.Ops, now int64) error {
			return tx.SetLibraryLinkUploadFile(ctx, u.meta, path, key.SHA256, file.size, now)
		})
	})
}

func (l *Library) closeLinkUpload(u *linkUpload) {
	_ = u.spool.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := l.releaseTransferReservation(ctx, u.meta); err != nil {
		l.failedTransfers.Store(u.meta.ID, u.meta)
		l.cfg.Logger.WarnContext(ctx, "Library reservation cleanup will retry", "error", err)
	}
}

func (l *Library) releaseTransferReservation(ctx context.Context, u store.LibraryLinkUpload) error {
	if err := l.cfg.Store.AbortLibraryLinkUpload(ctx, u, l.cfg.Now().UnixMilli()); err != nil {
		return err
	}
	l.cfg.StorageChanged(u.UserID)
	return nil
}

func (l *Library) finishLinkCommit(ctx context.Context, u *linkUpload) {
	if l.finishFolderUploadFile(ctx, u.meta.ID) == nil {
		u.finishPending = false
	}
}

// ReapLinkUploads releases reservations left behind by a failed cleanup or restart.
func (l *Library) ReapLinkUploads(ctx context.Context, all bool) error {
	var failed error
	l.failedTransfers.Range(func(key, value any) bool {
		if ctx.Err() != nil {
			return false
		}
		if err := l.releaseTransferReservation(ctx, value.(store.LibraryLinkUpload)); err != nil {
			failed = errors.Join(failed, err)
		} else {
			l.failedTransfers.Delete(key)
		}
		return true
	})
	for {
		id, userID, err := l.cfg.Store.ReapLibraryLinkUpload(ctx, l.cfg.Now().UnixMilli(), all)
		if err != nil || id == "" {
			return errors.Join(failed, err)
		}
		if !all {
			l.cfg.StorageChanged(userID)
		}
	}
}

func (l *Library) RunLinkUploadCleanup(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			sweep, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := l.ReapLinkUploads(sweep, false)
			cancel()
			if err != nil && ctx.Err() == nil {
				l.cfg.Logger.WarnContext(ctx, "Library link cleanup will retry", "error", err)
			}
		}
	}
}

type libraryProgressReader struct {
	io.Reader
	progress func()
}

func (r libraryProgressReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 && r.progress != nil {
		r.progress()
	}
	return n, err
}
