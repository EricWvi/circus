package coldstorage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

func TestAutoArchiveEligibility(t *testing.T) {
	m, st, raw, _ := newColdFixture(t)
	ctx := t.Context()
	const day = 24 * time.Hour
	now := time.UnixMilli(fixtureTime).Add(30 * day)
	m.now = func() time.Time { return now }
	m.cfg.PackAfter = 365 * day
	at := now.UnixMilli()

	insert := func(id, owner string, activity, archived, unarchived int64, state store.SessionState, deleting, unread bool) {
		t.Helper()
		_, err := raw.ExecContext(ctx, `INSERT INTO sessions
			(session_id, user_id, project_id, device_id, claude_session_id, created_at, updated_at,
			 last_activity_at, archived_at, unarchived_at, state, deleting, unread, effort, initial_effort)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'medium', 'medium')`,
			id, owner, "p-"+owner, "d-"+owner, id, fixtureTime, fixtureTime, activity, archived, unarchived, state, deleting, unread)
		requireOK(t, err)
	}
	for owner, days := range map[string]uint32{"default": 14, "fast": 7, "off": 0} {
		requireOK(t, st.CreateUser(ctx, store.User{ID: owner, Name: owner, CreatedAt: fixtureTime}))
		if owner != "default" {
			_, err := st.UpdateSettings(ctx, owner, store.UserSettings{AutoArchiveDays: &days})
			requireOK(t, err)
		}
		requireOK(t, st.CreateIdentity(ctx, store.Identity{Kind: store.KindDevice, ID: "d-" + owner, UserID: owner,
			Name: "device", MachineID: "m-" + owner, CreatedAt: fixtureTime}))
		_, err := st.CreateProject(ctx, store.Project{ID: "p-" + owner, UserID: owner, Name: "Project", CreatedAt: fixtureTime, UpdatedAt: fixtureTime})
		requireOK(t, err)
	}

	tenDaysAgo := now.Add(-10 * day).UnixMilli()
	cases := []struct {
		id, owner                     string
		activity, archived, unarchive int64
		state                         store.SessionState
		deleting, unread              bool
		want                          int64
	}{
		{id: "eligible", want: at},
		{id: "archived", archived: fixtureTime, want: fixtureTime},
		{id: "deleting", deleting: true},
		{id: "recent-activity", activity: tenDaysAgo},
		{id: "recent-unarchive", unarchive: tenDaysAgo},
		{id: "at-cutoff", activity: now.Add(-14 * day).UnixMilli()},
		{id: "running", state: store.SessionRunning},
		{id: "queued", state: store.SessionQueued},
		{id: "approval"},
		{id: "old-approval"},
		{id: "unread", unread: true},
		{id: "watched"}, {id: "terminal"},
		{id: "off", owner: "off"},
		{id: "seven-days", owner: "fast", activity: tenDaysAgo, want: at},
		{id: "broken", state: store.SessionBroken, want: at},
		{id: "read-only", state: store.SessionReadOnly, want: at},
		{id: "changed-after-read"},
	}
	for _, tc := range cases {
		owner, state, activity := tc.owner, tc.state, tc.activity
		if owner == "" {
			owner = "default"
		}
		if state == "" {
			state = store.SessionIdle
		}
		if activity == 0 {
			activity = fixtureTime
		}
		insert(tc.id, owner, activity, tc.archived, tc.unarchive, state, tc.deleting, tc.unread)
	}
	for _, id := range []string{"approval", "old-approval"} {
		_, err := raw.ExecContext(ctx, `INSERT INTO session_approvals (approval_id, session_id, user_id, tool, state, created_at, kind, device_id, match_key)
			VALUES (?, ?, 'default', 'Bash', 'pending', ?, 'tool', 'd-default', lower(hex(zeroblob(32))))`, id, id, fixtureTime)
		requireOK(t, err)
	}
	bus := sessions.NewBus(sessions.BusOptions{})
	w, err := bus.Watch("watched", "default")
	requireOK(t, err)
	defer w.Close()
	m.SetTerminalFilter(func(ids []string) ([]string, func()) {
		kept := ids[:0]
		for _, id := range ids {
			if id != "terminal" {
				kept = append(kept, id)
			}
		}
		return kept, func() {}
	})
	before, err := st.GetSession(ctx, "eligible", at)
	requireOK(t, err)
	_, err = m.RunDaily(ctx, func(id string) bool {
		if id == "changed-after-read" {
			requireOK(t, st.SetSessionsRead(ctx, "default", []string{id}, false))
		}
		return bus.Watching(id)
	})
	requireOK(t, err)
	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			got, err := st.GetSessionIncludingDeleting(ctx, tc.id, at)
			requireOK(t, err)
			if got.ArchivedAt != tc.want {
				t.Fatalf("archived_at = %d, want %d", got.ArchivedAt, tc.want)
			}
		})
	}

	after, err := st.GetSession(ctx, "eligible", at)
	requireOK(t, err)
	before.ArchivedAt = at
	if !reflect.DeepEqual(after, before) {
		t.Fatalf("auto-archive changed fields beyond archived_at: got %+v, want %+v", after, before)
	}
}

