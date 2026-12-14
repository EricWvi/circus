package ledger

import (
	"context"
	"encoding/base64"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
)

func memoryManager(t *testing.T, ledger *Manager, st store.LedgerOps) *Manager {
	t.Helper()
	m, err := NewRepository(filepath.Join(filepath.Dir(ledger.root), "db"), st, store.MemoryKind, ledger.now, nil)
	check(t, err)
	t.Cleanup(func() { check(t, m.Close(context.Background())) })
	return m
}

func TestMemoryChangesetsAndHistory(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	m := memoryManager(t, decisions, db)
	ctx := t.Context()
	first := openCS(t, m, "p1")
	before, more, err := m.ReadChangesetBase(ctx, first, "", 1024)
	check(t, err)
	if len(before) != 0 || more || first.Kind != store.MemoryKind {
		t.Fatalf("empty base: %+v, %v, %+v", before, more, first)
	}
	if _, err := decisions.CheckChangeset(ctx, first.ID, "author", nil); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Ledger accessed memory changeset: %v", err)
	}
	const markdown = "---\nname: D?a\ndescription: A topic\ntype: [invalid for display]\n---\nKeep D?a as written.\n"
	res := checkCS(t, m, first.ID, edit("MEMORY.md", []byte(markdown)), edit("A.md", []byte("a")))
	if !res.FastForward || len(res.Problems) != 0 || len(res.Warnings) != 0 {
		t.Fatalf("initial check: %+v", res)
	}
	c := mergeCS(t, m, first.ID, MergeOptions{Authorize: opener})
	head, files, err := m.ListMemoryFiles(ctx, "p1")
	check(t, err)
	if head != c.Merge.Commit || len(files) != 2 || files[0].Path != "MEMORY.md" || files[0].Name == nil ||
		*files[0].Name != "D?a" || files[0].Description == nil || files[0].Type != nil || files[0].UpdatedAt == 0 {
		t.Fatalf("head %s, files %+v", head, files)
	}
	_, content, err := m.GetMemoryFile(ctx, "p1", "MEMORY.md", head)
	check(t, err)
	if string(content) != markdown || len(c.Merge.Numbers) != 0 {
		t.Fatalf("memory normalized: %q, %+v", content, c.Merge.Numbers)
	}
	one, two := openCS(t, m, "p1"), openCS(t, m, "p1")
	checkCS(t, m, one.ID, edit("A.md", []byte("same")))
	mergeCS(t, m, one.ID, MergeOptions{Authorize: opener})
	res = checkCS(t, m, two.ID, edit("A.md", []byte("same")), remove("MEMORY.md"))
	if res.FastForward || len(res.Conflicts) != 0 {
		t.Fatalf("converged file should be conflict-free on a divergent base: %+v", res)
	}
	paged, err := m.ReadChangesetConflicts(ctx, two.ID, res.MainCommit, "", "", MaxConflictBytes)
	check(t, err)
	if len(paged.Conflicts) != 0 {
		t.Fatalf("converged paged conflicts: %+v", paged)
	}
	if _, err := m.MergeChangeset(ctx, two.ID, MergeOptions{Author: "author", Authorize: opener}); !errors.Is(err, errNotIntegrator) {
		t.Fatalf("non-fast-forward accepted without authorization: %v", err)
	}
	merged := mergeCS(t, m, two.ID, MergeOptions{})
	_, _, err = m.GetMemoryFile(ctx, "p1", "MEMORY.md", "")
	if !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("deleted file: %v", err)
	}
	page, next, err := m.ListMemoryHistory(ctx, "p1", "", 1)
	check(t, err)
	if next == "" || len(page) != 1 || page[0].ID != merged.Merge.Commit || !slices.Equal(page[0].ChangedPaths, []string{"MEMORY.md"}) {
		t.Fatalf("first page: %q %+v", next, page)
	}
	// A session's changeset commit may exist in the repository without
	// belonging to the first-parent line.
	side := openCS(t, m, "p1")
	checkCS(t, m, side.ID, edit("Side.md", []byte("side")))
	repo, err := m.open(m.repoPath("p1"))
	check(t, err)
	ref, err := repo.storage.Reference(branchRef(side.ID))
	check(t, err)
	check(t, repo.storage.Close())
	for _, payload := range []string{"p1\x00" + ref.Hash().String(), "p2\x00" + c.Merge.Commit, "p1\x00bad"} {
		_, _, err = m.ListMemoryHistory(ctx, "p1", base64.RawURLEncoding.EncodeToString([]byte(payload)), 10)
		if !errors.Is(err, ErrMemoryHistoryCursor) {
			t.Fatalf("accepted invalid cursor %q: %v", payload, err)
		}
	}
	_, err = m.CommitMemory(ctx, "p1", nil, CommitOptions{Author: "author", Message: "Clear memory"})
	check(t, err)
	check(t, m.Close(ctx))
	m = memoryManager(t, decisions, db)
	page, next, err = m.ListMemoryHistory(ctx, "p1", next, 10)
	check(t, err)
	if next != "" || len(page) != 2 || !slices.Equal(page[1].ChangedPaths, []string{"A.md", "MEMORY.md"}) {
		t.Fatalf("pinned page: %q %+v", next, page)
	}
	head, files, err = m.ListMemoryFiles(ctx, "p1")
	check(t, err)
	if head == "" || len(files) != 0 {
		t.Fatalf("published empty tree: %s %+v", head, files)
	}
}

