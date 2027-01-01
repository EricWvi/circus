package storetest

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/controlplane/tooltext"
	"github.com/EricWvi/circus/internal/store"
)

func testIssues(t *testing.T, b Backend) {
	t.Run("Search", func(t *testing.T) { testIssueSearch(t, b) })
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	main := getSession(t, s, "main")
	makeAgent := func(id string) store.Session {
		a := newSession(id, f)
		a.ParentSessionID, a.Name, a.ClientRequestID = main.ID, id, ""
		a.StartDirectory = "/work"
		c, err := s.CreateSession(ctx, a, store.DefaultMaxSessionsPerUser)
		must(t, err)
		return c.Session
	}
	agent := makeAgent("agent")

	project := main.ProjectID
	makeIssue := func(title, body string, parent uint64, deps ...uint64) (uint64, error) {
		return s.CreateIssue(ctx, store.Issue{ProjectID: project, Title: title, Body: body, Parent: parent,
			Dependencies: deps, Type: 1, Priority: 2, AuthorID: main.ID, AuthorName: main.Name, CreatedAt: t0})
	}
	root, err := makeIssue("Straße _%\\ root", "root", 0)
	must(t, err)
	mustEqual(t, "first issue", root, 1)
	_, err = makeIssue("missing parent", "", 99)
	mustIs(t, err, store.ErrNotFound)
	mustEqual(t, "missing parent", tooltext.IssueError(0, err), "The requested issue #99 was not found in this project.")
	_, err = makeIssue("self parent", "", 2)
	mustIs(t, err, store.ErrIssueCycle)
	mustEqual(t, "self parent", tooltext.IssueError(0, err), "The change would create a cycle in the parent graph: #2 -> #2.")
	_, err = makeIssue("self dependency", "", 0, 2)
	mustIs(t, err, store.ErrIssueCycle)
	mustEqual(t, "self dependency", tooltext.IssueError(0, err), "The change would create a cycle in the dependency graph: #2 -> #2.")
	child, err := makeIssue("child", "\t \r\n\n## Summary\r\nfinished", root, root)
	must(t, err)
	mustEqual(t, "failed allocations roll back", child, 2)
	grandchild, err := makeIssue("grandchild", "", child, child)
	must(t, err)

	err = s.UpdateIssue(ctx, project, root, store.IssuePatch{Parent: &grandchild, Title: new("lost")}, t0+1)
	mustIs(t, err, store.ErrIssueCycle)
	if !strings.Contains(err.Error(), "parent graph: #1 -> #3 -> #2 -> #1") {
		t.Fatal(err)
	}
	err = s.UpdateIssue(ctx, project, root, store.IssuePatch{AddDependencies: []uint64{grandchild}}, t0+1)
	mustIs(t, err, store.ErrIssueCycle)
	if !strings.Contains(err.Error(), "dependency graph: #1 -> #3 -> #2 -> #1") {
		t.Fatal(err)
	}
	mustIs(t, s.SetIssueClosed(ctx, project, root, true, t0), store.ErrIssueChildrenOpen)
	mustIs(t, s.SetIssueClosed(ctx, project, grandchild, true, t0), store.ErrIssueSummaryMissing)
	for _, wrong := range []string{"## Summary\r", "\u00a0\n## Summary", "## Summary ", " \t## 总结"} {
		must(t, s.UpdateIssue(ctx, project, grandchild, store.IssuePatch{Body: &wrong}, t0))
		mustIs(t, s.SetIssueClosed(ctx, project, grandchild, true, t0), store.ErrIssueSummaryMissing)
	}
	must(t, s.UpdateIssue(ctx, project, grandchild, store.IssuePatch{Body: new("## 总结")}, t0))
	must(t, s.SetIssueClosed(ctx, project, grandchild, true, t0))
	must(t, s.SetIssueClosed(ctx, project, child, true, t0))
	must(t, s.SetIssueClosed(ctx, project, grandchild, false, t0))
	mustIs(t, s.SetIssueClosed(ctx, project, child, true, t0), store.ErrIssueChildrenOpen)

	mainComment, err := s.AddIssueComment(ctx, project, root, main, "before joining", t0)
	must(t, err)
	must(t, s.RegisterIssueParticipant(ctx, project, root, agent.ID, t0))
	joined, err := s.GetIssue(ctx, project, root, false)
	must(t, err)
	mustEqual(t, "participant count", len(joined.Participants), 1)
	mustEqual(t, "participant main session", joined.Participants[0].MainSessionID, main.ID)
	must(t, s.UpdateIssue(ctx, project, root, store.IssuePatch{Title: new("restored next")}, t0))
	must(t, s.UpdateIssue(ctx, project, root, store.IssuePatch{Title: new("Straße _%\\ root")}, t0))
	afterJoin, err := s.AddIssueComment(ctx, project, root, main, "late _%\\ comment", t0)
	must(t, err)

	updates := func() []store.IssueUpdate {
		t.Helper()
		var out []store.IssueUpdate
		must(t, s.VisitIssueUpdates(ctx, project, agent.ID, root, 0, func(u store.IssueUpdate) bool {
			out = append(out, u)
			return true
		}))
		return out
	}
	up := updates()
	if len(up) != 1 || up[0].Title == nil || *up[0].Title != "Straße _%\\ root" || up[0].Body != nil ||
		len(up[0].Comments) != 1 || up[0].Comments[0].ID != afterJoin {
		t.Fatalf("updates after join = %+v", up)
	}
	mustEqual(t, "reads do not change lower bound", updates(), up)
	agentComment, err := s.AddIssueComment(ctx, project, root, agent, "NUL\x00Ünicode", t0)
	must(t, err)
	if !store.ValidIssueCommentID(agentComment) || agentComment == mainComment || agentComment == afterJoin {
		t.Fatalf("bad id %q", agentComment)
	}
	mustEqual(t, "latest own comment supersedes join", len(updates()), 0)
	must(t, s.UpdateIssue(ctx, project, root, store.IssuePatch{Body: new("only BODY")}, t0))
	up = updates()
	if len(up) != 1 || up[0].Body == nil || *up[0].Body != "only BODY" || up[0].Title != nil {
		t.Fatalf("updates after own comment = %+v", up)
	}

	for _, tc := range []struct{ query, snippet string }{
		{"STRASSE", "Straße _%\\ root"},
		{"_%\\", "_%\\ root"},
		{"BODY", "BODY"},
		{"\x00ÜNI", "\x00Ünicode"},
		{"ÜNI", "Ünicode"},
	} {
		hits, err := s.SearchIssues(ctx, project, []string{tc.query}, false)
		must(t, err)
		if len(hits) != 1 || hits[0].Number != root || hits[0].Snippet != tc.snippet {
			t.Fatalf("search %q = %+v", tc.query, hits)
		}
	}
	hits, err := s.SearchIssues(ctx, project, []string{"_x%"}, true)
	must(t, err)
	mustEqual(t, "LIKE wildcards are literal", len(hits), 0)

	for _, queries := range [][]string{
		nil, {"1", "2", "3", "4", "5", "6", "7", "8", "9"}, {"ok", ""}, {"a", "a"},
		{"Auth", "auth"}, {"Straße", "STRASSE"}, {"ok", "\xff"}, {strings.Repeat("é", 128) + "x"},
	} {
		_, err := s.SearchIssues(ctx, project, queries, false)
		mustIs(t, err, store.ErrInvalid)
	}
	queries := []string{"ÜNI", "late", "joining", "before joining", "missing", " before", "\x00Ü", strings.Repeat("é", 128)}
	hits, err = s.SearchIssues(ctx, project, queries, false)
	must(t, err)
	mustEqual(t, "earliest matching comment and position", hits[0].Snippet, "before joining")
	mustEqual(t, "comment keywords", hits[0].Matched, []string{"ÜNI", "late", "joining", "before joining", "\x00Ü"})
	hits, err = s.SearchIssues(ctx, project, []string{"BODY", "root", "STRASSE", "_%\\", "joining", "root "}, false)
	must(t, err)
	mustEqual(t, "earliest title match", hits[0].Snippet, "Straße _%\\ root")
	mustEqual(t, "keywords across fields", hits[0].Matched, []string{"BODY", "root", "STRASSE", "_%\\", "joining"})
	hits, err = s.SearchIssues(ctx, project, []string{"child", "finished"}, false)
	must(t, err)
	mustEqual(t, "open only", len(hits), 1)
	mustEqual(t, "open child", hits[0].Number, grandchild)
	hits, err = s.SearchIssues(ctx, project, []string{"child", "finished"}, true)
	must(t, err)
	mustEqual(t, "include closed", len(hits), 2)
	mustEqual(t, "closed child first", hits[0].Number, child)

	brief := func(stop bool) []store.IssueBriefEntry {
		t.Helper()
		var out []store.IssueBriefEntry
		must(t, s.VisitIssueBrief(ctx, project, main.ID, func(e store.IssueBriefEntry, total int) (bool, error) {
			mustEqual(t, "forest size", total, 2)
			out = append(out, e)
			return !stop, nil
		}))
		return out
	}
	_, err = s.AddIssueComment(ctx, project, grandchild, main, "in omitted root", t0)
	must(t, err)
	first := brief(true)
	mustEqual(t, "first Brief includes own comments", first[0].NewComments, 3)
	second := brief(false)
	if len(second) != 2 || second[0].Number != root || second[1].Number != grandchild ||
		second[1].Parent != 0 || second[0].NewComments != 0 || second[1].NewComments != 0 || second[1].NewestComment == nil {
		t.Fatalf("second brief = %+v", second)
	}

	must(t, s.MarkSessionDeleting(ctx, agent.ID, t0))
	must(t, s.DeleteSession(ctx, agent.ID, t0))
	must(t, s.MarkSessionDeleting(ctx, main.ID, t0))
	must(t, s.DeleteSession(ctx, main.ID, t0))
	row, err := s.GetIssue(ctx, project, root, true)
	must(t, err)
	if len(row.Participants) != 0 || row.AuthorName != main.Name || row.OwnerID != main.ID || row.OwnerName != main.Name || len(row.Comments) != 3 ||
		row.Comments[2].AuthorName != agent.Name || row.Comments[2].ID != agentComment {
		t.Fatalf("deleted authors and memberships = %+v", row)
	}
	must(t, s.DeleteProject(ctx, main.UserID, project, t0))
	_, err = s.GetIssue(ctx, project, root, true)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.CreateProject(ctx, newProject(project, main.UserID, "Recreated"))
	must(t, err)
	n, err := makeIssue("fresh project", "", 0)
	must(t, err)
	mustEqual(t, "project deletion clears counter", n, 1)
}

