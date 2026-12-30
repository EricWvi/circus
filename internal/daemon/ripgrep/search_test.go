package ripgrep

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"unicode/utf8"
)

var limits = Limits{Files: 200, Lines: 2000, LineBytes: 512, Objects: 8189}

func temp(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func fixture(t *testing.T, files map[string]string) (*Engine, string) {
	t.Helper()
	e := &Engine{StateDir: temp(t)}
	if _, err := executable(e.StateDir); err != nil {
		if os.Getenv("CI") != "" || !errors.Is(err, ErrUnavailable) {
			t.Fatal(err)
		}
		t.Skip("ripgrep unavailable. Add the directory printed by scripts/fetch-ripgrep.sh to PATH")
	}
	root := temp(t)
	t.Setenv("HOME", temp(t))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(os.Getenv("HOME"), ".config"))
	for path, data := range files {
		name := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return e, root
}

func TestNameRankingAndCache(t *testing.T) {
	want := []string{"docs-claude", "claude-docs", "docs/Aclaude", "docs/Bclaude", "docs/agents/claude-code.md", "claude/docs", "docs/claude/x"}
	files := map[string]string{"docs/other": ""}
	for _, name := range want {
		files[name] = ""
	}
	e, root := fixture(t, files)
	got, cut, err := e.Files(t.Context(), root, " DOCS\tClaUde ", 200)
	if err != nil || cut || !slices.Equal(got, want) {
		t.Fatalf("got %q, %v, %v", got, cut, err)
	}
	if err := os.Remove(root + "/docs-claude"); err != nil {
		t.Fatal(err)
	}
	got, cut, err = e.Files(t.Context(), root, "doc clau", 2)
	if err != nil || !cut || !slices.Equal(got, want[:2]) {
		t.Fatalf("cached %q, %v, %v", got, cut, err)
	}
	e.cache[0].expires = e.cache[0].expires.Add(-cacheTTL)
	got, cut, err = e.Files(t.Context(), root, "docs claude", 200)
	if err != nil || cut || !slices.Equal(got, want[1:]) {
		t.Fatalf("expired %q, %v, %v", got, cut, err)
	}
}

func TestIgnoreAndHidden(t *testing.T) {
	e, root := fixture(t, map[string]string{
		".gitignore": "git-skip\n", ".ignore": "other-skip\n", "git-skip": "needle", "other-skip": "needle",
		".git/file": "needle", "nested/.git/file": "needle", "global-skip": "needle",
		".hidden/file": "needle", "file\nb": "needle", "binary": "needle\x00",
	})
	cfg := os.Getenv("XDG_CONFIG_HOME") + "/git"
	if err := os.MkdirAll(cfg, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfg+"/ignore", []byte("global-skip\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".hidden/file", root+"/file-link"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".hidden", root+"/file-dir"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root+"/config", []byte("--follow\n--no-ignore\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RIPGREP_CONFIG_PATH", root+"/config")
	got, cut, err := e.Files(t.Context(), root, "file", 200)
	if err != nil || cut || !slices.Equal(got, []string{"file\nb", ".hidden/file"}) {
		t.Fatalf("%q %v %v", got, cut, err)
	}
	got, _, err = e.Files(t.Context(), root, "skip", 200)
	// The ignore files themselves contain the word, their names do not.
	if err != nil || len(got) != 0 {
		t.Fatalf("ignored %q %v", got, err)
	}
	res, cut, err := e.Contents(t.Context(), root, Options{Pattern: "needle"}, limits)
	if err != nil || cut || len(res) != 2 || res[0].Path != ".hidden/file" || res[1].Path != "file\nb" {
		t.Fatalf("%+v %v %v", res, cut, err)
	}
}

func TestContents(t *testing.T) {
	e, root := fixture(t, map[string]string{
		"a": "one\n😀中Hi HI\r\n\xffhi\n" + strings.Repeat("界", 300) + "😀hi" + strings.Repeat("界", 300),
		"b": "hide\nhi\nHI\n--hey.*\n",
	})
	res, cut, err := e.Contents(t.Context(), root, Options{Pattern: "hi"}, limits)
	if err != nil || cut || len(res) != 2 || len(res[0].Lines) != 3 || len(res[1].Lines) != 3 {
		t.Fatalf("%+v %v %v", res, cut, err)
	}
	a := res[0].Lines
	if a[0].Text != "😀中Hi HI" || a[0].Number != 2 || a[0].Cut || !slices.Equal(a[0].Ranges, []Range{{3, 5}, {6, 8}}) {
		t.Fatal(a[0])
	}
	if a[1].Text != "�hi" || !slices.Equal(a[1].Ranges, []Range{{1, 3}}) {
		t.Fatal(a[1])
	}
	l := a[2]
	if !l.Cut || !utf8.ValidString(l.Text) || len(l.Text) > 512 || !strings.Contains(l.Text, "😀hi") || len(l.Ranges) != 1 {
		t.Fatal(l)
	}
	start := strings.Index(l.Text, "😀")/3 + 2
	if l.Ranges[0] != (Range{start, start + 2}) {
		t.Fatal(l)
	}
	for _, opt := range []Options{{Pattern: "--hey.*"}, {Pattern: "^h.$", Regex: true, CaseSensitive: true}, {Pattern: "hi", CaseSensitive: true, WholeWord: true}} {
		res, cut, err = e.Contents(t.Context(), root, opt, limits)
		if err != nil || cut || len(res) == 0 || len(res[len(res)-1].Lines) != 1 || res[len(res)-1].Path != "b" {
			t.Fatalf("%+v: %+v %v %v", opt, res, cut, err)
		}
	}
	_, _, err = e.Contents(t.Context(), root, Options{Pattern: "[", Regex: true}, limits)
	var invalid *InvalidPattern
	if !errors.As(err, &invalid) || !strings.Contains(invalid.Message, "unclosed character class") {
		t.Fatal(err)
	}
}

func TestContentLimits(t *testing.T) {
	e, root := fixture(t, map[string]string{"a": "xx\nx\nx\n", "b": "x\n"})
	for _, tc := range []struct{ files, lines, objects, want int }{{1, 10, 100, 3}, {10, 2, 100, 2}, {10, 10, 5, 1}} {
		res, cut, err := e.Contents(t.Context(), root, Options{Pattern: "x"}, Limits{tc.files, tc.lines, 512, tc.objects})
		if err != nil || !cut || len(res) != 1 || res[0].Path != "a" || len(res[0].Lines) != tc.want {
			t.Fatalf("%+v: %+v %v %v", tc, res, cut, err)
		}
	}
}

func TestLastMatchOnLongLine(t *testing.T) {
	e, root := fixture(t, map[string]string{"tail": strings.Repeat("😀", 200) + "end"})
	res, cut, err := e.Contents(t.Context(), root, Options{Pattern: "end"}, limits)
	if err != nil || cut || len(res) != 1 || len(res[0].Lines) != 1 {
		t.Fatal(res, cut, err)
	}
	line := res[0].Lines[0]
	if !line.Cut || len(line.Text) > 512 || !strings.HasSuffix(line.Text, "end") || !utf8.ValidString(line.Text) || !slices.Equal(line.Ranges, []Range{{254, 257}}) {
		t.Fatal(line)
	}
}

func TestBytePatternHighlightsWholeRune(t *testing.T) {
	e, root := fixture(t, map[string]string{"emoji": "😀x\n\xff😀x\n"})
	res, cut, err := e.Contents(t.Context(), root, Options{Pattern: `(?-u:\x98)|x`, Regex: true}, limits)
	if err != nil || cut || len(res) != 1 || len(res[0].Lines) != 2 {
		t.Fatal(res, cut, err)
	}
	for i, line := range res[0].Lines {
		if !slices.Equal(line.Ranges, []Range{{i, i + 2}, {i + 2, i + 3}}) {
			t.Fatal(line)
		}
	}
}

func TestOversizedRecordSkipsOnlyOneLine(t *testing.T) {
	// Even with one match, escaping the control bytes expands this JSON
	// record past 8 MiB. The following line belongs to the same file.
	e, root := fixture(t, map[string]string{
		"a.min.js": "needle" + strings.Repeat("\x01", 2<<20) + "\nneedle two\n",
		"b":        "needle three\n", "c": "needle four\n",
	})
	files, cut, err := e.Contents(t.Context(), root, Options{Pattern: "needle"}, limits)
	if err != nil || !cut || len(files) != 3 {
		t.Fatalf("files=%d cut=%v err=%v", len(files), cut, err)
	}
	for i, path := range []string{"a.min.js", "b", "c"} {
		if files[i].Path != path || len(files[i].Lines) != 1 || files[i].Lines[0].Number != []uint32{2, 1, 1}[i] {
			t.Fatalf("file %d: %+v", i, files[i])
		}
	}
}

func TestBinaryAfterMatches(t *testing.T) {
	e, root := fixture(t, map[string]string{
		"a": "needle\nneedle\n" + strings.Repeat("a\n", 100<<10) + "\x00",
		"b": "needle\nneedle\n",
	})
	files, cut, err := e.Contents(t.Context(), root, Options{Pattern: "needle"}, Limits{Files: 1, Lines: 2, LineBytes: 512, Objects: 5})
	if err != nil || cut || len(files) != 1 || files[0].Path != "b" || len(files[0].Lines) != 2 {
		t.Fatalf("%+v cut=%v err=%v", files, cut, err)
	}
}

func TestExactContentLimits(t *testing.T) {
	for _, byFile := range []bool{false, true} {
		for _, extra := range []int{0, 1} {
			input := map[string]string{}
			if byFile {
				for i := range 200 + extra {
					input[strconv.Itoa(i)] = "match\n"
				}
			} else {
				input["file"] = strings.Repeat("match\n", 2000+extra)
			}
			e, root := fixture(t, input)
			files, cut, err := e.Contents(t.Context(), root, Options{Pattern: "match"}, limits)
			if err != nil || cut != (extra > 0) || byFile && len(files) != 200 || !byFile && (len(files) != 1 || len(files[0].Lines) != 2000) {
				t.Fatalf("byFile=%v extra=%d files=%d cut=%v err=%v", byFile, extra, len(files), cut, err)
			}
		}
	}
}

func TestGitignoreOutsideRepository(t *testing.T) {
	e, root := fixture(t, map[string]string{".gitignore": "ignored.txt\n", "ignored.txt": "needle", "kept.txt": "needle"})
	paths, cut, err := e.Files(t.Context(), root, "txt", 200)
	if err != nil || cut || !slices.Equal(paths, []string{"kept.txt"}) {
		t.Fatal(paths, cut, err)
	}
	files, cut, err := e.Contents(t.Context(), root, Options{Pattern: "needle"}, limits)
	if err != nil || cut || len(files) != 1 || files[0].Path != "kept.txt" {
		t.Fatal(files, cut, err)
	}
}

func TestTraversalErrorDoesNotTruncate(t *testing.T) {
	e, root := fixture(t, map[string]string{"visible.txt": "needle", "hidden/secret.txt": "needle"})
	if err := os.Chmod(root+"/hidden", 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(root+"/hidden", 0700)
	paths, cut, err := e.Files(t.Context(), root, "txt", 200)
	if err != nil || cut || len(paths) == 0 || paths[0] != "visible.txt" {
		t.Fatal(paths, cut, err)
	}
	files, cut, err := e.Contents(t.Context(), root, Options{Pattern: "needle"}, limits)
	if err != nil || cut || len(files) == 0 || files[len(files)-1].Path != "visible.txt" {
		t.Fatal(files, cut, err)
	}
	// Exercise status 2 even when the test user can read mode-000 directories.
	fake := filepath.Join(temp(t), "rg")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nprintf 'ok\\n'\nexit 2\n"), 0700); err != nil {
		t.Fatal(err)
	}
	var got string
	cut, err = run(t.Context(), fake, root, false, nil, func(record []byte) (bool, error) { got = string(record); return true, nil })
	if err != nil || cut || got != "ok" {
		t.Fatal(got, cut, err)
	}
}

func TestStartFailures(t *testing.T) {
	root := temp(t)
	for _, tc := range []struct {
		path string
		mode os.FileMode
	}{{"denied", 0600}, {"format", 0700}, {"missing", 0}} {
		path := filepath.Join(root, tc.path)
		if tc.mode != 0 {
			if err := os.WriteFile(path, []byte("invalid executable"), tc.mode); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := run(t.Context(), path, root, true, nil, nil); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("%s: %v", tc.path, err)
		}
	}
}

func TestVisitorPanicReapsProcess(t *testing.T) {
	root := temp(t)
	path := filepath.Join(root, "rg")
	if err := os.WriteFile(path, []byte("#!/bin/sh\necho $$\nexec /bin/sleep 60\n"), 0700); err != nil {
		t.Fatal(err)
	}
	var pid int
	defer func() {
		if got := recover(); got != "visitor" {
			t.Fatalf("panic=%v", got)
		}
		if pid <= 1 {
			t.Fatalf("pid=%d", pid)
		}
		if err := syscall.Kill(-pid, 0); err != syscall.ESRCH {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			t.Fatalf("process group %d remains: %v", pid, err)
		}
	}()
	_, err := run(t.Context(), path, root, false, nil, func(record []byte) (bool, error) {
		pid, _ = strconv.Atoi(string(record))
		panic("visitor")
	})
	t.Errorf("missing panic: %v", err)
}
