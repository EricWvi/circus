package sqlite

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestDeveloperModeMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), dbName)
	raw, err := sql.Open("sqlite", path+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ms, err := migrations()
	must(err)
	_, err = raw.ExecContext(ctx, `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT`)
	must(err)
	const previousVersion = 35
	for _, m := range ms[:previousVersion] {
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, m.version)
		must(err)
	}
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at, email, role, password_hash)
			VALUES ('u', 'admin', 1, 'admin@example.com', 'super', 'old-hash');
		INSERT INTO web_sessions (token_hash, user_id, created_at, last_used_at, expires_at)
			VALUES (zeroblob(32), 'u', 1, 1, 100)`)
	must(err)
	must(raw.Close())

	db, err := Open(ctx, path, Options{})
	must(err)
	t.Cleanup(func() { _ = db.Close() })
	u, err := db.GetSuperUser(ctx)
	must(err)
	want := store.User{ID: "u", Name: "admin", DisplayName: "admin", CreatedAt: 1, Email: "admin@example.com", Role: store.RoleSuper, PasswordHash: "old-hash", AutoArchiveDays: 14}
	if u != want {
		t.Fatalf("migrated user = %+v, want %+v", u, want)
	}
	session, err := db.UseWebSession(ctx, make([]byte, 32), 2)
	must(err)
	if session.UserID != u.ID {
		t.Fatalf("migrated session belongs to %q, want %q", session.UserID, u.ID)
	}
}