type archiveBatchRecorder struct {
	store.Store
	batches []int
}

func (r *archiveBatchRecorder) AutoArchiveSessions(ctx context.Context, user string, now int64, ids []string) error {
	r.batches = append(r.batches, len(ids))
	return r.Store.AutoArchiveSessions(ctx, user, now, ids)
}

func TestAutoArchiveBatches(t *testing.T) {
	m, st, raw, _ := newColdFixture(t)
	ctx := t.Context()
	m.now = func() time.Time { return time.UnixMilli(fixtureTime).Add(30 * 24 * time.Hour) }
	m.cfg.PackAfter = 365 * 24 * time.Hour
	// The original fixture plus 1001 more rows have the same activity time.
	_, err := raw.ExecContext(ctx, `WITH RECURSIVE ids(i) AS (
		VALUES (1) UNION ALL SELECT i + 1 FROM ids WHERE i < 1001
	) INSERT INTO sessions (session_id, user_id, project_id, device_id, claude_session_id,
		state, created_at, updated_at, last_activity_at, effort, initial_effort)
	SELECT 's-' || i, 'u', 'p', 'd', 's-' || i, 'idle', ?1, ?1, ?1, 'medium', 'medium' FROM ids`, fixtureTime)
	requireOK(t, err)
	rec := &archiveBatchRecorder{Store: st}
	m.st = rec
	_, err = m.RunDaily(ctx, func(string) bool { return false })
	requireOK(t, err)
	if !reflect.DeepEqual(rec.batches, []int{1000, 2}) {
		t.Fatalf("archive batch sizes = %v, want [1000 2]", rec.batches)
	}
	var archived int
	requireOK(t, raw.QueryRowContext(ctx, `SELECT count(*) FROM sessions WHERE archived_at = ?`, m.now().UnixMilli()).Scan(&archived))
	if archived != 1002 {
		t.Fatalf("archived %d sessions, want 1002", archived)
	}
}

type archiveFailureStore struct {
	store.Store
	coldStarted bool
	archived    bool
}

func (s *archiveFailureStore) ListAutoArchiveCandidates(ctx context.Context, user string, now int64, after *store.SessionCursor) ([]store.SessionCursor, error) {
	if user == "fails" {
		return nil, errors.New("injected auto-archive read failure")
	}
	return s.Store.ListAutoArchiveCandidates(ctx, user, now, after)
}

func (s *archiveFailureStore) ListColdPruning(ctx context.Context, limit int) ([]store.ColdSession, error) {
	s.coldStarted = true
	got, err := s.Store.GetSession(ctx, "s", fixtureTime)
	s.archived = got.ArchivedAt != 0
	if err != nil {
		return nil, err
	}
	return s.Store.ListColdPruning(ctx, limit)
}

