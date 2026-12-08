// Package sqlite implements store.Store on SQLite through modernc.org/sqlite
// (pure Go, no cgo).
//
// Every connection runs in WAL mode with synchronous=FULL, foreign_keys=ON
// and a busy_timeout. FULL makes each commit durable before Tx returns: if a
// "dispatched" row were lost on power failure while the daemon also
// restarted, the call could be sent to the new boot and run twice. The pool holds a single connection, so the process is the single
// writer; transactions begin IMMEDIATE, so a second process on the same file
// (for example "circus server enroll-token create") waits for the write lock
// up to the busy timeout instead of failing mid-transaction. Lock timeouts
// surface as store.ErrBusy.
//
// The schema lives in embedded, ordered migrations (migrations/NNNN_*.sql)
// recorded in schema_migrations. Open applies the pending ones and refuses a
// database migrated by a newer binary.
package sqlite

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	msqlite "modernc.org/sqlite"

	"github.com/EricWvi/circus/internal/store"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

// Options configures Open.
type Options struct {
	// BusyTimeout bounds how long a statement waits for a lock held by
	// another connection before failing with store.ErrBusy. Zero means five
	// seconds.
	BusyTimeout time.Duration
}

// DB is the SQLite store. Its Ops methods each run as one transaction.
type DB struct {
	ops
	sqldb *sql.DB
	conns *connTracker
	// closeWait bounds how long Close waits for connections still in use.
	closeWait time.Duration
	// afterDeleteChunk, set only by this package's tests on their own
	// handle, runs between DeleteSession's transactions; an error stops the
	// delete there, as a crash would.
	afterDeleteChunk func() error
	// afterLedgerChunk, likewise, runs between the transactions that delete
	// invisible ledger rows.
	afterLedgerChunk func() error
	// afterChangesetChunk, likewise, gets the rows each transaction that
	// deletes a deleted project's changesets removed.
	afterChangesetChunk func(rows int)
}

var _ store.Store = (*DB)(nil)

// Open opens or creates the database file at path and migrates it.
func Open(ctx context.Context, path string, opts Options) (*DB, error) {
	if path == "" || strings.ContainsAny(path, "?#") || strings.HasPrefix(path, "file:") || path == ":memory:" {
		return nil, fmt.Errorf("sqlite: unsupported database path %q", path)
	}
	busy := opts.BusyTimeout
	if busy == 0 {
		busy = 5 * time.Second
	}
	if busy < time.Millisecond {
		return nil, fmt.Errorf("sqlite: busy timeout %v is below 1ms", busy)
	}
	dsn := path + "?_pragma=busy_timeout(" + strconv.FormatInt(busy.Milliseconds(), 10) + ")" +
		"&_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_txlock=immediate"
	connector, err := msqlite.NewConnector(dsn)
	if err != nil {
		return nil, fmt.Errorf("sqlite: open %s: %w", path, err)
	}
	conns := newConnTracker(connector)
	sqldb := sql.OpenDB(conns)
	sqldb.SetMaxOpenConns(1)
	sqldb.SetMaxIdleConns(1)
	sqldb.SetConnMaxLifetime(0)
	sqldb.SetConnMaxIdleTime(0)
	d := &DB{sqldb: sqldb, conns: conns, closeWait: busy + closeGrace}
	d.ops = ops{q: poolQuerier{d}, db: d}
	if err := d.checkSettings(ctx, busy); err != nil {
		return nil, errors.Join(err, d.Close())
	}
	if err := d.migrate(ctx); err != nil {
		return nil, errors.Join(err, d.Close())
	}
	return d, nil
}

// closeGrace is how much longer than the busy timeout Close waits for a
// statement still running when it is called.
const closeGrace = 5 * time.Second

// Close closes the database and returns once the driver has closed every
// connection, so nothing touches the database files afterwards; see
// connTracker. A connection still in use by a caller delays Close until
// the caller releases it, for at most closeWait; Close then reports it.
func (d *DB) Close() error { return d.conns.closeDB(d.sqldb, d.closeWait) }

// Tx implements store.Store. It is serializable: BEGIN IMMEDIATE takes the
// database's single write lock before fn runs, so the transactions of every
// handle and process on the file run one at a time.
func (d *DB) Tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	return d.transaction(ctx, nil, fn)
}

func (d *DB) ReadTx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	return d.transaction(ctx, &sql.TxOptions{ReadOnly: true}, fn)
}

