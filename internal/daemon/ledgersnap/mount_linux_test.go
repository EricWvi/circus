package ledgersnap_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/ledgersnap"
	"github.com/EricWvi/circus/internal/ledger/snapshot"
	"golang.org/x/sys/unix"
)

func TestSnapshotRefusesMountCrossing(t *testing.T) {
	root, err := os.Open("/")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := snapshot.CheckMount(int(root.Fd()), int(root.Fd()), "proc"); !errors.Is(err, unix.EXDEV) {
		t.Fatalf("crossing into /proc: %v", err)
	}
	f := newFixture(t, ledgersnap.Options{})
	source := filepath.Join(f.root, "bind-source")
	target := filepath.Join(f.root, ".circus")
	for _, dir := range []string{source, target} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	write(t, filepath.Join(source, "keep"), "original")
	if err := unix.Mount(source, target, "", unix.MS_BIND, ""); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("bind mounting requires mount privileges: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(target, 0); err != nil {
			t.Error(err)
		}
	})
	f.expectRefusals(f.locator(id), pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_CROSS_DEVICE)
	if read(t, filepath.Join(source, "keep")) != "original" || len(entries(t, source)) != 1 {
		t.Fatal("mount contents changed")
	}
}

func TestSnapshotCollectRefusesBindMountedFile(t *testing.T) {
	f := newFixture(t, ledgersnap.Options{})
	path := filepath.Join(f.ready(base1, "entry.md", "base"), "entry.md")
	// A self-bind retains all the inode stats used for the unchanged-file
	// shortcut. The named entry still crosses a mount boundary.
	if err := unix.Mount(path, path, "", unix.MS_BIND, ""); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("bind mounting requires mount privileges: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(path, 0); err != nil {
			t.Error(err)
		}
	})
	r := f.collect()
	if r.GetError() != pb.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_CROSS_DEVICE {
		t.Fatalf("collect: %v", r)
	}
}
