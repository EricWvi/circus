package sessiongit

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/sessionfile"
	"github.com/EricWvi/circus/internal/wire"
)

func TestContentsAndHunks(t *testing.T) {
	c := initRepo(t)
	unchanged := strings.Repeat("unchanged\n", 12)
	c.write("changed", "one\n"+unchanged+"two\n")
	c.write("deleted", "gone")
	c.write("end", "last\n")
	c.commit("base")
	c.write("changed", "one!\n"+unchanged+"two!\n")
	c.write("end", "last")
	c.write("added", "first\nsecond\n")
	must(t, os.Remove(c.dir+"/deleted"))
	c.git("add", "-A")
	c.write("untracked", "hello")
	c.write("changed", "new\n"+unchanged+"tail")
	for _, tc := range []struct {
		path string
		side pb.SessionGitSide
	}{
		{"changed", staged}, {"changed", unstaged}, {"added", staged}, {"deleted", staged}, {"end", staged}, {"untracked", unstaged},
	} {
		d := c.diff(tc.path, tc.side)
		args := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3"}
		code := 0
		if tc.side == staged {
			args = append(args, "--cached")
		}
		if tc.path == "untracked" {
			args = append(args, "--no-index", "--", "/dev/null", tc.path)
			code = 1
		} else {
			args = append(args, "--", tc.path)
		}
		if len(d.Hunks) == 0 {
			t.Fatal(tc, d)
		}
		comparePatch(t, c.command("", code, args...), d)
	}
	initial := c.diff("changed", unstaged).Version
	if initial != c.diff("changed", unstaged).Version {
		t.Fatal("unstable version")
	}
	c.write("changed", "new\n"+unchanged+"TAIL")
	working := c.diff("changed", unstaged).Version
	if initial == working {
		t.Fatal("worktree edit kept version")
	}
	c.git("restore", "--staged", "changed")
	if working == c.diff("changed", unstaged).Version {
		t.Fatal("index edit kept version")
	}
}

func TestContentLimits(t *testing.T) {
	c := initRepo(t)
	for i, tc := range []struct {
		data  string
		state pb.SessionGitContent_State
	}{
		{"", pb.SessionGitContent_STATE_TEXT}, {"zero\x00", pb.SessionGitContent_STATE_BINARY}, {"invalid\xff", pb.SessionGitContent_STATE_BINARY},
		{strings.Repeat("a", wire.MaxSessionGitContent-1), pb.SessionGitContent_STATE_TEXT},
		{strings.Repeat("a", wire.MaxSessionGitContent), pb.SessionGitContent_STATE_TEXT},
		{strings.Repeat("a", wire.MaxSessionGitContent+1), pb.SessionGitContent_STATE_TOO_LARGE},
	} {
		path := fmt.Sprint(i)
		c.write(path, tc.data)
		for _, side := range []pb.SessionGitSide{unstaged, staged} {
			if side == staged {
				c.git("add", path)
			}
			d := c.diff(path, side)
			if d.Old.State != pb.SessionGitContent_STATE_ABSENT || d.Old.SizeBytes != 0 || d.New.State != tc.state || d.New.SizeBytes != int64(len(tc.data)) {
				t.Fatalf("%d: %s %d", i, d.New.State, d.New.SizeBytes)
			}
			if tc.state == pb.SessionGitContent_STATE_TEXT {
				if d.New.Text != tc.data || tc.data == "" && len(d.Hunks) != 0 {
					t.Fatal("incomplete text")
				}
			} else if d.New.Text != "" || len(d.Hunks) != 0 {
				t.Fatal("non-text diff")
			}
		}
	}
}

