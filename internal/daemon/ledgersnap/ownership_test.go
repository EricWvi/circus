package ledgersnap_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/ledgersnap"
	"github.com/EricWvi/circus/internal/daemon/workspace"
	"golang.org/x/sys/unix"
)

func TestSnapshotOwnershipIgnoresDeviceRenumbering(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.ready(base1, "a.md", "base")
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		t.Fatal(err)
	}
	f.editOwnership(id, func(record map[string]json.RawMessage) {
		var target map[string]json.RawMessage
		if err := json.Unmarshal(record["Target"], &target); err != nil {
			t.Fatal(err)
		}
		if target["Inode"] == nil || target["FSID"] == nil || target["Device"] != nil {
			t.Fatalf("invalid persistent filesystem identity: %s", record["Target"])
		}
		target["Device"] = json.RawMessage(fmt.Sprint(uint64(st.Dev) + 1))
		var err error
		if record["Target"], err = json.Marshal(target); err != nil {
			t.Fatal(err)
		}
	})
	if r := f.collect(); r.Outcome != pb.CollectLedgerResult_OUTCOME_COLLECTED || r.CurrentBaseCommit != base1 {
		t.Fatalf("collect after device renumbering: %v", r)
	}
	if r := f.run(&pb.RemoveLedgerRequest{}).GetRemoveLedger(); r.Outcome != pb.RemoveLedgerResult_OUTCOME_REMOVED {
		t.Fatalf("remove after device renumbering: %v", r)
	}
}

func TestSnapshotWorkRootAlias(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	bound := filepath.Join(f.root, "first", "work")
	other := filepath.Join(f.root, "second", "work")
	for _, dir := range []string{bound, other} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(f.root, "alias")
	setAlias := func(dir string) {
		t.Helper()
		if err := os.Remove(alias); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Dir(dir), alias); err != nil {
			t.Fatal(err)
		}
	}
	setAlias(bound)
	l := f.locator(id)
	l.WorkRoot = filepath.Join(alias, "work")
	prepare := func() *pb.PrepareLedgerResult {
		return f.prepare(&pb.PrepareLedgerRequest{Locator: l, Files: files("a.md", "base"), Last: true, TotalFiles: 1})
	}
	want := filepath.Join(l.WorkRoot, ".circus", id, "ledger")
	if r := prepare(); r.GetPath() != want {
		t.Fatalf("prepare via alias: %v", r)
	}
	if got := f.ownerName(id, "RealRoot"); got != bound {
		t.Fatalf("real root: %q", got)
	}
	if r := f.run(&pb.CollectLedgerRequest{Locator: l}).GetCollectLedger(); r.CurrentBaseCommit != base1 || r.Error != 0 {
		t.Fatalf("collect via alias: %v", r)
	}
	setAlias(other)
	f.expectRefusals(l, notOwned)
	if got := entries(t, other); len(got) != 0 {
		t.Fatalf("retargeted alias was used: %v", got)
	}
	setAlias(bound)
	if r := prepare(); r.GetPath() != want || read(t, filepath.Join(want, "a.md")) != "base" {
		t.Fatalf("prepare after restoring alias: %v", r)
	}
	if r := f.run(&pb.RemoveLedgerRequest{Locator: l}).GetRemoveLedger(); r.Outcome != pb.RemoveLedgerResult_OUTCOME_REMOVED {
		t.Fatalf("remove via alias: %v", r)
	}
}

func TestSnapshotRemoveMissingWorkRootClearsState(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	l := f.locator(id)
	l.WorkRoot = filepath.Join(f.root, "work")
	if err := os.Mkdir(l.WorkRoot, 0700); err != nil {
		t.Fatal(err)
	}
	req := &pb.PrepareLedgerRequest{Locator: l, Last: true}
	if r := f.prepare(req); r.GetOutcome() != pb.PrepareLedgerResult_OUTCOME_READY {
		t.Fatal(r)
	}
	write(t, filepath.Join(f.state, snapshotKey(id)+".pending"), "interrupted")
	if err := os.Rename(l.WorkRoot, l.WorkRoot+"-away"); err != nil {
		t.Fatal(err)
	}
	state, err := os.Open(f.state)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	lock, err := workspace.LockBeside(state, snapshotKey(id))
	if err != nil {
		t.Fatal(err)
	}
	remove := func() *pb.RemoveLedgerResult { return f.run(&pb.RemoveLedgerRequest{Locator: l}).GetRemoveLedger() }
	busyResult := remove()
	lock.Release()
	if busyResult.GetError() != pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_BUSY {
		t.Fatal(busyResult)
	}
	if r := remove(); r.GetOutcome() != pb.RemoveLedgerResult_OUTCOME_ABSENT {
		t.Fatal(r)
	}
	if got := entries(t, f.state); !slices.Equal(got, []string{".manifests"}) {
		t.Fatalf("state after removal: %v", got)
	}
	if got := entries(t, filepath.Dir(f.manifestPath())); len(got) != 0 {
		t.Fatalf("manifests after removal: %v", got)
	}
	if r := remove(); r.GetOutcome() != pb.RemoveLedgerResult_OUTCOME_ABSENT {
		t.Fatal(r)
	}
	if _, err := os.Stat(l.WorkRoot); !os.IsNotExist(err) {
		t.Fatalf("work root recreated: %v", err)
	}
}

