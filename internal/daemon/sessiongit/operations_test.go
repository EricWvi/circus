package sessiongit

import (
	"fmt"
	"os"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func TestConflicts(t *testing.T) {
	c := initRepo(t)
	c.write("base", "base")
	c.commit("base")
	oid := c.git("rev-parse", "HEAD:base")
	var records strings.Builder
	for stages := 1; stages < 8; stages++ {
		for i := range 3 {
			if stages&(1<<i) != 0 {
				fmt.Fprintf(&records, "100644 %s %d\tf%d\n", oid, i+1, stages)
			}
		}
		c.write(fmt.Sprintf("f%d", stages), "markers")
	}
	c.command(records.String(), 0, "update-index", "--index-info")
	want := []pb.SessionGitChange_Conflict{
		pb.SessionGitChange_CONFLICT_BOTH_DELETED, pb.SessionGitChange_CONFLICT_ADDED_BY_US,
		pb.SessionGitChange_CONFLICT_DELETED_BY_THEM, pb.SessionGitChange_CONFLICT_ADDED_BY_THEM,
		pb.SessionGitChange_CONFLICT_DELETED_BY_US, pb.SessionGitChange_CONFLICT_BOTH_ADDED,
		pb.SessionGitChange_CONFLICT_BOTH_MODIFIED,
	}
	s := c.status(false)
	if len(s.Conflicts) != 7 || s.ConflictCount != 7 || s.StagedCount != 0 || s.UnstagedCount != 0 {
		t.Fatal(s)
	}
	for i, entry := range s.Conflicts {
		if entry.Conflict != want[i] || entry.Kind != pb.SessionGitChange_KIND_CONFLICT {
			t.Fatal(entry)
		}
		c.unchanged(entry.Path, staged)
		if d := c.diff(entry.Path, unstaged); d.Change.Conflict != want[i] || d.Old.State != pb.SessionGitContent_STATE_ABSENT || d.New.Text != "markers" {
			t.Fatal(d)
		}
	}
}

func TestOperations(t *testing.T) {
	for _, tc := range []struct {
		name string
		op   pb.SessionGitOperation
		args []string
	}{
		{"merge", pb.SessionGitOperation_SESSION_GIT_OPERATION_MERGE, []string{"merge", "other"}},
		{"rebase", pb.SessionGitOperation_SESSION_GIT_OPERATION_REBASE, []string{"rebase", "--merge", "other"}},
		{"rebase-apply", pb.SessionGitOperation_SESSION_GIT_OPERATION_REBASE, []string{"rebase", "--apply", "other"}},
		{"pick", pb.SessionGitOperation_SESSION_GIT_OPERATION_CHERRY_PICK, []string{"cherry-pick", "other"}},
		{"revert", pb.SessionGitOperation_SESSION_GIT_OPERATION_REVERT, []string{"revert", "--no-edit", "other"}},
		{"am", pb.SessionGitOperation_SESSION_GIT_OPERATION_APPLY, []string{"am"}},
		{"bisect", pb.SessionGitOperation_SESSION_GIT_OPERATION_BISECT, []string{"bisect", "start"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := initRepo(t)
			c.write("conflict", "base\n")
			c.commit("base")
			c.git("checkout", "-b", "other")
			c.write("conflict", "other\n")
			c.commit("their change")
			linked := checkout{t, t.TempDir() + "/linked"}
			c.git("worktree", "add", linked.dir, "main")
			linked.write("conflict", "ours\n")
			linked.commit("our change")
			switch tc.name {
			case "bisect":
				linked.git(tc.args...)
			case "am":
				linked.command(c.git("format-patch", "-1", "--stdout")+"\n", 128, tc.args...)
			default:
				linked.command("", 1, tc.args...)
			}
			if s := c.status(false); s.Operation != pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE {
				t.Fatal(s)
			}
			s := linked.status(false)
			if s.Operation != tc.op || s.Root != linked.dir {
				t.Fatal(s)
			}
			if tc.name == "am" || tc.name == "bisect" {
				return
			}
			if s.ConflictCount != 1 || s.Conflicts[0].Conflict != pb.SessionGitChange_CONFLICT_BOTH_MODIFIED {
				t.Fatal(s)
			}
			d := linked.diff("conflict", unstaged)
			comparePatch(t, linked.git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "HEAD", "--", "conflict"), d)
			if d.Old.Text != linked.git("show", "HEAD:conflict")+"\n" || !strings.Contains(d.New.Text, "<<<<<<<") || len(d.Hunks) == 0 {
				t.Fatal(d)
			}
		})
	}
}

