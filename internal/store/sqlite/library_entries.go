package sqlite

import (
	"context"
	"errors"
	"strings"

	"github.com/EricWvi/circus/internal/store"
)

// NUL sorts a directory's descendants before sibling names that extend its
// name (e.g. "a/x" before "a!"). NUL and SOH cannot occur in a name. Each
// directory is a contiguous range [sortPath+NUL, sortPath+SOH).
func librarySortPath(path string) []byte {
	return []byte(strings.ReplaceAll(path, "/", "\x00"))
}

type libraryLeaf struct {
	path, sha256               string
	size, number, bytesThrough int64
}

func (o *ops) ListLibraryEntries(ctx context.Context, userID, id, directory, after string, limit int) (entries []store.LibraryEntry, err error) {
	if err := checkLibraryPage(limit); err != nil {
		return nil, err
	}
	if directory != "" {
		if err := store.CheckLibraryPath(directory); err != nil {
			return nil, err
		}
	}
	if after != "" {
		if err := store.CheckLibraryName(after); err != nil {
			return nil, err
		}
	}
	err = o.atomic(ctx, func(tx *ops) error {
		item, err := tx.contentItem(ctx, userID, id)
		if err != nil {
			return err
		}
		if item.Kind != store.LibraryFolder {
			return store.ErrNotFound
		}
		var prefix string
		upper := []byte{0xff} // No UTF-8 path starts with 0xff.
		if directory != "" {
			prefix = directory + "/"
			upper = append(librarySortPath(directory), 1)
		}
		lower := librarySortPath(prefix)
		if after != "" {
			// Check the directory independently of the page cursor, which
			// might follow even its last entry.
			if err := tx.q.QueryRow(ctx, `SELECT 1 FROM `+manifestTable(id)+` WHERE item_id = ?
				AND sort_path >= ? AND sort_path < ? LIMIT 1`, id, lower, upper).Scan(new(int)); err != nil {
				return mapErr(err)
			}
			lower = append(librarySortPath(prefix+after), 1)
		}
		for len(entries) < limit {
			var first libraryLeaf
			err := mapErr(tx.q.QueryRow(ctx, `SELECT path, sha256, size, file_number, bytes_through FROM `+manifestTable(id)+`
				WHERE item_id = ? AND sort_path >= ? AND sort_path < ? ORDER BY sort_path LIMIT 1`,
				id, lower, upper).Scan(&first.path, &first.sha256, &first.size, &first.number, &first.bytesThrough))
			if errors.Is(err, store.ErrNotFound) && (directory == "" || after != "" || len(entries) > 0) {
				return nil
			}
			if err != nil {
				return err
			}
			name, _, isDir := strings.Cut(strings.TrimPrefix(first.path, prefix), "/")
			child := prefix + name
			lower = append(librarySortPath(child), 1)
			entry := store.LibraryEntry{Path: child, Size: first.size, FileCount: 1, Directory: isDir}
			if isDir {
				var last libraryLeaf
				if err := tx.q.QueryRow(ctx, `SELECT file_number, bytes_through FROM `+manifestTable(id)+`
					WHERE item_id = ? AND sort_path < ? ORDER BY sort_path DESC LIMIT 1`,
					id, lower).Scan(&last.number, &last.bytesThrough); err != nil {
					return mapErr(err)
				}
				entry.Size += last.bytesThrough - first.bytesThrough
				entry.FileCount = int(last.number-first.number) + 1
			} else {
				entry.SHA256 = first.sha256
			}
			entries = append(entries, entry)
		}
		return nil
	})
	return entries, err
}

const libraryDownloadCols = `o.user_id, o.sha256, o.size, o.stored_size, o.encoding`

func scanLibraryDownload(row scanner) (store.LibraryDownload, error) {
	var v store.LibraryDownload
	err := row.Scan(&v.Path, &v.UserID, &v.SHA256, &v.Size, &v.StoredSize, &v.Encoding)
	return v, mapErr(err)
}

func (o *ops) GetLibraryDownload(ctx context.Context, userID, id, path string) (item store.LibraryItem, file store.LibraryDownload, err error) {
	if path != "" {
		if err := store.CheckLibraryPath(path); err != nil {
			return item, file, err
		}
	}
	err = o.atomic(ctx, func(tx *ops) error {
		var err error
		item, err = tx.contentItem(ctx, userID, id)
		if err != nil {
			return err
		}
		switch {
		case path == "" && item.Kind == store.LibraryFile:
			file, err = scanLibraryDownload(tx.q.QueryRow(ctx, `SELECT '', `+libraryDownloadCols+
				` FROM library_objects o WHERE o.user_id = ? AND o.sha256 = ?`, userID, item.SHA256))
		case path != "" && item.Kind == store.LibraryFolder:
			file, err = scanLibraryDownload(tx.q.QueryRow(ctx, `SELECT e.path, `+libraryDownloadCols+
				` FROM `+manifestTable(id)+` e JOIN library_objects o ON o.user_id = ? AND o.sha256 = e.sha256
				WHERE e.item_id = ? AND e.path = ?`, userID, id, path))
		default:
			err = store.ErrNotFound
		}
		return err
	})
	return item, file, err
}

func (o *ops) ListLibraryDownloads(ctx context.Context, userID, id string) (item store.LibraryItem, files []store.LibraryDownload, err error) {
	err = o.atomic(ctx, func(tx *ops) error {
		var err error
		item, err = tx.contentItem(ctx, userID, id)
		if err != nil {
			return err
		}
		if item.Kind != store.LibraryFolder {
			return store.ErrNotFound
		}
		files, err = libraryRows(ctx, tx.q, `SELECT e.path, `+libraryDownloadCols+
			` FROM `+manifestTable(id)+` e JOIN library_objects o ON o.user_id = ? AND o.sha256 = e.sha256
			WHERE e.item_id = ? ORDER BY e.path`, []any{userID, id}, scanLibraryDownload)
		if err == nil && len(files) != item.FileCount {
			return errors.New("Library manifest has missing objects")
		}
		return err
	})
	return item, files, err
}

// A UNION view forces a temporary sort for each directory seek in SQLite.
// Only these two fixed table names are interpolated into queries.
func manifestTable(id string) string {
	if strings.HasPrefix(id, "att_") {
		return "attachment_entries"
	}
	return "library_entries"
}
