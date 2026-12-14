package sqlite

import (
	"runtime"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestIssueSearchSnippetAllocation(t *testing.T) {
	ctx := t.Context()
	db := openSeeded(t, t.TempDir(), Options{})
	t.Cleanup(func() { _ = db.Close() })
	const at = int64(1)
	const project = "project"
	if err := db.CreateUser(ctx, store.User{ID: "owner", Name: "Owner", CreatedAt: at}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreateProject(ctx, store.Project{ID: project, UserID: "owner", Name: "Project", CreatedAt: at, UpdatedAt: at}); err != nil {
		t.Fatal(err)
	}
	const tail = "ßZ-tail"
	body := strings.Repeat("x", store.MaxIssueBodyBytes-len(tail)) + tail
	for range store.MaxIssueSearchHits {
		if _, err := db.CreateIssue(ctx, store.Issue{ProjectID: project, Title: "Issue", Body: body, Type: 1, Priority: 1, CreatedAt: at}); err != nil {
			t.Fatal(err)
		}
	}

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	// The match starts at the second folded byte of ß, near the end of each body.
	hits, err := db.SearchIssues(ctx, project, []string{"sz"}, false)
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != store.MaxIssueSearchHits {
		t.Fatalf("hits = %d, want %d", len(hits), store.MaxIssueSearchHits)
	}
	for _, h := range hits {
		if h.Snippet != tail {
			t.Fatalf("snippet = %q, want %q", h.Snippet, tail)
		}
	}
	const limit = 64 << 20
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated >= limit {
		t.Fatalf("search allocated %.1f MiB, want less than 64 MiB", float64(allocated)/(1<<20))
	} else {
		t.Logf("search allocated %.1f MiB", float64(allocated)/(1<<20))
	}
}
