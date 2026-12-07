package fstools

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"golang.org/x/sys/unix"
)

func rawReadRequest(root, path string) *pb.RawFileRequest {
	return &pb.RawFileRequest{
		RequestId: "Read_1-2", AllowedRoot: root, Path: path, MaxBytes: rawFileMaxBytes,
		Op: &pb.RawFileRequest_Read_{Read: &pb.RawFileRequest_Read{}},
	}
}

func rawWriteRequest(root, path string, data []byte) *pb.RawFileRequest {
	req := rawReadRequest(root, path)
	req.Op = &pb.RawFileRequest_Write_{Write: &pb.RawFileRequest_Write{Content: data}}
	return req
}

func rawFixture(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func requireRawFailure(t *testing.T, req *pb.RawFileRequest, code pb.RawFileResult_Failure_Code, detail string) {
	t.Helper()
	got := RawFile(t.Context(), req)
	failure := got.GetFailure()
	message := failure.GetMessage()
	if got.GetRequestId() != req.GetRequestId() || failure.GetCode() != code ||
		len(message) > rawFileMaxError || !utf8.ValidString(message) || !strings.Contains(message, detail) {
		t.Fatalf("result = %v, want %s mentioning %q with request ID %q", got, code, detail, req.GetRequestId())
	}
}

func requireRawWrite(t *testing.T, req *pb.RawFileRequest) {
	t.Helper()
	got := RawFile(t.Context(), req)
	written := got.GetWritten()
	if got.GetRequestId() != req.GetRequestId() || written == nil || int(written.GetByteCount()) != len(req.GetWrite().GetContent()) {
		t.Fatalf("write result = %v, want %d written bytes", got, len(req.GetWrite().GetContent()))
	}
}

func requireRawRead(t *testing.T, req *pb.RawFileRequest, content []byte) {
	t.Helper()
	got := RawFile(t.Context(), req)
	if result, ok := got.GetOutcome().(*pb.RawFileResult_Content); !ok || !bytes.Equal(result.Content, content) || got.GetRequestId() != req.GetRequestId() {
		t.Fatalf("read result has %d bytes, failure = %v, request ID = %q", len(got.GetContent()), got.GetFailure(), got.GetRequestId())
	}
}

func requireRawDiskContent(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || string(got) != want {
		t.Fatalf("read %q = %q, %v, want %q", path, got, err, want)
	}
}

func requireRawMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lstat %q = %v, want missing", path, err)
	}
}

func TestRawFileInvalidRequest(t *testing.T) {
	root := t.TempDir()
	for _, tc := range []struct {
		name, detail string
		change       func(*pb.RawFileRequest)
	}{
		{"empty ID", "request_id", func(r *pb.RawFileRequest) { r.RequestId = "" }},
		{"ID alphabet", "request_id", func(r *pb.RawFileRequest) { r.RequestId = "a/b" }},
		{"long ID", "request_id", func(r *pb.RawFileRequest) { r.RequestId = strings.Repeat("a", 129) }},
		{"relative path", "absolute", func(r *pb.RawFileRequest) { r.Path = "file" }},
		{"unclean path", "clean", func(r *pb.RawFileRequest) { r.Path = root + "/./file" }},
		{"NUL path", "NUL", func(r *pb.RawFileRequest) { r.Path += "\x00" }},
		{"invalid UTF-8 path", "UTF-8", func(r *pb.RawFileRequest) { r.Path += "\xff" }},
		{"long UTF-8 path", "at most 4096 bytes", func(r *pb.RawFileRequest) { r.Path += strings.Repeat("界", 1500) }},
		{"empty root", "allowed_root", func(r *pb.RawFileRequest) { r.AllowedRoot = "" }},
		{"unclean root", "allowed_root", func(r *pb.RawFileRequest) { r.AllowedRoot += "/" }},
		{"zero limit", "max_bytes", func(r *pb.RawFileRequest) { r.MaxBytes = 0 }},
		{"large limit", "max_bytes", func(r *pb.RawFileRequest) { r.MaxBytes++ }},
		{"missing op", "operation", func(r *pb.RawFileRequest) { r.Op = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := rawReadRequest(root, filepath.Join(root, "file"))
			tc.change(req)
			requireRawFailure(t, req, pb.RawFileResult_Failure_CODE_INVALID, tc.detail)
		})
	}
}

