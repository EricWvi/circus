package sqlite

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

// PurgeLibraryItems removes bounded batches of manifest rows. Empty item
// rows can then be removed without a potentially large foreign-key cascade.
func (o *ops) PurgeLibraryItems(ctx context.Context, limit int) (removed int, err error) {
	if err := checkLibraryPage(limit); err != nil {
		return 0, err
	}
	err = o.unit(ctx, func(tx *ops) error {
		n, err := tx.exec(ctx, `DELETE FROM library_entries WHERE (item_id, sort_path) IN (
			SELECT e.item_id, e.sort_path FROM library_items i
			JOIN library_entries e ON e.item_id = i.id WHERE i.deleting = 1
			ORDER BY i.id, e.sort_path LIMIT ?)`, limit)
		if err != nil {
			return err
		}
		removed = n
		n, err = tx.exec(ctx, `DELETE FROM library_items WHERE id IN (
			SELECT i.id FROM library_items i WHERE i.deleting = 1
			AND NOT EXISTS (SELECT 1 FROM library_entries e WHERE e.item_id = i.id)
			ORDER BY i.id LIMIT ?)`, limit)
		removed += n
		return err
	})
	return removed, err
}

func scanLibraryObjectKey(row scanner) (store.LibraryObjectKey, error) {
	var key store.LibraryObjectKey
	err := row.Scan(&key.UserID, &key.SHA256)
	return key, mapErr(err)
}

func (o *ops) ListUnusedLibraryObjects(ctx context.Context, through int64, limit int) ([]store.LibraryObjectKey, error) {
	if err := checkLibraryPage(limit); err != nil {
		return nil, err
	}
	return libraryRows(ctx, o.q, `SELECT user_id, sha256 FROM library_objects WHERE unused_since <= ?
		ORDER BY unused_since, user_id, sha256 LIMIT ?`, []any{through, limit}, scanLibraryObjectKey)
}

func (o *ops) QueueLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey, through int64) error {
	if !key.Valid() {
		return invalid("invalid Library object key")
	}
	return o.unit(ctx, func(tx *ops) error {
		n, err := tx.exec(ctx, `DELETE FROM library_objects WHERE user_id = ? AND sha256 = ? AND unused_since <= ?`,
			key.UserID, key.SHA256, through)
		if err != nil || n == 0 {
			return err
		}
		_, err = tx.exec(ctx, `INSERT INTO library_object_deletions (user_id, sha256) VALUES (?, ?)`, key.UserID, key.SHA256)
		return err
	})
}

func (o *ops) ListLibraryObjectDeletions(ctx context.Context, now int64, limit int) ([]store.LibraryObjectKey, error) {
	if err := checkLibraryPage(limit); err != nil {
		return nil, err
	}
	return libraryRows(ctx, o.q, `SELECT user_id, sha256 FROM library_object_deletions WHERE retry_at <= ?
		ORDER BY retry_at, user_id, sha256 LIMIT ?`, []any{now, limit}, scanLibraryObjectKey)
}

func (o *ops) HasLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey) (bool, error) {
	if !key.Valid() {
		return false, invalid("invalid Library object key")
	}
	var yes bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM library_object_deletions WHERE user_id = ? AND sha256 = ?)`,
		key.UserID, key.SHA256).Scan(&yes)
	return yes, mapErr(err)
}

func (o *ops) FinishLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey) error {
	if !key.Valid() {
		return invalid("invalid Library object key")
	}
	_, err := o.exec(ctx, `DELETE FROM library_object_deletions WHERE user_id = ? AND sha256 = ?`, key.UserID, key.SHA256)
	return err
}

func (o *ops) RetryLibraryObjectDeletion(ctx context.Context, key store.LibraryObjectKey, at int64) error {
	if !key.Valid() {
		return invalid("invalid Library object key")
	}
	_, err := o.exec(ctx, `UPDATE library_object_deletions SET retry_at = ? WHERE user_id = ? AND sha256 = ?`,
		at, key.UserID, key.SHA256)
	return err
}
