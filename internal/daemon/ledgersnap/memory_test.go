package ledgersnap_test

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/ledgersnap"
	"github.com/EricWvi/circus/internal/memoryfmt"
)

const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

func (f *fixture) memoryLocator() *pb.SnapshotLocator {
	l := f.locator(id)
	l.Kind = pb.RepositoryKind_REPOSITORY_KIND_MEMORY
	return l
}

func (f *fixture) readyMemory(from string, files []*pb.SnapshotFile) string {
	f.t.Helper()
	r := f.prepare(&pb.PrepareLedgerRequest{Locator: f.memoryLocator(), BaseCommit: from, Files: files, Last: true, TotalFiles: uint32(len(files))})
	want := filepath.Join(f.root, ".circus", id, "memory")
	if r.Outcome != pb.PrepareLedgerResult_OUTCOME_READY || r.Path != want {
		f.t.Fatalf("prepare memory: %v", r)
	}
	return want
}

func TestMemorySnapshotLifecycle(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	l := f.memoryLocator()
	ledger := f.ready(base1, "D1.md", "ledger data")
	path := f.readyMemory(emptyTree, nil)
	if len(entries(t, path)) != 0 {
		t.Fatal("the empty memory repository contains files")
	}
	write(t, filepath.Join(path, memoryfmt.Index), "index")
	write(t, filepath.Join(path, "notes.md"), "a note")
	collect := func(known ...*pb.CollectLedgerRequest_KnownChange) *pb.CollectLedgerResult {
		return f.run(&pb.CollectLedgerRequest{Locator: l, Known: known}).GetCollectLedger()
	}
	if r := collect(); r.CurrentBaseCommit != emptyTree || r.TooLarge || len(r.Problems) != 0 ||
		changes(r) != "+MEMORY.md:index +notes.md:a note" {
		t.Fatalf("collect memory: %v", r)
	}
	known := []*pb.CollectLedgerRequest_KnownChange{knownSha("MEMORY.md", "index"), knownSha("notes.md", "a note")}
	if r := f.run(&pb.RebaseLedgerRequest{Locator: l, BaseCommit: base2, Known: known,
		Edits: []*pb.RebaseLedgerRequest_Edit{rebaseEdit("MEMORY.md", "index", nil), rebaseEdit("notes.md", "a note", new("merged note"))},
	}).GetRebaseLedger(); r.Outcome != pb.RebaseLedgerResult_OUTCOME_REBASED || r.CurrentBaseCommit != base2 {
		t.Fatalf("rebase memory: %v", r)
	}
	if r := collect(known...); len(r.Changes) != 0 || len(r.Problems) != 0 || len(r.Reverted) != 2 {
		t.Fatalf("collect merged memory: %v", r)
	}
	if read(t, filepath.Join(path, "notes.md")) != "merged note" || !slices.Equal(entries(t, path), []string{"notes.md"}) {
		t.Fatal("memory rebase files")
	}
	if r := f.run(&pb.RemoveLedgerRequest{Locator: l}).GetRemoveLedger(); r.Outcome != pb.RemoveLedgerResult_OUTCOME_REMOVED {
		t.Fatalf("remove memory: %v", r)
	}
	if r := collect(); r.Error != pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_ABSENT {
		t.Fatalf("collect removed memory: %v", r)
	}
	if read(t, filepath.Join(ledger, "D1.md")) != "ledger data" || f.collect().CurrentBaseCommit != base1 {
		t.Fatal("memory calls affected Ledger")
	}
}

func TestMemorySnapshotPrepareRules(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files []*pb.SnapshotFile
	}{
		{"nested", files("nested/note.md", "a")},
		{"invalid name", files("bad name.md", "a")},
		{"case-fold collision", files("Name.md", "a", "name.md", "b")},
		{"file size", files("INDEX.md", strings.Repeat("x", memoryfmt.MaxFileBytes+1))},
		{"count limit", memoryFiles(memoryfmt.MaxFiles+1, "")},
		{"total size", memoryFiles(memoryfmt.MaxTotalBytes/memoryfmt.MaxFileBytes+1, strings.Repeat("x", memoryfmt.MaxFileBytes))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t, ledgersnap.Options{})
			r := f.prepare(&pb.PrepareLedgerRequest{Locator: f.memoryLocator(), Files: tc.files, Last: true, TotalFiles: uint32(len(tc.files))})
			if r.Error != invalid {
				t.Fatalf("expected invalid request: %s, %q", r.Error, r.ErrorDetail)
			}
			if _, err := os.Stat(filepath.Join(f.root, ".circus", id, "memory")); !os.IsNotExist(err) {
				t.Fatalf("invalid tree published: %v", err)
			}
		})
	}
	t.Run("case-fold collision across chunks", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		l := f.memoryLocator()
		if r := f.prepare(&pb.PrepareLedgerRequest{Locator: l, Files: files("Name.md", "a")}); r.Outcome != pb.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED {
			t.Fatal(r)
		}
		if r := f.prepare(&pb.PrepareLedgerRequest{Locator: l, ChunkIndex: 1, Files: files("name.md", "b"), Last: true, TotalFiles: 2}); r.Error != invalid {
			t.Fatal(r)
		}
		if r := f.prepare(&pb.PrepareLedgerRequest{Locator: l, ChunkIndex: 1, Files: files("other.md", "b"), Last: true, TotalFiles: 2}); r.Outcome != pb.PrepareLedgerResult_OUTCOME_READY {
			t.Fatal(r)
		}
	})
}