func TestReadOnly(t *testing.T) {
	c := initRepo(t)
	script := t.TempDir() + "/driver"
	must(t, os.WriteFile(script, []byte("#!/bin/sh\ntouch "+script+".ran\nexit 1\n"), 0700))
	c.write(".gitattributes", "file diff=unsafe\n")
	c.write("file", "committed")
	c.commit("base")
	c.write("file", "index")
	c.git("add", "file")
	c.write("file", "working")
	t.Setenv("TMPDIR", c.dir)
	t.Setenv("GIT_DIFF_OPTS", "--unified=0")
	for _, key := range []string{"credential.helper", "core.askPass", "diff.external", "diff.unsafe.command", "diff.unsafe.textconv", "core.fsmonitor", "core.pager", "pager.diff", "pager.status"} {
		c.git("config", key, script)
	}
	for _, name := range []string{"status", "diff", "cat-file", "rev-parse", "ls-tree", "symbolic-ref"} {
		c.git("config", "alias."+name, "!"+script)
	}
	hooks := t.TempDir()
	for _, name := range []string{"post-index-change", "post-checkout", "pre-commit", "reference-transaction"} {
		must(t, os.Symlink(script, hooks+"/"+name))
	}
	c.git("config", "core.hooksPath", hooks)
	t.Setenv("GIT_PAGER", script)
	t.Setenv("GIT_ASKPASS", script)
	t.Setenv("GIT_EXTERNAL_DIFF", script)
	c.write(".git/index.lock", "held")
	if s := c.status(false); s.StagedCount != 1 || s.UnstagedCount != 1 {
		t.Fatal(s)
	}
	for _, side := range []pb.SessionGitSide{staged, unstaged} {
		if d := c.diff("file", side); len(d.Hunks) != 1 {
			t.Fatal(d)
		}
	}
	if _, err := os.Stat(script + ".ran"); !os.IsNotExist(err) {
		t.Fatal("driver ran")
	}
	lock, err := os.ReadFile(c.dir + "/.git/index.lock")
	if err != nil || string(lock) != "held" {
		t.Fatal("index lock changed")
	}
}

type shrinking struct {
	*os.File
	reads int
}

func (f *shrinking) ReadAt(data []byte, off int64) (int, error) {
	f.reads++
	if f.reads == 1 {
		if err := f.Truncate(2); err != nil {
			return 0, err
		}
	}
	return f.File.ReadAt(data, off)
}

func TestShrinkAndLinkReplacement(t *testing.T) {
	c := initRepo(t)
	c.write("a/file", "abcd")
	f, err := os.OpenFile(c.dir+"/a/file", os.O_RDWR, 0)
	must(t, err)
	defer f.Close()
	pin, st, err := sessionfile.Open(c.dir, "a/file")
	must(t, err)
	pin.Close()
	fake := &shrinking{File: f}
	got, _, err := readRegular(fake, st)
	must(t, err)
	if got.Text != "ab" || fake.reads != 2 {
		t.Fatal(got)
	}
	r := repository{ctx: t.Context(), root: c.dir}
	_, match, err := r.status(false, diffQuery(c.dir, "a/file", unstaged).GetSessionGitDiff())
	must(t, err)
	outside := t.TempDir()
	must(t, os.Rename(c.dir+"/a", outside+"/a"))
	must(t, os.Symlink(outside+"/a", c.dir+"/a"))
	if _, _, err := r.working(match, ""); err == nil {
		t.Fatal("followed symlink after status")
	}
}

