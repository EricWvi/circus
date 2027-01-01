package sqlite

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) attachmentTarget(ctx context.Context, user, sid string, creating bool) error {
	if sid == "" {
		return nil
	}
	var agent bool
	if err := o.q.QueryRow(ctx, `SELECT parent_session_id IS NOT NULL FROM sessions WHERE session_id = ? AND user_id = ? AND deleting = 0`, sid, user).Scan(&agent); err != nil {
		return mapErr(err)
	}
	if agent {
		return invalid("agents have no attachments")
	}
	if creating {
		n, err := o.count(ctx, `SELECT COUNT(*) FROM session_attachments WHERE session_id = ?`, sid)
		if err != nil {
			return err
		}
		if n >= store.MaxSessionAttachments {
			return store.ErrAttachmentLimit
		}
	}
	return nil
}

func (o *ops) CheckAttachmentQuota(ctx context.Context, user, sid string, size, quota, now int64) error {
	if size < 0 || size > store.MaxLibraryFileBytes || quota <= 0 {
		return store.ErrInvalid
	}
	if err := o.attachmentTarget(ctx, user, sid, true); err != nil {
		return err
	}
	if sid == "" {
		if err := o.checkPendingAttachments(ctx, user, store.LibraryFile, 1, now); err != nil {
			return err
		}
	}
	return o.libraryQuota(ctx, user, size, quota, now)
}

func (o *ops) GetAttachment(ctx context.Context, user, sid, id string, version uint32) (v store.LibraryItem, err error) {
	if err := store.CheckLibraryID(id, "att_"); err != nil {
		return v, err
	}
	err = o.atomic(ctx, func(tx *ops) error {
		if err := tx.attachmentTarget(ctx, user, sid, false); err != nil {
			return err
		}
		return tx.attachment(ctx, user, sid, id, version, &v)
	})
	return v, err
}

func (o *ops) attachment(ctx context.Context, user, sid, id string, version uint32, v *store.LibraryItem) error {
	err := o.q.QueryRow(ctx, `SELECT a.id, a.user_id, a.name, a.kind, a.source, a.created_at, a.latest, coalesce(a.cleared_at, 0),
		v.version, v.size, v.file_count, coalesce(v.sha256, '')
		FROM session_attachments a
		JOIN attachment_versions v ON v.attachment_id = a.id
		WHERE a.user_id = ? AND a.session_id IS ? AND a.id = ? AND v.version = coalesce(nullif(?, 0), a.latest)`, user, nstr(sid), id, version).
		Scan(&v.ID, &v.UserID, &v.Name, &v.Kind, &v.Source, &v.CreatedAt, &v.LatestVersion, &v.ClearedAt, &v.Version, &v.Size, &v.FileCount, &v.SHA256)
	if err != nil {
		return mapErr(err)
	}
	v.Versions, err = libraryRows(ctx, o.q, `SELECT version, size, created_at, file_count FROM attachment_versions WHERE attachment_id = ? ORDER BY version`, []any{id}, func(row scanner) (store.AttachmentVersion, error) {
		var x store.AttachmentVersion
		err := row.Scan(&x.Version, &x.Size, &x.CreatedAt, &x.FileCount)
		return x, err
	})
	return err
}

func (o *ops) ListAttachments(ctx context.Context, user, sid string, after *store.LibraryCursor, limit int) (items []store.LibraryItem, err error) {
	if sid == "" || checkLibraryPage(limit) != nil {
		return nil, store.ErrInvalid
	}
	err = o.atomic(ctx, func(tx *ops) error {
		if err := tx.attachmentTarget(ctx, user, sid, false); err != nil {
			return err
		}
		query := `SELECT id FROM session_attachments WHERE session_id = ? AND user_id = ?`
		args := []any{sid, user}
		if after != nil {
			query += ` AND (created_at, id)<(?, ?)`
			args = append(args, after.Value, after.ID)
		}
		ids, err := libraryRows(ctx, tx.q, query+` ORDER BY created_at DESC, id DESC LIMIT ?`, append(args, limit), scanAttachmentID)
		if err != nil {
			return err
		}
		for _, id := range ids {
			var v store.LibraryItem
			if err := tx.attachment(ctx, user, sid, id, 0, &v); err != nil {
				return err
			}
			items = append(items, v)
		}
		return nil
	})
	return items, err
}

