package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *faultyOps) CheckLibraryLinkFence(ctx context.Context, f store.Fence, userID string) error {
	return o.read(ctx, func(s store.Ops) error { return s.CheckLibraryLinkFence(ctx, f, userID) })
}

func (o *faultyOps) CreateLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, quota, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.CreateLibraryLinkUpload(ctx, u, quota, now) })
}

func (o *faultyOps) TouchLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, files []store.LibraryFileSpec, commit bool, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.TouchLibraryLinkUpload(ctx, u, files, commit, now) })
}

func (o *faultyOps) SetLibraryLinkUploadFile(ctx context.Context, u store.LibraryLinkUpload, path, hash string, size, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.SetLibraryLinkUploadFile(ctx, u, path, hash, size, now) })
}

func (o *faultyOps) CommitLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, itemID string, now int64) (v store.LibraryItem, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.CommitLibraryLinkUpload(ctx, u, itemID, now); return err })
	return v, err
}

func (o *faultyOps) AbortLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.AbortLibraryLinkUpload(ctx, u, now) })
}

func (o *faultyOps) ReapLibraryLinkUpload(ctx context.Context, now int64, all bool) (id, userID string, err error) {
	err = o.write(ctx, func(s store.Ops) error { id, userID, err = s.ReapLibraryLinkUpload(ctx, now, all); return err })
	return id, userID, err
}

func (o *faultyOps) GetStorageUsage(ctx context.Context, userID string, now int64) (v store.StorageUsage, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.GetStorageUsage(ctx, userID, now); return err })
	return v, err
}

func (o *faultyOps) CheckLibraryFileQuota(ctx context.Context, userID string, size, quota, now int64) error {
	return o.read(ctx, func(s store.Ops) error { return s.CheckLibraryFileQuota(ctx, userID, size, quota, now) })
}

func (o *faultyOps) StageLibraryObject(ctx context.Context, object store.LibraryObject, now int64) (v bool, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.StageLibraryObject(ctx, object, now); return err })
	return v, err
}

func (o *faultyOps) CreateLibraryFile(ctx context.Context, item store.LibraryItem, quota int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.CreateLibraryFile(ctx, item, quota) })
}

func (o *faultyOps) GetLibraryItem(ctx context.Context, userID, id string) (v store.LibraryItem, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.GetLibraryItem(ctx, userID, id); return err })
	return v, err
}

func (o *faultyOps) ListLibraryItems(ctx context.Context, userID string, after *store.LibraryCursor, limit int) (v []store.LibraryItem, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListLibraryItems(ctx, userID, after, limit); return err })
	return v, err
}

func (o *faultyOps) RenameLibraryItem(ctx context.Context, userID, id, name string) (v store.LibraryItem, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.RenameLibraryItem(ctx, userID, id, name); return err })
	return v, err
}

func (o *faultyOps) DeleteLibraryItem(ctx context.Context, userID, id string, now int64) (v int64, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.DeleteLibraryItem(ctx, userID, id, now); return err })
	return v, err
}

func (o *faultyOps) ListLibraryEntries(ctx context.Context, userID, id, directory, after string, limit int) (v []store.LibraryEntry, err error) {
	err = o.read(ctx, func(s store.Ops) error {
		v, err = s.ListLibraryEntries(ctx, userID, id, directory, after, limit)
		return err
	})
	return v, err
}

func (o *faultyOps) GetLibraryDownload(ctx context.Context, userID, id, path string) (v store.LibraryItem, w store.LibraryDownload, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, w, err = s.GetLibraryDownload(ctx, userID, id, path); return err })
	return v, w, err
}

func (o *faultyOps) ListLibraryDownloads(ctx context.Context, userID, id string) (v store.LibraryItem, w []store.LibraryDownload, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, w, err = s.ListLibraryDownloads(ctx, userID, id); return err })
	return v, w, err
}

func (o *faultyOps) CreateLibraryUpload(ctx context.Context, upload store.LibraryUpload, quota, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.CreateLibraryUpload(ctx, upload, quota, now) })
}

func (o *faultyOps) CheckLibraryUploadFile(ctx context.Context, userID, id, path string, size, now int64) error {
	return o.read(ctx, func(s store.Ops) error { return s.CheckLibraryUploadFile(ctx, userID, id, path, size, now) })
}

func (o *faultyOps) BeginLibraryUploadFile(ctx context.Context, request store.LibraryUploadRequest, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.BeginLibraryUploadFile(ctx, request, now) })
}

