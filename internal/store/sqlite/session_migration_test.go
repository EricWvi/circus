package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestSessionClientRequestIDMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 9)
	_, err := raw.ExecContext(ctx, `
		INSERT INTO users(id,name,created_at) VALUES('u','user',1);
		INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at) VALUES('p','u','Project','project',1,1);
		INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES('d','u','device','machine',1);
		INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,created_at,updated_at,project_id,last_activity_at)
			VALUES('old1','u','claude1','idle','d',1,1,'p',1),('old2','u','claude2','idle','d',1,1,'p',1);`)
	must(err)
	_, err = migrateThrough(ctx, raw, 10)
	must(err)
	for _, id := range []string{"old1", "old2"} {
		var old store.Session
		must(raw.QueryRowContext(ctx, `SELECT client_request_id FROM sessions WHERE session_id = ?`, id).Scan(nullStr{&old.ClientRequestID}))
		if old.ClientRequestID != "" {
			t.Fatalf("legacy session %s has a client request key: %q", id, old.ClientRequestID)
		}
		var found string
		err := raw.QueryRowContext(ctx, `SELECT session_id FROM sessions WHERE project_id = 'p' AND client_request_id = ?`, id).Scan(&found)
		if !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("lookup by legacy session id %s: found %q, %v", id, found, err)
		}
	}
	_, err = raw.ExecContext(ctx, `INSERT INTO sessions
		(session_id, user_id, claude_session_id, state, default_device_id, created_at, updated_at, project_id, last_activity_at, client_request_id)
		VALUES ('new','u','claude3','idle','d',2,2,'p',2,'old1')`)
	must(err)
	var id string
	must(raw.QueryRowContext(ctx, `SELECT session_id FROM sessions WHERE project_id = 'p' AND client_request_id = 'old1'`).Scan(&id))
	if id != "new" {
		t.Fatalf("create with legacy session id as key = %q", id)
	}
}

