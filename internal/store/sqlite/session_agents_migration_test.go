package sqlite

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestSessionAgentsMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), dbName)
	raw, err := sql.Open("sqlite", path)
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
	for _, m := range ms[:49] {
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, m.version)
		must(err)
	}
	email := strings.Repeat("日", 70) + "@example.com"
	_, err = raw.ExecContext(ctx, `INSERT INTO users (id, name, created_at, email, role) VALUES ('u','User',1,?,'user')`, email)
	must(err)
	_, err = raw.ExecContext(ctx, `
		INSERT INTO devices (id,user_id,name,name_key,machine_id,created_at) VALUES ('d','u','Device','device','m',1);
		INSERT INTO projects (id,user_id,name,name_key,created_at,updated_at) VALUES ('p','u','Project','project',1,1);
		INSERT INTO sessions (session_id,user_id,project_id,claude_session_id,default_device_id,state,created_at,updated_at,last_activity_at)
		VALUES ('s1','u','p','c1','d','idle',1,1,1), ('s2','u','p','c2','d','idle',1,1,1)`)
	must(err)
	must(raw.Close())

	db, err := Open(ctx, path, Options{})
	must(err)
	defer db.Close()
	u, err := db.GetUser(ctx, "u")
	must(err)
	if u.DisplayName != strings.Repeat("日", 64) {
		t.Fatalf("backfilled display_name = %q", u.DisplayName)
	}
	a, err := db.GetSession(ctx, "s1", 1)
	must(err)
	b, err := db.GetSession(ctx, "s2", 1)
	must(err)
	must(store.CheckSessionName(a.Name))
	must(store.CheckSessionName(b.Name))
	if a.Name == b.Name || a.ParentSessionID != "" || b.ParentSessionID != "" {
		t.Fatalf("backfilled names or parents: %q/%q and %q/%q", a.Name, a.ParentSessionID, b.Name, b.ParentSessionID)
	}
	var n int
	must(db.sqldb.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_names WHERE project_id = 'p'`).Scan(&n))
	if n != 2 {
		t.Fatalf("name reservations = %d", n)
	}
}
