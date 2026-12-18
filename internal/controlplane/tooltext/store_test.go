package tooltext

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
)

func fileError(files []store.LibraryFileSpec) error {
	_, _, err := store.CheckLibraryFiles(files)
	return err
}

func TestLibraryPathLimit(t *testing.T) {
	err := store.CheckLibraryPath(strings.Repeat("x", store.MaxLibraryPathBytes+1))
	if !errors.Is(err, store.ErrInvalid) || LibraryInvalid(err) != "The attachment path exceeds the limit of 1024 bytes." {
		t.Fatalf("unexpected path rejection: %v", err)
	}
}

func issueRejections(t *testing.T) []string {
	t.Helper()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "issues.db"), sqlite.Options{})
	must(err)
	defer db.Close()
	const project = "project"
	must(db.CreateUser(ctx, store.User{ID: "user", Name: "user", CreatedAt: 1}))
	_, err = db.CreateProject(ctx, store.Project{ID: project, Name: "Issues", UserID: "user", CreatedAt: 1, UpdatedAt: 1})
	must(err)
	for range 12 {
		_, err = db.CreateIssue(ctx, store.Issue{ProjectID: project, Title: "Issue", Type: 1, Priority: 1, AuthorID: "main", CreatedAt: 1})
		must(err)
	}
	patch := func(n uint64, p store.IssuePatch) error { return db.UpdateIssue(ctx, project, n, p, 2) }
	parent := func(n, to uint64) error { return patch(n, store.IssuePatch{Parent: &to}) }
	must(parent(2, 12))
	cycle := parent(12, 2)
	must(parent(2, 0))
	must(parent(4, 12))
	must(parent(5, 12))
	children := db.SetIssueClosed(ctx, project, 12, true, 3)
	comments := func(ids ...string) error { _, err := db.GetIssueComments(ctx, project, 12, ids); return err }
	search := func(queries ...string) error { _, err := db.SearchIssues(ctx, project, queries, false); return err }
	_, missing := db.GetIssue(ctx, project, 99, false)
	limit := patch(12, store.IssuePatch{AddDependencies: make([]uint64, store.MaxIssueDependencies+1)})
	_, empty := db.AddIssueComment(ctx, project, 12, store.Session{ID: "main"}, "", 3)
	messages := []string{
		IssueError(12, fmt.Errorf("private: %w", missing)),
		IssueError(12, comments("abcdefgh")),
		IssueError(12, limit), IssueError(0, limit),
		IssueError(12, store.ErrIssueNotParticipant),
		IssueError(12, cycle),
		IssueError(12, children),
		IssueError(12, db.SetIssueClosed(ctx, project, 4, true, 3)),
	}
	for _, kind := range []error{store.ErrInvalid, store.ErrNotFound, store.ErrLimit, store.ErrIssueCycle, store.ErrIssueChildrenOpen} {
		messages = append(messages, IssueError(12, fmt.Errorf("%w: private diagnostic", kind)))
	}
	for _, err := range []error{
		patch(12, store.IssuePatch{Body: new("\xff")}),
		empty,
		comments("invalid"),
		patch(12, store.IssuePatch{AddDependencies: []uint64{1}, RemoveDependencies: []uint64{1}}),
		patch(12, store.IssuePatch{AddDependencies: []uint64{0}}),
		comments(),
		search(),
		patch(0, store.IssuePatch{}),
		search("A", "a"),
		search(""),
		patch(12, store.IssuePatch{Title: new("")}),
		patch(12, store.IssuePatch{Type: new(store.IssueType)}),
	} {
		messages = append(messages, IssueError(12, err))
	}
	return messages
}
