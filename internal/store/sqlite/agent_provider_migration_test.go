package sqlite

import (
	"context"
	"database/sql"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// The migration that moves providers from sessions to workers' agents
// carries a live worker's only provider assignment over as its Claude Code
// provider, drops the others with the assignment table, and keeps every
// session.
func TestAgentProviderMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), dbName)
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	raw.SetMaxOpenConns(1)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ms, err := migrations()
	must(err)
	const before = 29 // 0030 moves the providers
	if !strings.Contains(ms[before].name, "agent_providers") {
		t.Fatalf("migration %d is %s", before+1, ms[before].name)
	}
	_, err = raw.ExecContext(ctx, `PRAGMA foreign_keys = ON; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT`)
	must(err)
	for _, m := range ms[:before] {
		_, err = raw.ExecContext(ctx, m.sql)
		must(err)
		_, err = raw.ExecContext(ctx, `INSERT INTO schema_migrations VALUES (?, 1)`, m.version)
		must(err)
	}
	// one has a single provider and a wish, two has two providers, gone
	// is deleted, none has none.
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users(id,name,created_at,default_provider_id) VALUES('u','user',1,'p1');
		INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at,default_provider_id) VALUES('p','u','Project','project',1,1,'p2');
		INSERT INTO devices(id,user_id,name,name_key,machine_id,created_at) VALUES('d','u','device','device','machine',1);
		INSERT INTO workers(id,user_id,name,name_key,machine_id,created_at) VALUES('one','u','one','one','m1',1);
		INSERT INTO workers(id,user_id,name,name_key,machine_id,created_at) VALUES('two','u','two','two','m2',1);
		INSERT INTO workers(id,user_id,name,name_key,machine_id,created_at,deleted_at) VALUES('gone','u','gone','gone','m3',1,2);
		INSERT INTO workers(id,user_id,name,name_key,machine_id,created_at) VALUES('none','u','none','none','m4',1);
		INSERT INTO providers(id,user_id,name,name_key,kind,scheme,secrets,created_at,updated_at) VALUES('p1','u','P1','p1','claude_code','x_api_key',x'01',1,1);
		INSERT INTO providers(id,user_id,name,name_key,kind,scheme,secrets,created_at,updated_at) VALUES('p2','u','P2','p2','claude_code','x_api_key',x'01',1,1);
		INSERT INTO provider_workers VALUES('p1',0,'one'),('p1',1,'two'),('p2',0,'two'),('p2',1,'gone');
		INSERT INTO worker_agents(worker_id,agent,wanted,wanted_version) VALUES('one','claude_code',1,'2.0');
		INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,created_at,updated_at,project_id,last_activity_at,model,provider_id)
			VALUES('s','u','claude','idle','d',1,1,'p',1,'opus','p1');`)
	must(err)
	must(raw.Close())

	d, err := Open(ctx, path, Options{})
	must(err)
	defer d.Close()
	choices := map[string]string{}
	for _, w := range []string{"one", "two", "gone", "none"} {
		wa, err := d.ListWorkerAgents(ctx, w)
		must(err)
		for _, a := range wa.Agents {
			choices[w] = a.ProviderID
			if w == "one" && (!a.Wanted || a.WantedVersion != "2.0") {
				t.Fatalf("the wish was lost: %+v", a)
			}
		}
	}
	if want := map[string]string{"one": "p1"}; !reflect.DeepEqual(choices, want) {
		t.Fatalf("choices = %v, want %v", choices, want)
	}
	p, err := d.GetProvider(ctx, "u", "p1", 1)
	must(err)
	if !reflect.DeepEqual(p.WorkerIDs, []string{"one"}) {
		t.Fatalf("p1 workers = %v", p.WorkerIDs)
	}
	sess, err := d.GetSession(ctx, "s", 1)
	must(err)
	if sess.Model != "opus" || sess.Effort != "" {
		t.Fatalf("session after the migration: %+v", sess)
	}
	var tables int
	must(d.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		return tx.(*ops).q.QueryRow(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE name = 'provider_workers'`).Scan(&tables)
	}))
	if tables != 0 {
		t.Fatal("provider_workers is still there")
	}
}