// Only resolved version keys enter the common manifest and object readers.
func (o *ops) contentItem(ctx context.Context, user, key string) (v store.LibraryItem, err error) {
	if !strings.HasPrefix(key, "att_") {
		return o.GetLibraryItem(ctx, user, key)
	}
	err = o.q.QueryRow(ctx, `SELECT a.id, a.user_id, a.name, a.kind, v.size, v.file_count, coalesce(v.sha256, ''), v.created_at, v.version
		FROM attachment_versions v JOIN session_attachments a ON a.id = v.attachment_id
		WHERE v.id = ? AND a.user_id = ? AND a.cleared_at IS NULL`, key, user).Scan(&v.ID, &v.UserID, &v.Name, &v.Kind, &v.Size, &v.FileCount, &v.SHA256, &v.CreatedAt, &v.Version)
	return v, mapErr(err)
}

func (o *ops) CreateAttachmentFile(ctx context.Context, sid string, v store.LibraryItem, quota int64) (store.LibraryItem, error) {
	err := o.unit(ctx, func(tx *ops) error {
		key := store.LibraryObjectKey{UserID: v.UserID, SHA256: v.SHA256}
		if !key.Valid() || v.Kind != store.LibraryFile || v.FileCount != 1 {
			return store.ErrInvalid
		}
		if err := tx.CheckAttachmentQuota(ctx, v.UserID, sid, v.Size, quota, v.CreatedAt); err != nil {
			return err
		}
		if err := tx.addLibraryRef(ctx, key, v.Size); err != nil {
			return err
		}
		return tx.insertAttachment(ctx, sid, &v, "user", "", "")
	})
	return v, err
}