func (o *faultyOps) FinishLibraryUploadFile(ctx context.Context, requestID string, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.FinishLibraryUploadFile(ctx, requestID, now) })
}

func (o *faultyOps) ClearLibraryUploadRequests(ctx context.Context) error {
	return o.write(ctx, func(s store.Ops) error { return s.ClearLibraryUploadRequests(ctx) })
}

func (o *faultyOps) SetLibraryUploadFile(ctx context.Context, userID, id, path, hash string, size, now int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.SetLibraryUploadFile(ctx, userID, id, path, hash, size, now) })
}

func (o *faultyOps) CommitLibraryUpload(ctx context.Context, userID, id, itemID string, now int64) (v store.LibraryItem, err error) {
	err = o.write(ctx, func(s store.Ops) error {
		v, err = s.CommitLibraryUpload(ctx, userID, id, itemID, now)
		return err
	})
	return v, err
}

func (o *faultyOps) AbortLibraryUpload(ctx context.Context, userID, id string, now int64) (v int64, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.AbortLibraryUpload(ctx, userID, id, now); return err })
	return v, err
}

func (o *faultyOps) ExpireLibraryUpload(ctx context.Context, now int64) (v string, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.ExpireLibraryUpload(ctx, now); return err })
	return v, err
}

func (o *faultyOps) PurgeLibraryItems(ctx context.Context, limit int) (n int, err error) {
	err = o.write(ctx, func(s store.Ops) error { n, err = s.PurgeLibraryItems(ctx, limit); return err })
	return n, err
}

func (o *faultyOps) ListUnusedLibraryObjects(ctx context.Context, through int64, limit int) (v []store.LibraryObjectKey, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListUnusedLibraryObjects(ctx, through, limit); return err })
	return v, err
}

func (o *faultyOps) QueueLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey, through int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.QueueLibraryObjectDeletion(ctx, key, through) })
}

func (o *faultyOps) ListLibraryObjectDeletions(ctx context.Context, now int64, limit int) (v []store.LibraryObjectKey, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListLibraryObjectDeletions(ctx, now, limit); return err })
	return v, err
}

func (o *faultyOps) HasLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey) (v bool, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.HasLibraryObjectDeletion(ctx, key); return err })
	return v, err
}

func (o *faultyOps) FinishLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey) error {
	return o.write(ctx, func(s store.Ops) error { return s.FinishLibraryObjectDeletion(ctx, key) })
}

func (o *faultyOps) RetryLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey, at int64) error {
	return o.write(ctx, func(s store.Ops) error { return s.RetryLibraryObjectDeletion(ctx, key, at) })
}

func (o *faultyOps) ListLibrarySessions(ctx context.Context, userID string, after *store.LibraryCursor, limit int) (v []store.LibrarySession, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListLibrarySessions(ctx, userID, after, limit); return err })
	return v, err
}

func (o *faultyOps) GetLibraryObject(ctx context.Context, key store.LibraryObjectKey) (v store.LibraryObject, err error) {
	err = o.read(ctx, func(x store.Ops) error { v, err = x.GetLibraryObject(ctx, key); return err })
	return
}

func (o *faultyOps) CheckAttachmentQuota(ctx context.Context, u, sid string, size, q, now int64) error {
	return o.read(ctx, func(s store.Ops) error { return s.CheckAttachmentQuota(ctx, u, sid, size, q, now) })
}
func (o *faultyOps) CreateAttachmentFile(ctx context.Context, sid string, item store.LibraryItem, q int64) (v store.LibraryItem, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.CreateAttachmentFile(ctx, sid, item, q); return err })
	return
}
func (o *faultyOps) GetAttachment(ctx context.Context, u, sid, id string, n uint32) (v store.LibraryItem, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.GetAttachment(ctx, u, sid, id, n); return err })
	return
}
func (o *faultyOps) ListAttachments(ctx context.Context, u, sid string, a *store.LibraryCursor, n int) (v []store.LibraryItem, err error) {
	err = o.read(ctx, func(s store.Ops) error { v, err = s.ListAttachments(ctx, u, sid, a, n); return err })
	return
}
func (o *faultyOps) CopyAttachment(ctx context.Context, c store.AttachmentCopy) (v store.LibraryItem, err error) {
	err = o.write(ctx, func(s store.Ops) error { v, err = s.CopyAttachment(ctx, c); return err })
	return
}