func TestMalformedStatus(t *testing.T) {
	header := "# branch.oid (initial)\x00# branch.head main\x00"
	for _, bad := range []string{"bad\x00", "? bad", "1 .M\x00", "# branch.ab +0 -x\x00", "# branch.head dup\x00", "2 R. N... 100644 100644 100644 " + strings.Repeat("a", 40) + " " + strings.Repeat("b", 40) + " R99 new\x00"} {
		l := listing{status: &pb.SessionGitStatus{Head: &pb.SessionGitHead{}}}
		if err := l.parse(strings.NewReader(header + bad)); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestLargeWorkingVersion(t *testing.T) {
	c := initRepo(t)
	c.write("large", strings.Repeat("a", wire.MaxSessionGitContent+1))
	before, err := os.Stat(c.dir + "/large")
	must(t, err)
	first := c.diff("large", unstaged)
	if first.Version != c.diff("large", unstaged).Version {
		t.Fatal("unstable version")
	}
	c.write("large", strings.Repeat("b", wire.MaxSessionGitContent+1))
	must(t, os.Chtimes(c.dir+"/large", before.ModTime(), before.ModTime()))
	second := c.diff("large", unstaged)
	if first.Version == second.Version || second.New.State != pb.SessionGitContent_STATE_TOO_LARGE {
		t.Fatal("large edit with preserved mtime went undetected")
	}
}

func TestModeKindAndRenameVersion(t *testing.T) {
	c := initRepo(t)
	c.write("a", "same")
	c.write("b", "same")
	c.commit("base")
	c.write("new", "new")
	first := c.diff("new", unstaged).Version
	must(t, os.Chmod(c.dir+"/new", 0700))
	executable := c.diff("new", unstaged).Version
	if executable == first {
		t.Fatal("chmod retained version")
	}
	c.git("add", "-N", "new")
	if d := c.diff("new", unstaged); d.Change.Kind != pb.SessionGitChange_KIND_ADDED || d.Version == executable {
		t.Fatal(d)
	}
	c.git("mv", "a", "dest")
	a := c.diff("dest", staged)
	c.git("mv", "dest", "a")
	c.git("mv", "b", "dest")
	b := c.diff("dest", staged)
	if a.Change.OriginalPath != "a" || b.Change.OriginalPath != "b" || a.Version == b.Version {
		t.Fatalf("rename versions %v, %v", a, b)
	}
}

type editingFile struct {
	*os.File
	reads int
	edit  func(int)
}

func (f *editingFile) ReadAt(data []byte, off int64) (int, error) {
	n, err := f.File.ReadAt(data, off)
	f.reads++
	f.edit(f.reads)
	return n, err
}

func TestFileChangesDuringRead(t *testing.T) {
	for _, mode := range []string{"grow", "rewrite", "twice"} {
		t.Run(mode, func(t *testing.T) {
			c := initRepo(t)
			c.write("a", "base")
			file, st, err := sessionfile.Open(c.dir, "a")
			must(t, err)
			defer file.Close()
			f := &editingFile{File: file, edit: func(n int) {
				if n > 1 && mode != "twice" {
					return
				}
				if mode == "rewrite" {
					c.write("a", "same")
					stamp := time.Unix(100, 0)
					must(t, os.Chtimes(c.dir+"/a", stamp, stamp))
				} else {
					c.write("a", "base"+strings.Repeat("+", n))
				}
			}}
			got, _, err := readRegular(f, st)
			if f.reads != 2 {
				t.Fatal(f.reads)
			}
			if mode == "twice" {
				if !errors.Is(err, sessionfile.ErrChanged) || got != nil {
					t.Fatal(got, err)
				}
				return
			}
			must(t, err)
			want := "base+"
			if mode == "rewrite" {
				want = "same"
			}
			if got.Text != want || got.SizeBytes != int64(len(want)) {
				t.Fatal(got)
			}
		})
	}
}

func TestExplicitDiffOptions(t *testing.T) {
	c := initRepo(t)
	log := t.TempDir()
	c.write(".gitattributes", "* diff=x\n")
	c.write("file", "1\n2\n3\n4\nold\n6\n7\n8\n9\n")
	c.commit("base")
	c.write("file", "1\n2\n3\n4\nnew\n6\n7\n8\n9\n")
	c.git("config", "diff.context", "0")
	c.git("config", "diff.x.textconv", "touch '"+log+"/ran'; cat")
	t.Setenv("GIT_DIFF_OPTS", "--unified=1")
	// The default context and the environment can mask a missing -U3.
	// Check the arguments Git actually saw as well as its hunk boundaries.
	t.Setenv("GIT_TRACE2_EVENT", log+"/trace")
	d := c.diff("file", unstaged)
	if len(d.Hunks) != 1 || d.Hunks[0].OldStart != 2 || d.Hunks[0].NewStart != 2 || d.Hunks[0].OldLines != 7 || d.Hunks[0].NewLines != 7 {
		t.Fatal(d.Hunks)
	}
	if _, err := os.Stat(log + "/ran"); !os.IsNotExist(err) {
		t.Fatal("textconv ran")
	}
	trace, err := os.ReadFile(log + "/trace")
	must(t, err)
	for line := range strings.Lines(string(trace)) {
		var e struct {
			Event string
			Argv  []string
		}
		must(t, json.Unmarshal([]byte(line), &e))
		if e.Event != "start" || !slices.Contains(e.Argv, "diff") {
			continue
		}
		for _, flag := range []string{"--no-ext-diff", "--no-textconv", "-U3"} {
			if !slices.Contains(e.Argv, flag) {
				t.Fatalf("missing %s in %q", flag, e.Argv)
			}
		}
		return
	}
	t.Fatal("missing Git diff trace")
}