// insertAttachment runs inside the publishing transaction. Updates choose the
// next version under the same writer lock as the quota and ownership checks.
func (o *ops) insertAttachment(ctx context.Context, sid string, v *store.LibraryItem, source, update, upload string) error {
	if err := o.attachmentTarget(ctx, v.UserID, sid, update == ""); err != nil {
		return err
	}
	if sid == "" {
		if source != "user" {
			return store.ErrInvalid
		}
		if err := o.checkPendingAttachments(ctx, v.UserID, v.Kind, v.FileCount, v.CreatedAt); err != nil {
			return err
		}
	}
	if update != "" {
		old, err := o.GetAttachment(ctx, v.UserID, sid, update, 0)
		if err != nil {
			return err
		}
		if old.ClearedAt != 0 {
			return store.ErrAttachmentCleared
		}
		if old.Source != "model" || source != "model" {
			return store.ErrAttachmentImmutable
		}
		if old.Kind != v.Kind {
			return invalid("attachment kind cannot change")
		}
		if old.Version >= store.MaxAttachmentVersions {
			return store.ErrVersionLimit
		}
		v.ID, v.Version = old.ID, old.Version+1
		if _, err := o.exec(ctx, `UPDATE session_attachments SET latest = ? WHERE id = ?`, v.Version, v.ID); err != nil {
			return err
		}
	} else {
		if store.CheckLibraryID(v.ID, "att_") != nil || store.CheckLibraryName(v.Name) != nil || v.Name == "." || v.Name == ".." {
			return store.ErrInvalid
		}
		var expires any
		if sid == "" {
			expires = v.CreatedAt + (24 * time.Hour).Milliseconds()
		}
		v.Version = 1
		if _, err := o.exec(ctx, `INSERT INTO session_attachments(id, user_id, session_id, name, kind, source, created_at, latest, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`, v.ID, v.UserID, nstr(sid), v.Name, v.Kind, source, v.CreatedAt, expires); err != nil {
			return err
		}
	}
	if _, err := o.exec(ctx, `INSERT INTO attachment_versions(id, attachment_id, version, sha256, size, file_count, created_at, upload_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, v.ContentID(), v.ID, v.Version, nstr(v.SHA256), v.Size, v.FileCount, v.CreatedAt, nstr(upload)); err != nil {
		return err
	}
	if _, err := o.exec(ctx, `UPDATE users SET attachment_bytes = attachment_bytes + ? WHERE id = ?`, v.Size, v.UserID); err != nil {
		return err
	}
	if sid != "" {
		if _, err := o.exec(ctx, `UPDATE sessions SET attachment_bytes = attachment_bytes + ?,
			last_activity_at = CASE WHEN draft = 1 THEN max(last_activity_at, ?) ELSE last_activity_at END
			WHERE session_id = ?`, v.Size, v.CreatedAt, sid); err != nil {
			return err
		}
	}
	return o.attachment(ctx, v.UserID, sid, v.ID, v.Version, v)
}

func (o *ops) CopyAttachment(ctx context.Context, c store.AttachmentCopy) (v store.LibraryItem, err error) {
	err = o.unit(ctx, func(tx *ops) error {
		var src store.LibraryItem
		var err error
		if c.Save {
			if c.SessionID == "" || store.CheckLibraryID(c.NewID, "lib_") != nil {
				return store.ErrInvalid
			}
			src, err = tx.GetAttachment(ctx, c.UserID, c.SessionID, c.ID, c.Version)
			if err != nil {
				return err
			}
			if src.ClearedAt != 0 {
				return store.ErrAttachmentCleared
			}
			if err := tx.checkLibraryItemLimit(ctx, c.UserID); err != nil {
				return err
			}
			if c.Name != "" {
				if err := store.CheckLibraryName(c.Name); err != nil {
					return err
				}
				src.Name = c.Name
			}
		} else {
			src, err = tx.GetLibraryItem(ctx, c.UserID, c.ID)
			if err != nil {
				return err
			}
			if c.Path != "" {
				_, file, err := tx.GetLibraryDownload(ctx, c.UserID, c.ID, c.Path)
				if err != nil {
					return err
				}
				src.Name, src.Kind, src.Size, src.FileCount, src.SHA256 = path.Base(c.Path), store.LibraryFile, file.Size, 1, file.SHA256
			}
		}
		if err := tx.libraryQuota(ctx, c.UserID, src.Size, c.Quota, c.Now); err != nil {
			return err
		}
		v = store.LibraryItem{ID: c.NewID, UserID: c.UserID, Name: src.Name, Kind: src.Kind, Size: src.Size, FileCount: src.FileCount, SHA256: src.SHA256, CreatedAt: c.Now}
		dest := "attachment_entries"
		if c.Save {
			dest = "library_entries"
			v.SourceSessionID = c.SessionID
			if err := tx.insertLibraryItem(ctx, v); err != nil {
				return err
			}
		} else if err := tx.insertAttachment(ctx, c.SessionID, &v, "user", "", ""); err != nil {
			return err
		}
		if v.Kind == store.LibraryFile {
			return tx.addLibraryRef(ctx, store.LibraryObjectKey{UserID: c.UserID, SHA256: v.SHA256}, v.Size)
		}
		if _, err := tx.exec(ctx, `INSERT INTO `+dest+` SELECT ?,path,sort_path,sha256,size,file_number,bytes_through FROM `+manifestTable(src.ContentID())+` WHERE item_id=?`, v.ContentID(), src.ContentID()); err != nil {
			return err
		}
		_, err = tx.exec(ctx, `WITH refs AS (SELECT sha256, count(*) n
		FROM `+dest+`
		WHERE item_id = ?
		GROUP BY sha256)
		UPDATE library_objects AS obj SET ref_count = obj.ref_count + refs.n FROM refs
		WHERE obj.user_id = ? AND obj.sha256 = refs.sha256`, v.ContentID(), c.UserID)
		return err
	})
	return v, err
}

func (o *ops) bindAttachments(ctx context.Context, s store.Session, in store.Input) error {
	if len(in.AttachmentIDs) == 0 {
		return nil
	}
	if in.Kind != store.InputUser || s.ParentSessionID != "" || len(in.AttachmentIDs) > store.MaxMessageAttachments {
		return store.ErrInputAttachment
	}
	var first bool
	if err := o.q.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM session_inputs WHERE session_id = ? AND kind = 'user')`, s.ID).Scan(&first); err != nil {
		return mapErr(err)
	}
	seen := map[string]bool{}
	for _, id := range in.AttachmentIDs {
		if seen[id] || store.CheckLibraryID(id, "att_") != nil {
			return store.ErrInputAttachment
		}
		seen[id] = true
		var sid string
		var size int64
		err := mapErr(o.q.QueryRow(ctx, `SELECT coalesce(a.session_id, ''), v.size
		FROM session_attachments a
		JOIN attachment_versions v ON v.attachment_id = a.id AND v.version = 1
		WHERE a.id = ? AND a.user_id = ? AND a.source = 'user' AND a.cleared_at IS NULL AND (a.session_id = ? OR a.expires_at>?)`, id, s.UserID, s.ID, in.CreatedAt).Scan(&sid, &size))
		if errors.Is(err, store.ErrNotFound) {
			return store.ErrInputAttachment
		}
		if err != nil {
			return err
		}
		if sid == "" {
			if !first || s.TurnCount > 0 {
				return store.ErrInputAttachment
			}
			if err := o.attachmentTarget(ctx, s.UserID, s.ID, true); err != nil {
				return err
			}
			if _, err := o.exec(ctx, `UPDATE session_attachments SET session_id = ?, expires_at = NULL WHERE id = ?`, s.ID, id); err != nil {
				return err
			}
			if _, err := o.exec(ctx, `UPDATE sessions SET attachment_bytes = attachment_bytes + ? WHERE session_id = ?`, size, s.ID); err != nil {
				return err
			}
		}
	}
	return nil
}

