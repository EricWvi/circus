package sqlite

import (
	"context"
	"fmt"

	"github.com/EricWvi/circus/internal/store"
)

// storageUsageSQL reads a user's storage use at ?1.
var storageUsageSQL = fixedSQL(`SELECT transcript_bytes,
 attachment_bytes - (SELECT COALESCE(SUM(v.size), 0)
    FROM session_attachments a JOIN attachment_versions v ON v.attachment_id = a.id
    WHERE a.cleared_at IS NULL AND a.expires_at <= ?1 AND a.user_id = users.id),
 library_bytes,
	(SELECT COALESCE(SUM(u.declared_size), 0) FROM library_uploads u
	WHERE u.user_id = users.id AND u.item_id IS NULL AND ` + activeLibraryUpload + `)
		FROM users WHERE id = ?2`)

func (o *ops) GetStorageUsage(ctx context.Context, userID string, now int64) (store.StorageUsage, error) {
	var u store.StorageUsage
	if err := store.CheckID("user id", userID); err != nil {
		return u, err
	}
	err := o.q.QueryRow(ctx, storageUsageSQL, now, userID).Scan(&u.SessionBytes, &u.AttachmentBytes, &u.FileBytes, &u.UploadBytes)
	return u, mapErr(err)
}

func (o *ops) libraryQuota(ctx context.Context, userID string, size, quota, now int64) error {
	usage, err := o.GetStorageUsage(ctx, userID, now)
	if err == nil && size > quota-usage.Total() {
		return store.ErrStorageFull
	}
	return err
}

func (o *ops) checkLibraryItemLimit(ctx context.Context, userID string) error {
	var count int
	err := o.q.QueryRow(ctx, `SELECT COUNT(*) FROM library_items WHERE user_id = ? AND deleting = 0`, userID).Scan(&count)
	if err == nil && count >= store.MaxLibraryItems {
		return store.ErrLibraryItemLimit
	}
	return mapErr(err)
}

func (o *ops) CheckLibraryFileQuota(ctx context.Context, userID string, size, quota, now int64) error {
	if size < 0 || size > store.MaxLibraryFileBytes || quota <= 0 {
		return invalid("invalid Library file size or quota")
	}
	return o.atomic(ctx, func(tx *ops) error {
		if err := tx.libraryQuota(ctx, userID, size, quota, now); err != nil {
			return err
		}
		return tx.checkLibraryItemLimit(ctx, userID)
	})
}

func (o *ops) StageLibraryObject(ctx context.Context, v store.LibraryObject, now int64) (ready bool, err error) {
	if !v.LibraryObjectKey.Valid() || v.Size < 0 || v.Size > store.MaxLibraryFileBytes || v.StoredSize < 0 ||
		(v.Encoding != store.LibraryRaw && v.Encoding != store.LibraryZstd) || (v.Encoding == store.LibraryRaw && v.Size != v.StoredSize) {
		return false, invalid("invalid Library object")
	}
	err = o.unit(ctx, func(tx *ops) error {
		if _, err := tx.exec(ctx, `INSERT INTO library_objects (user_id, sha256, size, stored_size, encoding, created_at, unused_since)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, sha256) DO UPDATE SET
			stored_size = excluded.stored_size, encoding = excluded.encoding
			WHERE ready = 0 AND size = excluded.size`,
			v.UserID, v.SHA256, v.Size, v.StoredSize, v.Encoding, now, now); err != nil {
			return err
		}
		var size int64
		if err := tx.q.QueryRow(ctx, `SELECT ready, size FROM library_objects WHERE user_id = ? AND sha256 = ?`,
			v.UserID, v.SHA256).Scan(&ready, &size); err != nil {
			return mapErr(err)
		}
		if size != v.Size {
			return fmt.Errorf("Library object size differs for the same hash")
		}
		_, err := tx.exec(ctx, `DELETE FROM library_object_deletions WHERE user_id = ? AND sha256 = ?`, v.UserID, v.SHA256)
		return err
	})
	return ready, err
}

