package sqlite

import (
	"context"
	"database/sql/driver"
	"reflect"
	"sync"
)

// Prepared statement cache.
//
// modernc.org/sqlite prepares a statement's SQL text again for every Exec
// and Query on a connection, and for the store's hot statements (the
// session read above all, a long column list with subqueries) SQLite's
// parser costs more than running the statement. Each connection therefore
// keeps the statements registered with fixedSQL prepared once it has run
// them twice, and runs them again from there. Waiting for the second use
// keeps the memory of a prepared statement (some 20-90 KB) off
// connections that run a text once: a test opens many short-lived
// databases at a time, production one long-lived connection.
//
// Only registered texts are cached: they are fixed at package
// initialization, so the cache of a connection is bounded by the registry
// and dynamically built SQL (IN lists, savepoint names) is never kept. A
// registered text must be a single statement: the driver keeps nothing
// prepared for a script.
//
// A cached statement serves one call at a time: it is in use from the call
// until the call returns, or until its rows are closed for a query. A call
// for a text whose statement is in use (a query of the same text while
// iterating its rows, say) runs uncached, as every statement did before.
// A statement whose run or rows fail is closed and dropped, so an error
// (a statement left in an unknown state, an interrupt) never stays in the
// cache; the next call prepares it again. A failed prepare caches nothing.
//
// SQLite re-prepares a statement whose schema changed since it was
// prepared (sqlite3_prepare_v2), so statements prepared before a migration
// stay correct after it.

// cacheable holds the texts registered with fixedSQL. It is written only
// while the package's variables are initialized, and read-only after.
var cacheable = map[string]struct{}{}

// fixedSQL registers query, the fixed text of a single statement, for
// every connection to keep prepared, and returns it. Call it only in the
// initializer of a package-level variable.
func fixedSQL(query string) string {
	cacheable[query] = struct{}{}
	return query
}

// stmtCacheLimit bounds the statements one connection keeps prepared; past
// it, further texts run uncached. The registry stays below it (see
// TestStmtCacheRegistry), so it only guards against a registry that grew
// unnoticed.
const stmtCacheLimit = 64

// cachedStmt is what the cache uses of a modernc.org/sqlite statement.
type cachedStmt interface {
	driver.Stmt
	driver.StmtExecContext
	driver.StmtQueryContext
}

type stmtEntry struct {
	stmt  cachedStmt
	inUse bool
}

// stmtCache is a connection's prepared statements by text. database/sql
// uses a connection from one goroutine at a time; the mutex keeps the
// cache consistent regardless.
type stmtCache struct {
	mu    sync.Mutex
	stmts map[string]*stmtEntry
	// seen holds the registered texts run once, uncached: a statement is
	// cached on its second use, so a short-lived connection (a test's)
	// keeps no memory for the statements it runs once.
	seen map[string]bool
	// prepares counts the statements prepared for the cache, for tests.
	prepares int
}

// take returns the entry for query marked in use, preparing it on its
// second use, or nil when query runs uncached: it is not registered, this
// is its first use, its statement is in use, or the cache is full. A
// failed prepare returns its error and caches nothing.
func (c *trackedConn) take(ctx context.Context, query string) (*stmtEntry, error) {
	if _, ok := cacheable[query]; !ok {
		return nil, nil
	}
	sc := &c.stmts
	sc.mu.Lock()
	defer sc.mu.Unlock()
	if e, ok := sc.stmts[query]; ok {
		if e.inUse {
			return nil, nil
		}
		e.inUse = true
		return e, nil
	}
	if !sc.seen[query] {
		if sc.seen == nil {
			sc.seen = map[string]bool{}
		}
		sc.seen[query] = true
		return nil, nil
	}
	if len(sc.stmts) >= stmtCacheLimit {
		return nil, nil
	}
	ds, err := c.driverConn.PrepareContext(ctx, query)
	if err != nil {
		return nil, err
	}
	s, ok := ds.(cachedStmt)
	if !ok {
		// Not a statement the cache can run: run it once, uncached.
		_ = ds.Close()
		return nil, nil
	}
	sc.prepares++
	e := &stmtEntry{stmt: s, inUse: true}
	if sc.stmts == nil {
		sc.stmts = map[string]*stmtEntry{}
	}
	sc.stmts[query] = e
	return e, nil
}

