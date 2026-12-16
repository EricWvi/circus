package sqlite

import (
	"strconv"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// The benchmarks time the store calls that the session service and its
// tests run most, each a transaction of fixed statements on one session.
// Compare them before and after a change to how statements are prepared,
// with and without -race, which makes SQLite's parser far slower.

const benchNow = 1

// benchDB is a migrated database with a user, a device and a project, and
// a session per id in sessions.
func benchDB(b *testing.B, sessions ...string) *DB {
	b.Helper()
	d := openSeeded(b, b.TempDir(), Options{})
	b.Cleanup(func() { _ = d.Close() })
	ctx := b.Context()
	must := func(err error) {
		b.Helper()
		if err != nil {
			b.Fatal(err)
		}
	}
	must(d.CreateUser(ctx, store.User{ID: "u", Name: "User", CreatedAt: benchNow}))
	must(d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "u", Name: "Device", MachineID: "m", CreatedAt: benchNow}))
	_, err := d.CreateProject(ctx, store.Project{ID: "p", UserID: "u", Name: "Project", CreatedAt: benchNow, UpdatedAt: benchNow})
	must(err)
	for _, id := range sessions {
		benchSession(b, d, id)
	}
	return d
}

func benchSession(b *testing.B, d *DB, id string) {
	b.Helper()
	s := store.Session{ID: id, ClientRequestID: id, UserID: "u", ProjectID: "p", DeviceID: "d", ClaudeSessionID: id,
		Model: "m", PermissionMode: "auto", StartDirectory: "/work", CreatedAt: benchNow}
	if _, err := d.CreateSession(b.Context(), s, 1<<30); err != nil {
		b.Fatal(err)
	}
}

func BenchmarkGetSession(b *testing.B) {
	d := benchDB(b, "s")
	ctx := b.Context()
	for b.Loop() {
		if _, err := d.GetSession(ctx, "s", benchNow); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkGetLease(b *testing.B) {
	d := benchDB(b, "s")
	ctx := b.Context()
	for b.Loop() {
		if _, err := d.GetLease(ctx, "s"); err != nil && err != store.ErrNotFound {
			b.Fatal(err)
		}
	}
}

func BenchmarkCreateSession(b *testing.B) {
	d := benchDB(b)
	ctx := b.Context()
	i := 0
	for b.Loop() {
		id := "s" + strconv.Itoa(i)
		i++
		s := store.Session{ID: id, ClientRequestID: id, UserID: "u", ProjectID: "p", DeviceID: "d", ClaudeSessionID: id,
			Model: "m", PermissionMode: "auto", StartDirectory: "/work", CreatedAt: benchNow}
		if _, err := d.CreateSession(ctx, s, 1<<30); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSubmitInput(b *testing.B) {
	d := benchDB(b)
	ctx := b.Context()
	// A session takes MaxOpenInputs-1 inputs before it is full; a new one
	// is created, untimed, for the next batch.
	const perSession = store.MaxOpenInputs - 1
	i := 0
	for b.Loop() {
		sid := "s" + strconv.Itoa(i/perSession)
		if i%perSession == 0 {
			b.StopTimer()
			benchSession(b, d, sid)
			b.StartTimer()
		}
		msg := strconv.Itoa(i)
		i++
		if _, err := d.SubmitInput(ctx, store.Input{InputID: sid + "-" + msg, SessionID: sid, ClientMsgID: msg,
			Kind: store.InputUser, Text: msg, Priority: store.InputNormal, CreatedAt: benchNow}); err != nil {
			b.Fatal(err)
		}
	}
}