func TestSnapshotStagingIntentRecovery(t *testing.T) {
	for _, name := range []string{"stage not yet created", "stage created", "tree created"} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t, ledgersnap.Options{})
			path := f.ready(base1, "a.md", "base")
			stage := f.stage(id)
			if name == "tree created" {
				tree := strings.Repeat("c", 32)
				f.editOwnership(id, func(record map[string]json.RawMessage) {
					record["TreeName"] = json.RawMessage(fmt.Sprintf("%q", tree))
				})
				if err := os.Mkdir(filepath.Join(stage, tree), 0700); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.Remove(stage); err != nil {
					t.Fatal(err)
				}
				stageName := strings.Repeat("b", 32)
				stage = filepath.Join(f.staging(), stageName)
				f.editOwnership(id, func(record map[string]json.RawMessage) {
					record["StageName"] = json.RawMessage(fmt.Sprintf("%q", stageName))
					record["Stage"] = json.RawMessage("{}")
				})
				if name == "stage created" {
					if err := os.Mkdir(stage, 0700); err != nil {
						t.Fatal(err)
					}
				}
			}
			if r := f.collect(); r.Outcome != pb.CollectLedgerResult_OUTCOME_COLLECTED {
				t.Fatal(r)
			}
			if r := f.prepare(&pb.PrepareLedgerRequest{BaseCommit: base2, Reset_: true, Last: true, Files: files("b.md", "replacement"), TotalFiles: 1}); r.GetPath() != path {
				t.Fatal(r)
			}
			if !slices.Equal(entries(t, path), []string{"b.md"}) || f.stage(id) != stage {
				t.Fatal("the staging intent was not completed")
			}
		})
	}
}

func TestSnapshotReadyPreservesIgnoreRules(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.ready(base1, "a.md", "base")
	ignore := filepath.Join(f.root, ".circus", ".gitignore")
	for _, tc := range []struct{ old, want string }{
		{"# keep\ncustom", "# keep\ncustom\n*\n"},
		{"*\n# keep\n", "*\n# keep\n"},
		{"*\n!memory/\n", "*\n!memory/\n*\n"},
		{"!one\r\n*  \r\n", "!one\r\n*  \r\n"},
	} {
		write(t, ignore, tc.old)
		if got := f.ready(base1, "a.md", "base"); got != path {
			t.Fatal(got)
		}
		if got := read(t, ignore); got != tc.want {
			t.Errorf("%q became %q, want %q", tc.old, got, tc.want)
		}
	}
	if err := os.Remove(ignore); err != nil {
		t.Fatal(err)
	}
	f.ready(base1, "a.md", "base")
	if got := read(t, ignore); got != "*" {
		t.Fatalf("recreated ignore: %q", got)
	}
}

func TestSnapshotCleanupResumesWithinEntryBudget(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	for _, name := range []string{"first", "second", "third"} {
		if r := f.prepare(&pb.PrepareLedgerRequest{Locator: f.locator(name), Files: files("a.md", "a")}); r.GetOutcome() != pb.PrepareLedgerResult_OUTCOME_CHUNK_ACCEPTED {
			t.Fatal(r)
		}
		f.ageStage(name)
	}
	// Two directory entries leave insufficient budget to clear one stage.
	ledgersnap.RunCleanup(f.svc, t.Context(), 2)
	if got := entries(t, f.staging()); len(got) != 3 {
		t.Fatalf("cleanup overspent its entry budget: %v", got)
	}
	ledgersnap.RunCleanup(f.svc, t.Context(), 100)
	if got := entries(t, f.staging()); len(got) == 0 || len(got) == 3 {
		t.Fatalf("cleanup restarted or did not resume: %v", got)
	}
	// Partial deletion dirties the directory. Age any unfinished stages
	// again to model the next hourly maintenance tick.
	for _, name := range entries(t, f.staging()) {
		old := time.Now().Add(-2 * ledgersnap.StagingTTL)
		if err := os.Chtimes(filepath.Join(f.staging(), name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	ledgersnap.RunCleanup(f.svc, t.Context(), 100)
	if got := entries(t, f.staging()); len(got) != 0 {
		t.Fatalf("unfinished stages: %v", got)
	}
}