// TestSessionProjectMigration upgrades a populated pre-project-session schema
// through Open, including the real migrator's transaction and foreign keys.
func TestSessionProjectMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), dbName)
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	raw.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = raw.Close() })
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err = raw.ExecContext(ctx, `PRAGMA foreign_keys=ON`)
	must(err)
	ms, err := migrations()
	must(err)
	for _, m := range ms[:5] {
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
	}
	_, err = raw.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
            version    INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL
        ) STRICT;
 INSERT INTO schema_migrations VALUES(1,1),(2,1),(3,1),(4,1),(5,1);
 INSERT INTO users(id,name,created_at,transcript_bytes,email,role) VALUES('owner','owner',1,67,'owner@example.com','user'),('web','web',1,0,'web@example.com','user');
 INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES('device','owner','device','machine',1);
 INSERT INTO workers(id,user_id,name,machine_id,created_at) VALUES('worker','owner','worker','machine',1);
 INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at) VALUES('project','web','Project','project',1,1);
 INSERT INTO project_locations(project_id,position,device_id,path) VALUES('project',0,'device','/work');
 INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,last_turn_outcome,created_at,updated_at,transcript_bytes)
 VALUES('old','owner','claude-old','running','device','interrupted',1,1,67);
 INSERT INTO session_leases(session_id,epoch,holder_worker_id,holder_boot_id,holder_conn_id,acquired_at,expires_at)
 VALUES('old',1,'worker','boot','conn',1,100);
 INSERT INTO transcript_subpaths(session_id,subpath,last_seq,bytes) VALUES('old','',1,67);
 INSERT INTO transcript_entries(session_id,subpath,seq,uuid,entry,bytes,epoch) VALUES('old','',1,'u',X'7B7D',67,1);
 INSERT INTO session_inputs(input_id,session_id,client_msg_id,kind,text,priority,state,created_at) VALUES('input','old','client','user','hello','normal','pending',1);
 INSERT INTO session_turns(session_id,turn_no,epoch,local_seq,origin,started_at,ended_at,outcome) VALUES('old',1,1,1,'input',1,2,'interrupted');
 INSERT INTO session_events(session_id,seq,at,kind,payload,payload_bytes) VALUES('old',1,1,'ASSISTANT',X'7B7D',2);
 INSERT INTO calls(call_id,user_id,device_id,session_id,tool,request_hash,request_bytes,state,submitted_at)
 VALUES('call','owner','device','old','bash',X'01',1,'accepted',1),('unrelated','owner','device','never-a-session','bash',X'02',1,'accepted',1);
 INSERT INTO jobs(device_id,boot_id,job_id,user_id,session_id,call_id,state,last_seq) VALUES('device','boot','job','owner','old','call','running',1);
 INSERT INTO session_cwds(session_id,agent_id,device_id,cwd,updated_at) VALUES('old','','device','/work',1);
 INSERT INTO session_files(session_id,device_id,path,sha256,mtime_ms,touched_at) VALUES('old','device','/work/file',zeroblob(32),1,1);
 INSERT INTO session_jobs(session_id,call_id,device_id,boot_id,job_id,created_at) VALUES('old','call','device','boot','job',1);
 INSERT INTO session_bgtasks(session_id,task_id,kind,epoch,started_at) VALUES('old','task','agent',1,1);
 INSERT INTO session_approvals(approval_id,session_id,user_id,tool,device_id,match_key,state,created_at,expires_at)
 VALUES('approval','old','owner','bash','device',replace(hex(zeroblob(32)),'0','a'),'pending',1,100);
 INSERT INTO session_grants(grant_id,session_id,tool,device_id,match_key,created_at,expires_at)
 VALUES('grant','old','bash','device',replace(hex(zeroblob(32)),'0','a'),1,100);`)
	must(err)
	dependents := []string{"sessions", "session_leases", "transcript_subpaths", "transcript_entries", "session_inputs", "session_turns", "session_events", "session_cwds", "session_files", "session_jobs", "session_bgtasks", "session_approvals", "session_grants", "jobs"}
	for _, table := range dependents {
		var count int
		must(raw.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+table).Scan(&count))
		if count != 1 {
			t.Fatalf("fixture %s has %d rows", table, count)
		}
	}
	must(raw.Close())
	d, err := Open(ctx, path, Options{})
	must(err)
	defer d.Close()
	// Compare every table, index (including autoindexes) and trigger against
	// a fresh database. Physical root pages depend on data and are excluded.
	fresh := openSeeded(t, t.TempDir(), Options{})
	defer fresh.Close()
	type definition struct {
		Type, Name, Table string
		SQL               sql.NullString
	}
	schema := func(db *DB) []definition {
		t.Helper()
		rows, err := db.q.QueryContext(ctx, `SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`)
		must(err)
		defer rows.Close()
		var out []definition
		for rows.Next() {
			var entry definition
			must(rows.Scan(&entry.Type, &entry.Name, &entry.Table, &entry.SQL))
			// The legacy fixture's hand-written migration ledger may differ
			// in indentation, which is not a schema difference.
			if entry.Name == "schema_migrations" {
				entry.SQL.String = strings.Join(strings.Fields(entry.SQL.String), " ")
			}
			out = append(out, entry)
		}
		must(rows.Err())
		return out
	}
	if got, want := schema(d), schema(fresh); !reflect.DeepEqual(got, want) {
		t.Fatalf("migrated schema differs from fresh: got %#v, want %#v", got, want)
	}
	// Both creation paths apply the same migration, so also assert the
	// required session indexes independently of their equality.
	var indexes []string
	for _, entry := range schema(d) {
		if entry.Type == "index" && entry.Table == "sessions" && entry.SQL.Valid {
			indexes = append(indexes, entry.Name)
		}
	}
	if want := []string{"session_keepalive_due", "sessions_cold_candidates", "sessions_cold_pruning", "sessions_deleting", "sessions_draft", "sessions_keyset", "sessions_parent_activity",
		"sessions_project_agent_name", "sessions_project_client_request_id", "sessions_project_keyset", "sessions_project_unarchived_keyset", "sessions_queued",
		"sessions_restore_due", "sessions_storage_page", "sessions_user_keyset", "sessions_user_unarchived_keyset"}; !reflect.DeepEqual(indexes, want) {
		t.Fatalf("session indexes = %v, want %v", indexes, want)
	}
	for _, table := range dependents {
		var count int
		must(d.q.QueryRow(ctx, `SELECT COUNT(*) FROM `+table).Scan(&count))
		if count != 0 {
			t.Fatalf("%s retained %d session rows", table, count)
		}
	}
	for table, want := range map[string]int{"users": 2, "devices": 1, "workers": 1, "projects": 1, "project_locations": 1, "calls": 1} {
		var count int
		must(d.q.QueryRow(ctx, `SELECT COUNT(*) FROM `+table).Scan(&count))
		if count != want {
			t.Fatalf("%s count %d, want %d", table, count, want)
		}
	}
	owner, err := d.GetUser(ctx, "owner")
	must(err)
	if owner.TranscriptBytes != 0 {
		t.Fatalf("transcript charge %d", owner.TranscriptBytes)
	}
	rows, err := d.q.QueryContext(ctx, `PRAGMA foreign_key_check`)
	must(err)
	if rows.Next() {
		t.Fatal("foreign key violation after migration")
	}
	must(rows.Err())
	must(rows.Close())
	var fk int
	must(d.q.QueryRow(ctx, `PRAGMA foreign_keys`).Scan(&fk))
	if fk != 1 {
		t.Fatal("foreign keys disabled")
	}
	// New sessions use a project owned by the same user. All historical
	// outcomes remain valid, including a confirmed user interrupt.
	_, err = d.CreateProject(ctx, store.Project{ID: "new-project", UserID: "owner", Name: "New", CreatedAt: 10, UpdatedAt: 10})
	must(err)
	must(useTestProvider(ctx, d, "owner", "worker", 10))
	for i, outcome := range []store.TurnOutcome{store.TurnCompleted, store.TurnInterrupted, store.TurnError, store.TurnStopped} {
		id := fmt.Sprintf("new%d", i)
		if _, err := d.CreateSession(ctx, store.Session{ID: id, ClientRequestID: id, UserID: "owner", ProjectID: "new-project", ClaudeSessionID: id, DeviceID: "device", Model: "claude-opus-5-5", CreatedAt: 10}, 100); err != nil {
			t.Fatal(err)
		}
		lease, err := d.AcquireLease(ctx, store.LeaseRequest{SessionID: id, WorkerID: "worker", BootID: "boot", ConnID: "conn", Now: 10, ExpiresAt: 100})
		must(err)
		f := store.Fence{SessionID: id, Epoch: lease.Lease.Epoch, WorkerID: "worker", BootID: "boot", ConnID: "conn", Now: 11}
		_, err = d.ReportTurn(ctx, f, store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted, Origin: store.TurnFromInput, At: 11})
		must(err)
		result, err := d.ReportTurn(ctx, f, store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: outcome, At: 12})
		must(err)
		if result.Turn.Outcome != outcome || result.Session.LastTurnOutcome != outcome {
			t.Fatalf("outcome lost: %+v", result)
		}
	}
	// Child-table FKs still name sessions after the root rebuild.
	var target string
	must(d.q.QueryRow(ctx, `SELECT "table" FROM pragma_foreign_key_list('session_approvals')`).Scan(&target))
	if target != "sessions" {
		t.Fatalf("approval foreign key targets %s", target)
	}
	for _, table := range []string{"sessions", "session_turns"} {
		var ddl string
		must(d.q.QueryRow(ctx, `SELECT sql FROM sqlite_master WHERE name=?`, table).Scan(&ddl))
		if !strings.Contains(ddl, "'stopped'") {
			t.Fatalf("missing stopped turn outcome check: %s", table)
		}
	}
}

func TestWorkspaceMigrationBackfillsDefaultCwds(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path, raw := migrationDB(t, 10)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := raw.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`
		INSERT INTO users(id,name,created_at) VALUES('u','user',1);
		INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at) VALUES('p','u','Project','project',1,1);
		INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES('d','u','device','machine',1);
		INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,created_at,updated_at,project_id,last_activity_at)
			VALUES('one','u','claude1','idle','d',1,1,'p',1),('two','u','claude2','queued','d',1,1,'p',1),('explicit','u','claude3','idle','d',1,1,'p',1);
		INSERT INTO session_cwds(session_id,agent_id,device_id,cwd,updated_at)
			VALUES ('one','','d','~/circus/projects/p',1),('two','','d','~/circus/projects/p',1),('explicit','','d','/a/b',1),
                   ('explicit','','other','/unrelated',2),('explicit','thread','d','/sub',3);`)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(ctx, path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cwd, err := db.GetSessionCwd(ctx, "explicit")
	if err != nil || cwd.Cwd != "/a/b" || cwd.UpdatedAt != 1 {
		t.Fatalf("migrated main cwd: %+v, %v", cwd, err)
	}
	var sub string
	if err := db.sqldb.QueryRowContext(ctx, `SELECT cwd FROM session_cwds WHERE session_id='explicit' AND agent_id='thread'`).Scan(&sub); err != nil || sub != "/sub" {
		t.Fatalf("migrated subagent cwd: %q, %v", sub, err)
	}
	rows, err := db.ListProjectWorkspaces(ctx, "p", "", 10)
	if err != nil || len(rows) != 1 || rows[0].State != store.WorkspacePending || len(rows[0].ID) != 32 || rows[0].DeviceID != "d" {
		t.Fatalf("backfilled workspaces: %+v, %v", rows, err)
	}
	for _, id := range []string{"one", "two", "explicit"} {
		s, err := db.GetSession(ctx, id, 1)
		want := id != "explicit"
		if err != nil || s.DeviceID != "d" || s.Workspace != want || s.WorkspaceBlocked != want {
			t.Fatalf("backfilled session %s: %+v, %v", id, s, err)
		}
	}
}

// TestSessionLocalMigration: sessions stored before local mode existed
// start remote and keep any explicitly stored pin.
func TestSessionLocalMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 13)
	_, err := raw.ExecContext(ctx, `
		INSERT INTO users(id,name,created_at) VALUES('u','user',1);
		INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at) VALUES('p','u','Project','project',1,1);
		INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES('d','u','device','machine',1);
		INSERT INTO workers(id,user_id,name,machine_id,created_at) VALUES('w','u','worker','machine',1);
		INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,pinned_worker_id,created_at,updated_at,project_id,last_activity_at,client_request_id)
			VALUES('old','u','claude1','idle','d','w',1,1,'p',1,'key');`)
	must(err)
	_, err = migrateThrough(ctx, raw, 14)
	must(err)
	var old store.Session
	must(raw.QueryRowContext(ctx, `SELECT local, pinned_worker_id FROM sessions WHERE session_id = 'old'`).
		Scan(&old.Local, nullStr{&old.PinnedWorkerID}))
	if old.Local || old.PinnedWorkerID != "w" {
		t.Fatalf("legacy session = local %v, pin %q", old.Local, old.PinnedWorkerID)
	}
}

// TestSessionInputNoteMigration upgrades inputs of every state across the
// rebuild of session_inputs that adds note inputs: rows, their order and
// their indexes stay, and none is a note.
func TestSessionInputNoteMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 18)
	_, err := raw.ExecContext(ctx, `
		INSERT INTO users(id,name,created_at) VALUES('u','user',1);
		INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at) VALUES('p','u','Project','project',1,1);
		INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES('d','u','device','machine',1);
		INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,created_at,updated_at,project_id,last_activity_at)
			VALUES('s','u','claude','idle','d',1,1,'p',1);
		INSERT INTO session_inputs(input_id,session_id,client_msg_id,kind,text,priority,state,created_at,event_seq)
			VALUES('i1','s','c1','user','hello','normal','pending',2,5);
		INSERT INTO session_inputs(input_id,session_id,client_msg_id,kind,text,priority,state,taken_epoch,created_at,taken_at,persisted_at)
			VALUES('i2','s','approval:a','approval',NULL,'normal','persisted',1,1,2,3);`)
	must(err)
	d, err := migrateThrough(ctx, raw, 19)
	must(err)
	var got []store.Input
	must(d.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		rows, err := tx.(*ops).q.QueryContext(ctx, `SELECT input_id, session_id, client_msg_id, kind, text, priority, state, taken_epoch,
			created_at, taken_at, persisted_at, event_seq, note, 0, '', NULL, NULL, NULL FROM session_inputs WHERE session_id = 's' ORDER BY created_at, input_id`)
		if err != nil {
			return err
		}
		got, err = collect(rows, scanInput)
		return err
	}))
	want := []store.Input{
		{InputID: "i2", SessionID: "s", ClientMsgID: "approval:a", Kind: store.InputApproval, Priority: store.InputNormal,
			State: store.InputPersisted, TakenEpoch: 1, CreatedAt: 1, TakenAt: 2, PersistedAt: 3},
		{InputID: "i1", SessionID: "s", ClientMsgID: "c1", Kind: store.InputUser, Text: "hello", Priority: store.InputNormal,
			State: store.InputPending, CreatedAt: 2, EventSeq: 5},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("inputs after the migration:\n got %+v\nwant %+v", got, want)
	}
}

func TestSessionRemovalMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 37)
	_, err := raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at, transcript_bytes) VALUES ('u', 'User', 1, 66);
		INSERT INTO devices (id, user_id, name, name_key, machine_id, created_at)
			VALUES ('d', 'u', 'Device', 'device', 'm', 1);
		INSERT INTO projects (id, user_id, name, name_key, created_at, updated_at)
			VALUES ('p', 'u', 'Project', 'project', 1, 1);
		INSERT INTO sessions (session_id, user_id, project_id, claude_session_id, state, default_device_id,
				last_activity_at, created_at, updated_at, stopped_at, reason, transcript_bytes)
			VALUES ('user', 'u', 'p', 'c1', 'stopped', 'd', 1, 1, 2, 2, 'USER', 66),
			       ('quota', 'u', 'p', 'c2', 'stopped', 'd', 1, 1, 2, 2, 'TRANSCRIPT_FULL', 0),
			       ('broken', 'u', 'p', 'c3', 'broken', 'd', 1, 1, 2, NULL, NULL, 0),
			       ('pending', 'u', 'p', 'c4', 'stopped', 'd', 1, 1, 2, 2, 'USER', 0);
		INSERT INTO session_inputs (input_id, session_id, client_msg_id, kind, text, priority, state, created_at)
			VALUES ('input', 'pending', 'message', 'user', 'waiting', 'normal', 'pending', 1);
		INSERT INTO session_leases (session_id, epoch) VALUES ('user', 5), ('quota', 2), ('broken', 1);
		INSERT INTO transcript_subpaths (session_id, subpath, last_seq, bytes)
			VALUES ('user', '', 1, 66);
		INSERT INTO transcript_entries (session_id, subpath, seq, entry, bytes, epoch)
			VALUES ('user', '', 1, X'7b7d', 66, 5);
		INSERT INTO session_events (session_id, seq, at, kind, payload, payload_bytes)
			VALUES ('user', 1, 2, 'SESSION_STATE', CAST('{"state":"stopped","reason":"user"}' AS BLOB), 35),
			       ('quota', 1, 2, 'SESSION_STATE', CAST('{"state":"stopped","reason":"transcript_full"}' AS BLOB), 46);
		UPDATE sessions SET last_event_seq = 1, event_count = 1, view_bytes =
			(SELECT length(payload) FROM session_events WHERE session_id = sessions.session_id)
			WHERE session_id IN ('user', 'quota');`)
	must(err)
	d, err := migrateThrough(ctx, raw, 39)
	must(err)
	for id, want := range map[string]store.SessionState{
		"user": store.SessionIdle, "quota": store.SessionReadOnly, "broken": store.SessionBroken, "pending": store.SessionQueued,
	} {
		var s store.Session
		must(raw.QueryRowContext(ctx, `SELECT state, deleting, archived_at, unarchived_at FROM sessions WHERE session_id = ?`, id).
			Scan(&s.State, &s.Deleting, &s.ArchivedAt, &s.UnarchivedAt))
		if s.State != want || s.Deleting || s.ArchivedAt != 0 || s.UnarchivedAt != 0 {
			t.Errorf("%s migrated to %+v, want %s", id, s, want)
		}
	}
	var oldColumns, entries int
	must(d.q.QueryRow(ctx, `SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN ('stopped_at', 'reason')`).Scan(&oldColumns))
	must(d.q.QueryRow(ctx, `SELECT COUNT(*) FROM transcript_entries WHERE session_id = 'user'`).Scan(&entries))
	var l store.Lease
	must(raw.QueryRowContext(ctx, `SELECT epoch FROM session_leases WHERE session_id = 'user'`).Scan(&l.Epoch))
	total, err := d.UserTranscriptBytes(ctx, "u")
	must(err)
	if oldColumns != 0 || entries != 1 || total != 66 || l.Epoch != 5 {
		t.Fatalf("migrated rows: old columns %d, transcript entries %d, bytes %d, lease %+v", oldColumns, entries, total, l)
	}
	for id, want := range map[string]string{"user": "", "quota": `{"state":"read_only","reason":"transcript_full"}`} {
		page, err := d.ReadEvents(ctx, store.EventFilter{SessionID: id, Limit: 10, MaxBytes: 1024})
		must(err)
		if want == "" && len(page.Events) != 0 || want != "" &&
			(len(page.Events) != 1 || string(page.Events[0].Payload) != want) {
			t.Errorf("%s events after migration = %+v, want %q", id, page.Events, want)
		}
	}
}