func testIssueLimits(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	author := newSession("main", f)
	i := store.Issue{ProjectID: author.ProjectID, AuthorID: author.ID, Title: "title", Type: 1, Priority: 1, CreatedAt: t0}
	for _, title := range []string{"", strings.Repeat("a", 513), "a\rb", "a\nb", "a\vb", "a\fb", "a\u0085b", "a\u2028b", "a\u2029b", "\xff"} {
		malformed := i
		malformed.Title = title
		mustIs(t, errOf(s.CreateIssue(ctx, malformed)), store.ErrInvalid)
	}
	for _, body := range []string{"\xff", strings.Repeat("a", store.MaxIssueBodyBytes+1)} {
		malformed := i
		malformed.Body = body
		mustIs(t, errOf(s.CreateIssue(ctx, malformed)), store.ErrInvalid)
	}
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		root, err := tx.CreateIssue(ctx, i)
		must(t, err)
		owner := store.Session{ID: "owner", Name: "new-owner"}
		changed, err := tx.ChangeIssueOwner(ctx, i.ProjectID, root, author, owner, nil, t0+1)
		must(t, err)
		mustEqual(t, "first owner change", changed, 1)
		child := i
		child.Parent = root
		children, comments := 0, 0
		if b.LargeFixtures != nil {
			b.LargeFixtures.IssueChildrenAndComments(t, tx, i, root, author)
			children, comments = store.MaxIssueChildren-1, store.MaxIssueComments-1
		}
		for ; children < store.MaxIssueChildren; children++ {
			must(t, errOf(tx.CreateIssue(ctx, child)))
		}
		mustIssueLimit(t, errOf(tx.CreateIssue(ctx, child)), "The request exceeds the limit of 1000 direct children per issue.")
		deps := make([]uint64, store.MaxIssueDependencies)
		for j := range deps {
			deps[j] = uint64(j + 1)
		}
		limited := i
		limited.Dependencies = deps
		limited.Body = strings.Repeat("b", store.MaxIssueBodyBytes)
		limited.Title = strings.Repeat("a", 512)
		dependent, err := tx.CreateIssue(ctx, limited)
		must(t, err)
		mustIs(t, tx.UpdateIssue(ctx, i.ProjectID, dependent, store.IssuePatch{Parent: &root}, t0), store.ErrLimit)
		edge := uint64(store.MaxIssueDependencies + 1)
		mustIssueLimit(t, tx.UpdateIssue(ctx, i.ProjectID, dependent, store.IssuePatch{AddDependencies: []uint64{edge}}, t0), "The request exceeds the limit of 64 direct dependencies per issue.")
		must(t, tx.UpdateIssue(ctx, i.ProjectID, dependent, store.IssuePatch{
			AddDependencies: []uint64{edge}, RemoveDependencies: deps[:1],
		}, t0))
		bad := []store.IssuePatch{
			{AddDependencies: []uint64{0}}, {AddDependencies: []uint64{1, 1}},
			{AddDependencies: []uint64{1}, RemoveDependencies: []uint64{1}},
		}
		for _, patch := range bad {
			mustIs(t, tx.UpdateIssue(ctx, i.ProjectID, dependent, patch, t0), store.ErrInvalid)
		}
		mustIs(t, tx.UpdateIssue(ctx, i.ProjectID, dependent, store.IssuePatch{RemoveDependencies: []uint64{9999}}, t0), store.ErrNotFound)
		details, err := tx.GetIssue(ctx, i.ProjectID, dependent, false)
		must(t, err)
		if !slices.Equal(details.Dependencies, append(slices.Clone(deps[1:]), edge)) {
			t.Fatalf("dependencies = %v", details.Dependencies)
		}

		mustIs(t, errOf(tx.AddIssueComment(ctx, i.ProjectID, root, author, "", t0)), store.ErrInvalid)
		for ; comments < store.MaxIssueComments; comments++ {
			must(t, errOf(tx.AddIssueComment(ctx, i.ProjectID, root, author, "comment", t0)))
		}
		mustIssueLimit(t, errOf(tx.AddIssueComment(ctx, i.ProjectID, root, author, "overflow", t0)), "The request exceeds the limit of 2000 comments per issue.")
		changed, err = tx.ChangeIssueOwner(ctx, i.ProjectID, root, owner, author, nil, t0+2)
		must(t, err)
		mustEqual(t, "owner change with full comment quota", changed, 1)
		timeline, err := tx.GetIssue(ctx, i.ProjectID, root, true)
		must(t, err)
		mustEqual(t, "timeline contains both owner changes", len(timeline.Comments), store.MaxIssueComments+2)
		mustEqual(t, "owner changes set updated_at", timeline.UpdatedAt, t0+2)
		mustEqual(t, "timeline first kind", timeline.Comments[0].Kind, store.IssueCommentOwnerChange)
		mustEqual(t, "timeline last kind", timeline.Comments[len(timeline.Comments)-1].Kind, store.IssueCommentOwnerChange)
		number := dependent + 1
		if b.LargeFixtures != nil {
			b.LargeFixtures.Issues(t, tx, i, store.MaxProjectIssues-2)
			number = store.MaxProjectIssues - 1
		}
		for ; number <= store.MaxProjectIssues; number++ {
			got, err := tx.CreateIssue(ctx, i)
			must(t, err)
			mustEqual(t, "monotonic number", got, number)
		}
		mustIssueLimit(t, errOf(tx.CreateIssue(ctx, i)), "The request exceeds the limit of 10000 issues per project.")
		return nil
	}))
}

