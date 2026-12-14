package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/storetest"
	"github.com/EricWvi/circus/internal/testutil/dbtemplate"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

func TestMain(m *testing.M) {
	flag.Parse()
	// Concurrent SQL under the race detector gets slower when too many
	// connections are active. Respect an explicit -parallel override.
	const raceParallelism = 3
	if raceEnabled && runtime.GOMAXPROCS(0) > raceParallelism {
		parallelSet := false
		flag.Visit(func(f *flag.Flag) { parallelSet = parallelSet || f.Name == "test.parallel" })
		if !parallelSet {
			if err := flag.Set("test.parallel", strconv.Itoa(raceParallelism)); err != nil {
				panic(err)
			}
		}
	}
	os.Exit(leakcheck.Run(m, leakcheck.Config{}))
}

const dbName = "circus.db"

func openAt(t testing.TB, dir string, opts Options) *DB {
	t.Helper()
	d, err := Open(context.Background(), filepath.Join(dir, dbName), opts)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// template is a migrated database for tests that are not about how a
// database is created or migrated.
var template = dbtemplate.New(func(path string) error {
	d, err := Open(context.Background(), path, Options{})
	if err != nil {
		return err
	}
	return d.Close()
})

// openSeeded is openAt on a copy of template when dir holds no database yet.
func openSeeded(t testing.TB, dir string, opts Options) *DB {
	t.Helper()
	path := filepath.Join(dir, dbName)
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		template.Seed(t, path)
	} else if err != nil {
		t.Fatal(err)
	}
	return openAt(t, dir, opts)
}

// backend opens the database file in dir, starting from template. Its crash
// image is the database and WAL files as they are on disk at the crash
// point: exactly what a SIGKILLed process leaves behind (SQLite never writes
// uncommitted pages to the main file in WAL mode, and recovery ignores WAL
// frames after the last commit). The shared-memory index is not part of it;
// SQLite rebuilds it.
var backend = storetest.Backend{
	Open:          func(t testing.TB, dir string) store.Store { return openSeeded(t, dir, Options{}) },
	LargeFixtures: raceFixtures(),
	Image: func(t testing.TB, dir string) func() {
		t.Helper()
		files := map[string][]byte{}
		for _, name := range []string{dbName, dbName + "-wal"} {
			b, err := os.ReadFile(filepath.Join(dir, name))
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			files[name] = b
		}
		return func() {
			t.Helper()
			for _, name := range []string{dbName, dbName + "-wal", dbName + "-shm"} {
				path := filepath.Join(dir, name)
				if b, ok := files[name]; ok {
					if err := os.WriteFile(path, b, 0o600); err != nil {
						t.Fatal(err)
					}
				} else if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
					t.Fatal(err)
				}
			}
		}
	},
}

func TestContract(t *testing.T) { storetest.Run(t, backend) }

