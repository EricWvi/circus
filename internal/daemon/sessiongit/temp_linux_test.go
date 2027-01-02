package sessiongit

import (
	"errors"
	"os"
	"testing"

	"golang.org/x/sys/unix"
)

// A directory listing after the read would miss short-lived files.
func TestNoTemporaryDiffInputs(t *testing.T) {
	c := initRepo(t)
	c.write("f", "before\n")
	c.commit("base")
	c.write("f", "staged\n")
	c.git("add", "f")
	c.write("f", "working\n")
	c.write("new", "untracked\n")
	tmp := t.TempDir()
	for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(key, tmp)
	}
	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	must(t, err)
	defer unix.Close(fd)
	for _, dir := range []string{tmp, c.dir, c.dir + "/.git"} {
		_, err := unix.InotifyAddWatch(fd, dir, unix.IN_CREATE|unix.IN_MOVED_TO)
		must(t, err)
	}
	c.status(false)
	c.diff("f", staged)
	c.diff("f", unstaged)
	c.diff("new", unstaged)
	var events [8192]byte
	if n, err := unix.Read(fd, events[:]); !errors.Is(err, unix.EAGAIN) {
		t.Fatalf("file created during read: %q, %v", events[:max(0, n)], err)
	}
	entries, err := os.ReadDir(tmp)
	must(t, err)
	if len(entries) != 0 {
		t.Fatal(entries)
	}
}