func TestRawFileFilesystemFailures(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "regular")
	fifo := filepath.Join(root, "fifo")
	loop := filepath.Join(root, "loop")
	dir := filepath.Join(root, "dir")
	missing := filepath.Join(root, "missing")
	badUTF8 := filepath.Join(root, "bad-utf8")
	rawFixture(t, os.WriteFile(file, []byte("original"), 0o600))
	rawFixture(t, os.WriteFile(badUTF8, []byte{0xff}, 0o600))
	rawFixture(t, os.Mkdir(dir, 0o700))
	rawFixture(t, unix.Mkfifo(fifo, 0o600))
	rawFixture(t, os.Symlink("loop", loop))

	for _, tc := range []struct {
		name   string
		req    *pb.RawFileRequest
		code   pb.RawFileResult_Failure_Code
		detail string
	}{
		{"missing root", rawReadRequest(missing, filepath.Join(missing, "file")), pb.RawFileResult_Failure_CODE_NOT_FOUND, missing},
		{"root is a regular file", rawReadRequest(file, filepath.Join(file, "child")), pb.RawFileResult_Failure_CODE_NOT_REGULAR, file},
		{"root is a FIFO", rawReadRequest(fifo, filepath.Join(fifo, "child")), pb.RawFileResult_Failure_CODE_NOT_REGULAR, fifo},
		{"missing read target", rawReadRequest(root, missing), pb.RawFileResult_Failure_CODE_NOT_FOUND, missing},
		{"read directory", rawReadRequest(root, dir), pb.RawFileResult_Failure_CODE_NOT_REGULAR, dir},
		{"read FIFO", rawReadRequest(root, fifo), pb.RawFileResult_Failure_CODE_NOT_REGULAR, fifo},
		{"write directory", rawWriteRequest(root, dir, nil), pb.RawFileResult_Failure_CODE_NOT_REGULAR, dir},
		{"write FIFO", rawWriteRequest(root, fifo, nil), pb.RawFileResult_Failure_CODE_NOT_REGULAR, fifo},
		{"parent is a regular file", rawWriteRequest(root, filepath.Join(file, "child"), nil), pb.RawFileResult_Failure_CODE_NOT_REGULAR, file},
		{"symlink loop", rawReadRequest(root, loop), pb.RawFileResult_Failure_CODE_IO, loop},
		{"read invalid UTF-8", rawReadRequest(root, badUTF8), pb.RawFileResult_Failure_CODE_NOT_UTF8, badUTF8},
		{"write invalid UTF-8", rawWriteRequest(root, file, []byte{0xff}), pb.RawFileResult_Failure_CODE_NOT_UTF8, file},
		{"path equals root", rawReadRequest(root, root), pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT, root},
		{"common prefix", rawReadRequest(root, root+"-other/file"), pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT, root + "-other/file"},
	} {
		t.Run(tc.name, func(t *testing.T) { requireRawFailure(t, tc.req, tc.code, tc.detail) })
	}
	requireRawDiskContent(t, file, "original")
}

func TestRawFilePermissionDenied(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory permission bits")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "private")
	rawFixture(t, os.Mkdir(dir, 0o000))
	t.Cleanup(func() { rawFixture(t, os.Chmod(dir, 0o700)) })
	path := filepath.Join(dir, "file")
	requireRawFailure(t, rawReadRequest(root, path), pb.RawFileResult_Failure_CODE_PERMISSION_DENIED, path)
	requireRawFailure(t, rawWriteRequest(root, path, nil), pb.RawFileResult_Failure_CODE_PERMISSION_DENIED, path)
}

func TestRawFileSymlinks(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	root, outside := filepath.Join(base, "root"), filepath.Join(base, "outside")
	rawFixture(t, os.Mkdir(root, 0o700))
	rawFixture(t, os.Mkdir(outside, 0o700))
	rawFixture(t, os.WriteFile(filepath.Join(root, "file"), []byte("original"), 0o600))
	rawFixture(t, os.WriteFile(filepath.Join(outside, "file"), []byte("outside"), 0o600))
	for link, target := range map[string]string{
		"file-out": "../outside/file", "dir-out": outside, "missing-out": "../outside/missing",
		"file-in": filepath.Join(root, "file"), "missing-in": "missing", "missing-parent": "absent",
	} {
		rawFixture(t, os.Symlink(target, filepath.Join(root, link)))
	}
	rootAlias := filepath.Join(base, "root-alias")
	rawFixture(t, os.Symlink(root, rootAlias))
	fileAlias := filepath.Join(rootAlias, "file-in")
	requireRawRead(t, rawReadRequest(rootAlias, fileAlias), []byte("original"))
	requireRawWrite(t, rawWriteRequest(rootAlias, fileAlias, []byte("replacement")))
	requireRawDiskContent(t, filepath.Join(root, "file"), "replacement")
	link, err := os.Readlink(fileAlias)
	if err != nil || link != filepath.Join(root, "file") {
		t.Fatalf("symlink after write = %q, %v", link, err)
	}
	for _, tc := range []struct {
		name string
		code pb.RawFileResult_Failure_Code
	}{
		{"file-out", pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT},
		{"dir-out/file", pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT},
		{"dir-out/missing/file", pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT},
		{"missing-out", pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT},
		{"missing-in", pb.RawFileResult_Failure_CODE_NOT_FOUND},
		{"missing-parent/file", pb.RawFileResult_Failure_CODE_NOT_FOUND},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(root, tc.name)
			requireRawFailure(t, rawReadRequest(root, path), tc.code, path)
			requireRawFailure(t, rawWriteRequest(root, path, nil), tc.code, path)
		})
	}
	requireRawDiskContent(t, filepath.Join(outside, "file"), "outside")
	requireRawMissing(t, filepath.Join(outside, "missing"))
	requireRawMissing(t, filepath.Join(root, "missing"))
}