// done ends a use of e; a failed use closes and drops its statement.
func (c *trackedConn) done(query string, e *stmtEntry, failed bool) {
	sc := &c.stmts
	sc.mu.Lock()
	if !failed {
		e.inUse = false
		sc.mu.Unlock()
		return
	}
	if sc.stmts[query] == e {
		delete(sc.stmts, query)
	}
	sc.mu.Unlock()
	_ = e.stmt.Close()
}

// closeStmts closes every cached statement, before the connection closes:
// a statement left open would keep the database open after Close (see
// trackedConn.Close). database/sql closes a connection only once nothing
// uses it, so no rows of a cached statement are open then.
func (c *trackedConn) closeStmts() {
	sc := &c.stmts
	sc.mu.Lock()
	stmts := sc.stmts
	sc.stmts = nil
	sc.mu.Unlock()
	for _, e := range stmts {
		_ = e.stmt.Close()
	}
}

func (c *trackedConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	e, err := c.take(ctx, query)
	if err != nil {
		return nil, err
	}
	if e == nil {
		return c.driverConn.ExecContext(ctx, query, args)
	}
	r, err := e.stmt.ExecContext(ctx, args)
	c.done(query, e, err != nil)
	return r, err
}

func (c *trackedConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	e, err := c.take(ctx, query)
	if err != nil {
		return nil, err
	}
	if e == nil {
		return c.driverConn.QueryContext(ctx, query, args)
	}
	rows, err := e.stmt.QueryContext(ctx, args)
	if err != nil {
		c.done(query, e, true)
		return nil, err
	}
	return &cachedRows{Rows: rows, conn: c, query: query, entry: e}, nil
}

// cachedRows are the rows of a cached statement, which stays in use until
// they are closed. It forwards the column type interfaces the driver's
// rows implement.
type cachedRows struct {
	driver.Rows
	conn   *trackedConn
	query  string
	entry  *stmtEntry
	closed bool
}

var (
	_ driver.RowsColumnTypeDatabaseTypeName = (*cachedRows)(nil)
	_ driver.RowsColumnTypeLength           = (*cachedRows)(nil)
	_ driver.RowsColumnTypeNullable         = (*cachedRows)(nil)
	_ driver.RowsColumnTypePrecisionScale   = (*cachedRows)(nil)
	_ driver.RowsColumnTypeScanType         = (*cachedRows)(nil)
)

func (r *cachedRows) Close() error {
	if r.closed {
		return nil
	}
	r.closed = true
	err := r.Rows.Close()
	r.conn.done(r.query, r.entry, err != nil)
	return err
}

func (r *cachedRows) ColumnTypeDatabaseTypeName(i int) string {
	if t, ok := r.Rows.(driver.RowsColumnTypeDatabaseTypeName); ok {
		return t.ColumnTypeDatabaseTypeName(i)
	}
	return ""
}

func (r *cachedRows) ColumnTypeLength(i int) (int64, bool) {
	if t, ok := r.Rows.(driver.RowsColumnTypeLength); ok {
		return t.ColumnTypeLength(i)
	}
	return 0, false
}

func (r *cachedRows) ColumnTypeNullable(i int) (bool, bool) {
	if t, ok := r.Rows.(driver.RowsColumnTypeNullable); ok {
		return t.ColumnTypeNullable(i)
	}
	return false, false
}

func (r *cachedRows) ColumnTypePrecisionScale(i int) (int64, int64, bool) {
	if t, ok := r.Rows.(driver.RowsColumnTypePrecisionScale); ok {
		return t.ColumnTypePrecisionScale(i)
	}
	return 0, 0, false
}

func (r *cachedRows) ColumnTypeScanType(i int) reflect.Type {
	if t, ok := r.Rows.(driver.RowsColumnTypeScanType); ok {
		return t.ColumnTypeScanType(i)
	}
	return reflect.TypeFor[any]()
}
