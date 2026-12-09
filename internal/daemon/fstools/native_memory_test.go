package fstools

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/gitenv"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"golang.org/x/sys/unix"
)

type nativeMemoryFixture struct {
	root, dir string
}

func nativeMemoryRepo(t *testing.T) nativeMemoryFixture {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git is unavailable")
	}
	// Git reports a physical checkout path, including /private/var on macOS.
	home, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	t.Setenv("HOME", home)
	root := filepath.Join(home, "Repo Ü.v2_x")
	rawFixture(t, os.Mkdir(root, 0o700))
	gitMemory(t, root, "init", "-q")
	// Temporary paths may contain punctuation in addition to separators.
	var homeKey strings.Builder
	for _, r := range home {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			homeKey.WriteRune(r)
		} else {
			homeKey.WriteByte('-')
		}
	}
	key := homeKey.String() + "-Repo---v2-x"
	return nativeMemoryFixture{root, filepath.Join(home, ".claude", "projects", key, "memory")}
}

func gitMemory(t *testing.T, root string, args ...string) {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "git", append([]string{"-c", "gc.auto=0", "-c", "maintenance.auto=false"}, args...)...)
	cmd.Dir = root
	cmd.Env = append(gitenv.WithoutRepository(os.Environ()), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v (%q)", args, err, out)
	}
}

func scanMemory(t *testing.T, path string) *pb.ScanNativeMemoryResult {
	t.Helper()
	result := ScanNativeMemory(t.Context(), &pb.ScanNativeMemoryRequest{RequestId: "req_1", LocationPath: path})
	if result.GetRequestId() != "req_1" {
		t.Fatalf("result id = %q", result.GetRequestId())
	}
	return result
}

