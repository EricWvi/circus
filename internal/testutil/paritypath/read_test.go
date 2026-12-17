package paritypath

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
)

func TestFullRead(t *testing.T) {
	dir := t.TempDir()
	if FullRead(t, dir, 1, 0) || FullRead(t, os.DevNull, 1, 2) {
		t.Fatal("non-regular file counted as a full read")
	}
	path := filepath.Join(dir, "text")
	for _, data := range []string{strings.Repeat("x", 65536) + "\n", "\xff\xfe\x0a\x01\x0a\x00"} {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if FullRead(t, path, 1, 2) || !FullRead(t, path, 1, 3) || FullRead(t, path, 2, 0) || !FullRead(t, path, 0, 0) {
			t.Fatal("unexpected coverage for a file with a trailing newline")
		}
	}
}

func TestStopsAtLineLimit(t *testing.T) {
	source := io.MultiReader(strings.NewReader("a\nb\n"), iotest.ErrReader(errors.New("read beyond the limit")))
	if fewerLines(t, source, 3) {
		t.Fatal("expected at least three lines")
	}
}