func TestMemoryValidatesWholeTree(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	m := memoryManager(t, decisions, db)
	_, err := m.CommitMemory(t.Context(), "p1", []memoryfmt.File{{Name: "Topic.md", Content: nil}},
		CommitOptions{Author: "author", Message: "seed"})
	check(t, err)
	c := openCS(t, m, "p1")
	got := checkCS(t, m, c.ID, edit("topic.md", nil), edit("sub/file.md", nil), edit("over.md", make([]byte, memoryfmt.MaxFileBytes+1)))
	if !hasProblem(got.Problems, "topic.md", "only in case") || !hasProblem(got.Problems, "sub/file.md", "valid memory file name") ||
		!hasProblem(got.Problems, "over.md", "at most") {
		t.Fatalf("validation: %+v", got.Problems)
	}
	if _, err := m.MergeChangeset(t.Context(), c.ID, MergeOptions{Author: "author"}); len(preconditions(t, err)) != 3 {
		t.Fatalf("merge validation: %v", err)
	}
	if name, description, kind := memoryFrontMatter("---\nname: [\ndescription: a\n---\nbody"); name != nil || description != nil || kind != nil {
		t.Fatal("malformed front matter exposed metadata")
	}
}

func TestMemoryPublicationRecovery(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	ctx := t.Context()
	faulted := memoryManager(t, decisions, crashAfter{LedgerOps: db, fail: map[string]bool{"finish": true}})
	c := openCS(t, faulted, "p1")
	checkCS(t, faulted, c.ID, edit("MEMORY.md", []byte("remember")))
	_, err := faulted.MergeChangeset(ctx, c.ID, MergeOptions{Author: "author", Authorize: opener})
	if !errors.Is(err, errCrash) {
		t.Fatalf("merge bookkeeping failure: %v", err)
	}
	pending, err := db.GetLedgerChangeset(ctx, c.ID)
	check(t, err)
	if !pending.Pending() {
		t.Fatalf("no merge record: %+v", pending)
	}
	check(t, decisions.Reconcile(ctx))
	stillPending, err := db.GetLedgerChangeset(ctx, c.ID)
	check(t, err)
	if !stillPending.Pending() {
		t.Fatalf("Ledger repaired a memory changeset: %+v", stillPending)
	}
	check(t, faulted.Close(ctx))
	restarted := memoryManager(t, decisions, db)
	check(t, restarted.Reconcile(ctx))
	recovered := mergeCS(t, restarted, c.ID, MergeOptions{})
	if recovered.Merge.Commit != pending.Merge.Commit || mainFiles(t, restarted, "p1")["MEMORY.md"] != "remember" {
		t.Fatalf("recovered merge %+v", recovered)
	}
	checkLinear(t, restarted, "p1", 1)
}

