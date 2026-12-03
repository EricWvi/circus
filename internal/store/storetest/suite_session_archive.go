package storetest

import (
	"context"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func testSessionArchive(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seedProjects(t, s)
	owner := f.user.ID
	for _, p := range []store.Project{
		newProject("second-project", owner, "Second"),
		newProject("other-project", f.bob.ID, "Other"),
	} {
		must(t, errOf(s.CreateProject(ctx, p)))
	}
	for _, id := range []string{"a", "b", "c", "d", "e", "foreign"} {
		ss := newSession(id, f.fixture)
		switch id {
		case "d":
			ss.ProjectID = "second-project"
		case "e":
			ss.CreatedAt++
		case "foreign":
			ss.UserID, ss.ProjectID, ss.DefaultDeviceID = f.bob.ID, "other-project", "d9"
		}
		must(t, errOf(s.CreateSession(ctx, ss, nil, 100)))
	}

	a, bBefore := getSession(t, s, "a"), getSession(t, s, "b")
	must(t, s.SetSessionsArchived(ctx, owner, []string{"a", "c", "d"}, true, t0+1))
	page := func(project string, archived bool, want ...string) {
		t.Helper()
		f := store.SessionFilter{ProjectID: project, WebUserID: owner, Archived: &archived, Now: t0 + 2, Limit: 1}
		for _, id := range want {
			rows, err := s.ListSessions(ctx, f)
			must(t, err)
			if len(rows) != 1 || rows[0].ID != id {
				t.Fatalf("project %q, archived %t, after %v: got %+v, want %s", project, archived, f.After, rows, id)
			}
			f.After = &store.SessionCursor{LastActivityAt: rows[0].LastActivityAt, ID: id}
		}
		rows, err := s.ListSessions(ctx, f)
		must(t, err)
		mustEqual(t, "end of list", len(rows), 0)
	}
	page("", false, "e", "b")
	page("", true, "d", "c", "a")
	page("session-project", false, "e", "b")
	page("session-project", true, "c", "a")
	// Internal scans include archived sessions, even when filtering by owner.
	rows, err := s.ListSessions(ctx, store.SessionFilter{UserID: owner, Now: t0 + 2, Limit: 10})
	must(t, err)
	mustEqual(t, "internal list includes both states", len(rows), 5)

	a.ArchivedAt = t0 + 1
	mustEqual(t, "archiving only sets the archive time", getSession(t, s, "a"), a)
	must(t, s.SetSessionsArchived(ctx, owner, []string{"a", "b"}, true, t0+2))
	mustEqual(t, "repeat preserves the archive time", getSession(t, s, "a"), a)
	bArchived := bBefore
	bArchived.ArchivedAt = t0 + 2
	mustEqual(t, "newly archived in a mixed batch", getSession(t, s, "b"), bArchived)
	must(t, s.SetSessionsArchived(ctx, owner, []string{"a", "b"}, false, t0+3))
	a.ArchivedAt, a.UnarchivedAt, bBefore.UnarchivedAt = 0, t0+3, t0+3
	mustEqual(t, "unarchiving only changes the archive timestamps", getSession(t, s, "a"), a)
	mustEqual(t, "bulk unarchive", getSession(t, s, "b"), bBefore)
	must(t, s.SetSessionsArchived(ctx, owner, []string{"a"}, false, t0+4))
	mustEqual(t, "repeat preserves the unarchive time", getSession(t, s, "a"), a)
	must(t, s.SetSessionsArchived(ctx, owner, []string{"a"}, true, t0+5))
	a.ArchivedAt = t0 + 5
	mustEqual(t, "rearchive preserves the last unarchive time", getSession(t, s, "a"), a)

	must(t, s.MarkSessionDeleting(ctx, "c", t0+6))
	for _, id := range []string{"foreign", "missing", "c"} {
		// Even when the caller commits its surrounding transaction, the
		// rejected batch must leave every row untouched.
		must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			mustIs(t, tx.SetSessionsArchived(ctx, owner, []string{"a", id}, false, t0+7), store.ErrNotFound)
			mustIs(t, tx.SetSessionsArchived(ctx, owner, []string{"b", id}, true, t0+7), store.ErrNotFound)
			return nil
		}))
		mustEqual(t, "unarchive batch rejected", getSession(t, s, "a"), a)
		mustEqual(t, "archive batch rejected", getSession(t, s, "b"), bBefore)
	}
	page("", true, "d", "a")
	must(t, s.DeleteSession(ctx, "c", t0+7))
	mustIs(t, s.SetSessionsArchived(ctx, owner, []string{"c"}, false, t0+8), store.ErrNotFound)
	mustIs(t, s.SetSessionsArchived(ctx, owner, []string{"a", "a"}, false, t0+8), store.ErrInvalid)
}
