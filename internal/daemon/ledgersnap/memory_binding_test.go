package ledgersnap

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func TestMemoryBindingSurvivesInterruptedOwnershipWrite(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s := New(Options{Root: filepath.Join(root, "state")})
	l := locator{SessionID: "session-id", WorkRoot: root, SessionName: "main", Kind: "memory"}
	func() {
		c, done, f := s.begin(l, true)
		if f != nil {
			t.Fatal(f.detail)
		}
		defer done()
		// Obstruct the owner's atomic rename, after the index is written.
		obstruction := filepath.Join(c.state.Name(), l.recordName())
		if err := os.Mkdir(obstruction, 0700); err != nil {
			t.Fatal(err)
		}
		if err := c.saveOwner(c.owner); err == nil {
			t.Fatal("owner write succeeded despite the obstruction")
		}
		if err := os.Remove(obstruction); err != nil {
			t.Fatal(err)
		}
		if key, err := readMemoryBinding(c.state, memoryBindingName(l.path())); err != nil || key != l.key() {
			t.Fatalf("reservation after interrupted owner write: %q, %v", key, err)
		}
	}()
	if dir, err := s.OpenMemorySnapshot(t.Context(), l.path()); dir != nil || err == nil ||
		!strings.Contains(err.Error(), "snapshot ownership could not be verified") {
		if dir != nil {
			_ = dir.Close()
		}
		t.Fatalf("incomplete ownership permitted fallback: %v, %v", dir, err)
	}
	r, f := s.prepare(t.Context(), &pb.PrepareLedgerRequest{
		Locator: &pb.SnapshotLocator{SessionId: l.SessionID, WorkRoot: l.WorkRoot, SessionName: l.SessionName,
			Kind: pb.RepositoryKind_REPOSITORY_KIND_MEMORY},
		BaseCommit: strings.Repeat("1", 40), Last: true,
	})
	if f != nil || r.GetPath() != l.path() {
		t.Fatalf("retry did not complete the reservation: %v, %v", r, f)
	}
	dir, err := s.OpenMemorySnapshot(t.Context(), l.path())
	if err != nil || dir == nil {
		t.Fatalf("lookup after retry: %v, %v", dir, err)
	}
	_ = dir.Close()
}
