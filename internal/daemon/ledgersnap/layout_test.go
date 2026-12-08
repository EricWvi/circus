package ledgersnap_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/ledgersnap"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
)

const (
	notOwned        = pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_NOT_OWNED
	pathConflict    = pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_PATH_CONFLICT
	workRootMissing = pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_WORK_ROOT_MISSING
)

func (f *fixture) expectRefusals(l *pb.SnapshotLocator, want pb.LedgerSnapshotError) {
	f.t.Helper()
	for _, req := range []any{
		&pb.PrepareLedgerRequest{Locator: l, BaseCommit: base1, Last: true},
		&pb.PrepareLedgerRequest{Locator: l, BaseCommit: base1, Last: true, Reset_: true},
		&pb.CollectLedgerRequest{Locator: l},
		&pb.RebaseLedgerRequest{Locator: l, BaseCommit: base2},
		&pb.RemoveLedgerRequest{Locator: l},
	} {
		r := f.run(req)
		got := max(r.GetPrepareLedger().GetError(), r.GetCollectLedger().GetError(), r.GetRebaseLedger().GetError(), r.GetRemoveLedger().GetError())
		if want == workRootMissing {
			if remove, ok := req.(*pb.RemoveLedgerRequest); ok {
				if got := r.GetRemoveLedger().GetOutcome(); got != pb.RemoveLedgerResult_OUTCOME_ABSENT {
					f.t.Errorf("%T with a missing work root: %v", remove, r)
				}
				continue
			}
		}
		if got != want {
			f.t.Errorf("%T: wanted %s, got %v", req, want, r)
		}
	}
}

