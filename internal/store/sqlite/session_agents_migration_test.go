package sqlite

import (
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestSessionAgentsMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 49)
	email := strings.Repeat("日", 70) + "@example.com"
	_, err := raw.ExecContext(ctx, `INSERT INTO users (id, name, created_at, email, role) VALUES ('u','User',1,?,'user')`, email)
	must(err)
	_, err = raw.ExecContext(ctx, `
		INSERT INTO devices (id,user_id,name,name_key,machine_id,created_at) VALUES ('d','u','Device','device','m',1);
		INSERT INTO projects (id,user_id,name,name_key,created_at,updated_at) VALUES ('p','u','Project','project',1,1);
		INSERT INTO sessions (session_id,user_id,project_id,claude_session_id,default_device_id,state,created_at,updated_at,last_activity_at)
		VALUES ('s1','u','p','c1','d','idle',1,1,1), ('s2','u','p','c2','d','idle',1,1,1)`)
	must(err)
	db, err := migrateThrough(ctx, raw, 50)
	must(err)
	// Finish the upgrade before using the current user projection.
	must(db.migrate(ctx))
	u, err := db.GetUser(ctx, "u")
	must(err)
	if u.DisplayName != strings.Repeat("日", 64) {
		t.Fatalf("backfilled display_name = %q", u.DisplayName)
	}
	readSession := func(id string) (s store.Session) {
		t.Helper()
		must(raw.QueryRowContext(ctx, `SELECT name, parent_session_id FROM sessions WHERE session_id = ?`, id).
			Scan(&s.Name, nullStr{&s.ParentSessionID}))
		return s
	}
	a, b := readSession("s1"), readSession("s2")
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

func TestAgentDirectoriesMigration(t *testing.T) {
	ctx := t.Context()
	_, raw := migrationDB(t, 67)
	d, err := migrateThrough(ctx, raw, 72)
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
	_, err = raw.ExecContext(ctx, `
 INSERT INTO sessions (session_id,user_id,project_id,device_id,claude_session_id,created_at,updated_at,last_activity_at,state,name,parent_session_id,agent_preparing,agent_path,start_directory)
 VALUES ('main','user','p','d','c1',1,1,1,'idle','main',NULL,0,'','/work'),
 ('ready','user','p','d','c2',1,1,1,'queued','ready','main',0,'/work','/work'),
 ('pending','user','p','d','c3',1,1,1,'queued','pending','main',1,'','');
 INSERT INTO session_names(project_id,name) SELECT project_id,name FROM sessions;
 INSERT INTO session_leases(session_id) SELECT session_id FROM sessions;
 INSERT INTO session_inputs(input_id,session_id,client_msg_id,kind,text,priority,state,created_at)
 SELECT session_id,session_id,session_id,'user','hello','normal','pending',1 FROM sessions;
 INSERT INTO agent_preparations(session_id,dir,base,setup_script,call_id) VALUES('pending','/work','','','call');`)
	must(err)
	_, err = migrateThrough(ctx, raw, 73)
	must(err)
	for _, q := range []string{
		"SELECT group_concat(session_id ORDER BY session_id) FROM sessions",
		"SELECT group_concat(name ORDER BY name) FROM session_names",
		"SELECT group_concat(session_id ORDER BY session_id) FROM session_leases",
		"SELECT group_concat(session_id ORDER BY session_id) FROM session_inputs",
	} {
		var got string
		must(raw.QueryRowContext(ctx, q).Scan(&got))
		if got != "main,ready" {
			t.Fatalf("%s: got %q", q, got)
		}
	}
}
