package ledgersnap_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/ledgersnap"
	"github.com/EricWvi/circus/internal/daemon/projectcontext"
	"github.com/EricWvi/circus/internal/daemon/workspace"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"github.com/EricWvi/circus/internal/memoryfmt"
)

func (f *fixture) projectMemoryRead(path string) func(context.Context) *pb.ProjectContextResult_MemoryIndex {
	tool := projectcontext.New(f.root, "/bin/bash")
	tool.OpenMemorySnapshot = f.svc.OpenMemorySnapshot
	return func(ctx context.Context) *pb.ProjectContextResult_MemoryIndex {
		r, err := tool.Run(ctx, &pb.DeviceCall{
			Tool: &pb.DeviceCall_ProjectContext{ProjectContext: &pb.ProjectContextRequest{Cwd: f.root, MemoryDir: path}},
		})
		if err != nil {
			return &pb.ProjectContextResult_MemoryIndex{
				Outcome: pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED, ErrorDetail: err.Error(),
			}
		}
		return r.GetProjectContext().GetMemoryIndex()
	}
}

func TestProjectContextConcurrentMemoryIndexReads(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.readyMemory(base1, files(memoryfmt.Index, "shared index"))
	read := f.projectMemoryRead(path)
	state, err := os.Open(f.state)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	// Keep a reader's lock open while the other readers run. Even a
	// serial scheduler then detects any use of an exclusive lock.
	guard, err := workspace.LockSharedBeside(t.Context(), state, snapshot.Hash(id+"/memory"))
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Release()
	const count = 8
	start := make(chan struct{})
	results := make(chan *pb.ProjectContextResult_MemoryIndex, count)
	for range count {
		go func() {
			<-start
			results <- read(t.Context())
		}()
	}
	close(start)
	for range count {
		if r := <-results; r.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ ||
			string(r.GetContent()) != "shared index" {
			t.Errorf("concurrent memory index read: %v", r)
		}
	}
}

func TestProjectContextMemoryIndexWaitsForSnapshotCall(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.readyMemory(base1, files(memoryfmt.Index, "old"))
	read := f.projectMemoryRead(path)
	synctest.Test(t, func(t *testing.T) {
		locked, release := make(chan struct{}), make(chan struct{})
		ledgersnap.SetBeforeInstall(f.svc, func() {
			close(locked)
			<-release
		})
		defer ledgersnap.SetBeforeInstall(f.svc, nil)
		prepared := make(chan *pb.PrepareLedgerResult, 1)
		go func() {
			result, err := f.svc.Tools()[0].Run(t.Context(), &pb.DeviceCall{
				Tool: &pb.DeviceCall_PrepareLedger{PrepareLedger: &pb.PrepareLedgerRequest{
					Locator: f.memoryLocator(), BaseCommit: base2, Reset_: true, Last: true, TotalFiles: 1,
					Files: files(memoryfmt.Index, "new"),
				}},
			})
			if err != nil {
				t.Error(err)
			}
			prepared <- result.GetPrepareLedger()
		}()
		select {
		case <-locked:
		case r := <-prepared:
			t.Fatalf("reset did not reach installation: %v", r)
		}
		result := make(chan *pb.ProjectContextResult_MemoryIndex, 1)
		go func() { result <- read(t.Context()) }()
		synctest.Wait()
		select {
		case got := <-result:
			t.Errorf("read completed while the snapshot call held the lock: %v", got)
			close(release)
			<-prepared
			return
		default:
		}
		close(release)
		if got := <-prepared; got.GetOutcome() != pb.PrepareLedgerResult_OUTCOME_READY {
			t.Errorf("reset: %v", got)
		}
		if got := <-result; got.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ ||
			string(got.GetContent()) != "new" {
			t.Errorf("read after reset: %v", got)
		}
	})
}