func testIssueSearch(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	main := getSession(t, s, "main")
	project := main.ProjectID
	add := func(title, body string, at int64) uint64 {
		t.Helper()
		n, err := s.CreateIssue(ctx, store.Issue{ProjectID: project, Title: title, Body: body,
			Type: 1, Priority: 2, AuthorID: main.ID, AuthorName: main.Name, CreatedAt: at})
		must(t, err)
		return n
	}
	both := add("First", "prefix beta alpha beta", t0)
	_, err := s.AddIssueComment(ctx, project, both, main, "alpha", t0)
	must(t, err)
	title := add("Alpha", "alpha", t0)
	newer := add("Second", "beta", t0+2)
	older := add("Third", "alpha", t0+1)
	last := add("Fourth", "beta", t0+1)
	hits, err := s.SearchIssues(ctx, project, []string{"alpha", "BETA"}, false)
	must(t, err)
	var numbers []uint64
	for _, hit := range hits {
		numbers = append(numbers, hit.Number)
	}
	mustEqual(t, "count, title, recency, number", numbers, []uint64{both, title, newer, last, older})
	mustEqual(t, "request order", hits[0].Matched, []string{"alpha", "BETA"})
	mustEqual(t, "first body match", hits[0].Snippet, "beta alpha beta")
	mustEqual(t, "one match per keyword", hits[1].Matched, []string{"alpha"})

	prefix := "beta" + strings.Repeat("x", 251)
	var newest uint64
	for range store.MaxIssueSearchHits {
		newest = add("More", prefix+"é", t0+3)
	}
	hits, err = s.SearchIssues(ctx, project, []string{"alpha", "beta"}, false)
	must(t, err)
	mustEqual(t, "hit limit", len(hits), store.MaxIssueSearchHits)
	mustEqual(t, "rank before limiting", hits[0].Number, both)
	mustEqual(t, "newest body hit", hits[2].Number, newest)
	mustEqual(t, "UTF-8 snippet boundary", hits[2].Snippet, prefix)

	longKeyword := strings.Repeat("é", 128)
	root := add("root", "", t0)
	hits, err = s.SearchIssues(ctx, project, []string{"root", "r_ot", "r%t"}, false)
	must(t, err)
	mustEqual(t, "literal root hits", len(hits), 1)
	mustEqual(t, "literal root issue", hits[0].Number, root)
	mustEqual(t, "wildcards are literal even when another keyword matches", hits[0].Matched, []string{"root"})

	longHit := add("Long keyword", longKeyword, t0)
	queries := []string{"absent-1", "absent-2", "absent-3", "absent-4", "absent-5", "absent-6", "absent-7", longKeyword}
	hits, err = s.SearchIssues(ctx, project, queries, false)
	must(t, err)
	mustEqual(t, "eighth keyword hits", len(hits), 1)
	mustEqual(t, "eighth keyword issue", hits[0].Number, longHit)
	mustEqual(t, "matched 256-byte keyword", hits[0].Matched, []string{longKeyword})
}
