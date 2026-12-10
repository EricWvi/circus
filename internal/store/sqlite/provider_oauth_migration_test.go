package sqlite

import (
	"bytes"
	"database/sql"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// The migration that lets a provider hold an OAuth token keeps every
// field of an endpoint provider (its scheme column is rebuilt), the worker
// choices and live leases that point at it, and starts every provider
// without reports. The rebuilt scheme only takes x_api_key or bearer with
// an endpoint and ” with a token.
func TestProviderOAuthMigration(t *testing.T) {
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
	const before = 30 // 0031 adds the OAuth token
	if !strings.Contains(ms[before].name, "provider_oauth") {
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
	sealed := []byte{0, 1, 2, 3, 0xfe, 0xff}
	_, err = raw.ExecContext(ctx, `
		INSERT INTO users(id,name,created_at) VALUES('u','user',1);
		INSERT INTO projects(id,user_id,name,name_key,created_at,updated_at) VALUES('p','u','Project','project',1,1);
		INSERT INTO devices(id,user_id,name,name_key,machine_id,created_at) VALUES('d','u','device','device','machine',1);
		INSERT INTO workers(id,user_id,name,name_key,machine_id,created_at) VALUES('w','u','w','w','m',1);
		INSERT INTO providers(id,user_id,name,name_key,kind,base_url,scheme,fable_model,opus_model,sonnet_model,haiku_model,max_sessions,
			secrets,key_last4,env_names,env_last4,created_at,updated_at)
			VALUES('p1','u','P1','p1','claude_code','https://gw.example','bearer','f-1','o-1','s-1','h-1',3,?,'abcd','["FOO","BAR"]','["1234",""]',1,5);
		INSERT INTO providers(id,user_id,name,name_key,kind,scheme,secrets,created_at,updated_at) VALUES('p2','u','P2','p2','claude_code','x_api_key',x'01',1,1);
		INSERT INTO worker_agents(worker_id,agent,provider_id) VALUES('w','claude_code','p1');
		INSERT INTO sessions(session_id,user_id,claude_session_id,state,default_device_id,created_at,updated_at,project_id,last_activity_at,model)
			VALUES('s','u','claude','idle','d',1,1,'p',1,'o-1');
		INSERT INTO session_leases(session_id,epoch,holder_worker_id,holder_boot_id,holder_conn_id,acquired_at,expires_at,provider_id)
			VALUES('s',4,'w','boot','conn',1,1000,'p1');`, sealed)
	must(err)
	must(raw.Close())

	d, err := Open(ctx, path, Options{})
	must(err)
	defer d.Close()
	p1, err := d.GetProvider(ctx, "u", "p1", 10)
	must(err)
	want := store.Provider{ID: "p1", UserID: "u", Name: "P1", Kind: store.ProviderKindClaudeCode, Credential: store.ProviderCredentialAPI,
		BaseURL: "https://gw.example", Scheme: store.ProviderSchemeBearer, FableModel: "f-1", OpusModel: "o-1", SonnetModel: "s-1",
		HaikuModel: "h-1", KeyLast4: "abcd", EnvNames: []string{"FOO", "BAR"}, EnvLast4: []string{"1234", ""}, Secrets: sealed,
		WorkerIDs: []string{"w"}, MaxSessions: 3, LeasedSessions: 1, CreatedAt: 1, UpdatedAt: 5, CredentialVersion: 5}
	if !reflect.DeepEqual(p1, want) || !bytes.Equal(p1.Secrets, sealed) {
		t.Fatalf("p1 after the migration %+v\nwant %+v", p1, want)
	}
	p2, err := d.GetProvider(ctx, "u", "p2", 10)
	must(err)
	if p2.Credential != store.ProviderCredentialAPI || p2.Scheme != store.ProviderSchemeXAPIKey {
		t.Fatalf("p2 after the migration %+v", p2)
	}
	l, err := d.GetLease(ctx, "s")
	must(err)
	if l.Epoch != 4 || l.WorkerID != "w" || l.ProviderID != "p1" || l.ExpiresAt != 1000 || l.ProviderCredentialVersion != 0 {
		t.Fatalf("lease after the migration %+v", l)
	}
	rows, err := d.q.QueryContext(ctx, `PRAGMA foreign_key_check`)
	must(err)
	if rows.Next() {
		t.Fatal("foreign key violation after the migration")
	}
	must(rows.Close())

	// The credential and the scheme go together.
	for _, bad := range []string{
		`UPDATE providers SET scheme = '' WHERE id = 'p1'`,
		`UPDATE providers SET credential = 'oauth' WHERE id = 'p1'`,
		`UPDATE providers SET credential = 'oauth', scheme = 'other' WHERE id = 'p1'`,
	} {
		if _, err := d.q.ExecContext(ctx, bad); err == nil {
			t.Fatalf("accepted: %s", bad)
		}
	}
	_, err = d.q.ExecContext(ctx, `UPDATE providers SET credential = 'oauth', scheme = '' WHERE id = 'p2'`)
	must(err)
	_, err = d.q.ExecContext(ctx, `INSERT INTO providers(id,user_id,name,name_key,kind,secrets,created_at,updated_at)
		VALUES('p3','u','P3','p3','claude_code',x'01',1,1)`)
	must(err)
	p3, err := d.GetProvider(ctx, "u", "p3", 10)
	must(err)
	if p3.Credential != store.ProviderCredentialAPI || p3.Scheme != store.ProviderSchemeXAPIKey {
		t.Fatalf("defaults %+v", p3)
	}
}
