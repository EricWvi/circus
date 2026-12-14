package sqlite

import (
	"testing"
)

func TestSessionReadSettingsMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 44)
	_, err := raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at, developer_mode) VALUES ('u','User',1,1);
		INSERT INTO devices (id,user_id,name,name_key,machine_id,created_at) VALUES ('d','u','Device','device','m',1);
		INSERT INTO projects (id,user_id,name,name_key,created_at,updated_at) VALUES ('p','u','Project','project',1,1);
		INSERT INTO sessions (session_id,user_id,project_id,claude_session_id,default_device_id,state,created_at,updated_at,last_activity_at,last_event_seq)
		VALUES ('s','u','p','claude','d','idle',1,1,1,23)`)
	must(err)
	_, err = migrateThrough(ctx, raw, 45)
	must(err)
	var s struct {
		Unread                bool
		ReadSeq, LastEventSeq int64
	}
	must(raw.QueryRowContext(ctx, `SELECT unread, read_seq, last_event_seq FROM sessions WHERE session_id = 's'`).
		Scan(&s.Unread, &s.ReadSeq, &s.LastEventSeq))
	if s.Unread || s.ReadSeq != 23 || s.LastEventSeq != 23 {
		t.Fatalf("migrated session has unread=%t, read_seq=%d, last_event_seq=%d", s.Unread, s.ReadSeq, s.LastEventSeq)
	}
	var u struct {
		DeveloperMode   bool
		AutoArchiveDays int
	}
	must(raw.QueryRowContext(ctx, `SELECT developer_mode, auto_archive_days FROM users WHERE id = 'u'`).
		Scan(&u.DeveloperMode, &u.AutoArchiveDays))
	if !u.DeveloperMode || u.AutoArchiveDays != 14 {
		t.Fatalf("migrated settings: developer_mode=%t, auto_archive_days=%d", u.DeveloperMode, u.AutoArchiveDays)
	}
	if _, err := raw.ExecContext(ctx, `UPDATE users SET auto_archive_days = 15 WHERE id = 'u'`); err == nil {
		t.Fatal("database accepted invalid auto-archive days")
	}
	if _, err := raw.ExecContext(ctx, `UPDATE sessions SET unread = 2 WHERE session_id = 's'`); err == nil {
		t.Fatal("database accepted invalid unread value")
	}
}
