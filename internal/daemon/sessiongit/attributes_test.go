package sessiongit

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

func TestContentFilter(t *testing.T) {
	c := initRepo(t)
	dir := t.TempDir()
	t.Setenv("FILTER_LOG", dir+"/log")
	// The working file and the pointer have the same number of lines.
	// Bounds alone cannot tell that the patch replaces pointers.
	c.write(".gitattributes", "asset filter=pointer=v1\n")
	c.git("config", "filter.pointer=v1.clean", `echo clean >> "$FILTER_LOG"; sed 's/^real /oid /'`)
	c.git("config", "filter.pointer=v1.smudge", `echo smudge >> "$FILTER_LOG"; sed 's/^oid /real /'`)
	c.git("config", "filter.pointer=v1.required", "true")
	c.write("asset", "real old\n")
	c.commit("base")
	if got := c.git("show", ":asset"); got != "oid old" {
		t.Fatal(got)
	}
	must(t, os.Remove(c.dir+"/asset"))
	c.git("checkout", "--", "asset")
	data, err := os.ReadFile(c.dir + "/asset")
	must(t, err)
	if string(data) != "real old\n" {
		t.Fatal("smudge did not restore file")
	}
	stale := time.Unix(100, 0)
	must(t, os.Chtimes(c.dir+"/asset", stale, stale))
	read := func(q *pb.DeviceQuery) *pb.DeviceQueryResult {
		t.Helper()
		// Call the reader directly so a reference status in the harness
		// cannot produce the evidence that our filter ran.
		must(t, os.WriteFile(dir+"/log", nil, 0600))
		got := checkedRead(t, t.Context(), q, "", c.dir)
		log, err := os.ReadFile(dir + "/log")
		must(t, err)
		if !strings.Contains(string(log), "clean") {
			t.Fatalf("no clean filter for %v: %v", q, got)
		}
		return got
	}
	if s := read(statusQuery(c.dir, false)).GetSessionGitStatus().GetStatus(); s == nil || s.UnstagedCount != 0 || s.StagedCount != 0 {
		t.Fatal(s)
	}
	c.write("asset", "real new\n")
	must(t, os.Chtimes(c.dir+"/asset", stale, stale))
	if s := read(statusQuery(c.dir, false)).GetSessionGitStatus().GetStatus(); len(s.GetUnstaged()) != 1 || s.Unstaged[0].Path != "asset" {
		t.Fatal(s)
	}
	d := read(diffQuery(c.dir, "asset", unstaged)).GetSessionGitDiff()
	if d == nil || d.Old.Text != "oid old\n" || d.New.Text != "real new\n" || len(d.Hunks) != 0 {
		t.Fatal(d)
	}
	if patch := c.git("diff", "--no-ext-diff", "--no-textconv", "--", "asset"); !strings.Contains(patch, "+oid new") {
		t.Fatal(patch)
	}
}

func TestUnsafeRepository(t *testing.T) {
	c := initRepo(t)
	c.write("file", "x")
	t.Setenv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1")
	for _, q := range []*pb.DeviceQuery{statusQuery(c.dir, false), diffQuery(c.dir, "file", unstaged)} {
		result := checkedRead(t, t.Context(), q, "", c.dir)
		if result.GetError().GetCode() != pb.DeviceQueryError_CODE_GIT_UNSAFE_REPOSITORY || result.GetError().Message != "" {
			t.Fatal(result)
		}
	}
	// Trust only this test checkout, in an isolated global config.
	cfg := t.TempDir() + "/config"
	t.Setenv("GIT_CONFIG_GLOBAL", cfg)
	c.git("config", "--global", "--add", "safe.directory", c.dir)
	if s := c.status(false); !s.Repository || s.UnstagedCount != 1 {
		t.Fatal(s)
	}
}

