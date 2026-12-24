package storetest

import (
	"testing"
	"time"

	"github.com/EricWvi/circus/internal/store"
)

func testNotifications(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seedProjects(t, s)
	a, bob := f.alice.ID, f.bob.ID
	for _, p := range []string{"first", "second", "last"} {
		must(t, s.AppendNotification(ctx, a, t0, []byte(p)))
	}
	rows, seen, err := s.ListNotifications(ctx, a, t0)
	must(t, err)
	if len(rows) != 3 || seen != "" || rows[0].ID <= rows[1].ID || rows[1].ID <= rows[2].ID || string(rows[0].Payload) != "last" || rows[0].CreatedAt != t0 {
		t.Fatalf("initial notifications %v seen %q", rows, seen)
	}
	last, mid, first := rows[0].ID, rows[1].ID, rows[2].ID
	must(t, s.MarkNotificationsSeen(ctx, bob, last))
	must(t, s.DismissNotification(ctx, bob, mid))
	must(t, s.DismissAllNotifications(ctx, bob, last))
	if got, seen, err := s.ListNotifications(ctx, bob, t0); err != nil || len(got) != 0 || seen != last {
		t.Fatalf("other user %v %q %v", got, seen, err)
	}
	must(t, s.DismissNotification(ctx, a, mid))
	rows, seen, err = s.ListNotifications(ctx, a, t0)
	must(t, err)
	if len(rows) != 2 || rows[0].ID != last || rows[1].ID != first || seen != "" {
		t.Fatalf("after dismissing middle %v seen %q", rows, seen)
	}
	// Another browser can still use the dismissed ID as either bound.
	must(t, s.MarkNotificationsSeen(ctx, a, mid))
	must(t, s.MarkNotificationsSeen(ctx, a, first))
	must(t, s.DismissAllNotifications(ctx, a, mid))
	rows, seen, err = s.ListNotifications(ctx, a, t0)
	must(t, err)
	if len(rows) != 1 || rows[0].ID != last || seen != mid {
		t.Fatalf("after dismiss all %v seen %q", rows, seen)
	}
	if _, other, err := s.ListNotifications(ctx, bob, t0); err != nil || other != last {
		t.Fatalf("other mark %q %v", other, err)
	}
	for range 2 {
		must(t, s.DismissNotification(ctx, a, last))
	}
	rows, seen, err = s.ListNotifications(ctx, a, t0)
	must(t, err)
	if len(rows) != 0 || seen != mid {
		t.Fatalf("empty list %v seen %q", rows, seen)
	}
}

func testNotificationRetention(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seedProjects(t, s)
	must(t, s.AppendNotification(ctx, f.bob.ID, t0, []byte("other")))
	for i := range 101 {
		must(t, s.AppendNotification(ctx, f.alice.ID, t0+int64(i), []byte{byte(i)}))
	}
	rows, _, err := s.ListNotifications(ctx, f.alice.ID, t0+100)
	must(t, err)
	if len(rows) != 100 || rows[99].CreatedAt != t0+1 {
		t.Fatalf("cap: %v", rows)
	}
	cutoff := t0 + (30 * 24 * time.Hour).Milliseconds()
	for _, now := range []int64{cutoff, cutoff + 1} {
		must(t, s.PurgeNotifications(ctx, now))
		// Read at the original time to check physical deletion.
		rows, _, err = s.ListNotifications(ctx, f.bob.ID, t0)
		must(t, err)
		if len(rows) != int(cutoff+1-now) {
			t.Fatalf("at %d: %v", now, rows)
		}
	}
	rows, _, err = s.ListNotifications(ctx, f.alice.ID, t0)
	must(t, err)
	if len(rows) != 100 {
		t.Fatalf("purged live rows: %d", len(rows))
	}
}

func testNotificationUserIsolation(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	other := store.User{ID: "other", Email: "other@example.com", Role: store.RoleUser, CreatedAt: t0}
	must(t, s.CreateUser(ctx, other))
	appendRows := func(user string, start int64, count int) {
		t.Helper()
		for i := range count {
			must(t, s.AppendNotification(ctx, user, start+int64(i), []byte(user)))
		}
	}
	check := func(user string, count int) {
		t.Helper()
		rows, _, err := s.ListNotifications(ctx, user, t0+200)
		must(t, err)
		if len(rows) != count {
			t.Fatalf("%s has %d notifications, want %d", user, len(rows), count)
		}
		for _, row := range rows {
			if string(row.Payload) != user {
				t.Fatalf("unexpected payload for %s: %q", user, row.Payload)
			}
		}
	}
	appendRows(f.user.ID, t0, 100)
	before, _, err := s.ListNotifications(ctx, f.user.ID, t0+99)
	must(t, err)
	if len(before) != 100 {
		t.Fatalf("before eviction: %d rows", len(before))
	}
	oldest := before[99].ID
	appendRows(other.ID, t0+100, 100)
	appendRows(f.user.ID, t0+200, 1)
	check(f.user.ID, 100)
	check(other.ID, 100)
	must(t, s.MarkNotificationsSeen(ctx, f.user.ID, oldest))
	rows, seen, err := s.ListNotifications(ctx, f.user.ID, t0+200)
	must(t, err)
	if seen != oldest || rows[99].ID <= oldest {
		t.Fatalf("evicted %q, seen %q, oldest remaining %q", oldest, seen, rows[99].ID)
	}
	must(t, s.DeleteUser(ctx, other.ID))
	// Reuse the ID so the user join cannot hide orphaned notifications.
	must(t, s.CreateUser(ctx, other))
	check(other.ID, 0)
	check(f.user.ID, 100)
}
