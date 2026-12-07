package sqlite

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestProjectLedgerMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), dbName)
	raw, err := sql.Open("sqlite", path+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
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
	const previousVersion = 36
	for _, m := range ms[:previousVersion] {
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, m.version)
		must(err)
	}
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at) VALUES ('owner', 'Owner', 1);
		INSERT INTO projects (id, user_id, name, name_key, created_at, updated_at)
			VALUES ('old', 'owner', 'Existing', 'existing', 2, 3)`)
	must(err)
	must(raw.Close())

	db, err := Open(ctx, path, Options{})
	must(err)
	t.Cleanup(func() { _ = db.Close() })
	old, err := db.GetProject(ctx, "owner", "old")
	must(err)
	if !old.LedgerEnabled || old.UpdatedAt != 3 {
		t.Errorf("migrated project = %+v, want Ledger on and original update time", old)
	}
	created, err := db.CreateProject(ctx, store.Project{
		ID: "new", UserID: "owner", Name: "New", CreatedAt: 4, UpdatedAt: 4, LedgerEnabled: true,
	})
	must(err)
	if created.LedgerEnabled {
		t.Errorf("created project = %+v, want Ledger off", created)
	}
}
