package sqlite

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestSessionPeersAndIssueOwnersMigration(t *testing.T) {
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
	for _, migration := range ms {
		if migration.version >= 52 {
			break
		}
		_, err = raw.ExecContext(ctx, migration.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, migration.version)
		must(err)
	}
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users (id,name,created_at,email,role) VALUES ('u','User',1,'u@example.com','user');
		INSERT INTO devices (id,user_id,name,name_key,machine_id,created_at) VALUES ('d','u','Device','device','m',1);
		INSERT INTO projects (id,user_id,name,name_key,created_at,updated_at) VALUES ('p','u','Project','project',1,1);
		INSERT INTO sessions (session_id,user_id,project_id,claude_session_id,default_device_id,state,created_at,updated_at,last_activity_at,name)
		VALUES ('s','u','p','c','d','idle',1,1,1,'main');
		INSERT INTO session_leases (session_id) VALUES ('s');
		INSERT INTO issue_counters VALUES ('p',1,2);
		INSERT INTO issues (project_id,number,title,body,folded_title,folded_body,type,priority,author_id,author_name,
			created_at,updated_at,title_change,body_change,state_change)
		VALUES ('p',1,'Issue','','issue','',1,1,'s','main',1,2,1,1,1);
		INSERT INTO issue_comments VALUES ('p',1,2,'abcdefgh','s','main','Existing comment','existing comment',2);
		INSERT INTO session_inputs (input_id,session_id,client_msg_id,kind,text,priority,state,created_at,event_seq,
			model,effort,pending_model,pending_effort)
		VALUES ('i','s','user-input','user','Existing input','normal','pending',2,3,'original','low','selected','high');
		INSERT INTO session_inputs (input_id,session_id,client_msg_id,kind,priority,state,created_at,taken_epoch,taken_at,persisted_at)
		VALUES ('done','s','older-input','user','normal','persisted',1,1,1,1);
		INSERT INTO session_turns (session_id,turn_no,epoch,local_seq,origin,started_at,ended_at,outcome)
		VALUES ('s',1,1,1,'input',1,2,'completed');
		INSERT INTO session_events (session_id,seq,at,kind,payload,payload_bytes)
		VALUES ('s',1,1,'TURN_STARTED',CAST('{"turn_no":1}' AS BLOB),13), ('s',2,2,'RESULT',CAST('{}' AS BLOB),2);
		UPDATE sessions SET turn_count = 1, last_event_seq = 2 WHERE session_id = 's'`)
	must(err)
	must(raw.Close())

	db, err := Open(ctx, path, Options{})
	must(err)
	defer db.Close()
	info, err := db.GetIssue(ctx, "p", 1, true)
	must(err)
	if info.OwnerID != "s" || info.OwnerName != "main" || info.UpdatedAt != 2 || len(info.Comments) != 1 {
		t.Fatalf("migrated issue = %+v", info)
	}
	if c := info.Comments[0]; c.Kind != store.IssueCommentUser || c.ID != "abcdefgh" || c.Sequence != 2 || c.Body != "Existing comment" {
		t.Fatalf("migrated comment = %+v", c)
	}
	s, err := db.GetSession(ctx, "s", 2)
	must(err)
	if s.PeerTurnCount != 0 {
		t.Fatalf("initial peer turn count = %d", s.PeerTurnCount)
	}
	start, end, outcome, err := db.AgentTurnRange(ctx, "s", 1)
	must(err)
	if start != 0 || end != 2 || outcome != store.TurnCompleted {
		t.Fatalf("legacy main turn range = (%d, %d, %s)", start, end, outcome)
	}
	var text, model, effort, pendingModel, pendingEffort string
	var eventSeq int64
	must(db.sqldb.QueryRowContext(ctx, `SELECT text, event_seq, model, effort, pending_model, pending_effort FROM session_inputs WHERE input_id = 'i'`).
		Scan(&text, &eventSeq, &model, &effort, &pendingModel, &pendingEffort))
	if text != "Existing input" || eventSeq != 3 || model != "original" || effort != "low" || pendingModel != "selected" || pendingEffort != "high" {
		t.Fatalf("legacy input = %q, %d, %q, %q, %q, %q", text, eventSeq, model, effort, pendingModel, pendingEffort)
	}
	var persisted bool
	must(db.sqldb.QueryRowContext(ctx, `SELECT text IS NULL AND taken_at = 1 AND persisted_at = 1 AND state = 'persisted'
		FROM session_inputs WHERE input_id = 'done'`).Scan(&persisted))
	if !persisted {
		t.Fatal("legacy persisted input changed")
	}
	_, err = db.SubmitInput(ctx, store.Input{InputID: "peer", SessionID: "s", ClientMsgID: "peer", Kind: store.InputNote,
		Note: "peer_message", Text: strings.Repeat("x", store.MaxPeerNoteBytes), Priority: store.InputNormal, CreatedAt: 3})
	must(err)
}
