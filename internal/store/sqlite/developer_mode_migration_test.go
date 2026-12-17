package sqlite

import (
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestDeveloperModeMigration(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, raw := migrationDB(t, 35)
	_, err := raw.ExecContext(ctx, `
		INSERT INTO users (id, name, created_at, email, role, password_hash)
			VALUES ('u', 'admin', 1, 'admin@example.com', 'super', 'old-hash');
		INSERT INTO web_sessions (token_hash, user_id, created_at, last_used_at, expires_at)
			VALUES (zeroblob(32), 'u', 1, 1, 100)`)
	must(err)
	// The complete user assertion also covers the settings and display
	// name migrations at versions 45 and 50.
	db, err := migrateThrough(ctx, raw, 50)
	must(err)
	// Finish the upgrade before using the current user projection.
	must(db.migrate(ctx))
	u, err := db.GetSuperUser(ctx)
	must(err)
	want := store.User{ID: "u", Name: "admin", DisplayName: "admin", CreatedAt: 1, Email: "admin@example.com", Role: store.RoleSuper, PasswordHash: "old-hash", AutoArchiveDays: 14}
	if u != want {
		t.Fatalf("migrated user = %+v, want %+v", u, want)
	}
	session, err := db.UseWebSession(ctx, make([]byte, 32), 2)
	must(err)
	if session.UserID != u.ID {
		t.Fatalf("migrated session belongs to %q, want %q", session.UserID, u.ID)
	}
}