// retireAttachment makes the contents inaccessible and releases the entire
// logical charge once. File references fit in one transaction (at most 100).
// Each folder version leaves a durable cursor for bounded manifest cleanup.
func (o *ops) retireAttachment(ctx context.Context, id, user, sid string, now int64) error {
	n, err := o.exec(ctx, `UPDATE session_attachments SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL`, now, id)
	if err != nil || n == 0 {
		return err
	}
	if err := o.dropLibraryRefs(ctx, user, now, `SELECT sha256 FROM attachment_versions WHERE attachment_id = ?`, id); err != nil {
		return err
	}
	if _, err := o.exec(ctx, `UPDATE attachment_versions SET purging = (sha256 IS NULL), sha256 = NULL WHERE attachment_id = ?`, id); err != nil {
		return err
	}
	var size int64
	if err := o.q.QueryRow(ctx, `SELECT sum(size) FROM attachment_versions WHERE attachment_id = ?`, id).Scan(&size); err != nil {
		return mapErr(err)
	}
	if _, err := o.exec(ctx, `UPDATE users SET attachment_bytes = attachment_bytes - ? WHERE id = ?`, size, user); err != nil {
		return err
	}
	if sid != "" {
		_, err = o.exec(ctx, `UPDATE sessions SET attachment_bytes = attachment_bytes - ? WHERE session_id = ?`, size, sid)
	}
	return err
}

// Both statements take the same primary-key prefix under one writer lock.
// A crash either restores both the references and the rows, or neither.
func (o *ops) purgeVersion(ctx context.Context, user, key string, now int64) error {
	chunk := fmt.Sprintf(` FROM attachment_entries WHERE item_id = ?1 ORDER BY sort_path LIMIT %d`, store.ColdBatchRows)
	if err := o.dropLibraryRefs(ctx, user, now, `SELECT sha256`+chunk, key); err != nil {
		return err
	}
	n, err := o.exec(ctx, `DELETE FROM attachment_entries WHERE item_id = ?1 AND sort_path IN (SELECT sort_path`+chunk+`)`, key)
	if err == nil && n < store.ColdBatchRows {
		_, err = o.exec(ctx, `UPDATE attachment_versions SET purging = 0 WHERE id = ?`, key)
	}
	return err
}

// ClearColdAttachmentBatch drains interrupted work even after a session
// resumes. New retirements require both an idle cleared session and an old
// latest version. An upload never makes unrelated old content younger.
func (o *ops) ClearColdAttachmentBatch(ctx context.Context, before, now int64) (user string, err error) {
	err = o.unit(ctx, func(tx *ops) error {
		var key string
		err := mapErr(tx.q.QueryRow(ctx, `SELECT v.id, a.user_id FROM attachment_versions v
 JOIN session_attachments a ON a.id = v.attachment_id
 WHERE v.purging = 1 AND a.session_id IS NOT NULL ORDER BY v.id LIMIT 1`).Scan(&key, &user))
		if err == nil {
			return tx.purgeVersion(ctx, user, key, now)
		}
		if !isNotFound(err) {
			return err
		}
		var id, sid string
		err = mapErr(tx.q.QueryRow(ctx, `SELECT a.id, a.user_id, a.session_id FROM session_attachments a
 JOIN attachment_versions v ON v.attachment_id = a.id AND v.version = a.latest
 WHERE a.cleared_at IS NULL AND a.created_at <= ?1 AND v.created_at <= ?1
 AND EXISTS (SELECT 1 FROM sessions WHERE sessions.session_id = a.session_id
 AND storage_stage = 'cleared' AND last_activity_at <= ?1 AND `+coldIdle+`) LIMIT 1`, before).Scan(&id, &user, &sid))
		if isNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		return tx.retireAttachment(ctx, id, user, sid, now)
	})
	return user, err
}