func TestSessionMigrationForeignKeysAreScoped(t *testing.T) {
	t.Parallel()
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name       string
		migrations []migration
	}{
		{"rebuild failure", append(append([]migration(nil), ms[:37]...), migration{38, "broken", "SELECT nonexistent"})},
		{"later migration", append(append([]migration(nil), ms[:38]...), migration{39, "later", `
			INSERT INTO project_locations (project_id, position, device_id, path) VALUES ('missing', 0, 'missing', '');
			DELETE FROM project_locations WHERE project_id = 'missing';`})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			_, raw := migrationDB(t, 37)
			d := &DB{sqldb: raw}
			d.ops = ops{q: poolQuerier{d}, db: d}
			if err := d.migrateSchema(ctx, tc.migrations); err == nil {
				t.Fatal("invalid migration succeeded")
			}
			var foreignKeys int
			if err := raw.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&foreignKeys); err != nil || foreignKeys != 1 {
				t.Fatalf("foreign_keys after migration failure = %d, %v", foreignKeys, err)
			}
		})
	}
}

func TestTurnGrantMigration(t *testing.T) {
	ctx := t.Context()
	_, raw := migrationDB(t, 67)
	d, err := migrateThrough(ctx, raw, 70)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(err)
	must(d.CreateUser(ctx, store.User{ID: "user", Name: "user", CreatedAt: 1}))
	must(d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "user", Name: "box", MachineID: "m", CreatedAt: 1}))
	_, err = d.CreateProject(ctx, store.Project{ID: "p", UserID: "user", Name: "project", CreatedAt: 1, UpdatedAt: 1})
	must(err)
	_, err = raw.ExecContext(ctx, `INSERT INTO sessions (session_id,user_id,project_id,device_id,claude_session_id,created_at,updated_at,last_activity_at,state)
 VALUES ('s','user','p','d','claude',1,1,1,'idle');
 INSERT INTO session_approvals (approval_id,session_id,user_id,kind,tool,device_id,match_key,state,created_at,expires_at,resolved_at)
 VALUES ('a','s','user','tool','Bash','d',lower(hex(zeroblob(32))),'expired',1,3,3),
 ('b','s','user','tool','Bash','d',lower(hex(zeroblob(32))),'expired',1,2,2),
 ('c','s','user','tool','Bash','d',lower(hex(zeroblob(32))),'pending',1,4,NULL)`)
	must(err)
	_, err = d.AppendEvents(ctx, "s", nil, []store.EventInput{{Kind: store.EventKindApprovalPending, At: 1, Payload: []byte(`{"approval_id":"a"}`)}}, store.DefaultMaxViewBytes)
	must(err)
	d, err = migrateThrough(ctx, raw, 71)
	must(err)
	page, err := d.ReadEvents(ctx, store.EventFilter{SessionID: "s", Limit: 10, MaxBytes: 4096})
	must(err)
	if len(page.Events) != 3 {
		t.Fatalf("events: %v", page.Events)
	}
	for i, id := range []string{"b", "a"} {
		e := page.Events[i+1]
		if e.Seq != int64(i+2) || e.Kind != store.EventKindApprovalResolved || string(e.Payload) != `{"approval_id":"`+id+`","kind":"tool","state":"superseded"}` {
			t.Fatalf("terminal event: %+v", e)
		}
		a, err := d.GetApproval(ctx, id)
		must(err)
		if a.State != store.ApprovalSuperseded {
			t.Fatal(a.State)
		}
	}
	d, err = migrateThrough(ctx, raw, 72)
	must(err)
	// The current session projection includes attachment accounting.
	must(d.migrate(ctx))
	sess, err := d.GetSession(ctx, "s", 100)
	must(err)
	if sess.PendingApprovalCount != 1 || sess.LastEventSeq != 3 || sess.ViewBytes != int64(len(page.Events[0].Payload)+len(page.Events[1].Payload)+len(page.Events[2].Payload)) {
		t.Fatalf("session counters: %+v", sess)
	}
}