func TestMemoryLastChangeWalkIsBounded(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	m := memoryManager(t, decisions, db)
	ctx := t.Context()
	// Old.md is immediately before the cutoff. Boundary.md is exactly
	// on the cutoff and New.md is changed at the head.
	files := []memoryfmt.File{{Name: "Old.md", Content: []byte("old")}}
	_, err := m.CommitMemory(ctx, "p1", files, CommitOptions{Author: "test", Message: "Merge changeset old\n\nCircus-Session: old"})
	check(t, err)
	files = append(files, memoryfmt.File{Name: "Boundary.md", Content: []byte("boundary")})
	_, err = m.CommitMemory(ctx, "p1", files, CommitOptions{Author: "test", Message: "Merge changeset boundary\n\nCircus-Session: boundary"})
	check(t, err)
	files = append(files, memoryfmt.File{Name: "New.md"})
	for i := range 999 {
		files[2].Content = []byte(strconv.Itoa(i))
		_, err := m.CommitMemory(ctx, "p1", files, CommitOptions{Author: "test", Message: "Merge changeset new\n\nCircus-Session: new"})
		check(t, err)
	}
	_, got, err := m.ListMemoryFiles(ctx, "p1")
	check(t, err)
	if len(got) != 3 || got[0].Path != "Boundary.md" || got[0].UpdatedAt == 0 || got[0].SessionID != "boundary" ||
		got[1].Path != "New.md" || got[1].UpdatedAt == 0 || got[1].SessionID != "new" ||
		got[2].Path != "Old.md" || got[2].UpdatedAt != 0 || got[2].SessionID != "" {
		t.Fatalf("last change metadata: %+v", got)
	}
}

func TestMemoryFrontMatterRequiresUTF8StringScalars(t *testing.T) {
	for _, tc := range []struct {
		yaml string
		desc string
	}{
		{"name: !!binary bmFtZQ==\ndescription: plain\ntype: &kind [choice]\n", "plain"},
		{"alias: &title title\nname: *title\ndescription: '42'\ntype: true\n", "42"},
		{"name: 42\ndescription: |-\n  line 1\n  line 2\ntype: !other topic\n", "line 1\nline 2"},
		{"name: \xff\ndescription: ignored\n", ""},
		{"name: first\nname: second\ndescription: ignored\n", ""},
	} {
		name, desc, kind := memoryFrontMatter("---\n" + tc.yaml + "---\nBody\n")
		if name != nil || kind != nil || tc.desc != "" && (desc == nil || *desc != tc.desc) || tc.desc == "" && desc != nil {
			t.Errorf("%q resolved to %v %v %v", tc.yaml, name, desc, kind)
		}
	}
}

func TestMemoryFrontMatterReadsNestedType(t *testing.T) {
	for _, tc := range []struct{ yaml, want string }{
		{"name: a\nmetadata:\n  type: feedback\n", "feedback"},
		{"name: a\ntype: project\nmetadata:\n  type: user\n", "user"},
		{"name: a\ntype: project\nmetadata:\n  other: x\n", "project"},
		{"name: a\ntype: project\nmetadata: plain\n", "project"},
		{"name: a\nmetadata:\n  type: [x]\n", ""},
	} {
		_, _, kind := memoryFrontMatter("---\n" + tc.yaml + "---\nBody\n")
		if tc.want == "" && kind != nil || tc.want != "" && (kind == nil || *kind != tc.want) {
			t.Errorf("%q resolved type %v, want %q", tc.yaml, kind, tc.want)
		}
	}
}

func TestMemoryIntegratorCannotMergeConvergedChanges(t *testing.T) {
	decisions, db := openLedger(t, nil, "p1")
	m := memoryManager(t, decisions, db)
	ctx := t.Context()
	first, second := openCS(t, m, "p1"), openCS(t, m, "p1")
	for _, c := range []store.LedgerChangeset{first, second} {
		checkCS(t, m, c.ID, edit("Topic.md", []byte("same")))
	}
	head := mergeCS(t, m, first.ID, MergeOptions{}).Merge.Commit
	out, err := m.MergeChangeset(ctx, second.ID, MergeOptions{Author: "integrator"})
	var refusal *PreconditionError
	if !errors.As(err, &refusal) || !strings.Contains(err.Error(), "nothing to merge") {
		t.Fatalf("no-op merge: %+v %v", out, err)
	}
	got, err := m.Head(ctx, "p1")
	check(t, err)
	stored, err := db.GetLedgerChangeset(ctx, second.ID)
	check(t, err)
	if got != head || stored.State != store.LedgerChangesetOpen || stored.Pending() {
		t.Fatalf("no-op published: %s %s %+v", head, got, stored)
	}
}