func TestParentNeverRunsSubmodulePrograms(t *testing.T) {
	c, sub := initRepo(t), initRepo(t)
	sub.write(".gitattributes", "* filter=child\n")
	sub.write("file", "first")
	sub.commit("first")
	c.git("-c", "protocol.file.allow=always", "submodule", "add", sub.dir, "module")
	c.write("parent", "initial")
	c.commit("base")
	c.git("config", "status.submoduleSummary", "true")
	c.git("config", "diff.submodule", "diff")
	c.write("parent", "changed")
	module := checkout{t, c.dir + "/module"}
	first := module.git("rev-parse", "HEAD")
	module.write("file", "second")
	module.git("add", "file")
	module.git("-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "second")
	second := module.git("rev-parse", "HEAD")
	module.git("reset", "--soft", first)
	module.write("file", "dirty")
	module.write("untracked", "new")
	bin := t.TempDir()
	script := bin + "/child"
	must(t, os.WriteFile(script, []byte("#!/bin/sh\necho ran >> \"$CHILD_LOG\"\nexit 1\n"), 0700))
	t.Setenv("CHILD_LOG", bin+"/ran")
	for _, key := range []string{"filter.child.clean", "filter.child.smudge", "filter.child.process", "core.fsmonitor"} {
		module.git("config", key, script)
	}
	for _, hook := range []string{"post-index-change", "post-checkout", "reference-transaction", "fsmonitor-watchman"} {
		must(t, os.Symlink(script, bin+"/"+hook))
	}
	module.git("config", "core.hooksPath", bin)
	for _, advanced := range []bool{false, true} {
		count := uint32(1)
		if advanced {
			module.git("-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "update-ref", "HEAD", second)
			count++
		}
		if s := c.status(false); s.UnstagedCount != count {
			t.Fatal(s)
		}
		if d := c.diff("parent", unstaged); d.New.Text != "changed" || len(d.Hunks) != 1 {
			t.Fatal(d)
		}
		if advanced {
			if d := c.diff("module", unstaged); d.Old.Text != first || d.New.Text != second || len(d.Hunks) != 0 {
				t.Fatal(d)
			}
		} else {
			c.unchanged("module", unstaged)
		}
		if _, err := os.Stat(bin + "/ran"); !os.IsNotExist(err) {
			t.Fatal("child program ran")
		}
	}
}

var gitHeaders = regexp.MustCompile(`(?m)^@@ -([0-9]+)(?:,([0-9]+))? [+]([0-9]+)(?:,([0-9]+))? @@`)

func comparePatch(t *testing.T, patch string, d *pb.GetSessionGitDiffResponse) {
	t.Helper()
	headers := gitHeaders.FindAllStringSubmatch(patch, -1)
	if len(headers) != len(d.Hunks) {
		t.Fatalf("got %v, git headers %q", d.Hunks, headers)
	}
	for i, h := range headers {
		n := func(index int) uint32 {
			if h[index] == "" {
				return 1
			}
			value, err := strconv.Atoi(h[index])
			must(t, err)
			return uint32(value)
		}
		want := &pb.SessionGitHunk{OldStart: n(1), OldLines: n(2), NewStart: n(3), NewLines: n(4)}
		if !proto.Equal(d.Hunks[i], want) {
			t.Fatalf("%s: %s want %s", d.Change.Path, d.Hunks[i], want)
		}
	}
}

func TestRepositoryDiffSettings(t *testing.T) {
	for _, tc := range []struct {
		name, attr, key, value string
		crlf, binary           bool
	}{
		{"autocrlf", "", "core.autocrlf", "true", true, false},
		{"input", "", "core.autocrlf", "input", true, false},
		{"text-auto", "* text=auto", "", "", true, false},
		{"eol", "file text eol=crlf", "", "", true, false},
		{"crlf-blob", "", "core.autocrlf", "false", true, false},
		{"encoding", "file working-tree-encoding=UTF-16LE", "", "", false, false},
		{"no-diff", "file -diff", "", "", false, true},
		{"binary", "file binary", "", "", false, true},
		{"histogram", "", "diff.algorithm", "histogram", false, false},
		{"patience", "", "diff.algorithm", "patience", false, false},
		{"indent-on", "", "diff.indentHeuristic", "true", false, false},
		{"indent-off", "", "diff.indentHeuristic", "false", false, false},
		{"whitespace", "", "core.whitespace", "cr-at-eol,space-before-tab", false, false},
		{"context", "", "diff.context", "0", false, false},
		{"inter-hunk", "", "diff.interHunkContext", "100", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := initRepo(t)
			if tc.attr != "" {
				c.write(".gitattributes", tc.attr+"\n")
			}
			if tc.key != "" {
				c.git("config", tc.key, tc.value)
			}
			var body strings.Builder
			for i := range 30 {
				fmt.Fprintf(&body, "  line %d\n", i)
			}
			original := body.String()
			edited := strings.Replace(original, "line 7\n", "changed 7\n", 1)
			if tc.name == "inter-hunk" {
				edited = strings.Replace(edited, "line 19\n", "changed 19\n", 1)
			}
			if tc.key == "diff.algorithm" || tc.key == "diff.indentHeuristic" {
				original += strings.Repeat("if (x) {\n  a\n  b\n}\n\n", 5)
				edited += strings.Repeat("if (x) {\n  b\n  a\n}\n\n", 4)
			}
			encode := func(s string) string {
				if tc.crlf {
					return strings.ReplaceAll(s, "\n", "\r\n")
				}
				if tc.name == "encoding" {
					var raw []byte
					for _, unit := range utf16.Encode([]rune(s)) {
						raw = append(raw, byte(unit), byte(unit>>8))
					}
					return string(raw)
				}
				return s
			}
			c.write("file", encode(original))
			c.commit("base")
			c.write("file", encode(edited))
			stored := original
			if tc.name == "crlf-blob" {
				stored = encode(original)
			}
			for _, side := range []pb.SessionGitSide{unstaged, staged} {
				args := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--inter-hunk-context=0"}
				if side == staged {
					c.git("add", "file")
					args = append(args, "--cached")
				}
				t.Setenv("GIT_DIFF_OPTS", "--unified=39")
				d := c.diff("file", side)
				t.Setenv("GIT_DIFF_OPTS", "--unified=3")
				patch := c.git(append(args, "--", "file")...)
				if d.Old.Text != stored {
					t.Fatalf("unexpected old bytes %q", d.Old.Text)
				}
				if side == unstaged && tc.name == "encoding" {
					if d.New.State != pb.SessionGitContent_STATE_BINARY || d.New.SizeBytes != int64(len(encode(edited))) || len(d.Hunks) != 0 || !strings.Contains(patch, "@@") {
						t.Fatal(d)
					}
					continue
				}
				want := edited
				if side == unstaged || tc.name == "crlf-blob" {
					want = encode(edited)
				}
				if d.New.Text != want {
					t.Fatalf("unexpected new bytes %q", d.New.Text)
				}
				comparePatch(t, patch, d)
				if tc.binary {
					if len(d.Hunks) != 0 || !strings.Contains(patch, "Binary files") {
						t.Fatal(patch)
					}
				} else if len(d.Hunks) == 0 || d.Hunks[0].OldLines != 7 || d.Hunks[0].NewLines != 7 {
					t.Fatal(d.Hunks)
				}
				if tc.name == "inter-hunk" && len(d.Hunks) != 2 {
					t.Fatal(d.Hunks)
				}
			}
		})
	}
}

func TestHunkConsistency(t *testing.T) {
	const patch = "@@ -2 +2 @@\n-old\n+new\n"
	for _, tc := range []struct{ name, old, current, patch string }{
		{"old start outside", "x\n", "x\nnew\n", patch},
		{"new start outside", "x\nold\n", "x\n", patch},
		{"old count outside", "x\nold\n", "x\nnew\n", "@@ -2,2 +2 @@\n-old\n-missing\n+new\n"},
		{"new count outside", "x\nold\n", "x\nnew\n", "@@ -2 +2,2 @@\n-old\n+new\n+missing\n"},
		{"prefix", "x\nold\n", "y\nnew\n", patch},
		{"suffix", "x\nold\nx\n", "x\nnew\ny\n", patch},
		{"gap", "x\nold\nx\nold\n", "x\nnew\ny\nnew\n", patch + "@@ -4 +4 @@\n-old\n+new\n"},
		{"pointer", "x\nold\n", "x\nreal\n", patch},
		{"overlap", "x\nold\n", "x\nnew\n", patch + patch},
		{"end of file", "x\nold\n", "x\nnew", patch},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if h, err := readHunks(strings.NewReader(tc.patch), tc.old, tc.current); !errors.Is(err, errDifferentText) || len(h) != 0 {
				t.Fatal(h, err)
			}
		})
	}
	if h, err := readHunks(strings.NewReader(patch), "x\r\nold\r\ny\r\n", "x\nnew\ny\n"); err != nil || len(h) != 1 {
		t.Fatal(h, err)
	}
}

