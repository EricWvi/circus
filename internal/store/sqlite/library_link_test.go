package sqlite

import (
	"errors"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestAttachmentTransferBeginChecksItemLimit(t *testing.T) {
	db := seedSessionBatch(t, store.Session{ID: "s1"})
	ctx := t.Context()
	const user = "u"
	if _, err := db.sqldb.ExecContext(ctx, `
		WITH RECURSIVE items(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM items WHERE n < ?)
		INSERT INTO session_attachments (id,user_id,kind,name,source,latest,created_at,session_id)
		SELECT 'att_' || n, ?, 'folder', 'name', 'user',1,1,'s1' FROM items`, store.MaxSessionAttachments, user); err != nil {
		t.Fatal(err)
	}
	err := db.CreateLibraryLinkUpload(ctx, store.LibraryLinkUpload{
		ID: "wup_new", UserID: user, SessionID: "s1", Name: "new", Epoch: 1, Count: 1, Size: 1, File: true,
	}, 100, 2)
	if !errors.Is(err, store.ErrAttachmentLimit) {
		t.Fatalf("upload at the item limit = %v", err)
	}
	if err := db.CheckAttachmentQuota(ctx, user, "s1", 0, 100, 2); !errors.Is(err, store.ErrAttachmentLimit) {
		t.Fatalf("file preflight at the item limit = %v", err)
	}
	file := store.LibraryItem{ID: "att_new", UserID: user, Name: "name", Kind: store.LibraryFile, FileCount: 1, SHA256: strings.Repeat("a", 64), CreatedAt: 2}
	if _, err := db.CreateAttachmentFile(ctx, "s1", file, 100); !errors.Is(err, store.ErrAttachmentLimit) {
		t.Fatalf("file commit at the item limit = %v", err)
	}
}

func TestPendingAttachmentLimitsIncludeEmptyFiles(t *testing.T) {
	db := seedSessionBatch(t, store.Session{ID: "s1"})
	ctx := t.Context()
	// Model ten pending manifests at the file-count cap, each with no bytes.
	_, err := db.sqldb.ExecContext(ctx, `
 WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10)
 INSERT INTO session_attachments(id,user_id,name,kind,source,created_at,latest,expires_at)
 SELECT 'att_'||i,'u','tree','folder','user',1,1,100 FROM n;
 INSERT INTO attachment_versions(id,attachment_id,version,size,file_count,created_at)
 SELECT id||':1',id,1,0,10000,1 FROM session_attachments`)
	if err != nil {
		t.Fatal(err)
	}
	pending := ""
	up := store.LibraryUpload{UserID: "u", ID: "upl_zero", Name: "tree", AttachmentSessionID: &pending, Files: []store.LibraryFileSpec{{Path: "empty"}}, ExpiresAt: 99}
	if err := db.CreateLibraryUpload(ctx, up, 100, 2); !errors.Is(err, store.ErrPendingAttachmentLimit) {
		t.Fatalf("manifest limit: %v", err)
	}
	_, err = db.sqldb.ExecContext(ctx, `
 WITH RECURSIVE n(i) AS (VALUES(11) UNION ALL SELECT i+1 FROM n WHERE i<100)
 INSERT INTO session_attachments(id,user_id,name,kind,source,created_at,latest,expires_at)
 SELECT 'att_'||i,'u','empty','file','user',1,1,100 FROM n;
 INSERT INTO attachment_versions(id,attachment_id,version,size,file_count,created_at)
 SELECT id||':1',id,1,0,1,1 FROM session_attachments WHERE kind='file'`)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.CheckAttachmentQuota(ctx, "u", "", 0, 100, 2); !errors.Is(err, store.ErrPendingAttachmentLimit) {
		t.Fatalf("file count: %v", err)
	}
	if err := db.CheckAttachmentQuota(ctx, "u", "", 0, 100, 100); err != nil {
		t.Fatalf("expired pending: %v", err)
	}
}