func (d *DB) transaction(ctx context.Context, opts *sql.TxOptions, fn func(context.Context, store.Ops) error) (err error) {
	if err := store.CheckOutsideTx(ctx, d); err != nil {
		return err // a nested Tx would wait for this connection forever
	}
	tx, err := d.sqldb.BeginTx(ctx, opts)
	if err != nil {
		return mapErr(err)
	}
	txCtx, exit := store.EnterTx(ctx, d)
	defer exit()
	done := false
	defer func() {
		if !done {
			// fn panicked.
			_ = tx.Rollback()
		}
	}()
	err = fn(txCtx, &ops{q: txQuerier{tx}})
	done = true
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	return mapErr(tx.Commit())
}

// settings are the per-connection pragmas Open requires.
type settings struct {
	JournalMode string
	Synchronous int // 2 = FULL
	ForeignKeys int
	BusyTimeout int // milliseconds
}

func readSettings(ctx context.Context, q querier) (settings, error) {
	var s settings
	for _, p := range []struct {
		name string
		dst  any
	}{
		{"journal_mode", &s.JournalMode},
		{"synchronous", &s.Synchronous},
		{"foreign_keys", &s.ForeignKeys},
		{"busy_timeout", &s.BusyTimeout},
	} {
		if err := q.QueryRow(ctx, "PRAGMA "+p.name).Scan(p.dst); err != nil {
			return s, fmt.Errorf("sqlite: read pragma %s: %w", p.name, mapErr(err))
		}
	}
	return s, nil
}

func (d *DB) checkSettings(ctx context.Context, busy time.Duration) error {
	s, err := readSettings(ctx, d.q)
	if err != nil {
		return err
	}
	if !strings.EqualFold(s.JournalMode, "wal") || s.Synchronous != 2 || s.ForeignKeys != 1 ||
		int64(s.BusyTimeout) != busy.Milliseconds() {
		return fmt.Errorf("sqlite: connection settings not in effect: %+v", s)
	}
	return nil
}

type migration struct {
	version int
	name    string
	sql     string
}

// Embedded migrations are immutable and shared by every database opened
// in this process.
var migrations = sync.OnceValues(func() ([]migration, error) {
	entries, err := fs.ReadDir(migrationFS, "migrations")
	if err != nil {
		return nil, err
	}
	var ms []migration
	for _, e := range entries {
		num, _, ok := strings.Cut(e.Name(), "_")
		v, err := strconv.Atoi(num)
		if !ok || err != nil || v != len(ms)+1 {
			return nil, fmt.Errorf("sqlite: migration %s out of sequence", e.Name())
		}
		body, err := migrationFS.ReadFile(path.Join("migrations", e.Name()))
		if err != nil {
			return nil, err
		}
		ms = append(ms, migration{version: v, name: e.Name(), sql: string(body)})
	}
	return ms, nil
})

func (d *DB) migrate(ctx context.Context) error {
	ms, err := migrations()
	if err != nil {
		return err
	}
	if len(ms) == 0 {
		return errors.New("sqlite: no migrations embedded")
	}
	return d.migrateSchema(ctx, ms)
}