func TestRawFileParentCreationAndIgnore(t *testing.T) {
	root := t.TempDir()
	tmp := filepath.Join(root, rawTmpPath)
	ignore := filepath.Join(root, rawCircusDir, ".gitignore")
	path := filepath.Join(tmp, "sub", "nested", "file")
	requireRawFailure(t, rawWriteRequest(root, path, []byte{0xff}), pb.RawFileResult_Failure_CODE_NOT_UTF8, path)
	requireRawMissing(t, filepath.Join(root, ".circus"))
	requireRawWrite(t, rawWriteRequest(root, path, []byte("content")))
	requireRawDiskContent(t, path, "content")
	requireRawDiskContent(t, ignore, "*")
	for _, dir := range []string{filepath.Dir(tmp), tmp, filepath.Join(tmp, "sub"), filepath.Dir(path)} {
		info, err := os.Stat(dir)
		rawFixture(t, err)
		if mode := info.Mode().Perm(); mode != 0o700 {
			t.Errorf("new directory %q mode = %04o, want 0700", dir, mode)
		}
	}
	// An empty ignore file, as an interrupted install leaves, is repaired.
	rawFixture(t, os.WriteFile(ignore, nil, 0o600))
	requireRawWrite(t, rawWriteRequest(root, path, []byte("again")))
	requireRawDiskContent(t, ignore, "*")
	rawFixture(t, os.WriteFile(ignore, []byte("custom\n"), 0o600))
	requireRawWrite(t, rawWriteRequest(root, path, []byte("replacement")))
	requireRawDiskContent(t, ignore, "custom\n")

	alias := filepath.Join(root, "ignore-alias")
	rawFixture(t, os.Symlink(ignore, alias))
	for _, forbidden := range []string{ignore, alias} {
		requireRawFailure(t, rawWriteRequest(root, forbidden, nil), pb.RawFileResult_Failure_CODE_INVALID, ".gitignore")
	}
	requireRawDiskContent(t, ignore, "custom\n")
	rawFixture(t, os.Remove(ignore))
	requireRawWrite(t, rawWriteRequest(root, filepath.Join(root, "file"), nil))
	requireRawMissing(t, ignore)
	requireRawWrite(t, rawWriteRequest(root, path, nil))
	requireRawDiskContent(t, ignore, "*")
	rawFixture(t, os.Remove(ignore))
	rawFixture(t, os.Symlink("missing", ignore))
	requireRawWrite(t, rawWriteRequest(root, path, nil))
	got, err := os.Readlink(ignore)
	if err != nil || got != "missing" {
		t.Fatalf("existing ignore symlink = %q, %v", got, err)
	}

	out := filepath.Join(root, "other")
	rawFixture(t, os.Mkdir(out, 0o700))
	rawFixture(t, os.Symlink(out, filepath.Join(tmp, "redirect")))
	rawFixture(t, os.Symlink(tmp, filepath.Join(root, "tmp-alias")))
	for _, dir := range []string{out, filepath.Join(root, ".circus", "tmp-other"), filepath.Join(tmp, "redirect"), filepath.Join(root, "tmp-alias")} {
		path := filepath.Join(dir, "new", "file")
		requireRawFailure(t, rawWriteRequest(root, path, nil), pb.RawFileResult_Failure_CODE_NOT_FOUND, path)
	}
	requireRawMissing(t, filepath.Join(out, "new"))
	requireRawMissing(t, filepath.Join(tmp, "new"))
	rawFixture(t, os.Symlink("absent", filepath.Join(tmp, "dangling")))
	dangling := filepath.Join(tmp, "dangling", "file")
	requireRawFailure(t, rawWriteRequest(root, dangling, nil), pb.RawFileResult_Failure_CODE_NOT_FOUND, dangling)
	requireRawMissing(t, filepath.Join(tmp, "absent"))
}