// DeleteSession already commits between chunks. Bound the final cascade
// by draining reservations, contents and version rows before session rows.
func (o *ops) deleteAttachmentBatch(ctx context.Context, sid, user string, now int64) (bool, error) {
	var id string
	err := mapErr(o.q.QueryRow(ctx, `SELECT id FROM library_uploads WHERE attachment_session_id = ? AND user_id = ? AND item_id IS NULL LIMIT 1`, sid, user).Scan(&id))
	if err == nil {
		return false, o.removeLibraryUpload(ctx, user, id, now)
	}
	if !isNotFound(err) {
		return false, err
	}
	err = mapErr(o.q.QueryRow(ctx, `SELECT id FROM session_attachments WHERE session_id = ? AND cleared_at IS NULL LIMIT 1`, sid).Scan(&id))
	if err == nil {
		return false, o.retireAttachment(ctx, id, user, sid, now)
	}
	if !isNotFound(err) {
		return false, err
	}
	err = mapErr(o.q.QueryRow(ctx, `SELECT v.id FROM attachment_versions v JOIN session_attachments a ON a.id = v.attachment_id
 WHERE v.purging = 1 AND a.session_id = ? LIMIT 1`, sid).Scan(&id))
	if err == nil {
		return false, o.purgeVersion(ctx, user, id, now)
	}
	if !isNotFound(err) {
		return false, err
	}
	n, err := o.exec(ctx, `DELETE FROM attachment_versions WHERE id IN (
 SELECT v.id FROM session_attachments a JOIN attachment_versions v ON v.attachment_id = a.id
 WHERE a.session_id = ? LIMIT ?)`, sid, store.ColdBatchRows)
	return n == 0, err
}

// A committed version doubles as an upload receipt. The reservation's
// references move to it without decrementing and reacquiring each object.
func (o *ops) publishAttachment(ctx context.Context, sid, upload, source, update string, v *store.LibraryItem) error {
	if err := o.insertAttachment(ctx, sid, v, source, update, upload); err != nil {
		return err
	}
	if v.Kind == store.LibraryFolder {
		if _, err := o.exec(ctx, `INSERT INTO attachment_entries
		SELECT ?, path, sort_path, sha256, size, row_number() OVER (ORDER BY sort_path), sum(size) OVER (ORDER BY sort_path)
		FROM library_upload_files
		WHERE upload_id = ?`, v.ContentID(), upload); err != nil {
			return err
		}
	}
	_, err := o.exec(ctx, `DELETE FROM library_uploads WHERE id = ?`, upload)
	return err
}

func (o *ops) attachmentReceipt(ctx context.Context, user, upload string, v *store.LibraryItem) error {
	var id, sid string
	var ver uint32
	if err := o.q.QueryRow(ctx, `SELECT a.id, coalesce(a.session_id, ''), v.version
		FROM attachment_versions v JOIN session_attachments a ON a.id = v.attachment_id
		WHERE v.upload_id = ? AND a.user_id = ?`, upload, user).Scan(&id, &sid, &ver); err != nil {
		return mapErr(err)
	}
	return o.attachment(ctx, user, sid, id, ver, v)
}

func scanAttachmentID(row scanner) (string, error) {
	var id string
	err := row.Scan(&id)
	return id, err
}

func (o *ops) checkPendingAttachments(ctx context.Context, user string, kind store.LibraryKind, count int, now int64) error {
	var pending, entries int
	err := o.q.QueryRow(ctx, `SELECT count(*), coalesce(sum(CASE WHEN a.kind = 'folder' THEN v.file_count ELSE 0 END), 0)
 FROM session_attachments a JOIN attachment_versions v ON v.attachment_id = a.id AND v.version = 1
 WHERE a.user_id = ? AND a.session_id IS NULL AND a.expires_at > ?`, user, now).Scan(&pending, &entries)
	if err != nil {
		return mapErr(err)
	}
	if pending >= store.MaxPendingAttachments || kind == store.LibraryFolder && entries+count > store.MaxPendingAttachmentEntries {
		return store.ErrPendingAttachmentLimit
	}
	return nil
}