func TestSnapshotLayoutRefusals(t *testing.T) {
	t.Run("missing work root", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		l := f.locator(id)
		l.WorkRoot = filepath.Join(f.root, "missing", "root")
		f.expectRefusals(l, workRootMissing)
		if _, err := os.Lstat(filepath.Dir(l.WorkRoot)); !os.IsNotExist(err) {
			t.Fatalf("missing path was created: %v", err)
		}
	})
	t.Run("state under missing work root", func(t *testing.T) {
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		missing := filepath.Join(base, "missing")
		f := newFixture(t, ledgersnap.Options{Root: filepath.Join(missing, "state")})
		l := f.locator(id)
		l.WorkRoot = missing
		f.expectRefusals(l, workRootMissing)
		if _, err := os.Lstat(missing); !os.IsNotExist(err) {
			t.Fatalf("resolving state created the work root: %v", err)
		}
	})
	for _, layout := range []string{".circus", ".circus/" + id} {
		t.Run("symlink "+layout, func(t *testing.T) {
			f := newFixture(t, ledgersnap.Options{})
			outside := filepath.Join(f.root, "outside")
			if err := os.Mkdir(outside, 0700); err != nil {
				t.Fatal(err)
			}
			link := filepath.Join(f.root, layout)
			if err := os.MkdirAll(filepath.Dir(link), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, link); err != nil {
				t.Fatal(err)
			}
			f.expectRefusals(f.locator(id), pathConflict)
			if got, err := os.Readlink(link); got != outside || err != nil {
				t.Fatalf("changed symlink: %q, %v", got, err)
			}
			if got := entries(t, outside); len(got) != 0 {
				t.Fatalf("followed layout symlink: %v", got)
			}
		})
	}
	t.Run("unowned directory and mismatched identity", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		path := f.target(id)
		sentinel := filepath.Join(path, "manual.md")
		write(t, sentinel, "manual")
		f.expectRefusals(f.locator(id), notOwned)
		if read(t, sentinel) != "manual" {
			t.Fatal("unowned files changed")
		}
		if err := os.RemoveAll(path); err != nil {
			t.Fatal(err)
		}
		f.ready(base1, "owned.md", "owned")
		if err := os.Rename(path, path+"-moved"); err != nil {
			t.Fatal(err)
		}
		write(t, sentinel, "replacement")
		f.expectRefusals(f.locator(id), notOwned)
		if read(t, sentinel) != "replacement" || read(t, filepath.Join(path+"-moved", "owned.md")) != "owned" {
			t.Fatal("directories changed")
		}
	})
	t.Run("target owned by another id", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		path := f.ready(base1, "owned.md", "owned")
		l := f.locator("other")
		l.SessionName = id
		f.expectRefusals(l, notOwned)
		if read(t, filepath.Join(path, "owned.md")) != "owned" {
			t.Fatal("owned file changed")
		}
	})
	t.Run("unrelated staging", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		file := filepath.Join(f.staging(), strings.Repeat("a", 32), "keep")
		write(t, file, "manual stage")
		if r := f.run(&pb.RemoveLedgerRequest{}).GetRemoveLedger(); r.Outcome != pb.RemoveLedgerResult_OUTCOME_ABSENT {
			t.Fatal(r)
		}
		f.ready(base1, "a.md", "a")
		if r := f.collect(); r.Outcome != pb.CollectLedgerResult_OUTCOME_COLLECTED {
			t.Fatal(r)
		}
		if read(t, file) != "manual stage" {
			t.Fatal("unrelated staging was used")
		}
	})
	t.Run("locator mismatch", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		r := f.prepare(&pb.PrepareLedgerRequest{Files: files("staged.md", "data")})
		if r.Outcome != pb.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED {
			t.Fatal(r)
		}
		l := f.locator(id)
		l.WorkRoot = filepath.Join(f.root, "also-missing")
		f.expectRefusals(l, invalid)
		l = f.locator(id)
		l.SessionName = "other"
		f.expectRefusals(l, invalid)
		if read(t, filepath.Join(f.tree(id), "staged.md")) != "data" {
			t.Fatal("owned staging changed")
		}
	})
	t.Run("locator syntax and reserved kind", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		for _, edit := range []func(*pb.SnapshotLocator){
			func(l *pb.SnapshotLocator) { l.SessionName = "Upper" },
			func(l *pb.SnapshotLocator) { l.SessionName = "two--hyphens" },
			func(l *pb.SnapshotLocator) { l.SessionName = strings.Repeat("a", 49) },
			func(l *pb.SnapshotLocator) { l.WorkRoot += "/." },
			func(l *pb.SnapshotLocator) { l.WorkRoot = "relative" },
			func(l *pb.SnapshotLocator) { l.WorkRoot = "/" + strings.Repeat("a", 4096) },
			func(l *pb.SnapshotLocator) { l.Kind = pb.RepositoryKind_REPOSITORY_KIND_UNSPECIFIED },
			func(l *pb.SnapshotLocator) { l.Kind = pb.RepositoryKind(99) },
		} {
			l := f.locator(id)
			edit(l)
			f.expectRefusals(l, invalid)
		}
		l := f.locator(strings.Repeat("A", 128))
		l.SessionName = "cli"
		r := f.prepare(&pb.PrepareLedgerRequest{Locator: l, Last: true})
		if r.GetPath() != f.target("cli") {
			t.Fatalf("valid maximum-length session id: %v", r)
		}
	})
}

func TestSnapshotLayoutRenameRaces(t *testing.T) {
	t.Run("session directory replaced before publish", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		parent := filepath.Dir(f.target(id))
		ledgersnap.SetBeforeInstall(f.svc, func() {
			if err := os.Rename(parent, parent+"-moved"); err != nil {
				t.Error(err)
				return
			}
			if err := os.Mkdir(parent, 0700); err != nil {
				t.Error(err)
			}
		})
		r := f.prepare(&pb.PrepareLedgerRequest{Last: true})
		if r.Error != pathConflict || len(entries(t, parent)) != 0 || len(entries(t, parent+"-moved")) != 0 {
			t.Fatalf("publish after rename: %v", r)
		}
	})
	t.Run("destination appears at install", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		target := f.target(id)
		ledgersnap.SetBeforeRename(f.svc, func() {
			if err := os.Mkdir(target, 0700); err != nil {
				t.Error(err)
			}
		})
		r := f.prepare(&pb.PrepareLedgerRequest{Files: files("base.md", "base"), Last: true, TotalFiles: 1})
		if r.Error != notOwned || len(entries(t, target)) != 0 {
			t.Fatalf("replaced a concurrently created directory: %v", r)
		}
	})
	t.Run("target replaced before remove", func(t *testing.T) {
		f := newFixture(t, ledgersnap.Options{})
		target := f.ready(base1, "owned.md", "owned")
		ledgersnap.SetBeforeRemove(f.svc, func() {
			if err := os.Rename(target, target+"-moved"); err != nil {
				t.Error(err)
				return
			}
			write(t, filepath.Join(target, "unowned.md"), "unowned")
		})
		r := f.run(&pb.RemoveLedgerRequest{}).GetRemoveLedger()
		if r.Error != notOwned || read(t, filepath.Join(target, "unowned.md")) != "unowned" ||
			read(t, filepath.Join(target+"-moved", "owned.md")) != "owned" {
			t.Fatalf("remove after rename: %v", r)
		}
	})
}

