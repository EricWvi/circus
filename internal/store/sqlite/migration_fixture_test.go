package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	"github.com/EricWvi/circus/internal/testutil/dbtemplate"
)

// Build each empty schema once, on demand, from the preceding checkpoint.
// Each test inserts its own legacy rows before running the migration under test.
var migrationTemplates = func() map[int]*dbtemplate.Template {
	templates := make(map[int]*dbtemplate.Template)
	var previous *dbtemplate.Template
	for _, version := range []int{4, 9, 10, 13, 18, 24, 29, 30, 35, 36, 37, 44, 49, 51, 67} {
		build := func(path string) error {
			raw, err := sql.Open("sqlite", path+"?_pragma=foreign_keys(1)")
			if err != nil {
				return err
			}
			raw.SetMaxOpenConns(1)
			_, err = migrateThrough(context.Background(), raw, version)
			return errors.Join(err, raw.Close())
		}
		if previous == nil {
			previous = dbtemplate.New(build)
		} else {
			previous = previous.Derive(build)
		}
		templates[version] = previous
	}
	return templates
}()

func migrationDB(t *testing.T, version int) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), dbName)
	tp := migrationTemplates[version]
	if tp == nil {
		t.Fatalf("no migration template for version %d", version)
	}
	tp.Seed(t, path)
	return path, mustOpenSQL(t, path+"?_pragma=foreign_keys(1)")
}

// migrateThrough runs the production migrator on a historical schema.
// Assertions against that schema use the columns available in that version.
func migrateThrough(ctx context.Context, raw *sql.DB, version int) (*DB, error) {
	ms, err := migrations()
	if err != nil {
		return nil, err
	}
	d := &DB{sqldb: raw}
	d.ops = ops{q: poolQuerier{d}, db: d}
	return d, d.migrateSchema(ctx, ms[:version])
}

func mustOpenSQL(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	raw, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	raw.SetMaxOpenConns(1)
	return raw
}
