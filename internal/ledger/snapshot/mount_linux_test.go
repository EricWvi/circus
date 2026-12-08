package snapshot

import (
	"errors"
	"os"
	"testing"

	"golang.org/x/sys/unix"
)

func TestMemoryCollectRejectsMountEntry(t *testing.T) {
	root, err := os.Open("/")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	fd := int(root.Fd())
	if err := CheckMount(fd, fd, "proc"); !errors.Is(err, unix.EXDEV) {
		t.Skipf("/proc is not a distinct accessible mount: %v", err)
	}
	s := newScan(t.Context(), true)
	// A flat memory scan never opens this directory. Only the check on the
	// named entry can report a crossing instead of a directory problem.
	if err := s.entry(fd, "", "proc", 0); !errors.Is(err, unix.EXDEV) {
		t.Fatalf("scan of a mounted directory entry: %v, problems %v", err, s.problems)
	}
}