func TestSnapshotStagesOnWorkRootMount(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	ignore := filepath.Join(f.root, ".circus", ".gitignore")
	write(t, ignore, "some-pattern\n")
	if r := f.prepare(&pb.PrepareLedgerRequest{Files: files("staged.md", "data")}); r.Outcome != pb.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED {
		t.Fatal(r)
	}
	stage, err := os.Open(f.tree(id))
	if err != nil {
		t.Fatal(err)
	}
	defer stage.Close()
	dest, err := os.Open(filepath.Dir(f.target(id)))
	if err != nil {
		t.Fatal(err)
	}
	defer dest.Close()
	if !snapshot.SameFileSystem(stage, dest) || snapshot.CheckMount(int(stage.Fd()), int(dest.Fd()), "") != nil {
		t.Fatal("staging and destination are on different mounts")
	}
	if got := read(t, ignore); got != "some-pattern\n*\n" {
		t.Fatalf(".gitignore = %q", got)
	}
}

func TestSnapshotStagingRefusesExistingFile(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	if r := f.prepare(&pb.PrepareLedgerRequest{Files: files("first.md", "first")}); r.Outcome != pb.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED {
		t.Fatal(r)
	}
	outside := filepath.Join(f.root, "outside.md")
	write(t, outside, "keep")
	conflict := filepath.Join(f.tree(id), "last.md")
	if err := os.Link(outside, conflict); err != nil {
		t.Fatal(err)
	}
	last := &pb.PrepareLedgerRequest{ChunkIndex: 1, Last: true, TotalFiles: 2, Files: files("last.md", "requested")}
	if r := f.prepare(last); r.Error != invalid {
		t.Fatalf("unexpected staged file: %v", r)
	}
	if read(t, outside) != "keep" || read(t, conflict) != "keep" {
		t.Fatal("staging truncated an existing file")
	}
	if err := os.Remove(conflict); err != nil {
		t.Fatal(err)
	}
	if r := f.prepare(last); r.Outcome != pb.PrepareLedgerResult_OUTCOME_READY || read(t, filepath.Join(r.Path, "last.md")) != "requested" {
		t.Fatalf("retry after conflict: %v", r)
	}
}

func TestSnapshotResetClearsPreviousRebaseJournal(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.ready(base1, "old.md", "old base")
	stage := f.stage(id)
	write(t, filepath.Join(stage, "aside"), "old session edit")
	write(t, filepath.Join(stage, "aside.path"), `{"path":"old.md","expected":"`+snapshot.Hash("old base")+`"}`)
	r := f.prepare(&pb.PrepareLedgerRequest{
		BaseCommit: base2, Files: files("new.md", "new base"), Last: true, TotalFiles: 1, Reset_: true,
	})
	if r.GetPath() != path {
		t.Fatalf("reset: %v", r)
	}
	if got := changes(f.collect()); got != "" {
		t.Fatalf("obsolete rebase recovered into the reset tree: %s", got)
	}
	if got := entries(t, path); len(got) != 1 || got[0] != "new.md" {
		t.Fatalf("files after reset and collection: %v", got)
	}
}