func TestAutoArchiveFailureAndColdStorageOrder(t *testing.T) {
	m, st, _, _ := newColdFixture(t)
	ctx := t.Context()
	m.now = func() time.Time { return time.UnixMilli(fixtureTime).Add(30 * 24 * time.Hour) }
	var log bytes.Buffer
	m.log = slog.New(slog.NewTextHandler(&log, nil))
	requireOK(t, st.CreateUser(ctx, store.User{ID: "fails", Name: "fails", CreatedAt: fixtureTime}))
	rec := &archiveFailureStore{Store: st}
	m.st = rec
	_, err := m.RunDaily(ctx, func(string) bool { return false })
	requireOK(t, err)
	if !rec.coldStarted || !rec.archived {
		t.Fatal("cold storage did not start after auto-archive archived the second user's session")
	}
	if !strings.Contains(log.String(), "user_id=fails") || !strings.Contains(log.String(), "injected auto-archive read failure") {
		t.Fatalf("user failure not logged: %s", log.String())
	}
}

type archiveUserPageRecorder struct {
	store.Store
	failingUser       string
	cursors, seen     []string
	pageSizes, before []int
}

func (r *archiveUserPageRecorder) ListAutoArchiveUsers(ctx context.Context, after string, limit int) ([]string, error) {
	users, err := r.Store.ListAutoArchiveUsers(ctx, after, limit)
	r.cursors = append(r.cursors, after)
	r.pageSizes = append(r.pageSizes, len(users))
	r.before = append(r.before, len(r.seen))
	return users, err
}

func (r *archiveUserPageRecorder) ListAutoArchiveCandidates(ctx context.Context, user string, now int64, after *store.SessionCursor) ([]store.SessionCursor, error) {
	r.seen = append(r.seen, user)
	if user == r.failingUser {
		return nil, errors.New("injected user failure at the page boundary")
	}
	return r.Store.ListAutoArchiveCandidates(ctx, user, now, after)
}

func TestAutoArchiveUserPages(t *testing.T) {
	m, st, _, _ := newColdFixture(t)
	ctx := t.Context()
	m.now = func() time.Time { return time.UnixMilli(fixtureTime).Add(30 * 24 * time.Hour) }
	m.cfg.PackAfter = 365 * 24 * time.Hour
	wantUsers := make([]string, 0, autoArchiveUserPageSize+2)
	for i := range autoArchiveUserPageSize + 1 {
		id := fmt.Sprintf("account-%04d", i)
		requireOK(t, st.CreateUser(ctx, store.User{ID: id, Name: id, CreatedAt: fixtureTime}))
		wantUsers = append(wantUsers, id)
	}
	wantUsers = append(wantUsers, "u")
	failing := wantUsers[autoArchiveUserPageSize-1]
	rec := &archiveUserPageRecorder{Store: st, failingUser: failing}
	m.st = rec

	_, err := m.RunDaily(ctx, func(string) bool { return false })
	requireOK(t, err)
	if !reflect.DeepEqual(rec.pageSizes, []int{autoArchiveUserPageSize, 2}) ||
		!reflect.DeepEqual(rec.cursors, []string{"", failing}) ||
		!reflect.DeepEqual(rec.before, []int{0, autoArchiveUserPageSize}) {
		t.Fatalf("user scan pages: sizes=%v cursors=%v users processed before each page=%v", rec.pageSizes, rec.cursors, rec.before)
	}
	if !reflect.DeepEqual(rec.seen, wantUsers) {
		t.Fatalf("processed users = %v, want %v", rec.seen, wantUsers)
	}
	got, err := st.GetSession(ctx, "s", m.now().UnixMilli())
	requireOK(t, err)
	if got.ArchivedAt != m.now().UnixMilli() {
		t.Fatalf("session on the second user page was archived at %d, want %d", got.ArchivedAt, m.now().UnixMilli())
	}
}