func TestVersionIncludesHunks(t *testing.T) {
	c := initRepo(t)
	c.write("file", "before\n")
	c.commit("base")
	c.write("file", "after\n")
	text := c.diff("file", unstaged)
	if len(text.Hunks) != 1 {
		t.Fatal(text)
	}
	c.write(".gitattributes", "file -diff\n")
	binary := c.diff("file", unstaged)
	if len(binary.Hunks) != 0 || text.Version == binary.Version || !proto.Equal(text.Old, binary.Old) || !proto.Equal(text.New, binary.New) {
		t.Fatal(text, binary)
	}
	if again := c.diff("file", unstaged); again.Version != binary.Version {
		t.Fatal("unstable binary version")
	}
	must(t, os.Remove(c.dir+"/.gitattributes"))
	if again := c.diff("file", unstaged); again.Version != text.Version {
		t.Fatal("unstable text version")
	}
}

func TestDiffPathPairs(t *testing.T) {
	for _, kind := range []string{"rename", "copy", "intent", "untracked", "untracked-binary"} {
		t.Run(kind, func(t *testing.T) {
			c := initRepo(t)
			const from = "--source\nfile"
			const to = "--dest"
			original := strings.Repeat("line\n", 15)
			edited := original + "changed\n"
			c.write(from, original)
			c.git("config", "status.renames", "copies")
			c.commit("base")
			c.write(to, edited)
			args := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3"}
			side := unstaged
			code := 0
			switch kind {
			case "rename":
				c.git("rm", "--", from)
				c.git("add", "--", to)
				side = staged
				args = append(args, "--cached", "-M", "--", from, to)
			case "copy":
				c.write(from, "edited source\n")
				c.git("add", "--", from, to)
				side = staged
				args = append(args, "--cached", "-C", "--diff-filter=C", "--", from, to)
			case "intent":
				c.git("add", "-N", "--", to)
				args = append(args, "--", to)
			default:
				if kind == "untracked-binary" {
					c.write(".gitattributes", "* -diff\n")
				}
				// Untracked text always adds all lines, even with -diff.
				args = append(args, "--text", "--no-index", "--", "/dev/null", to)
				code = 1
			}
			d := c.diff(to, side)
			if kind == "copy" || kind == "rename" {
				if d.Change.OriginalPath != from || d.Old.Text != original {
					t.Fatal(d)
				}
			}
			if len(d.Hunks) == 0 {
				t.Fatal(d)
			}
			comparePatch(t, c.command("", code, args...), d)
		})
	}
}