func TestScanNativeMemoryFromCheckout(t *testing.T) {
	f := nativeMemoryRepo(t)
	sub := filepath.Join(f.root, "sub")
	rawFixture(t, os.Mkdir(sub, 0o700))
	gitMemory(t, f.root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init")
	linked := filepath.Join(filepath.Dir(f.root), "linked")
	gitMemory(t, f.root, "worktree", "add", "-qb", "linked", linked)
	rawFixture(t, os.MkdirAll(f.dir, 0o700))
	rawFixture(t, os.WriteFile(filepath.Join(f.dir, "MEMORY.md"), []byte("# Notes\r\n"), 0o600))
	rawFixture(t, os.WriteFile(filepath.Join(f.dir, "empty.md"), nil, 0o600))
	parentLink := filepath.Join(filepath.Dir(f.root), "parent-link")
	rawFixture(t, os.Symlink(sub, parentLink))
	for _, path := range []string{f.root, sub, linked, f.root + "/../" + filepath.Base(f.root), parentLink + "/.."} {
		got := scanMemory(t, path).GetScan()
		if got.GetNativeDir() != f.dir || len(got.GetFiles()) != 2 || len(got.GetSkipped()) != 0 ||
			got.Files[0].GetName() != "MEMORY.md" || string(got.Files[0].GetContent()) != "# Notes\r\n" ||
			got.Files[1].GetName() != "empty.md" || len(got.Files[1].GetContent()) != 0 {
			t.Fatalf("scan of %q = %v", path, got)
		}
	}
}

func TestScanNativeMemorySkipPrecedence(t *testing.T) {
	f := nativeMemoryRepo(t)
	rawFixture(t, os.MkdirAll(f.dir, 0o700))
	rawFixture(t, os.Mkdir(filepath.Join(f.dir, "Ignored.md"), 0o700))
	rawFixture(t, os.WriteFile(filepath.Join(f.dir, "Ignored.md", "nested.md"), nil, 0o600))
	rawFixture(t, os.Symlink("Ignored.md", filepath.Join(f.dir, "linked-directory.md")))
	rawFixture(t, os.Symlink("ok.md", filepath.Join(f.dir, "link invalid.txt")))
	rawFixture(t, unix.Mkfifo(filepath.Join(f.dir, "pipe.md"), 0o600))
	for name, data := range map[string][]byte{
		"ok.md": []byte("original\n"), "bad name.txt": []byte{0xff}, "bad.md": {0xff},
		"Upper.md": bytes.Repeat([]byte{0xff}, memoryfmt.MaxFileBytes+1), "Case.MD": nil,
		"huge.md": bytes.Repeat([]byte{0xff}, memoryfmt.MaxFileBytes+1),
	} {
		rawFixture(t, os.WriteFile(filepath.Join(f.dir, name), data, 0o600))
	}
	// APFS rejects file names containing invalid UTF-8 with EILSEQ.
	invalidName := runtime.GOOS != "darwin"
	if invalidName {
		rawFixture(t, os.WriteFile(filepath.Join(f.dir, "\xff.md"), nil, 0o600))
	}
	var aliases []nativeMemoryEntry
	for _, name := range []string{"case.md", "upper.md"} {
		file, err := os.OpenFile(filepath.Join(f.dir, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, os.ErrExist) {
			aliases = append(aliases, nativeMemoryEntry{name: name, regular: true})
			continue
		}
		rawFixture(t, err)
		rawFixture(t, file.Close())
	}
	result := scanMemory(t, f.root)
	got := result.GetScan()
	if got == nil {
		t.Fatalf("scan failed: %v", result.GetFailure())
	}
	if len(aliases) > 0 {
		// A case-insensitive volume cannot store both spellings. Pass the
		// colliding names to the same scan stage that handles enumeration.
		dir, err := os.Open(f.dir)
		rawFixture(t, err)
		defer dir.Close()
		entries, _, err := listNativeMemoryEntries(t.Context(), dir)
		rawFixture(t, err)
		got, _, _, err = scanNativeMemoryEntries(t.Context(), int(dir.Fd()), append(entries, aliases...))
		rawFixture(t, err)
	}
	if len(got.GetFiles()) != 1 || got.Files[0].GetName() != "ok.md" {
		t.Fatalf("accepted files = %v", got)
	}
	type skip struct {
		name   string
		reason pb.NativeMemorySkippedFile_Reason
	}
	want := []skip{
		{"Case.MD", pb.NativeMemorySkippedFile_REASON_INVALID_NAME},
		{"Upper.md", pb.NativeMemorySkippedFile_REASON_CASE_COLLISION},
		{"bad name.txt", pb.NativeMemorySkippedFile_REASON_INVALID_NAME},
		{"bad.md", pb.NativeMemorySkippedFile_REASON_NOT_UTF8},
		{"case.md", pb.NativeMemorySkippedFile_REASON_CASE_COLLISION},
		{"huge.md", pb.NativeMemorySkippedFile_REASON_TOO_LARGE},
		{"link invalid.txt", pb.NativeMemorySkippedFile_REASON_NOT_REGULAR},
		{"linked-directory.md", pb.NativeMemorySkippedFile_REASON_NOT_REGULAR},
		{"pipe.md", pb.NativeMemorySkippedFile_REASON_NOT_REGULAR},
		{"upper.md", pb.NativeMemorySkippedFile_REASON_CASE_COLLISION},
	}
	if invalidName {
		want = append(want, skip{`\xff.md`, pb.NativeMemorySkippedFile_REASON_INVALID_NAME})
	}
	var skipped []skip
	for _, file := range got.GetSkipped() {
		skipped = append(skipped, skip{file.GetName(), file.GetReason()})
	}
	if !slices.Equal(skipped, want) {
		t.Fatalf("skipped = %v, want %v", skipped, want)
	}
}

func TestScanNativeMemoryFailures(t *testing.T) {
	f := nativeMemoryRepo(t)
	wantFailure := func(t *testing.T, path string, code pb.MemoryImportFailure_Code, dir string, count, total uint64) {
		t.Helper()
		got := scanMemory(t, path).GetFailure()
		if got.GetCode() != code || got.GetNativeDir() != dir || got.GetFileCount() != count || got.GetTotalBytes() != total {
			t.Fatalf("scan failure = %v, want %v dir=%q files=%d bytes=%d", got, code, dir, count, total)
		}
	}
	wantFailure(t, "relative", pb.MemoryImportFailure_CODE_INVALID_REQUEST, "", 0, 0)
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(filepath.Dir(f.root)))
	wantFailure(t, filepath.Dir(f.root), pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY, "", 0, 0)
	wantFailure(t, f.root, pb.MemoryImportFailure_CODE_NATIVE_DIRECTORY_MISSING, f.dir, 0, 0)
	rawFixture(t, os.MkdirAll(filepath.Dir(f.dir), 0o700))
	destination := t.TempDir()
	rawFixture(t, os.Symlink(destination, f.dir))
	if got := scanMemory(t, f.root).GetScan(); got.GetNativeDir() != f.dir {
		t.Fatalf("symlinked native directory = %v", got)
	}
	rawFixture(t, os.Remove(f.dir))
	rawFixture(t, os.Mkdir(f.dir, 0o700))
	t.Run("entry count includes skipped entries", func(t *testing.T) {
		for i := range memoryfmt.MaxFiles + 20 {
			path := filepath.Join(f.dir, fmt.Sprintf("skip%d.txt", i))
			rawFixture(t, os.WriteFile(path, nil, 0o600))
			t.Cleanup(func() { rawFixture(t, os.Remove(path)) })
		}
		path := filepath.Join(f.dir, "ok.md")
		rawFixture(t, os.WriteFile(path, []byte("a"), 0o600))
		t.Cleanup(func() { rawFixture(t, os.Remove(path)) })
		wantFailure(t, f.root, pb.MemoryImportFailure_CODE_OVER_LIMIT, f.dir, memoryfmt.MaxFiles+1, 0)
	})
	t.Run("total bytes", func(t *testing.T) {
		count := memoryfmt.MaxTotalBytes/memoryfmt.MaxFileBytes + 1
		for i := range count {
			path := filepath.Join(f.dir, fmt.Sprintf("file%d.md", i))
			rawFixture(t, os.WriteFile(path, bytes.Repeat([]byte("x"), memoryfmt.MaxFileBytes), 0o600))
			t.Cleanup(func() { rawFixture(t, os.Remove(path)) })
		}
		wantFailure(t, f.root, pb.MemoryImportFailure_CODE_OVER_LIMIT, f.dir, uint64(count), uint64(count*memoryfmt.MaxFileBytes))
	})
	t.Run("permission denied", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses permissions")
		}
		path := filepath.Join(f.dir, "private.md")
		rawFixture(t, os.WriteFile(path, nil, 0o000))
		wantFailure(t, f.root, pb.MemoryImportFailure_CODE_UNREADABLE, f.dir, 0, 0)
		rawFixture(t, os.Remove(path))
		rawFixture(t, os.Chmod(f.dir, 0o000))
		t.Cleanup(func() { rawFixture(t, os.Chmod(f.dir, 0o700)) })
		wantFailure(t, f.root, pb.MemoryImportFailure_CODE_UNREADABLE, f.dir, 0, 0)
	})
	t.Run("Git executable unavailable", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir())
		wantFailure(t, f.root, pb.MemoryImportFailure_CODE_IO, "", 0, 0)
	})
}

