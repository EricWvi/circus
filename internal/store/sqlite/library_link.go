package sqlite

import (
	"context"
	"errors"
	"math"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) CheckLibraryLinkFence(ctx context.Context, f store.Fence, userID string) error {
	if err := checkFence(f); err != nil {
		return err
	}
	var epoch, expires int64
	var worker, boot, conn, owner string
	var deleting bool
	err := mapErr(o.q.QueryRow(ctx, `SELECT l.epoch, COALESCE(l.expires_at, 0),
		COALESCE(l.holder_worker_id, ''), COALESCE(l.holder_boot_id, ''), COALESCE(l.holder_conn_id, ''),
		s.user_id, s.deleting FROM session_leases l JOIN sessions s ON s.session_id = l.session_id
		WHERE l.session_id = ?`, f.SessionID).Scan(&epoch, &expires, &worker, &boot, &conn, &owner, &deleting))
	switch {
	case errors.Is(err, store.ErrNotFound) || err == nil && owner != userID:
		return &store.FencedError{}
	case err != nil:
		return err
	case epoch != f.Epoch || worker != f.WorkerID || boot != f.BootID || conn != f.ConnID || expires <= f.Now:
		return &store.FencedError{Epoch: epoch}
	case deleting:
		return store.ErrDeleting
	default:
		return nil
	}
}

func (o *ops) CreateLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, quota, now int64) error {
	return o.unit(ctx, func(tx *ops) error {
		if err := tx.checkLibraryUploadQuota(ctx, u.UserID, u.Size, quota, now); err != nil {
			return err
		}
		if err := tx.checkLibraryItemLimit(ctx, u.UserID); err != nil {
			return err
		}
		if _, err := tx.exec(ctx, `INSERT INTO library_uploads
			(id, user_id, name, declared_size, file_count, expires_at, hard_expires_at, link_session_id, link_epoch)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, u.ID, u.UserID, u.Name, u.Size, u.Count,
			now+store.LibraryLinkUploadIdle.Milliseconds(), int64(math.MaxInt64), u.SessionID, u.Epoch); err != nil {
			return err
		}
		if u.File {
			return tx.insertLibraryUploadFiles(ctx, store.LibraryUpload{ID: u.ID, Files: []store.LibraryFileSpec{{Size: u.Size}}})
		}
		return nil
	})
}

const linkUploadOwner = `u.user_id = ?2 AND u.id = ?3 AND u.link_session_id = ?4 AND u.link_epoch = ?5 AND u.link_session_id <> ''`

func (o *ops) TouchLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, files []store.LibraryFileSpec, commit bool, now int64) error {
	return o.unit(ctx, func(tx *ops) error {
		var id string
		err := tx.q.QueryRow(ctx, `SELECT u.id FROM library_uploads u WHERE `+linkUploadOwner+
			` AND u.item_id IS NULL AND `+activeLibraryUpload, now, u.UserID, u.ID, u.SessionID, u.Epoch).Scan(&id)
		if err != nil {
			return mapErr(err)
		}
		if err := tx.insertLibraryUploadFiles(ctx, store.LibraryUpload{ID: id, Files: files}); err != nil {
			return err
		}
		if commit {
			if _, err := tx.exec(ctx, `INSERT INTO library_upload_requests (request_id, upload_id) VALUES (?, ?)`, id, id); err != nil {
				return err
			}
		}
		return tx.touchLibraryUpload(ctx, id, now)
	})
}

func (o *ops) SetLibraryLinkUploadFile(ctx context.Context, u store.LibraryLinkUpload, path, hash string, size, now int64) error {
	return o.unit(ctx, func(tx *ops) error {
		var old string
		err := tx.q.QueryRow(ctx, `SELECT COALESCE(f.sha256, '') FROM library_uploads u
			JOIN library_upload_files f ON f.upload_id = u.id WHERE `+linkUploadOwner+
			` AND u.item_id IS NULL AND `+activeLibraryUpload+` AND f.path = ?6 AND f.size = ?7`,
			now, u.UserID, u.ID, u.SessionID, u.Epoch, path, size).Scan(&old)
		if err != nil {
			return mapErr(err)
		}
		return tx.attachLibraryUploadFile(ctx, store.LibraryObjectKey{UserID: u.UserID, SHA256: hash}, u.ID, path, old, size, now)
	})
}

func (o *ops) CommitLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, itemID string, now int64) (item store.LibraryItem, err error) {
	err = o.unit(ctx, func(tx *ops) error {
		var prior string
		err := tx.q.QueryRow(ctx, `SELECT name, declared_size, file_count, COALESCE(u.item_id, '') FROM library_uploads u
			WHERE `+linkUploadOwner+` AND (u.item_id IS NOT NULL OR `+activeLibraryUpload+`)`,
			now, u.UserID, u.ID, u.SessionID, u.Epoch).Scan(&item.Name, &item.Size, &item.FileCount, &prior)
		if err != nil {
			return mapErr(err)
		}
		if prior != "" {
			item, err = tx.GetLibraryItem(ctx, u.UserID, prior)
			return err
		}
		if itemID == "" {
			return store.ErrNotFound
		}
		var count, complete int
		var size int64
		err = tx.q.QueryRow(ctx, `SELECT COUNT(*), COUNT(sha256), COALESCE(SUM(size), 0),
			COALESCE(MAX(CASE WHEN path = '' THEN sha256 END), '') FROM library_upload_files WHERE upload_id = ?`, u.ID).
			Scan(&count, &complete, &size, &item.SHA256)
		if err != nil {
			return mapErr(err)
		}
		if count != item.FileCount || complete != count || size != item.Size {
			return invalid("incomplete Library upload")
		}
		if err := tx.checkLibraryItemLimit(ctx, u.UserID); err != nil {
			return err
		}
		item.ID, item.UserID, item.SourceSessionID, item.CreatedAt = itemID, u.UserID, u.SessionID, now
		item.Kind = store.LibraryFolder
		if item.SHA256 != "" {
			item.Kind = store.LibraryFile
		}
		return tx.publishLibraryUpload(ctx, u.ID, item)
	})
	return item, err
}

func (o *ops) AbortLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, now int64) error {
	return o.unit(ctx, func(tx *ops) error {
		var id string
		err := mapErr(tx.q.QueryRow(ctx, `SELECT u.id FROM library_uploads u WHERE ?1 IS NOT NULL AND `+
			linkUploadOwner+` AND u.item_id IS NULL`, now, u.UserID, u.ID, u.SessionID, u.Epoch).Scan(&id))
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		return tx.removeLibraryUpload(ctx, u.UserID, id, now)
	})
}

func (o *ops) ReapLibraryLinkUpload(ctx context.Context, now int64, all bool) (id, userID string, err error) {
	err = o.unit(ctx, func(tx *ops) error {
		err := mapErr(tx.q.QueryRow(ctx, `SELECT u.id, u.user_id FROM library_uploads u
			WHERE u.link_session_id <> '' AND u.item_id IS NULL AND (?2 OR NOT `+activeLibraryUpload+`)
			ORDER BY u.expires_at, u.id LIMIT 1`, now, all).Scan(&id, &userID))
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		return tx.removeLibraryUpload(ctx, userID, id, now)
	})
	return id, userID, err
}
