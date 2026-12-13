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
	if !old.LedgerAndIssues || old.UpdatedAt != 3 {
		t.Errorf("migrated project = %+v, want Ledger on and original update time", old)
	}
	created, err := db.CreateProject(ctx, store.Project{
		ID: "new", UserID: "owner", Name: "New", CreatedAt: 4, UpdatedAt: 4, LedgerAndIssues: true,
	})
	must(err)
	if created.LedgerAndIssues {
		t.Errorf("created project = %+v, want Ledger off", created)
	}
}

func TestOrchestrationTogglesMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), dbName)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	raw, err := sql.Open("sqlite", path+"?_pragma=foreign_keys(1)")
	must(err)
	t.Cleanup(func() { _ = raw.Close() })
	_, err = raw.ExecContext(ctx, `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT`)
	must(err)
	ms, err := migrations()
	must(err)
	const previousVersion = 67
	for _, m := range ms[:previousVersion] {
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, m.version)
		must(err)
	}
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at) VALUES ('owner', 'Owner', 1);
		INSERT INTO devices (id, user_id, name, name_key, machine_id, created_at) VALUES ('box', 'owner', 'Box', 'box', 'machine', 1);
		INSERT INTO projects (id, user_id, name, name_key, created_at, updated_at, ledger_enabled)
			VALUES ('off', 'owner', 'Off', 'off', 2, 3, 0),
			       ('on', 'owner', 'On', 'on', 2, 3, 1),
			       ('has-issue', 'owner', 'Has issue', 'has issue', 2, 3, 0);
		INSERT INTO sessions (session_id, user_id, claude_session_id, state, device_id, created_at, updated_at,
			project_id, last_activity_at, name, parent_session_id)
			VALUES ('main', 'owner', 'cli-main', 'idle', 'box', 4, 4, 'off', 4, 'main', NULL),
			       ('child', 'owner', 'cli-child', 'idle', 'box', 5, 5, 'off', 5, 'child', 'main'),
			       ('on-main', 'owner', 'cli-on', 'idle', 'box', 4, 4, 'on', 4, 'on-main', NULL),
			       ('author', 'owner', 'cli-author', 'idle', 'box', 4, 4, 'has-issue', 4, 'author', NULL),
			       ('helper', 'owner', 'cli-helper', 'idle', 'box', 5, 5, 'has-issue', 5, 'helper', 'author');
		INSERT INTO issues (project_id, number, title, body, folded_title, folded_body, type, priority,
			author_id, author_name, created_at, updated_at, title_change, body_change, state_change, owner_id, owner_name)
			VALUES ('has-issue', 1, 'Existing issue', '', 'existing issue', '', 1, 1,
				'author', 'author', 4, 4, 1, 1, 1, 'author', 'author');`)
	must(err)
	must(raw.Close())

	db, err := Open(ctx, path, Options{})
	must(err)
	t.Cleanup(func() { _ = db.Close() })
	for id, want := range map[string]bool{"off": false, "on": true, "has-issue": true} {
		p, err := db.GetProject(ctx, "owner", id)
		must(err)
		if p.LedgerAndIssues != want || p.UpdatedAt != 3 {
			t.Errorf("migrated project %s = %+v, want switch %t and original update time", id, p, want)
		}
	}
	for id, want := range map[string]struct{ orchestrator, issues bool }{
		"main": {true, false}, "child": {false, false}, "on-main": {true, true},
		"author": {true, true}, "helper": {false, true},
	} {
		s, err := db.GetSession(ctx, id, 6)
		must(err)
		if s.Orchestrator != want.orchestrator || s.Issues != want.issues {
			t.Errorf("migrated session %s: orchestrator=%t issues=%t, want %t/%t",
				id, s.Orchestrator, s.Issues, want.orchestrator, want.issues)
		}
	}
	issue, err := db.GetIssue(ctx, "has-issue", 1, false)
	must(err)
	if issue.Issue.OwnerID != "author" {
		t.Errorf("existing issue owner = %q, want author", issue.Issue.OwnerID)
	}
}