func TestSubmodule(t *testing.T) {
	c, sub := initRepo(t), initRepo(t)
	sub.write("f", "base")
	sub.commit("base")
	c.git("-c", "protocol.file.allow=always", "submodule", "add", sub.dir, "module")
	if d := c.diff("module", staged); d.Change.Kind != pb.SessionGitChange_KIND_ADDED || !d.Change.Submodule || d.Old.State != pb.SessionGitContent_STATE_ABSENT || d.New.Text != sub.git("rev-parse", "HEAD") {
		t.Fatal(d)
	}
	c.commit("base")
	module := checkout{t, c.dir + "/module"}
	module.git("config", "user.email", "test@example.test")
	module.git("config", "user.name", "Test")
	old := module.git("rev-parse", "HEAD")
	module.write("f", "new")
	module.commit("new")
	newID := module.git("rev-parse", "HEAD")
	if s := module.status(false); s.Root != module.dir || s.Head.Commit != newID {
		t.Fatal(s)
	}
	for _, side := range []pb.SessionGitSide{unstaged, staged} {
		if side == staged {
			c.git("add", "module")
		}
		d := c.diff("module", side)
		if !d.Change.Submodule || len(d.Hunks) != 0 || d.Old.State != pb.SessionGitContent_STATE_REFERENCE || d.Old.Text != old || d.New.State != pb.SessionGitContent_STATE_REFERENCE || d.New.Text != newID || d.New.SizeBytes != int64(len(newID)) {
			t.Fatal(d)
		}
	}
	records := fmt.Sprintf("0 %040d\tmodule\n160000 %s 1\tmodule\n160000 %s 2\tmodule\n160000 %s 3\tmodule\n", 0, old, old, newID)
	c.command(records, 0, "update-index", "--index-info")
	if d := c.diff("module", unstaged); d.Change.Kind != pb.SessionGitChange_KIND_CONFLICT || !d.Change.Submodule || d.Old.Text != old || d.New.Text != newID || len(d.Hunks) != 0 {
		t.Fatal(d)
	}
	c.git("add", "module")
	must(t, os.RemoveAll(module.dir))
	if d := c.diff("module", unstaged); !d.Change.Submodule || d.New.State != pb.SessionGitContent_STATE_ABSENT {
		t.Fatal(d)
	}
	c.git("add", "-u", "--", "module")
	if d := c.diff("module", staged); d.Change.Kind != pb.SessionGitChange_KIND_DELETED || !d.Change.Submodule || d.Old.Text != old || d.New.State != pb.SessionGitContent_STATE_ABSENT {
		t.Fatal(d)
	}
}

func TestSequenceAfterManualCommit(t *testing.T) {
	for _, linked := range []bool{false, true} {
		for _, revert := range []bool{false, true} {
			t.Run(fmt.Sprintf("linked=%t/revert=%t", linked, revert), func(t *testing.T) {
				main := initRepo(t)
				main.write("file", "base\n")
				main.commit("base")
				main.git("branch", "base")
				main.git("checkout", "-b", "side")
				main.write("file", "first\n")
				main.commit("first")
				main.write("file", "second\n")
				main.commit("second")
				active := main
				if linked {
					active = checkout{t, t.TempDir() + "/linked"}
					main.git("worktree", "add", active.dir, "main")
				} else {
					main.git("checkout", "main")
				}
				active.write("file", "ours\n")
				active.commit("ours")
				marker, op := "CHERRY_PICK_HEAD", pb.SessionGitOperation_SESSION_GIT_OPERATION_CHERRY_PICK
				if revert {
					marker, op = "REVERT_HEAD", pb.SessionGitOperation_SESSION_GIT_OPERATION_REVERT
					active.command("", 1, "revert", "--no-edit", "side", "side~")
				} else {
					active.command("", 1, "cherry-pick", "base..side")
				}
				if got := active.status(false); got.Operation != op || got.ConflictCount != 1 {
					t.Fatal(got)
				}
				active.write("file", "resolved\n")
				active.commit("manual resolution")
				dir := active.git("rev-parse", "--absolute-git-dir")
				if _, err := os.Stat(dir + "/" + marker); !os.IsNotExist(err) {
					t.Fatalf("marker still present: %v", err)
				}
				todo, err := os.ReadFile(dir + "/sequencer/todo")
				must(t, err)
				if len(todo) == 0 {
					t.Fatal("no commands remain")
				}
				if got := active.status(true); got.Operation != op || got.ConflictCount != 0 {
					t.Fatal(got)
				}
				if linked && main.status(false).Operation != pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE {
					t.Fatal("operation leaked into main checkout")
				}
			})
		}
	}
}

func TestInvalidMarkersAndLiteralDetached(t *testing.T) {
	c := initRepo(t)
	c.write("a", "one")
	c.commit("initial")
	c.git("checkout", "-b", "(detached)")
	for _, name := range []string{"CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD"} {
		for _, data := range []string{"", "not an object\n", strings.Repeat("g", 40) + "\n", strings.Repeat("0", 40) + "\n"} {
			c.write(".git/"+name, data)
			if s := c.status(false); s.Operation != pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE || s.Head.Branch != "(detached)" {
				t.Fatalf("%s %q: %v", name, data, s)
			}
		}
		must(t, os.Remove(c.dir+"/.git/"+name))
	}
	c.git("checkout", "--detach")
	if s := c.status(false); s.Head.Branch != "" {
		t.Fatal(s)
	}
}

func TestMarkerParentIsFile(t *testing.T) {
	c := initRepo(t)
	for _, path := range []string{"sequencer", "rebase-apply"} {
		c.write(".git/"+path, "not a directory")
		if s := c.status(false); s.Operation != pb.SessionGitOperation_SESSION_GIT_OPERATION_NONE {
			t.Fatal(path, s)
		}
	}
}
