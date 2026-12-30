//go:build embed_rg

package ripgrep

import (
	"bytes"
	"crypto/sha256"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestInstallAndRepair(t *testing.T) {
	state := temp(t)
	path, err := executable(state)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil || before.Mode() != 0755 {
		t.Fatal(before, err)
	}
	if _, err = executable(state); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatal("valid installation replaced", err)
	}
	for _, bad := range [][]byte{[]byte("bad"), make([]byte, len(binary))} {
		if err := os.WriteFile(path, bad, 0755); err != nil {
			t.Fatal(err)
		}
		if _, err = executable(state); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, binary) {
			t.Fatal("repair failed", err)
		}
	}
}

func TestVerifyFileIdentityAndPruneOldReleases(t *testing.T) {
	state := temp(t)
	root := filepath.Join(state, "ripgrep")
	for _, name := range []string{"14.1.1", "15.0.0", "unrelated"} {
		dir := filepath.Join(root, name)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "rg"), []byte("old"), 0755); err != nil {
			t.Fatal(err)
		}
	}
	path, err := executable(state)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"14.1.1", "15.0.0"} {
		if _, err := os.Stat(filepath.Join(root, name)); !os.IsNotExist(err) {
			t.Fatalf("%s remains: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "unrelated", "rg")); err != nil {
		t.Fatal(err)
	}

	// Simulate the next daemon starting with an existing installation.
	installation.verified = nil
	original := digest
	defer func() { digest = original }()
	checks := 0
	digest = func() [sha256.Size]byte { checks++; return original() }
	check := func(want int) {
		t.Helper()
		if got, err := executable(state); err != nil || got != path || checks != want {
			t.Fatalf("path=%q err=%v checks=%d want=%d", got, err, checks, want)
		}
	}
	check(1)
	check(1)
	stamp := time.Unix(1234567890, 0)
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	check(2)
	check(2)
	// A different inode with the same size and mtime must be verified.
	if err := os.WriteFile(path+".new", make([]byte, len(binary)), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path+".new", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path+".new", stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	check(3)
	check(3)
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, binary) {
		t.Fatal("replacement was not repaired", err)
	}
}
