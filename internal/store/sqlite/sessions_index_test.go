package sqlite

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestTurnStartFindsPendingMergeBySessionIndex(t *testing.T) {
	ctx := t.Context()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "test.db"), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.sqldb.QueryContext(ctx, "EXPLAIN QUERY PLAN SELECT "+workspaceBlocked+" FROM sessions WHERE session_id = ?", "session")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	t.Logf("Turn start query plan:\n%s", strings.Join(plan, "\n"))
	if !strings.Contains(strings.Join(plan, "\n"), "SEARCH c USING INDEX ledger_changesets_session_open (session_id=?)") {
		t.Fatal("pending merge lookup did not use the open changeset index")
	}
}