func TestProjectContextRejectsUnverifiableMemoryBinding(t *testing.T) {
	for _, variant := range []string{"index", "owner", "missing owner", "empty target identity", "state directory"} {
		t.Run(variant, func(t *testing.T) {
			f := newFixture(t, ledgersnap.Options{})
			path := f.readyMemory(base1, files(memoryfmt.Index, "must not be read without verification"))
			binding := filepath.Join(f.state, snapshot.Hash(path)+".memory-path")
			owner := filepath.Join(f.state, snapshot.Hash(id+"/memory")+".owner")
			projectRead := f.projectMemoryRead(path)
			if r := projectRead(t.Context()); r.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ {
				t.Fatalf("before corruption: %v", r)
			}
			switch variant {
			case "index":
				write(t, binding, "bad index record")
			case "owner":
				write(t, owner, "bad owner record")
			case "missing owner":
				if err := os.Remove(owner); err != nil {
					t.Fatal(err)
				}
			case "empty target identity":
				var record map[string]json.RawMessage
				if err := json.Unmarshal([]byte(read(t, owner)), &record); err != nil {
					t.Fatal(err)
				}
				record["Target"] = json.RawMessage("{}")
				data, err := json.Marshal(record)
				if err != nil {
					t.Fatal(err)
				}
				write(t, owner, string(data))
			case "state directory":
				if err := os.Rename(f.state, f.state+"-real"); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(f.state+"-real", f.state); err != nil {
					t.Fatal(err)
				}
			}
			r := projectRead(t.Context())
			if r.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED ||
				!strings.Contains(r.GetErrorDetail(), "snapshot ownership could not be verified") || len(r.GetContent()) != 0 {
				t.Fatalf("state %s allowed a read: %v", variant, r)
			}
		})
	}
}

func TestMemoryPathBindingIsRemoved(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := f.readyMemory(base1, files(memoryfmt.Index, "old"))
	key := snapshot.Hash(id + "/memory")
	binding := filepath.Join(f.state, snapshot.Hash(path)+".memory-path")
	if got := read(t, binding); got != key {
		t.Fatalf("path binding names %q, want %q", got, key)
	}
	projectRead := f.projectMemoryRead(path)
	if r := projectRead(t.Context()); r.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ {
		t.Fatal(r)
	}
	if r := f.run(&pb.RemoveLedgerRequest{Locator: f.memoryLocator()}).GetRemoveLedger(); r.GetOutcome() != pb.RemoveLedgerResult_OUTCOME_REMOVED {
		t.Fatal(r)
	}
	for _, name := range []string{binding, filepath.Join(f.state, key+".owner"), filepath.Join(f.state, "."+key+".circus-lock")} {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			t.Fatalf("state record %q remains: %v", name, err)
		}
	}
	write(t, filepath.Join(path, memoryfmt.Index), "ordinary unbound path")
	if r := projectRead(t.Context()); r.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ ||
		string(r.GetContent()) != "ordinary unbound path" {
		t.Fatalf("no-binding fallback: %v", r)
	}
}

func TestNonEmptyStagingIntentIsNotOwned(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	f.ready(base1, "owned.md", "owned")
	stage := f.stage(id)
	f.editOwnership(id, func(record map[string]json.RawMessage) { record["Stage"] = json.RawMessage("{}") })
	foreign := filepath.Join(stage, "foreign")
	write(t, foreign, "keep")
	if r := f.prepare(&pb.PrepareLedgerRequest{BaseCommit: base2, Reset_: true, Last: true}); r.GetError() != notOwned {
		t.Fatalf("prepare adopted a nonempty intent directory: %v", r)
	}
	if r := f.run(&pb.RemoveLedgerRequest{}).GetRemoveLedger(); r.GetError() != notOwned {
		t.Fatalf("remove adopted a nonempty intent directory: %v", r)
	}
	if got := read(t, foreign); got != "keep" {
		t.Fatalf("staging refusal changed a foreign file: %q", got)
	}
}
