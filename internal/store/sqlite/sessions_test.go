package sqlite

import (
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestGetSessions(t *testing.T) {
	d := seedSessionBatch(t, store.Session{ID: "s1"}, store.Session{ID: "s2"}, store.Session{ID: "deleting"})
	ctx := t.Context()
	const now = 2
	if err := d.MarkSessionDeleting(ctx, "deleting", now); err != nil {
		t.Fatal(err)
	}
	got, err := d.GetSessions(ctx, []string{"s2", "missing", "deleting", "s1", "s2"}, now)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, sess := range got {
		ids = append(ids, sess.ID)
		want, err := d.GetSession(ctx, sess.ID, now)
		if err != nil || !reflect.DeepEqual(sess, want) {
			t.Fatalf("GetSessions returned %+v, GetSession returned %+v, %v", sess, want, err)
		}
	}
	slices.Sort(ids)
	if !slices.Equal(ids, []string{"s1", "s2"}) {
		t.Fatalf("session IDs = %v, want [s1 s2]", ids)
	}
	if got, err := d.GetSessions(ctx, []string{"missing", "deleting"}, now); err != nil || len(got) != 0 {
		t.Fatalf("no visible sessions = %v, %v", got, err)
	}

	for _, tc := range []struct {
		name string
		ids  []string
		now  int64
	}{
		{"zero time", []string{"s1"}, 0},
		{"empty batch", nil, now},
		{"oversized batch", slices.Repeat([]string{"s1"}, store.MaxSessionBatch+1), now},
		{"empty ID", []string{"s1", ""}, now},
		{"oversized ID", []string{strings.Repeat("s", store.MaxIDBytes+1)}, now},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := d.GetSessions(t.Context(), tc.ids, tc.now); !errors.Is(err, store.ErrInvalid) {
				t.Fatalf("GetSessions error = %v, want %v", err, store.ErrInvalid)
			}
		})
	}
}

func TestListSessionsByParentSessionIDs(t *testing.T) {
	d := seedSessionBatch(t,
		store.Session{ID: "p1"}, store.Session{ID: "p2"}, store.Session{ID: "p3"},
		store.Session{ID: "a1", ParentSessionID: "p1"}, store.Session{ID: "a2", ParentSessionID: "p2"},
		store.Session{ID: "a3", ParentSessionID: "p3"}, store.Session{ID: "idle", ParentSessionID: "p1"},
	)
	ctx := t.Context()
	const now = 2
	for _, id := range []string{"a1", "a2", "a3"} {
		if err := d.setState(ctx, id, store.SessionRunning, now); err != nil {
			t.Fatal(err)
		}
	}
	f := store.SessionFilter{ParentSessionIDs: []string{"p1", "p2"}, States: []store.SessionState{store.SessionRunning}, Now: now, Limit: 1}
	for _, want := range []string{"a2", "a1"} {
		rows, err := d.ListSessions(ctx, f)
		if err != nil || len(rows) != 1 || rows[0].ID != want {
			t.Fatalf("page after %v = %v, %v, want %s", f.After, rows, err, want)
		}
		f.After = &store.SessionCursor{LastActivityAt: rows[0].LastActivityAt, ID: rows[0].ID}
	}
	if rows, err := d.ListSessions(ctx, f); err != nil || len(rows) != 0 {
		t.Fatalf("last page = %v, %v, want empty", rows, err)
	}

	f.ParentSessionID = "p1"
	if _, err := d.ListSessions(ctx, f); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("combined parent filters error = %v, want %v", err, store.ErrInvalid)
	}
	f.ParentSessionID = ""
	f.ParentSessionIDs = slices.Repeat([]string{"p1"}, store.MaxSessionBatch+1)
	if _, err := d.ListSessions(ctx, f); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("oversized parent filter error = %v, want %v", err, store.ErrInvalid)
	}
}

func seedSessionBatch(t *testing.T, sessions ...store.Session) *DB {
	t.Helper()
	d := openSeeded(t, t.TempDir(), Options{})
	t.Cleanup(func() { _ = d.Close() })
	ctx := t.Context()
	const now = 1
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(d.CreateUser(ctx, store.User{ID: "u", Name: "User", CreatedAt: now}))
	must(d.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d", UserID: "u", Name: "Device", MachineID: "m", CreatedAt: now}))
	_, err := d.CreateProject(ctx, store.Project{ID: "p", UserID: "u", Name: "Project", CreatedAt: now, UpdatedAt: now})
	must(err)
	for _, sess := range sessions {
		sess.UserID, sess.ProjectID, sess.DeviceID = "u", "p", "d"
		sess.ClaudeSessionID, sess.CreatedAt = sess.ID, now
		if sess.ParentSessionID == "" {
			if !sess.Draft {
				sess.ClientRequestID = sess.ID
			}
		} else {
			sess.Name = sess.ID
			sess.StartDirectory = "/work"
		}
		_, err := d.CreateSession(ctx, sess, 10)
		must(err)
	}
	return d
}

func TestDraftExcludedFromDueKeepalives(t *testing.T) {
	d := seedSessionBatch(t, store.Session{ID: "draft", Draft: true, Agent: store.AgentClaudeCode}, store.Session{ID: "ordinary", Agent: store.AgentClaudeCode})
	// Bypass SaveSessionCache, which independently excludes drafts.
	n, err := d.exec(t.Context(), `UPDATE sessions SET keepalive=1,keepalive_check_at=2 WHERE agent='claude_code'`)
	if err != nil || n != 2 {
		t.Fatalf("seed due Claude Code sessions: %d %v", n, err)
	}
	rows, err := d.ListDueKeepalives(t.Context(), 3, store.KeepaliveCursor{}, 10)
	if err != nil || len(rows) != 1 || rows[0].ID != "ordinary" {
		t.Fatalf("due keepalives = %v %v", rows, err)
	}
}
