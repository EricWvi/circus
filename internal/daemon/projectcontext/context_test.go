package projectcontext

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
)

func contextDir(t *testing.T) string {
	t.Helper()
	base, err := filepath.Abs(filepath.Join("..", "..", "..", ".tmp"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(base, "project-context-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	})
	return dir
}

func writeContext(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func runContext(t *testing.T, home, cwd string) *circusv1.DeviceResult {
	t.Helper()
	result, err := New(home, "/bin/bash").Run(t.Context(), &circusv1.DeviceCall{
		Tool: &circusv1.DeviceCall_ProjectContext{ProjectContext: &circusv1.ProjectContextRequest{Cwd: cwd}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func TestProjectContextEnvironmentAndMissingFiles(t *testing.T) {
	dir := contextDir(t)
	home := filepath.Join(dir, "home")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("SHELL", "/bin/zsh")

	result := runContext(t, "", dir)
	output := result.GetOutput()
	detail := result.GetProjectContext()
	if output == nil || output.IsError || len(output.Content) != 0 || detail == nil {
		t.Fatalf("unexpected result: %v", result)
	}
	if len(detail.Files) != 0 {
		t.Fatalf("missing files should be unset: %v", detail)
	}
	host, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	platform, arch := runtime.GOOS, runtime.GOARCH
	if platform == "windows" {
		platform = "win32"
	}
	if arch == "amd64" {
		arch = "x64"
	} else if arch == "386" {
		arch = "ia32"
	}
	env := detail.GetEnvironment()
	if env.GetPlatform() != platform || env.GetArch() != arch || env.GetHostname() != host || env.GetHome() != home || env.GetShell() != "bash" {
		t.Fatalf("unexpected environment: %v", env)
	}
	if platform == "win32" {
		if !strings.HasPrefix(env.GetOsVersion(), "Windows_NT ") {
			t.Fatal(env)
		}
	} else {
		uname, err := exec.Command("uname", "-s", "-r").Output()
		if err != nil {
			t.Fatal(err)
		}
		if env.GetOsVersion() != strings.TrimSpace(string(uname)) {
			t.Fatalf("expected uname %q, got %q", uname, env.GetOsVersion())
		}
	}
}

func TestProjectContextInvalidCwd(t *testing.T) {
	dir := contextDir(t)
	writeContext(t, filepath.Join(dir, ".claude", "CLAUDE.md"), "User instructions")
	file := filepath.Join(dir, "file")
	writeContext(t, file, "Not a directory")
	for _, cwd := range []string{"", "relative", filepath.Join(dir, "missing"), file} {
		result := runContext(t, dir, cwd)
		if !result.GetOutput().GetIsError() || len(result.Output.Content) != 1 ||
			!strings.Contains(result.Output.Content[0].GetText(), strconv.Quote(cwd)) || result.GetProjectContext() != nil {
			t.Fatalf("expected invalid cwd error for %q: %v", cwd, result)
		}
	}
}

func TestProjectContextUnreadableFiles(t *testing.T) {
	dir := contextDir(t)
	home := filepath.Join(dir, "home")
	projectPath := filepath.Join(dir, "CLAUDE.md")
	userPath := filepath.Join(home, ".claude", "CLAUDE.md")
	for _, path := range []string{projectPath, userPath} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	result := runContext(t, home, dir)
	files := result.GetProjectContext().GetFiles()
	if result.GetOutput().GetIsError() || len(files) != 2 {
		t.Fatal(result)
	}
	for i, path := range []string{userPath, projectPath} {
		f := files[i]
		if f.Path != path || f.Error == "" || f.Content != "" || f.Truncated || f.ImportedBy != "" {
			t.Fatalf("expected an unreadable file at %s: %v", path, f)
		}
	}
}

func TestProjectContextTreesAndConfinement(t *testing.T) {
	dir := contextDir(t)
	home, cwd := filepath.Join(dir, "home"), filepath.Join(dir, "project")
	topUser := filepath.Join(home, ".claude", "CLAUDE.md")
	topProject := filepath.Join(cwd, "CLAUDE.md")
	shared := filepath.Join(cwd, "shared.md")
	outside := filepath.Join(dir, "outside.md")
	forbidden := filepath.Join(dir, "forbidden.md")
	writeContext(t, topUser, "@../../outside.md @"+shared+" @/proc/self/environ @"+forbidden+"\n")
	writeContext(t, outside, "user can read outside")
	writeContext(t, shared, "shared once")
	writeContext(t, topProject, "@../only-project.md @leaving.md @shared.md @alias.md @missing.md @unreadable.md @/proc/self/environ @proc.md")
	writeContext(t, filepath.Join(dir, "only-project.md"), "outside project")
	helper := filepath.Join(cwd, "real", "helper.md")
	nested := filepath.Join(cwd, "real", "nested.md")
	writeContext(t, helper, "@nested.md @../CLAUDE.md @../../only-project.md")
	writeContext(t, nested, "nested beside the real file")
	if err := os.Mkdir(filepath.Join(cwd, "unreadable.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, dest := range map[string]string{
		forbidden:                        "/proc/self/environ",
		filepath.Join(cwd, "proc.md"):    "/proc/self/environ",
		filepath.Join(cwd, "leaving.md"): filepath.Join(dir, "only-project.md"),
		filepath.Join(cwd, "alias.md"):   helper,
	} {
		if err := os.Symlink(dest, name); err != nil {
			t.Fatal(err)
		}
	}
	cwdAlias := filepath.Join(dir, "cwd-link")
	if err := os.Symlink(cwd, cwdAlias); err != nil {
		t.Fatal(err)
	}
	files := runContext(t, home, cwdAlias).GetProjectContext().GetFiles()
	user := circusv1.ProjectContextResult_ContextFile_SCOPE_USER
	project := circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT
	assertContextOrder(t, files, []contextEntry{
		{topUser, "", user},
		{outside, topUser, user},
		{shared, topUser, user},
		{topProject, "", project},
		{helper, topProject, project},
		{nested, helper, project},
	})
	if files[1].Content != "user can read outside" || files[5].Content != "nested beside the real file" ||
		!strings.Contains(files[3].Content, "@leaving.md @shared.md @alias.md") {
		t.Fatal(files)
	}
}

func TestProjectContextTopProjectSymlinkStaysInCwd(t *testing.T) {
	dir := contextDir(t)
	home, cwd := filepath.Join(dir, "home"), filepath.Join(dir, "project")
	secret := filepath.Join(dir, "secret.md")
	writeContext(t, secret, "TOPSECRET")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(cwd, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}
	if files := runContext(t, home, cwd).GetProjectContext().GetFiles(); len(files) != 0 {
		t.Fatalf("a top CLAUDE.md linking outside cwd was read: %v", files)
	}

	inside := filepath.Join(cwd, "AGENTS.md")
	writeContext(t, inside, "agents inside")
	if err := os.Remove(filepath.Join(cwd, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("AGENTS.md", filepath.Join(cwd, "CLAUDE.md")); err != nil {
		t.Fatal(err)
	}
	files := runContext(t, home, cwd).GetProjectContext().GetFiles()
	if len(files) != 1 || files[0].Content != "agents inside" {
		t.Fatalf("a top CLAUDE.md linking inside cwd: %v", files)
	}
}

type contextEntry struct {
	path, parent string
	scope        circusv1.ProjectContextResult_ContextFile_Scope
}

func assertContextOrder(t *testing.T, got []*circusv1.ProjectContextResult_ContextFile, want []contextEntry) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("expected %d files, got %d: %v", len(want), len(got), got)
	}
	for i, f := range got {
		if f.Path != want[i].path || f.ImportedBy != want[i].parent || f.Scope != want[i].scope || f.Error != "" || f.Truncated {
			t.Errorf("file %d: got %v, expected %+v", i, f, want[i])
		}
	}
}

func TestProjectContextForbiddenWrittenPath(t *testing.T) {
	for _, path := range []string{"/proc", "/proc/self/environ", "/proc/../tmp/file.md", "/sys/kernel", "/dev/null"} {
		if !forbiddenPath(path) {
			t.Errorf("expected refusal for %q", path)
		}
	}
	for _, path := range []string{"/tmp/file.md", "/procurement/file.md"} {
		if forbiddenPath(path) {
			t.Errorf("unexpected refusal for %q", path)
		}
	}
}

func TestProjectContextMarkdownImports(t *testing.T) {
	dir := contextDir(t)
	top := filepath.Join(dir, "CLAUDE.md")
	content := "@first.md#heading **@bold.md** [@link.md](@destination.md) @with\\ spaces.md\n" +
		"@~/home.md @./name_with_underscores.md @zip.bin @\"quoted.md\" @&invalid.md @bare\\later\n" +
		"`@inline.md ` after `ignored`@after-span.md\n" +
		"start `code\n@multiline.md ` @after-multiline.md\n\n" +
		"**@bold-code.md `@inline.md`** [`sample` @link-code.md](@destination.md)\n\n" +
		"    @indented.md\n\t@tab.md\n\n" +
		"> ```md\n> @quoted-fence.md\n> ```\n" +
		"1. ~~~\n   @fenced.md\n   ~~~\n\n" +
		"<!-- @comment.md\n\n@block.md -->\n" +
		"before <!-- @inline-comment.md --> after\n"
	writeContext(t, top, "\ufeff"+content)
	for _, name := range []string{"first.md", "bold.md", "link.md", "with spaces.md", "home.md", "name_with_underscores.md", "bare", "after-span.md", "after-multiline.md",
		"bold-code.md", "link-code.md", "destination.md", "zip.bin", "quoted.md", "&invalid.md", "inline.md", "multiline.md", "indented.md", "tab.md", "quoted-fence.md", "fenced.md", "comment.md", "block.md", "inline-comment.md"} {
		writeContext(t, filepath.Join(dir, name), name)
	}
	files := runContext(t, dir, dir).GetProjectContext().GetFiles()
	project := circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT
	want := []contextEntry{{top, "", project}}
	for _, name := range []string{"first.md", "bold.md", "link.md", "with spaces.md", "home.md", "name_with_underscores.md", "bare", "after-span.md", "after-multiline.md", "bold-code.md", "link-code.md"} {
		want = append(want, contextEntry{filepath.Join(dir, name), top, project})
	}
	assertContextOrder(t, files, want)
	clean := strings.ReplaceAll(content, "<!-- @comment.md\n\n@block.md -->\n", "")
	clean = strings.ReplaceAll(clean, "<!-- @inline-comment.md -->", "")
	if files[0].Content != clean {
		t.Fatalf("unexpected Markdown content: %q", files[0].Content)
	}
}

func TestProjectContextImportDepth(t *testing.T) {
	dir := contextDir(t)
	top := filepath.Join(dir, "CLAUDE.md")
	names := []string{"one", "two", "three", "four", "five"}
	writeContext(t, top, "@one")
	parent := top
	project := circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT
	want := []contextEntry{{top, "", project}}
	for i := range names[:4] {
		path := filepath.Join(dir, names[i])
		writeContext(t, path, "@"+names[i+1])
		want = append(want, contextEntry{path, parent, project})
		parent = path
	}
	writeContext(t, filepath.Join(dir, "five"), "too deep")
	files := runContext(t, dir, dir).GetProjectContext().GetFiles()
	assertContextOrder(t, files, want)
	if files[4].Content != "@five" {
		t.Fatal(files[4])
	}
}

func TestProjectContextSharedBudget(t *testing.T) {
	dir := contextDir(t)
	userPath := filepath.Join(dir, ".claude", "CLAUDE.md")
	projectPath := filepath.Join(dir, "CLAUDE.md")
	writeContext(t, userPath, strings.Repeat("u", contextLimit-18)+"\n")
	writeContext(t, projectPath, "@large.md\n")
	writeContext(t, filepath.Join(dir, "large.md"), "fits\nthis line goes past the budget\n@omitted.md")
	writeContext(t, filepath.Join(dir, "omitted.md"), "should be omitted")
	files := runContext(t, dir, dir).GetProjectContext().GetFiles()
	if len(files) != 3 || files[0].Truncated || files[1].Truncated || !files[2].Truncated ||
		files[2].Content != "fits\n" || files[2].ImportedBy != projectPath {
		t.Fatalf("incorrect shared-budget truncation, got %d files", len(files))
	}

	// Filling the budget exactly leaves the completed file intact when the
	// remaining imports are repeats, missing, or refused.
	project := "@large.md @large.md @missing.md @/proc/self/environ"
	writeContext(t, userPath, "")
	writeContext(t, projectPath, project)
	full := strings.Repeat("x", contextLimit-len(project))
	writeContext(t, filepath.Join(dir, "large.md"), full)
	files = runContext(t, dir, dir).GetProjectContext().GetFiles()
	if len(files) != 3 || files[2].Content != full || files[2].Truncated {
		t.Fatalf("repeated import truncated an exact fit, got %d files", len(files))
	}
	// A real entry after that exact fit is omitted and marks the last
	// retained entry, without discarding its complete final line.
	project += " @omitted.md"
	writeContext(t, projectPath, project)
	full = strings.Repeat("x", contextLimit-len(project))
	writeContext(t, filepath.Join(dir, "large.md"), full)
	files = runContext(t, dir, dir).GetProjectContext().GetFiles()
	if len(files) != 3 || files[2].Content != full || !files[2].Truncated {
		t.Fatalf("omitted entry did not mark the last retained file, got %d files", len(files))
	}
}

func TestProjectContextTruncationAndUTF8(t *testing.T) {
	dir := contextDir(t)
	top := filepath.Join(dir, "CLAUDE.md")
	prefix := strings.Repeat("x", contextLimit-7) + "\n"
	for _, test := range []struct {
		name, raw, want string
		truncated       bool
	}{
		{"exact fit", prefix + "123456", prefix + "123456", false},
		{"over after decoding", prefix + "\xff\xff\xff", prefix, true},
		{"overflow on first line", strings.Repeat("x", contextLimit+1), "", true},
		{"CR line boundary", strings.Repeat("a", contextLimit-1) + "\rb", strings.Repeat("a", contextLimit-1) + "\r", true},
		{"CRLF at the budget", strings.Repeat("a", contextLimit-1) + "\r\n", "", true},
		{"valid UTF-8", "hello\xff\xfe\nlast", "hello\ufffd\ufffd\nlast", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			writeContext(t, top, test.raw)
			files := runContext(t, dir, dir).GetProjectContext().GetFiles()
			if len(files) != 1 || files[0].Content != test.want || !utf8.ValidString(files[0].Content) || files[0].Truncated != test.truncated {
				t.Fatalf("expected one file with %d valid bytes, truncated=%t", len(test.want), test.truncated)
			}
		})
	}
}

type cancelAfterChecks struct {
	context.Context
	checks int
}

func (c *cancelAfterChecks) Err() error {
	c.checks--
	if c.checks < 0 {
		return context.Canceled
	}
	return nil
}

func TestProjectContextChecksCancellationDuringReads(t *testing.T) {
	dir := contextDir(t)
	path := filepath.Join(dir, "CLAUDE.md")
	writeContext(t, path, "@a.md ")
	if err := os.Truncate(path, 1<<20); err != nil {
		t.Fatal(err)
	}
	ctx := &cancelAfterChecks{Context: t.Context(), checks: 2}
	if _, _, err := readContextPrefix(ctx, path, "", contextLimit); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected the read loop to observe cancellation, got %v", err)
	}
	ctx = &cancelAfterChecks{Context: t.Context(), checks: 2}
	_ = codeEnds(ctx, "`"+strings.Repeat("x", contextLimit-1), contextLimit)
	if ctx.checks >= 0 {
		t.Fatal("expected the code-span scan to check cancellation")
	}
}

func TestProjectContextBoundsSparseReads(t *testing.T) {
	dir := contextDir(t)
	path := filepath.Join(dir, "CLAUDE.md")
	for _, test := range []struct {
		name, prefix, want string
	}{
		{"line with early at sign", "@huge.md ", ""},
		{"unclosed backtick", "before `code\n", "before `code\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			writeContext(t, path, test.prefix)
			if err := os.Truncate(path, 400<<20); err != nil {
				t.Fatal(err)
			}
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			files := runContext(t, dir, dir).GetProjectContext().GetFiles()
			runtime.ReadMemStats(&after)
			if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 4<<20 {
				t.Fatalf("reading a sparse file allocated %d bytes", allocated)
			}
			if len(files) != 1 || !files[0].Truncated || files[0].Content != test.want {
				t.Fatal("expected sparse file to be truncated at its last fitting line")
			}
		})
	}
}

func TestProjectContextRespectsWireFileLimit(t *testing.T) {
	dir := contextDir(t)
	next := filepath.Join(dir, "empty.md")
	writeContext(t, next, "")
	last := &circusv1.ProjectContextResult_ContextFile{}
	files := make([]*circusv1.ProjectContextResult_ContextFile, wire.MaxProjectContextFiles)
	files[len(files)-1] = last
	c := contextFiles{ctx: t.Context(), cwd: dir, seen: map[string]bool{}, remaining: 1, files: files}
	c.file(next, filepath.Join(dir, "CLAUDE.md"), circusv1.ProjectContextResult_ContextFile_SCOPE_PROJECT, 1)
	if len(c.files) != len(files) || !last.Truncated {
		t.Fatal("new entry should be omitted at the wire file limit")
	}
}