func TestRawFileRequiresRealCircusDirectoryOnlyForCircusWrites(t *testing.T) {
	for _, kind := range []string{"outside symlink", "in-root symlink", "regular file"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			circus := filepath.Join(root, rawCircusDir)
			var referent string
			switch kind {
			case "outside symlink":
				referent = t.TempDir()
			case "in-root symlink":
				referent = filepath.Join(root, "other")
				rawFixture(t, os.Mkdir(referent, 0o700))
			case "regular file":
				rawFixture(t, os.WriteFile(circus, []byte("existing file"), 0o600))
			}
			if referent != "" {
				rawFixture(t, os.Symlink(referent, circus))
			}
			notes := filepath.Join(root, "notes.md")
			requireRawWrite(t, rawWriteRequest(root, notes, []byte("notes")))
			requireRawDiskContent(t, notes, "notes")

			// A .circus symlink gets the same NOT_REGULAR result as a file.
			requireRawFailure(t, rawWriteRequest(root, filepath.Join(circus, "file"), nil),
				pb.RawFileResult_Failure_CODE_NOT_REGULAR, "real directory")
			if referent != "" {
				requireRawMissing(t, filepath.Join(referent, ".gitignore"))
				requireRawMissing(t, filepath.Join(referent, "file"))
			} else {
				requireRawDiskContent(t, circus, "existing file")
			}
		})
	}
}

func TestRawFileReservedOutputPathsIgnoreCase(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{".circus", ".CIRCUS", ".circus/.GITIGNORE", ".CIRCUS/.gitignore"} {
		path := filepath.Join(root, name)
		requireRawFailure(t, rawWriteRequest(root, path, nil), pb.RawFileResult_Failure_CODE_INVALID, "reserved output path")
		requireRawMissing(t, path)
	}
}

func TestRawFileLimitsAndEmptyContent(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "file")
	content := bytes.Repeat([]byte("é"), rawFileMaxBytes/2)
	write := rawWriteRequest(root, path, content)
	write.RequestId = strings.Repeat("a", 128)
	requireRawWrite(t, write)
	read := rawReadRequest(root, path)
	requireRawRead(t, read, content)
	write.GetWrite().Content = append(content, 'x')
	requireRawFailure(t, write, pb.RawFileResult_Failure_CODE_TOO_LARGE, path)
	requireRawRead(t, read, content)
	rawFixture(t, os.WriteFile(path, write.GetWrite().GetContent(), 0o600))
	requireRawFailure(t, read, pb.RawFileResult_Failure_CODE_TOO_LARGE, path)
	write.GetWrite().Content = nil
	requireRawWrite(t, write)
	requireRawRead(t, read, nil)
}

func TestRawFileAtomicRenameFailure(t *testing.T) {
	rootPath := t.TempDir()
	path := filepath.Join(rootPath, "file")
	rawFixture(t, os.WriteFile(path, []byte("original"), 0o600))
	root, err := os.OpenRoot(rootPath)
	rawFixture(t, err)
	defer root.Close()
	files := rootedFiles(root)
	info, err := rawFileInfo(root, "file")
	rawFixture(t, err)
	renamed := false
	files.rename = func(from, to string) error {
		renamed = true
		requireRawDiskContent(t, filepath.Join(rootPath, from), "replacement")
		requireRawDiskContent(t, filepath.Join(rootPath, to), "original")
		return syscall.EIO
	}
	err = files.replaceFile(t.Context(), "file", []byte("replacement"), info)
	if !renamed || !errors.Is(err, syscall.EIO) {
		t.Fatalf("rename called = %t, replacement error = %v", renamed, err)
	}
	requireRawDiskContent(t, path, "original")
	entries, err := os.ReadDir(rootPath)
	rawFixture(t, err)
	if len(entries) != 1 || entries[0].Name() != "file" {
		t.Fatalf("entries after failed rename = %v", entries)
	}
}

func TestRawFileDirectorySwapAfterResolution(t *testing.T) {
	rootPath, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	tmp := filepath.Join(rootPath, rawTmpPath)
	other := filepath.Join(rootPath, "other")
	rawFixture(t, os.MkdirAll(tmp, 0o700))
	rawFixture(t, os.Mkdir(other, 0o700))
	root, err := os.OpenRoot(rootPath)
	rawFixture(t, err)
	defer root.Close()
	requested := filepath.Join(rawTmpPath, "new", "file")
	target := filepath.Join(rootPath, requested)
	resolved, _, err := confinedName(rootPath, target, target, rootPath)
	rawFixture(t, err)
	rawFixture(t, os.Rename(tmp, tmp+"-old"))
	rawFixture(t, os.Symlink(other, tmp))
	if err := writeRawFile(t.Context(), root, requested, resolved, nil); err == nil {
		t.Fatal("write followed the replacement symlink")
	}
	requireRawMissing(t, filepath.Join(other, "new"))
}
