package sessiongit

import (
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/gitenv"
	"github.com/EricWvi/circus/internal/testutil/leakcheck"
	"google.golang.org/protobuf/proto"
)

const (
	staged   = pb.SessionGitSide_SESSION_GIT_SIDE_STAGED
	unstaged = pb.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED
)

type checkout struct {
	t   *testing.T
	dir string
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func initRepo(t *testing.T) checkout {
	leakcheck.Track(t)
	t.Helper()
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	c := checkout{t, t.TempDir()}
	c.git("init", "--template=", "-b", "main")
	c.git("config", "user.name", "Test")
	c.git("config", "user.email", "git@example.test")
	return c
}

func (c checkout) command(input string, want int, args ...string) string {
	c.t.Helper()
	cmd := exec.CommandContext(c.t.Context(), "git", append([]string{"-c", "gc.auto=0", "-c", "maintenance.auto=false"}, args...)...)
	cmd.Env = append(gitenv.WithoutRepository(os.Environ()), "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C")
	cmd.Dir = c.dir
	cmd.Stdin = strings.NewReader(input)
	var out, diag bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &diag
	err := cmd.Run()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != want {
		c.t.Fatalf("git %q: %v, %q %q", args, err, out.String(), diag.String())
	}
	return strings.TrimSuffix(out.String(), "\n")
}

func (c checkout) git(args ...string) string { c.t.Helper(); return c.command("", 0, args...) }
func (c checkout) write(path, data string) {
	c.t.Helper()
	name := filepath.Join(c.dir, path)
	must(c.t, os.MkdirAll(filepath.Dir(name), 0700))
	must(c.t, os.WriteFile(name, []byte(data), 0600))
}

func (c checkout) commit(msg string) {
	c.git("add", "-A")
	c.git("commit", "-qm", msg)
}

func TestMain(m *testing.M) { os.Exit(leakcheck.Run(m, leakcheck.Config{})) }

type fileSnapshot struct {
	data  string
	mtime int64
	mode  os.FileMode
}

// Include hidden and ignored files, the index and objects, and the actual
// git directory and common directory when .git is a file. Never follow links.
func snapshotFiles(t *testing.T, roots ...string) map[string]fileSnapshot {
	t.Helper()
	files := make(map[string]fileSnapshot)
	for _, root := range roots {
		// Resolve components relative to a descriptor so a 4096-byte path
		// still fits when the checkout's absolute name is prepended.
		dir, err := os.OpenRoot(root)
		must(t, err)
		defer dir.Close()
		must(t, fs.WalkDir(dir.FS(), ".", func(name string, _ os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			info, err := dir.Lstat(name)
			if err != nil {
				return err
			}
			f := fileSnapshot{mode: info.Mode(), mtime: info.ModTime().UnixNano()}
			switch {
			case info.Mode().IsRegular():
				data, err := dir.ReadFile(name)
				if err != nil {
					return err
				}
				f.data = string(data)
			case info.Mode()&os.ModeSymlink != 0:
				f.data, err = dir.Readlink(name)
				if err != nil {
					return err
				}
			}
			files[filepath.Join(root, name)] = f
			return nil
		}))
	}
	return files
}

func checkFiles(t *testing.T, before, after map[string]fileSnapshot, sharedIndex string) {
	t.Helper()
	for path, want := range before {
		got, ok := after[path]
		if !ok {
			t.Fatalf("read removed %q", path)
		}
		if path == sharedIndex {
			want.mtime = got.mtime
		}
		if got != want {
			t.Fatalf("read changed %q: bytes=%t mtime=%t mode=%t", path, got.data != want.data, got.mtime != want.mtime, got.mode != want.mode)
		}
	}
	for path := range after {
		if _, ok := before[path]; !ok {
			t.Fatalf("read created %q", path)
		}
	}
}

func (c checkout) read(q *pb.DeviceQuery) *pb.DeviceQueryResult {
	c.t.Helper()
	return c.readWithSharedIndex(q, "")
}

func (c checkout) readWithSharedIndex(q *pb.DeviceQuery, shared string) *pb.DeviceQueryResult {
	c.t.Helper()
	roots := []string{c.git("rev-parse", "--show-toplevel"), c.git("rev-parse", "--absolute-git-dir"), c.git("rev-parse", "--path-format=absolute", "--git-common-dir")}
	status := func() string {
		return c.git("-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-pager", "status", "--ignore-submodules=dirty", "--porcelain=v2", "--branch", "-z", "-uall")
	}
	previous := status()
	result := checkedRead(c.t, c.t.Context(), q, shared, roots...)
	if status() != previous {
		c.t.Fatal("read changed git status")
	}
	return result
}

func checkedRead(t *testing.T, ctx context.Context, q *pb.DeviceQuery, shared string, roots ...string) *pb.DeviceQueryResult {
	t.Helper()
	before := snapshotFiles(t, roots...)
	result := Read(ctx, q)
	checkFiles(t, before, snapshotFiles(t, roots...), shared)
	return result
}

func statusQuery(dir string, summary bool) *pb.DeviceQuery {
	return &pb.DeviceQuery{Query: &pb.DeviceQuery_SessionGitStatus{SessionGitStatus: &pb.SessionGitStatusQuery{Root: dir, SummaryOnly: summary}}}
}
func diffQuery(dir, path string, side pb.SessionGitSide) *pb.DeviceQuery {
	return &pb.DeviceQuery{Query: &pb.DeviceQuery_SessionGitDiff{SessionGitDiff: &pb.SessionGitDiffQuery{Root: dir, Path: path, Side: side}}}
}

func (c checkout) status(summary bool) *pb.SessionGitStatus {
	c.t.Helper()
	result := c.read(statusQuery(c.dir, summary))
	if result.GetSessionGitStatus() == nil {
		c.t.Fatal(result)
	}
	return result.GetSessionGitStatus().Status
}
func (c checkout) diff(path string, side pb.SessionGitSide) *pb.GetSessionGitDiffResponse {
	c.t.Helper()
	result := c.read(diffQuery(c.dir, path, side))
	d := result.GetSessionGitDiff()
	if d == nil || d.Change.Path != path || d.Version == "" {
		c.t.Fatalf("%q %s: %v", path, side, result.GetError())
	}
	return d
}
func (c checkout) unchanged(path string, side pb.SessionGitSide) {
	c.t.Helper()
	result := c.read(diffQuery(c.dir, path, side))
	if result.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_PATH_NOT_CHANGED {
		c.t.Fatalf("%q %v", path, result)
	}
}

func TestDiscovery(t *testing.T) {
	c := initRepo(t)
	empty := t.TempDir()
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(empty))
	bare := t.TempDir()
	c.git("init", "--bare", bare)
	for _, dir := range []string{empty, bare, c.dir + "/.git", c.dir + "/.git/objects"} {
		if got := checkedRead(t, t.Context(), statusQuery(dir, false), "", dir, c.dir); !proto.Equal(got.GetSessionGitStatus().GetStatus(), &pb.SessionGitStatus{}) {
			t.Fatalf("%s: %v", dir, got)
		}
		if got := checkedRead(t, t.Context(), diffQuery(dir, "a", staged), "", dir, c.dir); got.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_NOT_REPOSITORY {
			t.Fatal(got)
		}
	}
	if got := c.status(false); !got.Repository || got.Head.Commit != "" || got.Head.Branch != "main" || got.Head.Ahead != nil || got.Head.Behind != nil || got.Head.Upstream != "" || got.Truncated || got.Operation != pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE {
		t.Fatal(got)
	}
	c.write("x", "x")
	c.git("add", "x")
	if d := c.diff("x", staged); d.Old.State != pb.SessionGitContent_STATE_ABSENT || d.New.Text != "x" {
		t.Fatal(d)
	}
	c.commit("first")
	c.git("checkout", "--detach")
	c.write("sub/dir/foo", "bar")
	c.write("x", "outside")
	t.Setenv("GIT_DIR", empty)
	t.Setenv("GIT_INDEX_FILE", empty+"/wrong")
	sub := checkout{t, c.dir + "/sub/dir"}
	if s := sub.status(false); s.Root != c.dir || s.WorkingDirectory != "sub/dir" || s.Head.Branch != "" || s.Head.Commit != c.git("rev-parse", "HEAD") || s.UnstagedCount != 2 {
		t.Fatal(s)
	}
	if d := sub.diff("x", unstaged); d.New.Text != "outside" {
		t.Fatal(d)
	}
	for _, path := range []string{"", ".", "/x", "../x", "a//b", "x\x00", "./x", "x/", strings.Repeat("x", 4097)} {
		if got := c.read(diffQuery(c.dir, path, staged)); got.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_INVALID_PATH {
			t.Fatal(got)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got := checkedRead(t, ctx, statusQuery(c.dir, false), "", c.dir); got.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_TIMEOUT {
		t.Fatal(got)
	}
	t.Setenv("PATH", empty)
	if got := checkedRead(t, t.Context(), statusQuery(c.dir, false), "", c.dir); got.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_UNAVAILABLE {
		t.Fatal(got)
	}
}

func TestChangesAndOddNames(t *testing.T) {
	c := initRepo(t)
	for _, name := range []string{"deleted", "gone", "old", "modified", "staged-link", "link", "source", "unchanged"} {
		c.write(name, name+"\n")
	}
	c.write(".gitignore", "ignored\n")
	c.commit("base")
	c.git("config", "status.renames", "copies")
	c.git("mv", "old", "rename")
	c.git("rm", "deleted")
	c.write("modified", "index")
	c.write("added", "new")
	c.write("source", "changed")
	c.write("copy", "source\n")
	target := t.TempDir() + "/secret"
	must(t, os.WriteFile(target, []byte("never read"), 0600))
	link := func(name string) { must(t, os.Remove(c.dir+"/"+name)); must(t, os.Symlink(target, c.dir+"/"+name)) }
	link("staged-link")
	c.git("add", "-A")
	link("link")
	c.write("modified", "working")
	c.write("rename", "renamed again")
	c.write("ignored", "hidden")
	c.write("intent", "added")
	c.git("add", "-N", "intent")
	must(t, os.Remove(c.dir+"/gone"))
	names := []string{"-x", "--help", "a b", "a\nb", "  leading and trailing ", "quote\"'", "untracked/nested", ":(glob)*", "*"}
	for _, name := range names {
		c.write(name, name)
	}
	c.write("bad\xff", "omitted")
	s := c.status(false)
	if !s.Truncated || int(s.UnstagedCount) != len(names)+6 || len(s.Unstaged) != int(s.UnstagedCount)-1 || s.StagedCount != 7 {
		t.Fatal(s)
	}
	for _, group := range [][]*pb.SessionGitChange{s.Staged, s.Unstaged} {
		if !slices.IsSortedFunc(group, func(a, b *pb.SessionGitChange) int { return strings.Compare(a.Path, b.Path) }) {
			t.Fatal(group)
		}
	}
	for _, tc := range []struct {
		path               string
		side               pb.SessionGitSide
		kind               pb.SessionGitChange_Kind
		old, new, original string
	}{
		{"modified", staged, pb.SessionGitChange_KIND_MODIFIED, "modified\n", "index", ""},
		{"modified", unstaged, pb.SessionGitChange_KIND_MODIFIED, "index", "working", ""},
		{"added", staged, pb.SessionGitChange_KIND_ADDED, "", "new", ""},
		{"intent", unstaged, pb.SessionGitChange_KIND_ADDED, "", "added", ""},
		{"deleted", staged, pb.SessionGitChange_KIND_DELETED, "deleted\n", "", ""},
		{"gone", unstaged, pb.SessionGitChange_KIND_DELETED, "gone\n", "", ""},
		{"rename", staged, pb.SessionGitChange_KIND_RENAMED, "old\n", "old\n", "old"},
		{"rename", unstaged, pb.SessionGitChange_KIND_MODIFIED, "old\n", "renamed again", ""},
		{"staged-link", staged, pb.SessionGitChange_KIND_TYPE_CHANGED, "staged-link\n", target, ""},
		{"link", unstaged, pb.SessionGitChange_KIND_TYPE_CHANGED, "link\n", target, ""},
	} {
		d := c.diff(tc.path, tc.side)
		if d.Change.Kind != tc.kind || d.Old.Text != tc.old || d.New.Text != tc.new || d.Change.OriginalPath != tc.original {
			t.Fatalf("%+v: %v", tc, d)
		}
		if tc.new == target && (d.New.State != pb.SessionGitContent_STATE_REFERENCE || d.New.SizeBytes != int64(len(target)) || len(d.Hunks) != 0) {
			t.Fatal(d)
		}
	}
	copyDiff := c.diff("copy", staged)
	if strings.Contains(c.git("status", "--porcelain=v2"), "2 C. ") {
		if copyDiff.Change.Kind != pb.SessionGitChange_KIND_COPIED || copyDiff.Change.OriginalPath != "source" || copyDiff.Old.Text != "source\n" {
			t.Fatal(copyDiff)
		}
	} else if copyDiff.Change.Kind != pb.SessionGitChange_KIND_ADDED {
		t.Fatal(copyDiff)
	}
	for _, name := range names {
		d := c.diff(name, unstaged)
		if d.Change.Kind != pb.SessionGitChange_KIND_UNTRACKED || d.Old.State != pb.SessionGitContent_STATE_ABSENT || d.New.Text != name {
			t.Fatal(d)
		}
	}
	c.unchanged("unchanged", unstaged)
	c.unchanged("added", unstaged)
	c.unchanged("ignored", unstaged)
	c.unchanged("gone", staged)
}

func TestUpstream(t *testing.T) {
	c := initRepo(t)
	c.write("x", "x")
	c.commit("base")
	c.git("remote", "add", "origin", ".")
	c.git("update-ref", "refs/remotes/origin/main", "HEAD")
	c.git("branch", "--set-upstream-to=origin/main")
	check := func(a, b uint32) {
		h := c.status(false).Head
		if h.Upstream != "origin/main" || h.Ahead == nil || h.Behind == nil || *h.Ahead != a || *h.Behind != b {
			t.Fatal(h)
		}
	}
	check(0, 0)
	c.write("x", "y")
	c.commit("ahead")
	check(1, 0)
	c.git("update-ref", "refs/remotes/origin/main", "HEAD")
	c.git("reset", "--hard", "HEAD~")
	check(0, 1)
	c.git("update-ref", "-d", "refs/remotes/origin/main")
	if h := c.status(false).Head; h.Upstream != "origin/main" || h.Ahead != nil || h.Behind != nil {
		t.Fatal(h)
	}
}

func TestCutAndSummary(t *testing.T) {
	c := initRepo(t)
	c.write("z", "staged")
	c.git("add", "z")
	oid := c.git("rev-parse", ":z")
	c.command(fmt.Sprintf("100644 %s 1\tconflict\n", oid), 0, "update-index", "--index-info")
	for i := range 5001 {
		c.write(fmt.Sprintf("p%04d", 5000-i), "content")
	}
	for _, summary := range []bool{true, false} {
		s := c.status(summary)
		if !s.Truncated || s.ConflictCount != 1 || s.StagedCount != 1 || s.UnstagedCount != 5001 {
			t.Fatalf("counts %d %d %d", s.ConflictCount, s.StagedCount, s.UnstagedCount)
		}
		if summary {
			if len(s.Staged)+len(s.Conflicts)+len(s.Unstaged) != 0 {
				t.Fatal("summary includes files")
			}
		} else if len(s.Staged) != 1 || len(s.Conflicts) != 1 || len(s.Unstaged) != 4998 || s.Unstaged[4997].Path != "p4997" {
			t.Fatal("wrong cutoff")
		}
	}
	if d := c.diff("p5000", unstaged); d.New.Text != "content" {
		t.Fatal(d)
	}
}

func TestUnstagedRenameAndCopy(t *testing.T) {
	c := initRepo(t)
	c.write("source", "original\n")
	c.commit("base")
	c.git("config", "status.renames", "copies")
	must(t, os.Rename(c.dir+"/source", c.dir+"/moved"))
	c.write("copy", "original\n")
	c.git("add", "-N", "--", "copy", "moved")
	porcelain := c.git("status", "--porcelain=v2", "-z")
	s := c.status(false)
	if len(s.Unstaged) != 2 || s.StagedCount != 0 {
		t.Fatal(s)
	}
	var renamed, copied bool
	for _, entry := range s.Unstaged {
		d := c.diff(entry.Path, unstaged)
		if !proto.Equal(d.Change, entry) || d.New.Text != "original\n" {
			t.Fatal(d)
		}
		switch entry.Kind {
		case pb.SessionGitChange_KIND_RENAMED:
			renamed = true
		case pb.SessionGitChange_KIND_COPIED:
			copied = true
		case pb.SessionGitChange_KIND_ADDED:
			continue
		default:
			t.Fatal(entry)
		}
		if entry.OriginalPath != "source" || d.Old.Text != "original\n" || len(d.Hunks) != 0 {
			t.Fatal(d)
		}
	}
	if !renamed || copied != strings.Contains(porcelain, "2 .C ") {
		t.Fatalf("unexpected rename or copy: %v, git %q", s, porcelain)
	}
}

func TestRedirectedWorktree(t *testing.T) {
	outer := initRepo(t)
	outer.write("secret", "outer")
	outer.commit("outer")
	outer.write("secret", "changed")
	outer.git("init", "-b", "inner", "nested")
	inner := checkout{t, outer.dir + "/nested"}
	inner.git("config", "user.name", "Test")
	inner.git("config", "user.email", "git@example.test")
	inner.write("sub/a", "inner")
	inner.commit("inner")
	for _, target := range []string{outer.dir, t.TempDir()} {
		outer.git("config", "--file", "nested/.git/config", "core.worktree", target)
		cwd := inner.dir + "/sub"
		got := checkedRead(t, t.Context(), statusQuery(cwd, false), "", outer.dir, target)
		if !proto.Equal(got.GetSessionGitStatus().GetStatus(), &pb.SessionGitStatus{}) {
			t.Fatalf("redirected to %q: %v", target, got)
		}
		if got := checkedRead(t, t.Context(), diffQuery(cwd, "secret", unstaged), "", outer.dir, target); got.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_NOT_REPOSITORY {
			t.Fatal(got)
		}
	}
}

func TestNestedUnbornAndInvalidRename(t *testing.T) {
	c := initRepo(t)
	c.write("source\xff", "contents")
	c.commit("initial")
	c.git("mv", "source\xff", "dest")
	c.git("init", "-b", "main", "empty")
	s := c.status(false)
	if len(s.Unstaged) != 1 || !s.Unstaged[0].Submodule || len(s.Staged) != 1 || s.Staged[0].Kind != pb.SessionGitChange_KIND_RENAMED || s.Staged[0].OriginalPath != "" || s.Staged[0].Path != "dest" {
		t.Fatal(s)
	}
	if d := c.diff("dest", staged); d.Old.Text != "contents" || d.New.Text != "contents" || !proto.Equal(d.Change, s.Staged[0]) {
		t.Fatal(d)
	}
	if d := c.diff("empty", unstaged); d.Old.State != pb.SessionGitContent_STATE_ABSENT || d.New.State != pb.SessionGitContent_STATE_REFERENCE || d.New.Text != "" || d.New.SizeBytes != 0 || len(d.Hunks) != 0 {
		t.Fatal(d)
	}
}

func TestSplitIndex(t *testing.T) {
	c := initRepo(t)
	c.write("file", "base")
	c.commit("base")
	c.git("update-index", "--split-index")
	c.write("file", "edited")
	path := c.git("rev-parse", "--shared-index-path")
	if path == "" {
		t.Fatal("no shared index")
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(c.dir, path)
	}
	if s := c.readWithSharedIndex(statusQuery(c.dir, false), path).GetSessionGitStatus().GetStatus(); s.GetUnstagedCount() != 1 {
		t.Fatal(s)
	}
	if d := c.readWithSharedIndex(diffQuery(c.dir, "file", unstaged), path).GetSessionGitDiff(); d.GetNew().GetText() != "edited" {
		t.Fatal(d)
	}
}

func TestTrimDuringEnumeration(t *testing.T) {
	l := listing{status: &pb.SessionGitStatus{Head: &pb.SessionGitHead{}}}
	var input strings.Builder
	input.WriteString("# branch.oid (initial)\x00# branch.head main\x00")
	for i := 10000; i > 0; i-- {
		fmt.Fprintf(&input, "? path%05d\x00", i)
	}
	must(t, l.parse(strings.NewReader(input.String())))
	s := l.status
	if s.UnstagedCount != 10000 || len(s.Unstaged) != 5000 || s.Unstaged[0].Path != "path00001" || s.Unstaged[4999].Path != "path05000" {
		t.Fatal("streaming trim lost ordering or counts")
	}
}
