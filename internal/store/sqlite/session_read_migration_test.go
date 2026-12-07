package sqlite

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func TestSessionReadSettingsMigration(t *testing.T) {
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
	for _, m := range ms {
		if m.version > 44 {
			break
		}
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, m.version)
		must(err)
	}
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at, developer_mode) VALUES ('u','User',1,1);
		INSERT INTO devices (id,user_id,name,name_key,machine_id,created_at) VALUES ('d','u','Device','device','m',1);
		INSERT INTO projects (id,user_id,name,name_key,created_at,updated_at) VALUES ('p','u','Project','project',1,1);
		INSERT INTO sessions (session_id,user_id,project_id,claude_session_id,default_device_id,state,created_at,updated_at,last_activity_at,last_event_seq)
		VALUES ('s','u','p','claude','d','idle',1,1,1,23)`)
	must(err)
	must(raw.Close())

	db, err := Open(ctx, path, Options{})
	must(err)
	defer db.Close()
	s, err := db.GetSession(ctx, "s", 1)
	must(err)
	if s.Unread || s.ReadSeq != 23 || s.LastEventSeq != 23 {
		t.Fatalf("migrated session has unread=%t, read_seq=%d, last_event_seq=%d", s.Unread, s.ReadSeq, s.LastEventSeq)
	}
	u, err := db.GetUser(ctx, "u")
	must(err)
	if !u.DeveloperMode || u.AutoArchiveDays != 14 {
		t.Fatalf("migrated settings: developer_mode=%t, auto_archive_days=%d", u.DeveloperMode, u.AutoArchiveDays)
	}
	if _, err := db.sqldb.ExecContext(ctx, `UPDATE users SET auto_archive_days = 15 WHERE id = 'u'`); err == nil {
		t.Fatal("database accepted invalid auto-archive days")
	}
	if _, err := db.sqldb.ExecContext(ctx, `UPDATE sessions SET unread = 2 WHERE session_id = 's'`); err == nil {
		t.Fatal("database accepted invalid unread value")
	}
}