func (o *ops) addLibraryRef(ctx context.Context, key store.LibraryObjectKey, size int64) error {
	n, err := o.exec(ctx, `UPDATE library_objects SET ref_count = ref_count + 1, ready = 1, unused_since = NULL
		WHERE user_id = ? AND sha256 = ? AND size = ?`, key.UserID, key.SHA256, size)
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

// dropLibraryRefs groups by hash so repeated content in a folder decrements
// the count by its multiplicity. Source SQL is a fixed query at each caller.
func (o *ops) dropLibraryRefs(ctx context.Context, userID string, now int64, source string, id string) error {
	_, err := o.exec(ctx, `WITH refs AS (SELECT sha256, COUNT(*) AS n FROM (`+source+`) WHERE sha256 IS NOT NULL GROUP BY sha256)
		UPDATE library_objects AS obj SET ref_count = obj.ref_count - refs.n,
			unused_since = CASE WHEN obj.ref_count = refs.n THEN ? ELSE NULL END
		FROM refs WHERE obj.user_id = ? AND obj.sha256 = refs.sha256`, id, now, userID)
	return err
}

const libraryItemCols = `id, user_id, name, kind, size, file_count, COALESCE(sha256, ''), created_at, source_session_id`

func scanLibraryItem(row scanner) (store.LibraryItem, error) {
	var v store.LibraryItem
	err := row.Scan(&v.ID, &v.UserID, &v.Name, &v.Kind, &v.Size, &v.FileCount, &v.SHA256, &v.CreatedAt, &v.SourceSessionID)
	return v, mapErr(err)
}

func (o *ops) insertLibraryItem(ctx context.Context, item store.LibraryItem) error {
	if _, err := o.exec(ctx, `INSERT INTO library_items (id, user_id, name, kind, size, file_count, sha256, created_at, source_session_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, item.ID, item.UserID, item.Name, item.Kind, item.Size, item.FileCount,
		nstr(item.SHA256), item.CreatedAt, item.SourceSessionID); err != nil {
		return err
	}
	_, err := o.exec(ctx, `UPDATE users SET library_bytes = library_bytes + ? WHERE id = ?`, item.Size, item.UserID)
	return err
}

func (o *ops) CreateLibraryFile(ctx context.Context, item store.LibraryItem, quota int64) error {
	key := store.LibraryObjectKey{UserID: item.UserID, SHA256: item.SHA256}
	if !key.Valid() || item.Kind != store.LibraryFile || item.FileCount != 1 || store.CheckLibraryName(item.Name) != nil ||
		store.CheckLibraryID(item.ID, "lib_") != nil {
		return invalid("invalid Library file item")
	}
	return o.unit(ctx, func(tx *ops) error {
		if err := tx.CheckLibraryFileQuota(ctx, item.UserID, item.Size, quota, item.CreatedAt); err != nil {
			return err
		}
		if err := tx.addLibraryRef(ctx, key, item.Size); err != nil {
			return err
		}
		return tx.insertLibraryItem(ctx, item)
	})
}

func checkLibraryItemLookup(userID, id string) error {
	if err := store.CheckID("user id", userID); err != nil {
		return err
	}
	return store.CheckLibraryID(id, "lib_")
}

func (o *ops) GetLibraryItem(ctx context.Context, userID, id string) (store.LibraryItem, error) {
	if err := checkLibraryItemLookup(userID, id); err != nil {
		return store.LibraryItem{}, err
	}
	return scanLibraryItem(o.q.QueryRow(ctx, `SELECT `+libraryItemCols+
		` FROM library_items WHERE user_id = ? AND id = ? AND deleting = 0`, userID, id))
}

func checkLibraryPage(limit int) error {
	if limit < 1 || limit > store.MaxLibraryPageSize+1 {
		return invalid("invalid Library page size")
	}
	return nil
}

func libraryRows[T any](ctx context.Context, q querier, query string, args []any, scan func(scanner) (T, error)) ([]T, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, mapErr(rows.Err())
}

func (o *ops) ListLibraryItems(ctx context.Context, userID string, after *store.LibraryCursor, limit int) ([]store.LibraryItem, error) {
	if err := checkLibraryPage(limit); err != nil {
		return nil, err
	}
	if err := store.CheckID("user id", userID); err != nil {
		return nil, err
	}
	query := `SELECT ` + libraryItemCols + ` FROM library_items WHERE user_id = ? AND deleting = 0`
	args := []any{userID}
	if after != nil {
		if err := store.CheckLibraryID(after.ID, "lib_"); err != nil {
			return nil, err
		}
		query += ` AND (created_at, id) < (?, ?)`
		args = append(args, after.Value, after.ID)
	}
	return libraryRows(ctx, o.q, query+` ORDER BY created_at DESC, id DESC LIMIT ?`, append(args, limit), scanLibraryItem)
}

func (o *ops) RenameLibraryItem(ctx context.Context, userID, id, name string) (store.LibraryItem, error) {
	if err := checkLibraryItemLookup(userID, id); err != nil {
		return store.LibraryItem{}, err
	}
	if err := store.CheckLibraryName(name); err != nil {
		return store.LibraryItem{}, err
	}
	return scanLibraryItem(o.q.QueryRow(ctx, `UPDATE library_items SET name = ?
		WHERE user_id = ? AND id = ? AND deleting = 0 RETURNING `+libraryItemCols, name, userID, id))
}

func (o *ops) DeleteLibraryItem(ctx context.Context, userID, id string, now int64) (freed int64, err error) {
	if err := checkLibraryItemLookup(userID, id); err != nil {
		return 0, err
	}
	err = o.unit(ctx, func(tx *ops) error {
		item, err := scanLibraryItem(tx.q.QueryRow(ctx, `UPDATE library_items SET deleting = 1
			WHERE user_id = ? AND id = ? AND deleting = 0 RETURNING `+libraryItemCols, userID, id))
		if err != nil {
			return err
		}
		source := `SELECT sha256 FROM library_items WHERE id = ?`
		if item.Kind == store.LibraryFolder {
			source = `SELECT sha256 FROM library_entries WHERE item_id = ?`
		}
		if err := tx.dropLibraryRefs(ctx, userID, now, source, id); err != nil {
			return err
		}
		freed = item.Size
		_, err = tx.exec(ctx, `UPDATE users SET library_bytes = library_bytes - ? WHERE id = ?`, freed, userID)
		return err
	})
	return freed, err
}

func (o *ops) ListLibrarySessions(ctx context.Context, userID string, after *store.LibraryCursor, limit int) ([]store.LibrarySession, error) {
	if err := checkLibraryPage(limit); err != nil {
		return nil, err
	}
	if err := store.CheckID("user id", userID); err != nil {
		return nil, err
	}
	query := `SELECT session_id, project_id, title, COALESCE(parent_session_id, ''), name,
		transcript_bytes, attachment_bytes, last_activity_at, storage_stage
		FROM sessions WHERE user_id = ? AND deleting = 0 AND draft = 0`
	args := []any{userID}
	if after != nil {
		if err := store.CheckID("session id", after.ID); err != nil {
			return nil, err
		}
		query += ` AND (transcript_bytes + attachment_bytes, session_id) < (?, ?)`
		args = append(args, after.Value, after.ID)
	}
	return libraryRows(ctx, o.q, query+` ORDER BY transcript_bytes + attachment_bytes DESC, session_id DESC LIMIT ?`, append(args, limit),
		func(row scanner) (store.LibrarySession, error) {
			var v store.LibrarySession
			err := row.Scan(&v.ID, &v.ProjectID, &v.Title, &v.ParentSessionID, &v.Name,
				&v.TranscriptBytes, &v.AttachmentBytes, &v.LastActivityAt, &v.StorageStage)
			return v, mapErr(err)
		})
}

func (o *ops) GetLibraryObject(ctx context.Context, key store.LibraryObjectKey) (store.LibraryObject, error) {
	obj := store.LibraryObject{LibraryObjectKey: key}
	if !key.Valid() {
		return obj, invalid("invalid Library object key")
	}
	err := o.q.QueryRow(ctx, `SELECT size, stored_size, encoding FROM library_objects WHERE user_id = ? AND sha256 = ? AND ready = 1`,
		key.UserID, key.SHA256).Scan(&obj.Size, &obj.StoredSize, &obj.Encoding)
	return obj, mapErr(err)
}