// TestSettings proves the pragmas are in effect on every connection the pool
// opens, not only the first, and that the pool is a single writer.
func TestSettings(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	// Reset the template's persistent journal mode so Open must enable WAL
	// on the first connection as well as configure the other pragmas.
	path := filepath.Join(dir, dbName)
	template.Seed(t, path)
	raw := mustOpenSQL(t, path)
	var journal string
	if err := raw.QueryRowContext(t.Context(), "PRAGMA journal_mode = DELETE").Scan(&journal); err != nil || journal != "delete" {
		t.Fatalf("reset journal mode = %q, %v", journal, err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	d := openAt(t, dir, Options{BusyTimeout: 1234 * time.Millisecond})
	defer d.Close()
	ctx := t.Context()
	if err := d.CreateUser(ctx, store.User{ID: "u1", Name: "a", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if n := d.sqldb.Stats().MaxOpenConnections; n != 1 {
		t.Fatalf("MaxOpenConnections = %d, want 1", n)
	}
	// WAL is really used: the commit landed in the -wal file. (Closing the
	// last connection checkpoints and removes it, so look first.)
	if fi, err := os.Stat(filepath.Join(dir, dbName+"-wal")); err != nil || fi.Size() == 0 {
		t.Fatalf("wal file: %v, %v", fi, err)
	}
	// Without idle connections every query below runs on a fresh one.
	d.sqldb.SetMaxIdleConns(0)
	for range 3 {
		s, err := readSettings(ctx, d.q)
		if err != nil {
			t.Fatal(err)
		}
		want := settings{JournalMode: "wal", Synchronous: 2, ForeignKeys: 1, BusyTimeout: 1234}
		if s != want {
			t.Fatalf("settings = %+v, want %+v", s, want)
		}
	}
	// The database files are the only ones, all inside dir.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if !slices.Contains([]string{dbName, dbName + "-wal", dbName + "-shm"}, e.Name()) {
			t.Errorf("unexpected file %s", e.Name())
		}
	}
}

// TestBusy: a second process holding the write lock past the busy timeout
// makes writes fail with store.ErrBusy, writing nothing; once the lock is
// released the same write succeeds.
func TestBusy(t *testing.T) {
	dir := t.TempDir()
	holder := openSeeded(t, dir, Options{})
	defer holder.Close()
	waiter := openAt(t, dir, Options{BusyTimeout: 50 * time.Millisecond})
	defer waiter.Close()
	ctx := t.Context()

	locked, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		done <- holder.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			if err := tx.SetTimer(ctx, "k", "held", 1); err != nil {
				return err
			}
			close(locked)
			<-release
			return nil
		})
	}()
	wait.Recv(t, locked)
	start := time.Now()
	err := waiter.CreateUser(ctx, store.User{ID: "u1", Name: "a", CreatedAt: 1})
	if !errors.Is(err, store.ErrBusy) {
		t.Fatalf("write under lock: %v, want ErrBusy", err)
	}
	if waited := time.Since(start); waited < 40*time.Millisecond {
		t.Fatalf("gave up after %v, before the busy timeout", waited)
	}
	err = waiter.Tx(ctx, func(ctx context.Context, tx store.Ops) error { return nil })
	if !errors.Is(err, store.ErrBusy) {
		t.Fatalf("begin under lock: %v, want ErrBusy", err)
	}
	close(release)
	if err := wait.Recv(t, done); err != nil {
		t.Fatal(err)
	}
	if _, err := waiter.GetUser(ctx, "u1"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("busy write left a row: %v", err)
	}
	if err := waiter.CreateUser(ctx, store.User{ID: "u1", Name: "a", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	ts, err := waiter.ListTimers(ctx, store.TimerFilter{Limit: store.MaxPageSize})
	if err != nil || len(ts) != 1 {
		t.Fatalf("holder's commit: %v %v", ts, err)
	}
}

func TestMigrations(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	ms, err := migrations()
	if err != nil || len(ms) == 0 {
		t.Fatalf("embedded migrations: %d, %v", len(ms), err)
	}
	versions := func(d *DB) []int {
		t.Helper()
		rows, err := d.sqldb.QueryContext(t.Context(), `SELECT version, applied_at FROM schema_migrations ORDER BY version`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var vs []int
		for rows.Next() {
			var v int
			var at int64
			if err := rows.Scan(&v, &at); err != nil {
				t.Fatal(err)
			}
			if at < time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli() {
				t.Fatalf("migration %d applied_at %d is not Unix milliseconds", v, at)
			}
			vs = append(vs, v)
		}
		return vs
	}
	want := []int{}
	for i := range ms {
		want = append(want, i+1)
	}

	// The template is built by Open starting from an empty file.
	d := openSeeded(t, dir, Options{})
	if got := versions(d); !slices.Equal(got, want) {
		t.Fatalf("versions = %v, want %v", got, want)
	}
	if err := d.CreateUser(t.Context(), store.User{ID: "u1", Name: "a", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	d.Close()

	// Reopening applies nothing again and keeps the data.
	d = openAt(t, dir, Options{})
	if got := versions(d); !slices.Equal(got, want) {
		t.Fatalf("versions after reopen = %v, want %v", got, want)
	}
	if _, err := d.GetUser(t.Context(), "u1"); err != nil {
		t.Fatal(err)
	}
	// A database migrated by a newer binary is refused.
	if _, err := d.sqldb.ExecContext(t.Context(), `INSERT INTO schema_migrations VALUES (?, 1)`, len(ms)+1); err != nil {
		t.Fatal(err)
	}
	d.Close()
	if d, err := Open(t.Context(), filepath.Join(dir, dbName), Options{}); err == nil || !strings.Contains(err.Error(), "newer") {
		if d != nil {
			d.Close()
		}
		t.Fatalf("open newer database: %v", err)
	}
}

func TestOpenRejectsNonFilePaths(t *testing.T) {
	for _, p := range []string{"", ":memory:", "file:x.db", filepath.Join(t.TempDir(), "a?mode=ro")} {
		if d, err := Open(t.Context(), p, Options{}); err == nil {
			d.Close()
			t.Errorf("Open(%q) succeeded", p)
		}
	}
}

// TestSchemaGuards: the schema itself refuses what the Go checks refuse, so
// a bug that bypasses them still cannot redispatch a call, store long text
// or cross users.
func TestSchemaGuards(t *testing.T) {
	d := openSeeded(t, t.TempDir(), Options{})
	defer d.Close()
	ctx := t.Context()
	for _, err := range []error{
		d.CreateUser(ctx, store.User{ID: "u1", Name: "a", CreatedAt: 1}),
		d.CreateUser(ctx, store.User{ID: "u2", Name: "b", CreatedAt: 1}),
		d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d1", UserID: "u1", Name: "n", MachineID: "m", CreatedAt: 1}),
		d.CreateCall(ctx, store.Call{CallID: "c1", UserID: "u1", DeviceID: "d1", SessionID: "s", Tool: "bash",
			RequestHash: []byte("h"), State: store.CallAccepted, SubmittedAt: 1}),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	if ok, err := d.TransitionCall(ctx, "c1", store.CallExpect{States: []store.CallState{store.CallAccepted}},
		store.CallDispatched, store.CallPatch{DispatchedBootID: "b1"}); err != nil || !ok {
		t.Fatal(ok, err)
	}
	raw := func(q string, args ...any) error {
		_, err := d.sqldb.ExecContext(ctx, q, args...)
		return mapErr(err)
	}
	for name, tc := range map[string]struct {
		q    string
		args []any
		want error
	}{
		"boot rewritten":   {`UPDATE calls SET dispatched_boot_id = 'b2' WHERE call_id = 'c1'`, nil, store.ErrInvalid},
		"boot cleared":     {`UPDATE calls SET dispatched_boot_id = NULL, state = 'lost' WHERE call_id = 'c1'`, nil, store.ErrInvalid},
		"long reason":      {`UPDATE calls SET outcome_reason = ? WHERE call_id = 'c1'`, []any{strings.Repeat("é", 129)}, store.ErrInvalid},
		"long fault":       {`UPDATE calls SET fault_code = ? WHERE call_id = 'c1'`, []any{strings.Repeat("x", 257)}, store.ErrInvalid},
		"call other user":  {`UPDATE calls SET user_id = 'u2' WHERE call_id = 'c1'`, nil, store.ErrNotFound},
		"job other user":   {`INSERT INTO jobs (device_id, boot_id, job_id, user_id, state, last_seq) VALUES ('d1', 'b1', 'j1', 'u2', 'running', 1)`, nil, store.ErrNotFound},
		"boot same value":  {`UPDATE calls SET dispatched_boot_id = 'b1' WHERE call_id = 'c1'`, nil, nil},
		"reason 256 bytes": {`UPDATE calls SET outcome_reason = ? WHERE call_id = 'c1'`, []any{strings.Repeat("é", 128)}, nil},
	} {
		if err := raw(tc.q, tc.args...); !errors.Is(err, tc.want) || (tc.want == nil) != (err == nil) {
			t.Errorf("%s: %v, want %v", name, err, tc.want)
		}
	}
	c, err := d.GetCall(ctx, "c1")
	if err != nil || c.DispatchedBootID != "b1" || c.UserID != "u1" || c.State != store.CallDispatched {
		t.Fatalf("call after refused writes: %+v %v", c, err)
	}
}

// TestCheckSettingsBusyTimeout: Open refuses a connection whose busy_timeout
// is not the configured one.
func TestCheckSettingsBusyTimeout(t *testing.T) {
	d := openSeeded(t, t.TempDir(), Options{BusyTimeout: 1234 * time.Millisecond})
	defer d.Close()
	if err := d.checkSettings(t.Context(), 1234*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if err := d.checkSettings(t.Context(), time.Second); err == nil {
		t.Fatal("busy_timeout mismatch accepted")
	}
	if d, err := Open(t.Context(), filepath.Join(t.TempDir(), dbName), Options{BusyTimeout: time.Microsecond}); err == nil {
		d.Close()
		t.Fatal("sub-millisecond busy timeout accepted")
	}
}

func TestMachineOwnershipMigrationRetiresLegacyIdentities(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	_, raw := migrationDB(t, 4)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := raw.ExecContext(ctx, `
 INSERT INTO users(id,name,created_at) VALUES ('legacy','admin',1);
 INSERT INTO users(id,name,created_at,email,role) VALUES ('web','web',1,'web@example.com','user');
 INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES
     ('legacy-device','legacy','desk','machine',1),('web-device','web','desk','machine',1);
 INSERT INTO workers(id,user_id,name,machine_id,created_at) VALUES
     ('legacy-worker','legacy','desk','machine',1),('web-worker','web','desk','machine',1);
 INSERT INTO enroll_tokens(id,user_id,token_hash,kinds,created_at,expires_at,used_at) VALUES
     ('unused','legacy',X'01','device',1,100,NULL),
     ('used','legacy',X'02','device',1,100,2),
     ('web','web',X'03','device',1,100,NULL);`)
	must(err)
	type credential struct {
		kind         store.PrincipalKind
		owner, token string
	}
	var credentials []credential
	for _, kind := range []store.PrincipalKind{store.KindDevice, store.KindWorker} {
		for _, owner := range []string{"legacy", "web"} {
			id := owner + "-" + string(kind)
			token, err := auth.NewToken()
			must(err)
			_, err = raw.ExecContext(ctx, `INSERT INTO credentials(id,principal_kind,principal_id,token_hash,created_at) VALUES (?,?,?,?,1)`,
				id, kind, id, auth.HashToken(token))
			must(err)
			credentials = append(credentials, credential{kind, owner, token})
		}
	}
	db, err := migrateThrough(ctx, raw, 9)
	must(err)
	st := retirementStore{DB: db}
	var u store.User
	err = raw.QueryRowContext(ctx, `SELECT email, role, name FROM users WHERE id = 'legacy'`).
		Scan(nullStr{&u.Email}, nullStr{(*string)(&u.Role)}, &u.Name)
	if err != nil || u.Email != "" || u.Role != "" || u.Name != "admin" {
		t.Fatalf("legacy user: %+v %v", u, err)
	}
	a := auth.NewAuthenticator(st, auth.Options{})
	for _, c := range credentials {
		id, err := st.GetIdentity(ctx, c.kind, c.owner+"-"+string(c.kind))
		must(err)
		rec, err := st.LookupCredential(ctx, auth.HashToken(c.token))
		must(err)
		req := httptest.NewRequest(http.MethodGet, "/v1/whoami", nil)
		req.Header.Set("Authorization", "Bearer "+c.token)
		principal, err := a.Authenticate(ctx, req)
		if c.owner == "legacy" {
			if id.DeletedAt == 0 || !rec.Revoked() || !errors.Is(err, auth.ErrRevoked) {
				t.Fatalf("legacy %s still available: deleted=%d revoked=%v error=%v", c.kind, id.DeletedAt, rec.Revoked(), err)
			}
		} else if id.DeletedAt != 0 || rec.Revoked() || err != nil || principal.UserID != c.owner {
			t.Fatalf("Web %s: deleted=%d revoked=%v error=%v", c.kind, id.DeletedAt, rec.Revoked(), err)
		}
	}
	rows, err := st.q.QueryContext(ctx, `SELECT id FROM enroll_tokens ORDER BY id`)
	must(err)
	tokens, err := collect(rows, func(s scanner) (string, error) {
		var id string
		err := s.Scan(&id)
		return id, err
	})
	must(err)
	if len(tokens) != 2 || tokens[0] != "used" || tokens[1] != "web" {
		t.Fatalf("remaining token rows = %v", tokens)
	}
	var super string
	if err = raw.QueryRowContext(ctx, `SELECT id FROM users WHERE role = 'super'`).Scan(&super); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("unexpected super user: %v", err)
	}
}

// retirementStore supplies the identity fields used by authentication
// from the version 9 schema. Credential lookup and authentication run
// through their production implementations.
type retirementStore struct{ *DB }

func (s retirementStore) GetIdentity(ctx context.Context, kind store.PrincipalKind, id string) (store.Identity, error) {
	table, err := identityTable(kind)
	if err != nil {
		return store.Identity{}, err
	}
	out := store.Identity{Kind: kind, ID: id}
	err = s.q.QueryRow(ctx, `SELECT user_id, name, machine_id, deleted_at FROM `+table+` WHERE id = ?`, id).
		Scan(&out.UserID, &out.Name, &out.MachineID, nullInt{&out.DeletedAt})
	return out, mapErr(err)
}

// migrateWithIdentities applies the migrations before the identity name
// keys, inserts the given devices (id, name, deleted_at or 0) of user u,
// and applies the name key migration on that database.
func migrateWithIdentities(t *testing.T, devices [][3]any) (*sql.DB, error) {
	t.Helper()
	ctx := t.Context()
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	const before = 24 // 0025 adds the name keys
	if !strings.Contains(ms[before].name, "identity_name_keys") {
		t.Fatalf("migration %d is %s", before+1, ms[before].name)
	}
	_, raw := migrationDB(t, before)
	if _, err := raw.ExecContext(ctx, `INSERT INTO users(id,name,created_at) VALUES('u','user',1)`); err != nil {
		t.Fatal(err)
	}
	for _, d := range devices {
		if _, err := raw.ExecContext(ctx, `INSERT INTO devices(id,user_id,name,machine_id,created_at,deleted_at) VALUES(?,'u',?,'m',1,NULLIF(?,0))`,
			d[0], d[1], d[2]); err != nil {
			t.Fatal(err)
		}
	}
	_, err = migrateThrough(ctx, raw, before+1)
	return raw, err
}

// The name key migration fills name_key for existing rows, deleted ones
// included, so lookups ignore case at once.
func TestIdentityNameKeyMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	raw, err := migrateWithIdentities(t, [][3]any{{"live", "Desk-1", 0}, {"gone", "desk-1", 5}})
	if err != nil {
		t.Fatal(err)
	}
	var got store.Identity
	err = raw.QueryRowContext(ctx, `SELECT id, name FROM devices WHERE user_id = 'u' AND name_key = ? AND deleted_at IS NULL`,
		store.IdentityNameKey("DESK-1")).Scan(&got.ID, &got.Name)
	if err != nil || got.ID != "live" || got.Name != "Desk-1" {
		t.Fatalf("lookup after migration: %+v, %v", got, err)
	}
	var keys []string
	rows, err := raw.QueryContext(ctx, `SELECT name_key FROM devices ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			t.Fatal(err)
		}
		keys = append(keys, k)
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(keys, []string{"desk-1", "desk-1"}) {
		t.Fatalf("name keys = %q", keys)
	}
	if _, err := raw.ExecContext(ctx, `INSERT INTO devices(id,user_id,name,machine_id,created_at,name_key)
		VALUES('new','u','DESK-1','m',9,?)`, store.IdentityNameKey("DESK-1")); !errors.Is(mapErr(err), store.ErrExists) {
		t.Fatalf("name differing in case only: %v", err)
	}
	// The triggers keep the key equal to lower(name) for writers that
	// bypass CreateIdentity.
	for _, stmt := range []string{
		`INSERT INTO devices(id,user_id,name,machine_id,created_at,name_key) VALUES('x','u','Other','m',1,'Other')`,
		`INSERT INTO devices(id,user_id,name,machine_id,created_at) VALUES('x','u','other','m',1)`,
		`INSERT INTO workers(id,user_id,name,machine_id,created_at,name_key) VALUES('x','u','Other','m',1,'x')`,
		`UPDATE devices SET name = 'Renamed' WHERE id = 'live'`,
		`UPDATE devices SET name_key = 'x' WHERE id = 'gone'`,
	} {
		if _, err := raw.ExecContext(ctx, stmt); err == nil || !strings.Contains(err.Error(), "name_key must be lower(name)") {
			t.Errorf("%s: %v", stmt, err)
		}
	}
}

// Two live identities whose names differ only in case cannot both keep
// their names: the migration fails, says which and how to fix it, and
// leaves the schema as it was.
func TestIdentityNameKeyMigrationRefusesCollisions(t *testing.T) {
	t.Parallel()
	_, err := migrateWithIdentities(t, [][3]any{{"a", "Box", 0}, {"b", "box", 0}, {"c", "BOX", 7}, {"d", "other", 0}})
	if err == nil {
		t.Fatal("migration accepted two live names differing only in case")
	}
	// The error names the migration, the colliding live names and their
	// owner, and what to run; a deleted identity is not listed.
	for _, want := range []string{"0025_identity_name_keys.sql", "devices Box, box of user", "circus server device revoke --user <email> <name>"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error lacks %q: %v", want, err)
		}
	}
	if strings.Contains(err.Error(), "BOX") || strings.Contains(err.Error(), "other") {
		t.Fatalf("error lists more than the collision: %v", err)
	}
}