func TestPatchLineEndings(t *testing.T) {
	c := initRepo(t)
	c.write("file", "a\nb\nc\n")
	c.commit("initial")
	c.write("file", "a\nB\nc\r")
	d := c.diff("file", unstaged)
	if len(d.Hunks) != 1 || d.Hunks[0].OldLines != 3 || d.Hunks[0].NewLines != 3 {
		t.Fatal(d)
	}
	comparePatch(t, c.git("diff", "-U3", "--", "file"), d)

	c.write(".gitattributes", "file filter=strip\n")
	c.git("config", "filter.strip.clean", `printf %s "$(cat)"`)
	c.write("file", "new\n")
	if patch := c.git("diff", "-U3", "--", "file"); !strings.Contains(patch, `\ No newline at end of file`) {
		t.Fatal(patch)
	}
	if got := c.diff("file", unstaged); got.New.Text != "new\n" || len(got.Hunks) != 0 {
		t.Fatal(got)
	}
}

func TestUntrackedHunk(t *testing.T) {
	c := initRepo(t)
	root, err := os.OpenRoot(c.dir)
	must(t, err)
	defer root.Close()
	dir := strings.Repeat(strings.Repeat("p", 240)+"/", 16)
	long := dir + strings.Repeat("f", 4096-len(dir))
	must(t, root.MkdirAll(strings.TrimSuffix(dir, "/"), 0700))
	for name, data := range map[string]string{"-": "a\nb\n", "partial": "a\nb", long: "a\nb\nc\n"} {
		must(t, root.WriteFile(name, []byte(data), 0600))
		d := c.diff(name, unstaged)
		if len(d.Hunks) != 1 || d.New.Text != data {
			t.Fatalf("path length %d: %v", len(name), d.Hunks)
		}
		// Compare through stdin so neither "-" nor the platform path limit
		// changes the reference command's interpretation of the file name.
		comparePatch(t, c.command(data, 1, "diff", "--no-index", "--", "/dev/null", "-"), d)
	}
}

func TestCredentialLookupFromCleanFilter(t *testing.T) {
	c := initRepo(t)
	c.write("f", "old\n")
	c.commit("base")
	dir := t.TempDir()
	t.Setenv("HELPER_MARK", dir+"/helper")
	t.Setenv("FILTER_MARK", dir+"/filter")
	c.git("config", "credential.helper", `!f() { touch "$HELPER_MARK"; printf 'username=test\npassword=dummy\n'; }; f`)
	c.git("config", "filter.lookup.clean", `printf 'protocol=https\nhost=example.invalid\n\n' | git credential fill >/dev/null 2>&1; touch "$FILTER_MARK"; cat`)
	c.write(".gitattributes", "f filter=lookup\n")
	c.write("f", "new content\n")
	// The same lookup must reach the marker helper without the read override.
	c.git("diff", "--", "f")
	must(t, os.Remove(dir+"/helper"))
	must(t, os.Remove(dir+"/filter"))
	result := checkedRead(t, t.Context(), diffQuery(c.dir, "f", unstaged), "", c.dir)
	if result.GetSessionGitDiff().GetNew().GetText() != "new content\n" {
		t.Fatal(result)
	}
	if _, err := os.Stat(dir + "/filter"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir + "/helper"); !os.IsNotExist(err) {
		t.Fatal("credential helper ran")
	}
}
