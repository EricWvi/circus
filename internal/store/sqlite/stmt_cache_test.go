package sqlite

import (
	"context"
	"database/sql/driver"
	"errors"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// cacheState is what a connection's statement cache holds: its texts by
// whether they are in use, and how many statements it has prepared.
type cacheState struct {
	inUse    map[string]bool
	seen     map[string]bool
	prepares int
}

// cacheOf reads the statement cache of d's one connection; the connection
// must be idle.
func cacheOf(t *testing.T, d *DB) cacheState {
	t.Helper()
	conn, err := d.sqldb.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var st cacheState
	if err := conn.Raw(func(dc any) error {
		c := dc.(*trackedConn)
		c.stmts.mu.Lock()
		defer c.stmts.mu.Unlock()
		st.inUse = map[string]bool{}
		for q, e := range c.stmts.stmts {
			st.inUse[q] = e.inUse
		}
		st.seen = map[string]bool{}
		for q := range c.stmts.seen {
			st.seen[q] = true
		}
		st.prepares = c.stmts.prepares
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return st
}

// stmtCacheDB is a migrated database with session s, its statement cache
// empty.
func stmtCacheDB(t *testing.T) *DB {
	t.Helper()
	d := seedSessionBatch(t, store.Session{ID: "s"})
	// Drop what seeding cached, so each test counts its own prepares.
	conn, err := d.sqldb.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.Raw(func(dc any) error {
		c := dc.(*trackedConn)
		c.closeStmts()
		c.stmts.seen, c.stmts.prepares = nil, 0
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return d
}

// Every registered text is a single statement (the driver keeps nothing
// prepared for a script), and the registry fits in a connection's cache.
func TestStmtCacheRegistry(t *testing.T) {
	if len(cacheable) == 0 || len(cacheable) > stmtCacheLimit {
		t.Fatalf("%d registered statements, limit %d", len(cacheable), stmtCacheLimit)
	}
	for q := range cacheable {
		if strings.Contains(q, ";") {
			t.Errorf("registered text is not one statement: %q", q)
		}
	}
}

// A registered statement runs uncached once, is prepared on its second
// use on a connection and run again from the cache; other texts are never
// cached.
func TestStmtCacheReuses(t *testing.T) {
	d := stmtCacheDB(t)
	ctx := t.Context()
	if _, err := d.GetSession(ctx, "s", 1); err != nil {
		t.Fatal(err)
	}
	if st := cacheOf(t, d); len(st.inUse) != 0 || st.prepares != 0 {
		t.Fatalf("cache %+v after one session read", st)
	}
	for range 2 {
		if _, err := d.GetSession(ctx, "s", 1); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err := d.sqldb.QueryRowContext(ctx, "SELECT COUNT(*) FROM sessions").Scan(&n); err != nil || n != 1 {
		t.Fatalf("count %d, %v", n, err)
	}
	st := cacheOf(t, d)
	if inUse, ok := st.inUse[getSessionSQL]; !ok || inUse || st.prepares != 1 || len(st.inUse) != 1 {
		t.Fatalf("cache %+v after three session reads and an unregistered query", st)
	}
}

// A query of a registered text while the rows of an earlier one are still
// open runs uncached and does not disturb those rows.
func TestStmtCacheInUseRunsUncached(t *testing.T) {
	d := seedSessionBatch(t, store.Session{ID: "a"}, store.Session{ID: "b"})
	ctx := t.Context()
	cacheSessionRead(t, d)
	prepared := cacheOf(t, d).prepares
	err := d.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		q := tx.(*ops).q
		outer, err := q.QueryContext(ctx, getSessionSQL, 1, "a")
		if err != nil {
			return err
		}
		defer outer.Close()
		inner, err := scanSession(q.QueryRow(ctx, getSessionSQL, 1, "b"))
		if err != nil || inner.ID != "b" {
			t.Fatalf("inner read %q, %v", inner.ID, err)
		}
		if !outer.Next() {
			t.Fatalf("outer rows ended early: %v", outer.Err())
		}
		got, err := scanSession(outer)
		if err != nil || got.ID != "a" {
			t.Fatalf("outer read %q, %v", got.ID, err)
		}
		return outer.Close()
	})
	if err != nil {
		t.Fatal(err)
	}
	// The outer query ran from the cache, the inner one uncached.
	if st := cacheOf(t, d); st.inUse[getSessionSQL] || st.prepares != prepared {
		t.Fatalf("cache %+v after its rows closed, %d prepared before", st, prepared)
	}
}

// cacheSessionRead reads a session twice, so d's connection has the read
// cached.
func cacheSessionRead(t *testing.T, d *DB) {
	t.Helper()
	before := cacheOf(t, d).prepares
	for range 2 {
		if _, err := d.GetSession(t.Context(), "missing", 1); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("read of a missing session: %v", err)
		}
	}
	if st := cacheOf(t, d); st.prepares > before+1 {
		t.Fatalf("cache %+v: prepared twice", st)
	} else if _, ok := st.inUse[getSessionSQL]; !ok {
		t.Fatalf("cache %+v: session read not cached", st)
	}
}

// A statement whose run fails is dropped and prepared again by the next
// call, which succeeds.
func TestStmtCacheDropsFailedStatement(t *testing.T) {
	d := stmtCacheDB(t)
	ctx := t.Context()
	insert := func(seq int64) error {
		_, err := d.sqldb.ExecContext(ctx, insertEventSQL, "s", seq, 1, "k", nil, []byte("{}"), 2, 0)
		return err
	}
	// The first insert runs uncached; the second is prepared and fails.
	if err := insert(1); err != nil {
		t.Fatal(err)
	}
	if err := insert(1); err == nil {
		t.Fatal("duplicate event inserted")
	}
	if _, ok := cacheOf(t, d).inUse[insertEventSQL]; ok {
		t.Fatal("failed statement kept in the cache")
	}
	if err := insert(2); err != nil {
		t.Fatal(err)
	}
	if st := cacheOf(t, d); st.prepares != 2 || st.inUse[insertEventSQL] {
		t.Fatalf("cache %+v after a failure and a retry", st)
	}
}

// A prepare that fails caches nothing; the next call prepares and caches.
func TestStmtCacheFailedPrepare(t *testing.T) {
	d := stmtCacheDB(t)
	// Seen once, so the next use prepares it.
	if _, err := d.GetSession(t.Context(), "s", 1); err != nil {
		t.Fatal(err)
	}
	conn, err := d.sqldb.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := conn.Raw(func(dc any) error {
		_, err := dc.(*trackedConn).QueryContext(ctx, getSessionSQL, nil)
		return err
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("query with a canceled context: %v", err)
	}
	conn.Close()
	if st := cacheOf(t, d); len(st.inUse) != 0 || st.prepares != 0 {
		t.Fatalf("cache %+v after a failed prepare", st)
	}
	if _, err := d.GetSession(t.Context(), "s", 1); err != nil {
		t.Fatal(err)
	}
	if st := cacheOf(t, d); st.prepares != 1 {
		t.Fatalf("cache %+v after a read", st)
	}
}

// A statement cached before a schema change runs against the new schema.
func TestStmtCacheAfterSchemaChange(t *testing.T) {
	d := stmtCacheDB(t)
	ctx := t.Context()
	cacheSessionRead(t, d)
	if _, err := d.sqldb.ExecContext(ctx, `ALTER TABLE sessions ADD COLUMN stmt_cache_probe INTEGER NOT NULL DEFAULT 0`); err != nil {
		t.Fatal(err)
	}
	if _, err := d.sqldb.ExecContext(ctx, `CREATE INDEX stmt_cache_probe_idx ON sessions (stmt_cache_probe)`); err != nil {
		t.Fatal(err)
	}
	s, err := d.GetSession(ctx, "s", 1)
	if err != nil || s.ID != "s" {
		t.Fatalf("read after a schema change: %q, %v", s.ID, err)
	}
	if st := cacheOf(t, d); st.prepares != 1 {
		t.Fatalf("cache %+v: the statement was not kept", st)
	}
}

// Close closes the cached statements with their connection: SQLite keeps
// a connection with open statements alive after its close, and with it
// the WAL.
func TestStmtCacheClosedWithConnection(t *testing.T) {
	dir := t.TempDir()
	d := openSeeded(t, dir, Options{})
	ctx := t.Context()
	if err := d.CreateUser(ctx, store.User{ID: "u", Name: "User", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	cacheSessionRead(t, d)
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	if !walGone(t, dir) {
		t.Fatal("the WAL outlived Close: a cached statement kept the connection open")
	}
}

// Concurrent store calls share the pool's connection and its cache.
func TestStmtCacheConcurrent(t *testing.T) {
	d := seedSessionBatch(t, store.Session{ID: "a"}, store.Session{ID: "b"})
	ctx := t.Context()
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := range 8 {
		wg.Go(func() {
			id := []string{"a", "b"}[i%2]
			for range 20 {
				s, err := d.GetSession(ctx, id, 1)
				if err == nil && s.ID != id {
					err = errors.New("read " + s.ID + ", want " + id)
				}
				if err == nil {
					_, err = d.GetLease(ctx, id)
					if errors.Is(err, store.ErrNotFound) {
						err = nil
					}
				}
				if err != nil {
					errs <- err
					return
				}
			}
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	if st := cacheOf(t, d); st.inUse[getSessionSQL] || st.inUse[getLeaseSQL] {
		t.Fatalf("statements left in use: %+v", st)
	}
}

// countingStmt counts the runs of a cached statement.
type countingStmt struct {
	cachedStmt
	execs, queries atomic.Int64
}

func (s *countingStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	s.execs.Add(1)
	return s.cachedStmt.ExecContext(ctx, args)
}

func (s *countingStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	s.queries.Add(1)
	return s.cachedStmt.QueryContext(ctx, args)
}

// countCached wraps the statement d's connection has cached for query in a
// countingStmt.
func countCached(t *testing.T, d *DB, query string) *countingStmt {
	t.Helper()
	conn, err := d.sqldb.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var cs *countingStmt
	if err := conn.Raw(func(dc any) error {
		c := dc.(*trackedConn)
		c.stmts.mu.Lock()
		defer c.stmts.mu.Unlock()
		e, ok := c.stmts.stmts[query]
		if !ok {
			return errors.New("not cached")
		}
		cs = &countingStmt{cachedStmt: e.stmt}
		e.stmt = cs
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return cs
}

// The third run of a registered query and of a registered exec runs the
// statement the second run cached, once each.
func TestStmtCacheThirdRunUsesCachedStatement(t *testing.T) {
	d := stmtCacheDB(t)
	ctx := t.Context()
	read := func() {
		t.Helper()
		if s, err := d.GetSession(ctx, "s", 1); err != nil || s.ID != "s" {
			t.Fatalf("read %q, %v", s.ID, err)
		}
	}
	write := func() {
		t.Helper()
		if _, err := d.sqldb.ExecContext(ctx, setStateSQL, string(store.SessionIdle), 2, "s"); err != nil {
			t.Fatal(err)
		}
	}
	read()
	read()
	write()
	write()
	query, exec := countCached(t, d, getSessionSQL), countCached(t, d, setStateSQL)
	read()
	write()
	if q, e := query.queries.Load(), exec.execs.Load(); q != 1 || e != 1 {
		t.Fatalf("third runs used the cached query %d times and the cached exec %d times, want 1 each", q, e)
	}
	if st := cacheOf(t, d); st.prepares != 2 || st.inUse[getSessionSQL] || st.inUse[setStateSQL] {
		t.Fatalf("cache %+v after three runs of each", st)
	}
}

// Unregistered texts are never cached nor remembered, however often they
// run, whether one text repeated or many distinct ones.
func TestStmtCacheIgnoresUnregisteredText(t *testing.T) {
	d := stmtCacheDB(t)
	ctx := t.Context()
	conn, err := d.sqldb.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		for _, q := range []string{"SAVEPOINT x", "RELEASE x"} {
			if _, err := conn.ExecContext(ctx, q); err != nil {
				t.Fatal(err)
			}
		}
		var n int
		if err := conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM sessions").Scan(&n); err != nil || n != 1 {
			t.Fatalf("count %d, %v", n, err)
		}
	}
	for i := range stmtCacheLimit + 10 {
		var n int
		if err := conn.QueryRowContext(ctx, "SELECT "+strconv.Itoa(i)).Scan(&n); err != nil || n != i {
			t.Fatalf("select %d: %d, %v", i, n, err)
		}
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	if st := cacheOf(t, d); len(st.inUse) != 0 || len(st.seen) != 0 || st.prepares != 0 {
		t.Fatalf("unregistered texts in the cache: %d cached, %d seen, %d prepared", len(st.inUse), len(st.seen), st.prepares)
	}
}