func TestNativeMemoryKeyFromClaudeCode(t *testing.T) {
	// These paths and keys were observed in requests from Claude Code 2.1.330.
	const root = "/home/eric/projects/circus/.worktrees/mem-b-t2/.tmp/native-memory-probe/where/"
	const key = "-home-eric-projects-circus--worktrees-mem-b-t2--tmp-native-memory-probe-where-"
	for _, tc := range []struct{ path, want string }{
		{root + "emoji-🚀-repo", key + "emoji----repo"},
		{root + "long-" + strings.Repeat("x", 170) + "/repo", key + "long-" + strings.Repeat("x", 117) + "-50c13m"},
		// This path hashes to -2099781489 before taking the absolute value.
		{"/home/user/projects/" + strings.Repeat("a", 200) + "/repo", "-home-user-projects-" + strings.Repeat("a", 180) + "-yq5lrl"},
	} {
		if got := nativeMemoryKey(tc.path); got != tc.want {
			t.Errorf("nativeMemoryKey(%q) = %q, want %q", tc.path, got, tc.want)
		}
	}
}

func TestScanNativeMemorySeparateGitDirectory(t *testing.T) {
	f := nativeMemoryRepo(t)
	base := filepath.Dir(f.root)
	common := filepath.Join(base, "separate")
	gitMemory(t, f.root, "init", "-q", "--separate-git-dir", common)
	gitMemory(t, f.root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init")
	linked := filepath.Join(base, "linked")
	gitMemory(t, f.root, "worktree", "add", "-qb", "linked", linked)
	rawFixture(t, os.MkdirAll(f.dir, 0o700))
	for _, path := range []string{f.root, linked} {
		got := scanMemory(t, path)
		if path == linked {
			if got.GetFailure().GetCode() != pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY {
				t.Fatalf("linked worktree with no main checkout locator: %v", got)
			}
		} else if got.GetScan().GetNativeDir() != f.dir {
			t.Fatalf("main checkout with separate metadata: %v", got)
		}
	}
	gitMemory(t, common, "config", "core.worktree", f.root)
	if got := scanMemory(t, linked); got.GetScan().GetNativeDir() != f.dir {
		t.Fatalf("linked worktree with configured main checkout: %v", got)
	}
}

func TestScanNativeMemoryAtBothLimits(t *testing.T) {
	f := nativeMemoryRepo(t)
	rawFixture(t, os.MkdirAll(f.dir, 0o700))
	for i := range memoryfmt.MaxFiles {
		name := fmt.Sprintf("file%03d.md", i)
		var content []byte
		if i < memoryfmt.MaxTotalBytes/memoryfmt.MaxFileBytes {
			content = bytes.Repeat([]byte{byte('A' + i%26)}, memoryfmt.MaxFileBytes)
		}
		rawFixture(t, os.WriteFile(filepath.Join(f.dir, name), content, 0o600))
	}
	reply := scanMemory(t, f.root)
	scan := reply.GetScan()
	if len(scan.GetFiles()) != memoryfmt.MaxFiles || len(scan.GetSkipped()) != 0 {
		t.Fatalf("scan at limits = %d accepted, %d skipped, %v", len(scan.GetFiles()), len(scan.GetSkipped()), reply.GetFailure())
	}
	total := 0
	for i, file := range scan.GetFiles() {
		want, err := os.ReadFile(filepath.Join(f.dir, fmt.Sprintf("file%03d.md", i)))
		rawFixture(t, err)
		if !bytes.Equal(file.GetContent(), want) || file.GetName() != fmt.Sprintf("file%03d.md", i) {
			t.Fatalf("incorrect contents or name for file %d", i)
		}
		total += len(file.GetContent())
	}
	if total != memoryfmt.MaxTotalBytes {
		t.Fatalf("accepted %d bytes, want %d", total, memoryfmt.MaxTotalBytes)
	}
}

func TestNativeMemoryChecksOpenedDescriptor(t *testing.T) {
	dir := t.TempDir()
	rawFixture(t, os.Mkdir(filepath.Join(dir, "turned-into-directory.md"), 0o700))
	rawFixture(t, os.WriteFile(filepath.Join(dir, "target.md"), []byte("target contents"), 0o600))
	rawFixture(t, os.Symlink("target.md", filepath.Join(dir, "turned-into-symlink.md")))
	root, err := os.Open(dir)
	rawFixture(t, err)
	defer root.Close()
	for _, name := range []string{"turned-into-directory.md", "turned-into-symlink.md"} {
		// Exercise the open/read step directly, as if enumeration had
		// already observed a regular file at this name.
		got, reason, err := readNativeMemoryFile(int(root.Fd()), name)
		if err != nil || reason != pb.NativeMemorySkippedFile_REASON_NOT_REGULAR || len(got) != 0 {
			t.Fatalf("read %q = %q, %v, %v", name, got, reason, err)
		}
	}
}

func TestScanNativeMemoryFollowsConfigDirectorySymlinks(t *testing.T) {
	f := nativeMemoryRepo(t)
	home := filepath.Dir(f.root)
	homeLink := filepath.Join(t.TempDir(), "home")
	rawFixture(t, os.Symlink(home, homeLink))
	t.Setenv("HOME", homeLink)
	parent := home
	wantPath := homeLink
	for _, name := range []string{".claude", "projects", filepath.Base(filepath.Dir(f.dir)), "memory"} {
		next := t.TempDir()
		rawFixture(t, os.Symlink(next, filepath.Join(parent, name)))
		parent = next
		wantPath = filepath.Join(wantPath, name)
	}
	rawFixture(t, os.WriteFile(filepath.Join(parent, "note.md"), []byte("native"), 0o600))
	rawFixture(t, os.Symlink("note.md", filepath.Join(parent, "skip.md")))
	out := scanMemory(t, f.root)
	scan := out.GetScan()
	if scan.GetNativeDir() != wantPath || len(scan.GetFiles()) != 1 || string(scan.GetFiles()[0].GetContent()) != "native" ||
		len(scan.GetSkipped()) != 1 || scan.GetSkipped()[0].GetReason() != pb.NativeMemorySkippedFile_REASON_NOT_REGULAR {
		t.Fatalf("scan through configuration links = %v", out)
	}
}