func TestTurnGrantMigrationClosesReadOnlyToolApprovals(t *testing.T) {
	ctx := t.Context()
	_, raw := migrationDB(t, 67)
	d, err := migrateThrough(ctx, raw, 70)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.CreateUser(ctx, store.User{ID: "user", Name: "user", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if err := d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "user", Name: "box", MachineID: "m", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.CreateProject(ctx, store.Project{ID: "p", UserID: "user", Name: "project", CreatedAt: 1, UpdatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.ExecContext(ctx, `INSERT INTO sessions (session_id,user_id,project_id,device_id,claude_session_id,created_at,updated_at,last_activity_at,state)
 VALUES ('ro','user','p','d','c1',1,1,1,'read_only'), ('live','user','p','d','c2',1,1,1,'idle');
 INSERT INTO session_approvals (approval_id,session_id,user_id,kind,tool,device_id,match_key,state,created_at,expires_at,resolved_at)
 VALUES ('r','ro','user','tool','Bash','d',lower(hex(zeroblob(32))),'pending',1,4,NULL),
 ('l','live','user','tool','Bash','d',lower(hex(zeroblob(32))),'pending',1,4,NULL)`); err != nil {
		t.Fatal(err)
	}
	if d, err = migrateThrough(ctx, raw, 71); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]store.ApprovalState{"r": store.ApprovalSuperseded, "l": store.ApprovalPending} {
		a, err := d.GetApproval(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if a.State != want {
			t.Fatalf("%s: %s, want %s", id, a.State, want)
		}
	}
	page, err := d.ReadEvents(ctx, store.EventFilter{SessionID: "ro", Limit: 10, MaxBytes: 4096})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Events) != 1 || page.Events[0].Kind != store.EventKindApprovalResolved {
		t.Fatalf("events: %+v", page.Events)
	}
}

func TestRequiredEffortAndSpeedMigration(t *testing.T) {
	ctx := t.Context()
	_, raw := migrationDB(t, 67)
	d, err := migrateThrough(ctx, raw, 76)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(err)
	must(d.CreateUser(ctx, store.User{ID: "user", Name: "user", CreatedAt: 1}))
	must(d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "user", Name: "box", MachineID: "m", CreatedAt: 1}))
	_, err = d.CreateProject(ctx, store.Project{ID: "p", UserID: "user", Name: "project", CreatedAt: 1, UpdatedAt: 1})
	must(err)
	_, err = raw.ExecContext(ctx, `INSERT INTO sessions (session_id,user_id,project_id,device_id,claude_session_id,created_at,updated_at,last_activity_at,state,agent,effort,initial_effort)
 VALUES ('a','user','p','d','c1',1,1,1,'idle','claude_code','',''),
 ('b','user','p','d','c2',1,1,1,'idle','codex','',''),
 ('c','user','p','d','c3',1,1,1,'idle','codex','high','low');
 INSERT INTO session_inputs (input_id,session_id,client_msg_id,kind,text,priority,state,created_at,effort,pending_effort)
 VALUES ('i','a','i','user','text','normal','pending',1,'',''),
 ('j','b','j','user','text','normal','pending',1,NULL,NULL)`)
	must(err)
	_, err = raw.ExecContext(ctx, `UPDATE sessions SET fast=1, effective_fast=0, agent_fast_state=3 WHERE session_id='a';
 UPDATE sessions SET initial_fast=1, effective_fast=1, agent_fast_state=1 WHERE session_id='b'`)
	must(err)
	must(d.migrate(ctx))
	var speeds int
	must(raw.QueryRowContext(ctx, `SELECT count(*) FROM sessions WHERE
 (session_id='a' AND speed='fast' AND initial_speed='standard' AND effective_speed='standard' AND agent_speed='standard' AND agent_speed_reason='cooldown') OR
 (session_id='b' AND speed='standard' AND initial_speed='fast' AND effective_speed='fast' AND agent_speed='fast') OR
 (session_id='c' AND speed='standard' AND effective_speed IS NULL AND agent_speed IS NULL)`).Scan(&speeds))
	if speeds != 3 {
		t.Fatalf("unexpected migrated speeds: %d rows matched", speeds)
	}

	for id, want := range map[string][2]string{"a": {"medium", "medium"}, "b": {"medium", "medium"}, "c": {"high", "low"}} {
		sess, err := d.GetSession(ctx, id, 2)
		must(err)
		if got := [2]string{sess.Effort, sess.InitialEffort}; got != want {
			t.Fatalf("%s efforts = %v, want %v", id, got, want)
		}
	}
	var count int
	must(raw.QueryRowContext(ctx, `SELECT count(*) FROM session_inputs WHERE
 (input_id='i' AND effort='medium' AND pending_effort='medium') OR
 (input_id='j' AND effort IS NULL AND pending_effort IS NULL)`).Scan(&count))
	if count != 2 {
		t.Fatal("unexpected migrated input selections")
	}
	for _, query := range []string{
		`UPDATE sessions SET effort='' WHERE session_id='a'`,
		`UPDATE sessions SET initial_effort='' WHERE session_id='b'`,
		`UPDATE session_inputs SET effort='' WHERE input_id='j'`,
		`UPDATE session_inputs SET pending_effort='' WHERE input_id='j'`,
	} {
		if _, err := raw.ExecContext(ctx, query); err == nil || !strings.Contains(err.Error(), "effort must not be empty") {
			t.Errorf("%s: expected effort constraint, got %v", query, err)
		}
	}
}

func TestSpeedMigrationInvalidatesModelReports(t *testing.T) {
	ctx := t.Context()
	_, raw := migrationDB(t, 67)
	d, err := migrateThrough(ctx, raw, 77)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(err)
	must(d.CreateUser(ctx, store.User{ID: "u", Name: "user", CreatedAt: 1}))
	must(d.CreateIdentity(ctx, store.Identity{ID: "w", Kind: store.KindWorker, UserID: "u", Name: "worker", MachineID: "m", CreatedAt: 1}))
	p, err := d.CreateProvider(ctx, store.Provider{ID: "p", UserID: "u", Name: "Claude", Kind: store.ProviderKindClaudeCode, Credential: store.ProviderCredentialOAuth, Secrets: []byte("sealed"), CreatedAt: 1, UpdatedAt: 1})
	must(err)
	_, err = raw.ExecContext(ctx, `INSERT INTO worker_provider_models(worker_id,provider_id,provider_updated_at,agent_version,models_json,reported_at)
 VALUES('w','p',?,'2.1.0','[{"model_id":"claude-opus-5-5","display_name":"Opus"}]',2)`, p.UpdatedAt)
	must(err)
	before, err := d.GetProvider(ctx, "u", "p", 2)
	must(err)
	if !before.OffersOn("w", "claude-opus-5-5", "") || before.WorkerModels[0].AgentVersion != "2.1.0" {
		t.Fatal(before.WorkerModels)
	}
	must(d.migrate(ctx))
	after, err := d.GetProvider(ctx, "u", "p", 3)
	must(err)
	if len(after.WorkerModels) != 0 {
		t.Fatalf("stale model reports: %+v", after.WorkerModels)
	}
}
