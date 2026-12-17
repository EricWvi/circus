package sqlite

import (
	"context"
	"errors"
	"strings"

	"github.com/EricWvi/circus/internal/store"
)

// Bind ?1 to the current time. A resumed lease keeps its epoch.
const liveLibraryLinkLease = `EXISTS (
	SELECT 1 FROM session_leases l JOIN sessions s ON s.session_id = l.session_id
	WHERE l.session_id = u.link_session_id AND l.epoch = u.link_epoch
	  AND l.holder_worker_id IS NOT NULL AND l.expires_at > ?1 AND s.deleting = 0)`

// An admitted browser PUT or link commit keeps the reservation active
// across idle expiry. The browser's hard deadline and the link's lease
// still apply during the transfer.
const activeLibraryUpload = `((u.link_session_id = '' OR ` + liveLibraryLinkLease + `)
	AND (u.expires_at > ?1 OR (u.hard_expires_at > ?1 AND EXISTS (
	SELECT 1 FROM library_upload_requests r WHERE r.upload_id = u.id))))`

func (o *ops) CreateLibraryUpload(ctx context.Context, v store.LibraryUpload, quota, now int64) error {
	total, _, err := store.CheckLibraryFiles(v.Files)
	if err != nil {
		return err
	}
	if err := checkLibraryUploadLookup(v.UserID, v.ID); err != nil {
		return err
	}
	if err := store.CheckLibraryName(v.Name); err != nil {
		return err
	}
	if quota <= 0 || v.ExpiresAt <= now {
		return invalid("invalid Library upload quota or expiry")
	}
	return o.unit(ctx, func(tx *ops) error {
		if err := tx.checkLibraryUploadQuota(ctx, v.UserID, total, quota, now); err != nil {
			return err
		}
		if v.AttachmentSessionID != nil {
			if *v.AttachmentSessionID == "" {
				if err := tx.checkPendingAttachments(ctx, v.UserID, store.LibraryFolder, len(v.Files), now); err != nil {
					return err
				}
			}
			if err := tx.attachmentTarget(ctx, v.UserID, *v.AttachmentSessionID, true); err != nil {
				return err
			}
		}
		if _, err := tx.exec(ctx, `INSERT INTO library_uploads (id, user_id, name, declared_size, file_count, expires_at, hard_expires_at, attachment_session_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, v.ID, v.UserID, v.Name, total, len(v.Files),
			min(v.ExpiresAt, now+store.LibraryUploadIdle.Milliseconds()), v.ExpiresAt, v.AttachmentSessionID); err != nil {
			return err
		}
		return tx.insertLibraryUploadFiles(ctx, v)
	})
}

func (o *ops) checkLibraryUploadQuota(ctx context.Context, userID string, size, quota, now int64) error {
	if err := o.libraryQuota(ctx, userID, size, quota, now); err != nil {
		return err
	}
	var count int
	if err := o.q.QueryRow(ctx, `SELECT COUNT(*) FROM library_uploads u
		WHERE u.user_id = ?2 AND u.item_id IS NULL AND `+activeLibraryUpload, now, userID).Scan(&count); err != nil {
		return mapErr(err)
	}
	if count >= store.MaxLibraryUploads {
		return store.ErrLibraryUploadLimit
	}
	return nil
}

// Batch declarations to avoid 10000 separate INSERT preparations.
func (o *ops) insertLibraryUploadFiles(ctx context.Context, v store.LibraryUpload) error {
	const batch = 128
	for from := 0; from < len(v.Files); from += batch {
		files := v.Files[from:min(from+batch, len(v.Files))]
		var sql strings.Builder
		sql.WriteString(`INSERT INTO library_upload_files (upload_id, path, sort_path, size) VALUES `)
		args := make([]any, 0, 4*len(files))
		for i, file := range files {
			if i > 0 {
				sql.WriteByte(',')
			}
			sql.WriteString("(?, ?, ?, ?)")
			args = append(args, v.ID, file.Path, librarySortPath(file.Path), file.Size)
		}
		if _, err := o.exec(ctx, sql.String(), args...); err != nil {
			return err
		}
	}
	return nil
}

func checkLibraryUploadLookup(userID, id string) error {
	if err := store.CheckID("user id", userID); err != nil {
		return err
	}
	return store.CheckLibraryID(id, "upl_")
}

func (o *ops) checkLibraryUploadFile(ctx context.Context, userID, id, path string, size, now int64) (string, error) {
	if err := checkLibraryUploadLookup(userID, id); err != nil {
		return "", err
	}
	if err := store.CheckLibraryPath(path); err != nil {
		return "", err
	}
	if size < 0 || size > store.MaxLibraryFileBytes {
		return "", invalid("invalid Library file size")
	}
	var declared int64
	var hash string
	err := o.q.QueryRow(ctx, `SELECT f.size, COALESCE(f.sha256, '') FROM library_upload_files f
		JOIN library_uploads u ON u.id = f.upload_id
		WHERE u.user_id = ?2 AND u.id = ?3 AND u.item_id IS NULL AND f.path = ?4 AND `+activeLibraryUpload,
		now, userID, id, path).Scan(&declared, &hash)
	if err != nil {
		// The manifest is removed after commit. Detect that state separately
		// so an in-flight PUT receives conflict rather than unknown upload.
		if errors.Is(mapErr(err), store.ErrNotFound) {
			var committed bool
			e := mapErr(o.q.QueryRow(ctx, `SELECT item_id IS NOT NULL FROM library_uploads
				WHERE user_id = ? AND id = ?`, userID, id).Scan(&committed))
			if e != nil && !errors.Is(e, store.ErrNotFound) {
				return "", e
			}
			if committed {
				return "", store.ErrLibraryUploadCommitted
			}
		}
		return "", mapErr(err)
	}
	if size != declared {
		return "", invalid("Content-Length must match the declared size")
	}
	return hash, nil
}

func (o *ops) CheckLibraryUploadFile(ctx context.Context, userID, id, path string, size, now int64) error {
	return o.atomic(ctx, func(tx *ops) error {
		_, err := tx.checkLibraryUploadFile(ctx, userID, id, path, size, now)
		return err
	})
}

func (o *ops) BeginLibraryUploadFile(ctx context.Context, request store.LibraryUploadRequest, now int64) error {
	if err := store.CheckID("upload request id", request.ID); err != nil {
		return err
	}
	return o.unit(ctx, func(tx *ops) error {
		if _, err := tx.checkLibraryUploadFile(ctx, request.UserID, request.UploadID, request.Path, request.Size, now); err != nil {
			return err
		}
		if _, err := tx.exec(ctx, `INSERT INTO library_upload_requests (request_id, upload_id) VALUES (?, ?)`,
			request.ID, request.UploadID); err != nil {
			return err
		}
		return tx.touchLibraryUpload(ctx, request.UploadID, now)
	})
}

func (o *ops) FinishLibraryUploadFile(ctx context.Context, requestID string, now int64) error {
	if err := store.CheckID("upload request id", requestID); err != nil {
		return err
	}
	return o.unit(ctx, func(tx *ops) error {
		var uploadID string
		err := mapErr(tx.q.QueryRow(ctx, `DELETE FROM library_upload_requests WHERE request_id = ? RETURNING upload_id`,
			requestID).Scan(&uploadID))
		if errors.Is(err, store.ErrNotFound) {
			return nil // Already finished, or the upload was removed.
		}
		if err != nil {
			return err
		}
		return tx.touchLibraryUpload(ctx, uploadID, now)
	})
}

func (o *ops) ClearLibraryUploadRequests(ctx context.Context) error {
	_, err := o.exec(ctx, `DELETE FROM library_upload_requests`)
	return err
}

func (o *ops) SetLibraryUploadFile(ctx context.Context, userID, id, path, hash string, size, now int64) error {
	key := store.LibraryObjectKey{UserID: userID, SHA256: hash}
	if !key.Valid() {
		return invalid("invalid Library object key")
	}
	return o.unit(ctx, func(tx *ops) error {
		old, err := tx.checkLibraryUploadFile(ctx, userID, id, path, size, now)
		if err != nil {
			return err
		}
		return tx.attachLibraryUploadFile(ctx, key, id, path, old, size, now)
	})
}

func (o *ops) attachLibraryUploadFile(ctx context.Context, key store.LibraryObjectKey, id, path, old string, size, now int64) error {
	if old == key.SHA256 {
		return o.touchLibraryUpload(ctx, id, now)
	}
	if err := o.addLibraryRef(ctx, key, size); err != nil {
		return err
	}
	if old != "" {
		if err := o.dropLibraryRefs(ctx, key.UserID, now, `SELECT ? AS sha256`, old); err != nil {
			return err
		}
	}
	if _, err := o.exec(ctx, `UPDATE library_upload_files SET sha256 = ? WHERE upload_id = ? AND path = ?`, key.SHA256, id, path); err != nil {
		return err
	}
	return o.touchLibraryUpload(ctx, id, now)
}

func (o *ops) touchLibraryUpload(ctx context.Context, id string, now int64) error {
	_, err := o.exec(ctx, `UPDATE library_uploads SET expires_at = MIN(hard_expires_at, MAX(expires_at, ? + CASE WHEN link_session_id = '' THEN ? ELSE ? END))
		WHERE id = ?`, now, store.LibraryUploadIdle.Milliseconds(), store.LibraryLinkUploadIdle.Milliseconds(), id)
	return err
}

func (o *ops) CommitLibraryUpload(ctx context.Context, userID, id, itemID string, now int64) (item store.LibraryItem, err error) {
	if err := checkLibraryUploadLookup(userID, id); err != nil {
		return item, err
	}
	if err := store.CheckLibraryID(itemID, "lib_"); err != nil {
		return item, err
	}
	var refused error
	err = o.unit(ctx, func(tx *ops) error {
		if err := tx.attachmentReceipt(ctx, userID, id, &item); !errors.Is(err, store.ErrNotFound) {
			return err
		}
		var target *string
		var committed string
		err := tx.q.QueryRow(ctx, `SELECT attachment_session_id, name, declared_size, file_count, COALESCE(u.item_id, '') FROM library_uploads u
			WHERE u.user_id = ?2 AND u.id = ?3 AND (u.item_id IS NOT NULL OR `+activeLibraryUpload+`)`, now, userID, id).
			Scan(&target, &item.Name, &item.Size, &item.FileCount, &committed)
		if err != nil {
			return mapErr(err)
		}
		if committed != "" {
			item, err = tx.GetLibraryItem(ctx, userID, committed)
			return err
		}
		var missing string
		err = mapErr(tx.q.QueryRow(ctx, `SELECT path FROM library_upload_files
			WHERE upload_id = ? AND sha256 IS NULL ORDER BY path LIMIT 1`, id).Scan(&missing))
		if !errors.Is(err, store.ErrNotFound) {
			if err == nil {
				refused = &store.MissingLibraryFile{Path: missing}
				return tx.touchLibraryUpload(ctx, id, now)
			}
			return err
		}
		if target != nil {
			item.ID, item.UserID, item.Kind, item.CreatedAt = "att_"+strings.TrimPrefix(itemID, "lib_"), userID, store.LibraryFolder, now
			return tx.publishAttachment(ctx, *target, id, "user", "", &item)
		}
		if err := tx.checkLibraryItemLimit(ctx, userID); err != nil {
			if errors.Is(err, store.ErrLibraryItemLimit) {
				refused = err
				return tx.touchLibraryUpload(ctx, id, now)
			}
			return err
		}
		item.ID, item.UserID, item.Kind, item.CreatedAt = itemID, userID, store.LibraryFolder, now
		return tx.publishLibraryUpload(ctx, id, item)
	})
	if err == nil && refused != nil {
		err = refused
	}
	return item, err
}

func (o *ops) publishLibraryUpload(ctx context.Context, id string, item store.LibraryItem) error {
	if err := o.insertLibraryItem(ctx, item); err != nil {
		return err
	}
	if item.Kind == store.LibraryFolder {
		if _, err := o.exec(ctx, `INSERT INTO library_entries (item_id, path, sort_path, sha256, size, file_number, bytes_through)
			SELECT ?, path, sort_path, sha256, size, ROW_NUMBER() OVER (ORDER BY sort_path),
			       SUM(size) OVER (ORDER BY sort_path ROWS UNBOUNDED PRECEDING)
			FROM library_upload_files WHERE upload_id = ?`, item.ID, id); err != nil {
			return err
		}
	}
	if _, err := o.exec(ctx, `DELETE FROM library_upload_files WHERE upload_id = ?`, id); err != nil {
		return err
	}
	// The uploaded references move to the item without a count change.
	_, err := o.exec(ctx, `UPDATE library_uploads SET item_id = ? WHERE id = ?`, item.ID, id)
	return err
}

func (o *ops) removeLibraryUpload(ctx context.Context, userID, id string, now int64) error {
	if err := o.dropLibraryRefs(ctx, userID, now, `SELECT sha256 FROM library_upload_files WHERE upload_id = ?`, id); err != nil {
		return err
	}
	_, err := o.exec(ctx, `DELETE FROM library_uploads WHERE id = ?`, id)
	return err
}

func (o *ops) AbortLibraryUpload(ctx context.Context, userID, id string, now int64) (freed int64, err error) {
	if err := checkLibraryUploadLookup(userID, id); err != nil {
		return 0, err
	}
	err = o.unit(ctx, func(tx *ops) error {
		if err := tx.q.QueryRow(ctx, `SELECT declared_size FROM library_uploads u
			WHERE u.user_id = ?2 AND u.id = ?3 AND u.item_id IS NULL AND `+activeLibraryUpload, now, userID, id).Scan(&freed); err != nil {
			return mapErr(err)
		}
		return tx.removeLibraryUpload(ctx, userID, id, now)
	})
	return freed, err
}

func (o *ops) ExpireLibraryUpload(ctx context.Context, now int64) (user string, err error) {
	// One manifest can contain 10000 files. Yield the writer between
	// manifests even when many uploads expire at once.
	err = o.unit(ctx, func(tx *ops) error {
		var id string
		err := mapErr(tx.q.QueryRow(ctx, `SELECT user_id,id FROM session_attachments WHERE expires_at<=? ORDER BY expires_at LIMIT 1`, now).Scan(&user, &id))
		if err == nil {
			if err := tx.retireAttachment(ctx, id, user, "", now); err != nil {
				return err
			}
			var key string
			err := mapErr(tx.q.QueryRow(ctx, `SELECT id FROM attachment_versions WHERE attachment_id = ? AND purging = 1 LIMIT 1`, id).Scan(&key))
			if err == nil {
				return tx.purgeVersion(ctx, user, key, now)
			}
			if !isNotFound(err) {
				return err
			}
			_, err = tx.exec(ctx, `DELETE FROM session_attachments WHERE id=?`, id)
			return err
		}
		if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		err = mapErr(tx.q.QueryRow(ctx, `SELECT u.user_id, u.id FROM library_uploads u WHERE u.item_id IS NULL AND u.link_session_id = ''
			AND u.expires_at <= ?1 AND NOT `+activeLibraryUpload+` ORDER BY u.expires_at, u.id LIMIT 1`, now).Scan(&user, &id))
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		return tx.removeLibraryUpload(ctx, user, id, now)
	})
	return user, err
}