func (d *DB) migrateSchema(ctx context.Context, ms []migration) error {
	latest, start := len(ms), 0
	for _, version := range []int{38, 55} {
		if version > latest {
			break
		}
		end := version - 1
		var current int
		if err := d.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			q := tx.(*ops).q
			if err := applyMigrations(ctx, q, latest, ms[start:end]); err != nil {
				return err
			}
			return mapErr(q.QueryRow(ctx, `SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&current))
		}); err != nil {
			return err
		}
		if current < version {
			if err := d.rebuildSchema(ctx, ms[end], latest); err != nil {
				return err
			}
		}
		start = version
	}
	if start == latest {
		return nil
	}
	return d.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		return applyMigrations(ctx, tx.(*ops).q, latest, ms[start:])
	})
}

func (d *DB) rebuildSchema(ctx context.Context, m migration, latest int) (err error) {
	// Rebuilding a referenced table requires disabling foreign keys before
	// BEGIN. Pin the setting and the transaction to the same connection.
	conn, err := d.sqldb.Conn(ctx)
	if err != nil {
		return mapErr(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "PRAGMA foreign_keys = OFF"); err != nil {
		return mapErr(err)
	}
	defer func() {
		_, restoreErr := conn.ExecContext(context.WithoutCancel(ctx), "PRAGMA foreign_keys = ON")
		if restoreErr != nil {
			// Discard a connection whose foreign-key enforcement is unknown.
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			err = errors.Join(err, mapErr(restoreErr))
		}
	}()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return mapErr(err)
	}
	defer tx.Rollback()
	if err := applyMigrations(ctx, txQuerier{tx}, latest, []migration{m}); err != nil {
		return err
	}
	var violations bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)").Scan(&violations); err != nil {
		return mapErr(err)
	}
	if violations {
		return errors.New("sqlite: foreign key violation after rebuilding tables")
	}
	return mapErr(tx.Commit())
}

func applyMigrations(ctx context.Context, q querier, latest int, ms []migration) error {
	if _, err := q.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
			version    INTEGER PRIMARY KEY,
			applied_at INTEGER NOT NULL
		) STRICT`); err != nil {
		return fmt.Errorf("sqlite: create schema_migrations: %w", mapErr(err))
	}
	var current int
	if err := q.QueryRow(ctx, `SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&current); err != nil {
		return mapErr(err)
	}
	if current > latest {
		return fmt.Errorf("sqlite: database schema version %d is newer than this binary's %d", current, latest)
	}
	for _, m := range ms {
		if m.version <= current {
			continue
		}
		if check := migrationChecks[m.version]; check != nil {
			if err := check(ctx, q); err != nil {
				return fmt.Errorf("sqlite: migration %s cannot be applied: %w", m.name, err)
			}
		}
		if _, err := q.ExecContext(ctx, m.sql); err != nil {
			return fmt.Errorf("sqlite: apply migration %s: %w", m.name, mapErr(err))
		}
		if m.version == 50 {
			if err := backfillDisplayNames(ctx, q); err != nil {
				return fmt.Errorf("sqlite: backfill display names: %w", err)
			}
			if err := backfillSessionNames(ctx, q); err != nil {
				return fmt.Errorf("sqlite: backfill session names: %w", err)
			}
		}
		if _, err := q.ExecContext(ctx, `INSERT INTO schema_migrations (version, applied_at)
				VALUES (?, CAST(unixepoch('subsec') * 1000 AS INTEGER))`, m.version); err != nil {
			return fmt.Errorf("sqlite: record migration %s: %w", m.name, mapErr(err))
		}
	}
	return nil
}

// migrationChecks run before the migration of their version, in its
// transaction, and refuse it with an error that says what to fix.
var migrationChecks = map[int]func(context.Context, querier) error{
	25: identityNameCollisions,
}

// identityNameCollisions refuses the migration that makes identity names
// unique ignoring ASCII case while a user has live devices, or live
// workers, whose names differ only in case. The error lists each such
// group with its owner and says how to free the names.
func identityNameCollisions(ctx context.Context, q querier) error {
	var groups []string
	for _, kind := range []string{"device", "worker"} {
		rows, err := q.QueryContext(ctx, `SELECT COALESCE(u.email, u.name, m.user_id), group_concat(m.name, ', ')
			FROM `+kind+`s m LEFT JOIN users u ON u.id = m.user_id
			WHERE m.deleted_at IS NULL GROUP BY m.user_id, lower(m.name) HAVING count(*) > 1
			ORDER BY 1, 2`)
		if err != nil {
			return mapErr(err)
		}
		for rows.Next() {
			var owner, names string
			if err := rows.Scan(&owner, &names); err != nil {
				rows.Close()
				return mapErr(err)
			}
			groups = append(groups, fmt.Sprintf("%ss %s of %s", kind, names, owner))
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			return mapErr(err)
		}
	}
	if len(groups) == 0 {
		return nil
	}
	return fmt.Errorf("names of live devices, and of live workers, must differ in more than letter case, but these do not: %s. "+
		"With the circus release this database last ran with, revoke all but one of each group "+
		"(`circus server device revoke --user <email> <name>` or `circus server worker revoke ...`), then start this one again",
		strings.Join(groups, "; "))
}

// SQLite primary result codes and the extended constraint codes mapErr
// distinguishes.
const (
	codeBusy             = 5
	codeLocked           = 6
	codeConstraint       = 19
	codeConstraintFK     = 787
	codeConstraintPK     = 1555
	codeConstraintUnique = 2067
)

// mapErr turns driver errors into store sentinels, keeping the driver's
// message but not its type.
func mapErr(err error) error {
	if err == nil {
		return nil
	}
	var se *msqlite.Error
	if !errors.As(err, &se) {
		if errors.Is(err, sql.ErrNoRows) {
			return store.ErrNotFound
		}
		return err
	}
	switch code := se.Code(); {
	case code&0xff == 13: // SQLITE_FULL
		return fmt.Errorf("%w: %s", store.ErrDiskFull, se.Error())
	case code&0xff == codeBusy || code&0xff == codeLocked:
		return fmt.Errorf("%w: %s", store.ErrBusy, se.Error())
	case code == codeConstraintPK || code == codeConstraintUnique:
		return fmt.Errorf("%w: %s", store.ErrExists, se.Error())
	case code == codeConstraintFK:
		return fmt.Errorf("%w: referenced row missing: %s", store.ErrNotFound, se.Error())
	case code&0xff == codeConstraint:
		return fmt.Errorf("%w: %s", store.ErrInvalid, se.Error())
	}
	return fmt.Errorf("sqlite: %s", se.Error())
}