func TestMemorySnapshotCollectionProblems(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.readyMemory(base1, files("a.md", "base a", "b.md", "base b", "fold.md", "base fold"))
	write(t, filepath.Join(path, "a.md"), strings.Repeat("a", memoryfmt.MaxFileBytes+1))
	write(t, filepath.Join(path, "bad name.md"), "invalid")
	write(t, filepath.Join(path, "invalid.md"), "\xff")
	write(t, filepath.Join(path, "valid.md"), "valid")
	write(t, filepath.Join(path, "nested", "file.md"), "must not be scanned")
	if err := os.Remove(filepath.Join(path, "b.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("valid.md", filepath.Join(path, "b.md")); err != nil {
		t.Fatal(err)
	}
	hasCaseCollision := true
	collision, err := os.OpenFile(filepath.Join(path, "FOLD.md"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if os.IsExist(err) {
		hasCaseCollision = false
		t.Log("the filesystem folds case")
	} else if err != nil {
		t.Fatal(err)
	} else if err := collision.Close(); err != nil {
		t.Fatal(err)
	}
	req := &pb.CollectLedgerRequest{Locator: f.memoryLocator(), Known: []*pb.CollectLedgerRequest_KnownChange{
		knownSha("a.md", "prior"), knownDeleted("b.md"), knownSha("fold.md", "prior"),
	}}
	r := f.run(req).GetCollectLedger()
	var problems []string
	for _, p := range r.Problems {
		problems = append(problems, p.Path)
	}
	want := []string{"a.md", "b.md", "bad name.md", "invalid.md", "nested"}
	if hasCaseCollision {
		want = append([]string{"fold.md"}, want...)
		slices.Sort(want)
	}
	if r.TooLarge || !slices.Equal(problems, want) || len(r.Changes) != 1 || r.Changes[0].Path != "valid.md" || r.Changes[0].GetContent() != "valid" ||
		slices.Contains(r.Reverted, "a.md") || slices.Contains(r.Reverted, "b.md") ||
		hasCaseCollision && slices.Contains(r.Reverted, "fold.md") {
		t.Fatalf("memory collection: %v", r)
	}
	rebase := f.run(&pb.RebaseLedgerRequest{Locator: f.memoryLocator(), BaseCommit: base2,
		Edits: []*pb.RebaseLedgerRequest_Edit{rebaseEdit("new.md", "", new("would be created"))},
	}).GetRebaseLedger()
	if rebase.Error != stale || rebase.CurrentBaseCommit != base1 {
		t.Fatalf("rebase of invalid memory tree: %v", rebase)
	}
	if _, err := os.Lstat(filepath.Join(path, "new.md")); !os.IsNotExist(err) {
		t.Fatalf("stale rebase edited the tree: %v", err)
	}
}

func TestMemorySnapshotWholeTreeLimits(t *testing.T) {
	for _, tc := range []struct {
		name    string
		initial []*pb.SnapshotFile
		extra   string
	}{
		{"count", memoryFiles(memoryfmt.MaxFiles, ""), ""},
		{"total bytes", memoryFiles(memoryfmt.MaxTotalBytes/memoryfmt.MaxFileBytes, strings.Repeat("x", memoryfmt.MaxFileBytes)), "x"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t, ledgersnap.Options{})
			l := f.memoryLocator()
			path := f.readyMemory(base1, tc.initial)
			extra := filepath.Join(path, "extra.md")
			r := f.run(&pb.RebaseLedgerRequest{Locator: l, BaseCommit: base2,
				Edits: []*pb.RebaseLedgerRequest_Edit{rebaseEdit("extra.md", "", &tc.extra)},
			}).GetRebaseLedger()
			if r.Error != invalid || r.CurrentBaseCommit != base1 {
				t.Fatalf("oversized requested rebase: %v", r)
			}
			if _, err := os.Stat(extra); !os.IsNotExist(err) {
				t.Fatalf("invalid rebase edited the tree: %v", err)
			}
			write(t, extra, tc.extra)
			c := f.run(&pb.CollectLedgerRequest{Locator: l, Known: []*pb.CollectLedgerRequest_KnownChange{knownSha(tc.initial[0].Path, "prior")}}).GetCollectLedger()
			if c.Outcome != pb.CollectLedgerResult_OUTCOME_COLLECTED || !c.TooLarge || len(c.Changes) != 0 ||
				len(c.Reverted) != 0 || len(c.Problems) == 0 || c.Problems[0].Path != "" {
				t.Fatalf("oversized collected tree: %v", c)
			}
		})
	}
}

func TestMemorySnapshotRebaseNames(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	l := f.memoryLocator()
	path := f.readyMemory(base1, files("Notes.md", "notes"))
	for _, edit := range []*pb.RebaseLedgerRequest_Edit{
		rebaseEdit("notes.md", "", new("case collision")),
		rebaseEdit("nested/note.md", "", new("not flat")),
		rebaseEdit("INDEX.md", "", new(strings.Repeat("x", memoryfmt.MaxFileBytes+1))),
	} {
		r := f.run(&pb.RebaseLedgerRequest{Locator: l, BaseCommit: base2, Edits: []*pb.RebaseLedgerRequest_Edit{edit}}).GetRebaseLedger()
		if r.Error != invalid || !slices.Equal(entries(t, path), []string{"Notes.md"}) {
			t.Fatalf("invalid rebase: %v", r)
		}
	}
	r := f.run(&pb.RebaseLedgerRequest{Locator: l, BaseCommit: base2, Edits: []*pb.RebaseLedgerRequest_Edit{
		rebaseEdit("notes.md", "", new("notes")), rebaseEdit("Notes.md", "notes", nil),
	}}).GetRebaseLedger()
	if r.Outcome != pb.RebaseLedgerResult_OUTCOME_REBASED || !slices.Equal(entries(t, path), []string{"notes.md"}) {
		t.Fatalf("case-only memory rename: %v", r)
	}
}

func memoryFiles(n int, content string) []*pb.SnapshotFile {
	files := make([]*pb.SnapshotFile, n)
	for i := range files {
		files[i] = &pb.SnapshotFile{Path: fmt.Sprintf("note-%03d.md", i), Content: content}
	}
	return files
}

func TestMemorySnapshotRebaseKeepsIntermediateTreeWithinLimits(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	initial := memoryFiles(memoryfmt.MaxFiles, "")
	initial[0].Content = strings.Repeat("a", memoryfmt.MaxFileBytes)
	path := f.readyMemory(base1, initial)
	l := f.memoryLocator()
	var order []string
	ledgersnap.SetBeforeEdit(f.svc, func(path string) { order = append(order, path) })
	req := &pb.RebaseLedgerRequest{
		Locator: l, BaseCommit: base2,
		Edits: []*pb.RebaseLedgerRequest_Edit{
			rebaseEdit("new.md", "", new(initial[0].Content)),
			rebaseEdit(initial[0].Path, initial[0].Content, nil),
		},
	}
	if r := f.run(req).GetRebaseLedger(); r.Outcome != pb.RebaseLedgerResult_OUTCOME_REBASED {
		t.Fatalf("replace at file limit: %v", r)
	}
	if !slices.Equal(order, []string{initial[0].Path, "new.md"}) || len(entries(t, path)) != memoryfmt.MaxFiles {
		t.Fatalf("edit order: %v, file count: %d", order, len(entries(t, path)))
	}
}

func TestMemoryCollectCountsOnlyValidNames(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	l := f.memoryLocator()
	path := f.readyMemory(base1, memoryFiles(memoryfmt.MaxFiles, ""))
	write(t, filepath.Join(path, ".DS_Store"), "unrelated")
	r := f.run(&pb.CollectLedgerRequest{Locator: l}).GetCollectLedger()
	if r.GetTooLarge() || len(r.GetChanges()) != 0 || len(r.GetProblems()) != 1 || r.Problems[0].Path != ".DS_Store" {
		t.Fatalf("collect with a non-memory entry at the file limit: %v", r)
	}
}

func TestMemoryCollectCollisionWithInvalidName(t *testing.T) {
	for _, tc := range []struct{ valid, invalid string }{{"a.md", "A.MD"}, {"A.md", "a.MD"}} {
		t.Run(tc.valid, func(t *testing.T) {
			f := newFixture(t, ledgersnap.Options{})
			path := f.readyMemory(base1, files(tc.valid, "original"))
			fold, err := os.OpenFile(filepath.Join(path, tc.invalid), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if os.IsExist(err) {
				t.Skip("this filesystem folds the two names")
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := fold.Close(); err != nil {
				t.Fatal(err)
			}
			for _, content := range []string{"new edit", "original"} {
				write(t, filepath.Join(path, tc.valid), content)
				r := f.run(&pb.CollectLedgerRequest{Locator: f.memoryLocator(), Known: []*pb.CollectLedgerRequest_KnownChange{knownSha(tc.valid, "last collected")}}).GetCollectLedger()
				if r.GetTooLarge() || len(r.GetChanges()) != 0 || len(r.GetReverted()) != 0 || len(r.GetProblems()) != 2 {
					t.Fatalf("collect colliding valid and invalid names with content %q: %v", content, r)
				}
			}
		})
	}
}
