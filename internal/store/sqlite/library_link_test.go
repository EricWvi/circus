package sqlite

import (
	"errors"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestLibraryTransferBeginChecksItemLimit(t *testing.T) {
	db := openSeeded(t, t.TempDir(), Options{})
	defer db.Close()
	ctx := t.Context()
	const user = "library-user"
	if err := db.CreateUser(ctx, store.User{ID: user, Name: user, CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.sqldb.ExecContext(ctx, `
		WITH RECURSIVE items(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM items WHERE n < ?)
		INSERT INTO library_items (id, user_id, kind, name, size, file_count, created_at)
		SELECT 'lib_' || n, ?, 'folder', 'name', 0, 1, 1 FROM items`, store.MaxLibraryItems, user); err != nil {
		t.Fatal(err)
	}
	err := db.CreateLibraryLinkUpload(ctx, store.LibraryLinkUpload{
		ID: "wup_new", UserID: user, SessionID: "s1", Name: "new", Epoch: 1, Count: 1, Size: 1, File: true,
	}, 100, 2)
	if !errors.Is(err, store.ErrLibraryItemLimit) {
		t.Fatalf("upload at the item limit = %v", err)
	}
}
