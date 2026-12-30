package fstools

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/sessionfile"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/proto"
)

func allowOutside() bool { return true }

func TestSessionFiles(t *testing.T) {
	dir := t.TempDir()
	root, supplied := dir+"/root", dir+"/alias"
	rawFixture(t, os.MkdirAll(root+"/z", 0700))
	rawFixture(t, os.WriteFile(root+"/z/file", []byte("inside"), 0600))
	rawFixture(t, os.WriteFile(root+"/.hidden", nil, 0600))
	rawFixture(t, os.WriteFile(dir+"/outside", []byte("outside"), 0600))
	rawFixture(t, unix.Mkfifo(root+"/pipe", 0600))
	rawFixture(t, os.Symlink(root, supplied))
	// The explicit alias exercises both spellings even when the temporary
	// directory itself has no symlink components.
	real, err := filepath.EvalSymlinks(supplied)
	rawFixture(t, err)
	for link, target := range map[string]string{
		"a": real + "/z", "b": supplied + "/z", "self": supplied,
		"broken": "missing", "link": "a/../z/file", "z/back": "../.hidden",
		"escape": "../outside", "far": dir + "/outside",
	} {
		rawFixture(t, os.Symlink(target, root+"/"+link))
	}
	query := func(path string, list bool) *pb.DeviceQueryResult {
		return SessionFiles(t.Context(), &pb.SessionFileQuery{Root: supplied, Path: path}, list, allowOutside)
	}
	listing := query("", true).GetListSessionFiles()
	want := &pb.ListSessionFilesResponse{Root: supplied, Entries: []*pb.SessionFileEntry{
		{Name: "a", Kind: pb.SessionFileEntry_KIND_DIRECTORY, Symlink: true, LinkTarget: real + "/z"},
		{Name: "b", Kind: pb.SessionFileEntry_KIND_DIRECTORY, Symlink: true, LinkTarget: supplied + "/z"},
		{Name: "self", Kind: pb.SessionFileEntry_KIND_DIRECTORY, Symlink: true, LinkTarget: supplied},
		{Name: "z", Kind: pb.SessionFileEntry_KIND_DIRECTORY},
		{Name: ".hidden", Kind: pb.SessionFileEntry_KIND_FILE, SizeBytes: proto.Int64(0)},
		{Name: "broken", Kind: pb.SessionFileEntry_KIND_OTHER, Symlink: true, LinkTarget: "missing"},
		{Name: "escape", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: "../outside"},
		{Name: "far", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: dir + "/outside"},
		{Name: "link", Kind: pb.SessionFileEntry_KIND_FILE, SizeBytes: proto.Int64(6), Symlink: true, LinkTarget: "a/../z/file"},
		{Name: "pipe", Kind: pb.SessionFileEntry_KIND_OTHER},
	}}
	if !proto.Equal(listing, want) {
		t.Fatalf("listing = %v, want %v", listing, want)
	}
	for _, path := range []string{"a", "b", "self/z"} {
		if got := query(path, true).GetListSessionFiles(); len(got.GetEntries()) != 2 || got.Entries[0].Name != "back" || got.Entries[0].Kind != pb.SessionFileEntry_KIND_FILE {
			t.Fatalf("nested %s = %v", path, got)
		}
	}
	for path, want := range map[string]string{
		"a/file": "inside", "b/file": "inside", "link": "inside", "z/file": "inside",
		root + "/z/file": "inside", supplied + "/z/file": "inside",
		"escape": "outside", "far": "outside", dir + "/outside": "outside", root + "/escape": "outside",
	} {
		if got := query(path, false).GetPreviewSessionFile(); string(got.GetData()) != want || got.GetSizeBytes() != int64(len(want)) {
			t.Fatalf("%s = %v, want %q", path, got, want)
		}
	}
	for _, path := range []string{"/absolute", ".", "..", "z/../file", "z//file", "z/./file", "z/", "a\x00", string([]byte{255}), strings.Repeat("x", 4097)} {
		if got := query(path, true).GetError().GetCode(); got != pb.DeviceQueryError_CODE_FILES_INVALID_PATH {
			t.Fatalf("%q: %v", path, got)
		}
	}
	for _, tc := range []struct {
		path string
		list bool
		code pb.DeviceQueryError_Code
	}{
		{"broken", false, pb.DeviceQueryError_CODE_FILES_NOT_FOUND},
		{"missing", true, pb.DeviceQueryError_CODE_FILES_NOT_FOUND},
		{dir + "/missing/file", false, pb.DeviceQueryError_CODE_FILES_NOT_FOUND},
		{"escape", true, pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY},
		{root + "/pipe", false, pb.DeviceQueryError_CODE_FILES_NOT_REGULAR},
		{"/", false, pb.DeviceQueryError_CODE_FILES_NOT_REGULAR},
		{root + "/z", false, pb.DeviceQueryError_CODE_FILES_NOT_REGULAR},
		{"far", true, pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY},
		{"escape/sub", true, pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY},
		{"pipe", true, pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY},
		{"pipe", false, pb.DeviceQueryError_CODE_FILES_NOT_REGULAR},
		{"link", true, pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY},
		{"", false, pb.DeviceQueryError_CODE_FILES_NOT_REGULAR},
	} {
		if got := query(tc.path, tc.list).GetError().GetCode(); got != tc.code {
			t.Errorf("%q: %v, want %v", tc.path, got, tc.code)
		}
	}
	if os.Geteuid() != 0 {
		rawFixture(t, os.Chmod(root+"/z/file", 0))
		rawFixture(t, os.Chmod(dir+"/outside", 0))
		for _, path := range []string{"link", "escape", dir + "/outside"} {
			if got := query(path, false).GetError().GetCode(); got != pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED {
				t.Errorf("%s: %v", path, got)
			}
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if result := SessionFiles(ctx, &pb.SessionFileQuery{Root: root}, true, allowOutside); result.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_TIMEOUT {
		t.Fatal(result)
	}
}

func TestSessionPreviewPaths(t *testing.T) {
	root := t.TempDir()
	query := func(path string) *pb.DeviceQueryResult {
		return SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, false, nil)
	}
	for _, path := range []string{"//", "//a", "/a//b", "/a/", "/.", "/a/./b", "/..", "/a/../b", "/a\x00", "/\xff", "/" + strings.Repeat("x", 4096), "../file"} {
		if got := query(path).GetError().GetCode(); got != pb.DeviceQueryError_CODE_FILES_INVALID_PATH {
			t.Errorf("%q: %v", path, got)
		}
	}
	target := root + "/file"
	rawFixture(t, os.WriteFile(target, []byte("end"), 0600))
	for i := range 41 {
		link := fmt.Sprintf("%s/link%d", root, i)
		rawFixture(t, os.Symlink(target, link))
		target = link
	}
	if got := query(target).GetError().GetCode(); got != pb.DeviceQueryError_CODE_FILES_NOT_FOUND {
		t.Errorf("long chain: %v", got)
	}
}

func TestSessionFilesSpecial(t *testing.T) {
	root := t.TempDir()
	// Use a short relative Unix socket name via the descriptor on Linux.
	if runtime.GOOS == "linux" {
		f, err := os.Open(root)
		rawFixture(t, err)
		defer f.Close()
		l, err := net.Listen("unix", fmt.Sprintf("/proc/self/fd/%d/socket", f.Fd()))
		rawFixture(t, err)
		defer l.Close()
		if got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "socket"}, false, nil); got.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_REGULAR {
			t.Fatal(got)
		}
	}
	rawFixture(t, os.Symlink("/dev/null", root+"/device"))
	outside := t.TempDir() + "/pipe"
	rawFixture(t, unix.Mkfifo(outside, 0600))
	rawFixture(t, os.Symlink(outside, root+"/pipe"))
	for _, path := range []string{"/dev/null", "device", outside, "pipe"} {
		if got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, false, nil); got.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_REGULAR {
			t.Errorf("%s: %v", path, got)
		}
	}
}

func TestSessionPreviewReplacement(t *testing.T) {
	dir := t.TempDir()
	name := dir + "/file"
	rawFixture(t, os.WriteFile(name, []byte("original"), 0600))
	var before unix.Stat_t
	rawFixture(t, unix.Stat(name, &before))
	rawFixture(t, os.Rename(name, dir+"/original"))
	rawFixture(t, unix.Mkfifo(dir+"/pipe", 0600))
	rawFixture(t, os.Symlink("pipe", name))
	if file, err := sessionfile.OpenAt(unix.AT_FDCWD, name, &before); err == nil {
		file.Close()
		t.Fatal("opened a substituted FIFO")
	}

	// A different regular file must also fail the identity check before
	// any bytes can be returned.
	rawFixture(t, os.Remove(name))
	rawFixture(t, os.WriteFile(name, []byte("replacement"), 0600))
	file, err := os.Open(name)
	rawFixture(t, err)
	defer file.Close()
	if got, err := readSessionPreview(t.Context(), file, &before); got != nil || !errors.Is(err, errRawChanged) {
		t.Fatalf("replacement: %v, %v", got, err)
	}
}

func TestSessionFilesCaps(t *testing.T) {
	root := t.TempDir()
	for i := range wire.MaxSessionFileEntries {
		rawFixture(t, os.WriteFile(fmt.Sprintf("%s/%05d", root, i), nil, 0600))
	}
	read := func() *pb.ListSessionFilesResponse {
		result := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root}, true, allowOutside)
		if result.GetError() != nil {
			t.Fatal(result.GetError())
		}
		return result.GetListSessionFiles()
	}
	if got := read(); got.Truncated || len(got.Entries) != 5000 {
		t.Fatalf("at cap: %v, %d", got.Truncated, len(got.Entries))
	}
	rawFixture(t, os.Mkdir(root+"/z", 0700))
	got := read()
	if !got.Truncated || len(got.Entries) != 5000 || got.Entries[0].Name != "z" || got.Entries[4999].Name != "04998" {
		t.Fatal("wrong order or cap")
	}
}

func TestSessionFilesRawCap(t *testing.T) {
	// Unrepresentable names still consume the raw entry budget.
	total := 0
	read := func(n int) ([]string, error) {
		if n > 256 || total+n > 20000 {
			t.Fatalf("raw entries %d + %d", total, n)
		}
		total += n
		names := make([]string, n)
		for i := range names {
			names[i] = "\xff"
		}
		return names, nil
	}
	got, err := (sessionRoot{supplied: "/work"}).list(t.Context(), read, -1, ".")
	if err != nil || total != 20000 || !got.Truncated || len(got.Entries) != 0 {
		t.Fatalf("scanned %d: %v, %v", total, got, err)
	}
}

func TestSessionFilesSymlinkSwap(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	rawFixture(t, os.Mkdir(root+"/safe", 0700))
	rawFixture(t, os.WriteFile(root+"/safe/data", []byte("safe"), 0600))
	rawFixture(t, os.WriteFile(outside+"/data", []byte("secret"), 0600))
	rawFixture(t, os.WriteFile(outside+"/secret", nil, 0600))
	rawFixture(t, os.Symlink("safe", root+"/link"))
	stop := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		for i := 0; ; i++ {
			select {
			case <-stop:
				done <- nil
				return
			default:
			}
			target := outside
			if i%2 != 0 {
				target = "safe"
			}
			if err := os.Symlink(target, root+"/next"); err != nil {
				done <- err
				return
			}
			if err := os.Rename(root+"/next", root+"/link"); err != nil {
				done <- err
				return
			}
			runtime.Gosched()
		}
	}()
	defer func() { close(stop); rawFixture(t, <-done) }()
	for range 150 {
		got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "link/data"}, false, nil)
		if p := got.GetPreviewSessionFile(); p != nil && (string(p.Data) != "safe" && string(p.Data) != "secret" || p.SizeBytes != int64(len(p.Data))) {
			t.Fatalf("inconsistent preview: %v", p)
		}
		got = SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "link"}, true, allowOutside)
		if listing := got.GetListSessionFiles(); listing != nil {
			e := listing.Entries
			inside := len(e) == 1 && e[0].Name == "data" && e[0].GetSizeBytes() == 4
			outside := len(e) == 2 && e[0].Name == "data" && e[0].GetSizeBytes() == 6 && e[1].Name == "secret" && e[1].SizeBytes != nil && e[1].GetSizeBytes() == 0
			if !inside && !outside {
				t.Fatalf("inconsistent listing: %v", listing)
			}
		}
	}
}

func TestSessionFilesLinkBoundaries(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	root := base + "/root"
	rawFixture(t, os.Mkdir(root, 0700))
	rawFixture(t, os.Mkdir(root+"/nested", 0700))
	rawFixture(t, os.WriteFile(root+"/file", []byte("inside"), 0600))
	rawFixture(t, os.Mkdir(base+"/private", 0700))
	rawFixture(t, os.WriteFile(base+"/private/file", []byte("private"), 0600))
	rawFixture(t, os.Chmod(base+"/private", 0000))
	rawFixture(t, os.Symlink(root, base+"/alias"))
	t.Cleanup(func() { rawFixture(t, os.Chmod(base+"/private", 0700)) })
	// An explicit request may follow an outside link back to a readable file.
	// A lookup below private would instead fail with EACCES for a normal user.
	rawFixture(t, os.Symlink(root+"/file", base+"/root-back"))
	rawFixture(t, os.Symlink(base+"/private/file", root+"/indirect"))
	rawFixture(t, os.Symlink("nested", root+"/dir"))
	targets := map[string]string{
		"back":           base + "/root-back",
		"alias-escape":   base + "/alias/../root-back",
		"alias-sibling":  base + "/alias-back",
		"relative":       "../../root-back",
		"denied":         base + "/private/file",
		"indirect":       "../indirect",
		"through-parent": "../dir/../../private/file",
		"loop-a":         "loop-b",
		"loop-b":         "loop-a",
	}
	for name, target := range targets {
		rawFixture(t, os.Symlink(target, root+"/nested/"+name))
	}
	rawFixture(t, os.Symlink(root+"/file", base+"/alias-back"))
	q := &pb.SessionFileQuery{Root: base + "/alias", Path: "nested"}
	listing := SessionFiles(t.Context(), q, true, allowOutside).GetListSessionFiles()
	if len(listing.GetEntries()) != len(targets) {
		t.Fatalf("listing: %v", listing)
	}
	for _, entry := range listing.Entries {
		kind, want := pb.SessionFileEntry_KIND_LINK, pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY
		switch entry.Name {
		case "loop-a", "loop-b":
			kind, want = pb.SessionFileEntry_KIND_OTHER, pb.DeviceQueryError_CODE_FILES_NOT_FOUND
		case "denied", "indirect", "through-parent":
			if os.Geteuid() != 0 {
				want = pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED
			}
		}
		if entry.Kind != kind || !entry.Symlink || entry.SizeBytes != nil || entry.LinkTarget != targets[entry.Name] {
			t.Errorf("unexpected link metadata: %v", entry)
		}
		q.Path = "nested/" + entry.Name
		if got := SessionFiles(t.Context(), q, true, allowOutside).GetError().GetCode(); got != want {
			t.Errorf("list %s: got %v, want %v", entry.Name, got, want)
		}
		result := SessionFiles(t.Context(), q, false, nil)
		switch entry.Name {
		case "loop-a", "loop-b":
			if result.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_FOUND {
				t.Errorf("preview loop: %v", result)
			}
		case "denied", "indirect", "through-parent":
			if os.Geteuid() != 0 && result.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED {
				t.Errorf("preview %s: %v", entry.Name, result)
			}
		default:
			if string(result.GetPreviewSessionFile().GetData()) != "inside" {
				t.Errorf("preview %s: %v", entry.Name, result)
			}
		}
	}
}

type shrinkingPreviewFile struct {
	*os.File
	sizes []int64
	stats int
}

func (f *shrinkingPreviewFile) Stat() (os.FileInfo, error) {
	info, err := f.File.Stat()
	if err != nil {
		return nil, err
	}
	f.stats++
	if len(f.sizes) > 0 {
		err = f.Truncate(f.sizes[0])
		f.sizes = f.sizes[1:]
	}
	return info, err
}

func TestSessionPreviewShrink(t *testing.T) {
	const content = "a file being edited in place"
	for _, tc := range []struct {
		name  string
		sizes []int64
		want  string
		fail  bool
	}{
		{"during signature", []int64{6}, content[:6], false},
		{"during body", []int64{17}, content[:17], false},
		{"empty", []int64{0}, "", false},
		{"twice", []int64{17, 6}, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file, err := os.Create(t.TempDir() + "/file")
			rawFixture(t, err)
			defer file.Close()
			_, err = file.WriteString(content)
			rawFixture(t, err)
			var before unix.Stat_t
			rawFixture(t, unix.Fstat(int(file.Fd()), &before))
			source := &shrinkingPreviewFile{File: file, sizes: tc.sizes}
			got, err := readSessionPreview(t.Context(), source, &before)
			if source.stats != 2 {
				t.Fatalf("stat count %d, want 2", source.stats)
			}
			if tc.fail {
				if !errors.Is(err, io.ErrUnexpectedEOF) || got != nil {
					t.Fatalf("second short read: %v, %v", got, err)
				}
				return
			}
			if err != nil || got == nil || string(got.Data) != tc.want || got.SizeBytes != int64(len(tc.want)) {
				t.Fatalf("retry: %v, %v", got, err)
			}
		})
	}
}

func TestSessionRelativeTarget(t *testing.T) {
	for _, tc := range []struct{ root, target, want string }{
		{"/alias/", "/alias/sub", "sub"},
		{"/alias/", "/alias", "."},
		{"/", "/sub", "sub"},
		{"/", "/", ""},
	} {
		r := sessionRoot{supplied: tc.root, real: "/resolved"}
		if got, ok := r.relativeTarget(tc.target); !ok || got != tc.want {
			t.Errorf("root %q, target %q: got %q, %t", tc.root, tc.target, got, ok)
		}
	}
}

func TestPreviewComponentErrors(t *testing.T) {
	root := t.TempDir()
	rawFixture(t, os.WriteFile(root+"/file", nil, 0600))
	for _, path := range []string{"file/x", root + "/file/x", "/" + strings.Repeat("a", 4095), strings.Repeat("b", 256)} {
		got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, false, nil)
		if got.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_FOUND {
			t.Errorf("path length %d: %v", len(path), got)
		}
	}
}

func TestSessionFilesOutsideDirectory(t *testing.T) {
	base := t.TempDir()
	root, shared := base+"/work", base+"/shared"
	rawFixture(t, os.Mkdir(root, 0700))
	rawFixture(t, os.MkdirAll(shared+"/reports", 0700))
	rawFixture(t, os.WriteFile(shared+"/reports/data", []byte("report"), 0600))
	rawFixture(t, os.WriteFile(shared+"/file", []byte("text"), 0600))
	rawFixture(t, unix.Mkfifo(shared+"/pipe", 0600))
	rawFixture(t, os.Symlink("../shared", root+"/shared"))
	rawFixture(t, os.Symlink("shared", root+"/chain"))
	rawFixture(t, os.Symlink("chain/reports", root+"/nested"))
	rawFixture(t, os.Symlink("local", root+"/inside"))
	rawFixture(t, os.Mkdir(root+"/local", 0700))
	for name, target := range map[string]string{
		"again": "reports", "back": root, "broken": "missing", "cycle": "cycle",
		"file-link": "file", "fifo": "pipe", "invalid": "\xff",
	} {
		rawFixture(t, os.Symlink(target, shared+"/"+name))
	}
	list := func(path string) *pb.ListSessionFilesResponse {
		t.Helper()
		slots := 0
		result := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, true, func() bool {
			slots++
			return true
		})
		if slots != 1 || result.GetListSessionFiles().GetRoot() != root {
			t.Fatalf("%s: outside slots %d, result %v", path, slots, result)
		}
		return result.GetListSessionFiles()
	}
	want := &pb.ListSessionFilesResponse{Root: root, Entries: []*pb.SessionFileEntry{
		{Name: "reports", Kind: pb.SessionFileEntry_KIND_DIRECTORY},
		{Name: "again", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: "reports"},
		{Name: "back", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: root},
		{Name: "broken", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: "missing"},
		{Name: "cycle", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: "cycle"},
		{Name: "fifo", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: "pipe"},
		{Name: "file", Kind: pb.SessionFileEntry_KIND_FILE, SizeBytes: proto.Int64(4)},
		{Name: "file-link", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true, LinkTarget: "file"},
		{Name: "invalid", Kind: pb.SessionFileEntry_KIND_LINK, Symlink: true},
		{Name: "pipe", Kind: pb.SessionFileEntry_KIND_OTHER},
	}}
	for _, path := range []string{"shared", "chain"} {
		if got := list(path); !proto.Equal(got, want) {
			t.Errorf("%s: %v, want %v", path, got, want)
		}
	}
	for _, path := range []string{"shared/reports", "chain/again", "nested"} {
		if got := list(path); len(got.Entries) != 1 || got.Entries[0].Name != "data" || got.Entries[0].GetSizeBytes() != 6 {
			t.Errorf("%s: %v", path, got)
		}
	}
	if got := list("shared/back"); got.Entries[0].Name != "inside" || got.Entries[0].Kind != pb.SessionFileEntry_KIND_DIRECTORY {
		t.Errorf("return to root: %v", got)
	}
	for path, code := range map[string]pb.DeviceQueryError_Code{
		"shared/file-link": pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY,
		"shared/fifo":      pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY,
		"shared/broken":    pb.DeviceQueryError_CODE_FILES_NOT_FOUND,
		"shared/cycle":     pb.DeviceQueryError_CODE_FILES_NOT_FOUND,
	} {
		got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, true, allowOutside)
		if got.GetError().GetCode() != code {
			t.Errorf("%s: %v, want %v", path, got, code)
		}
	}
}

func TestSessionFilesOutsideAdmission(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	rawFixture(t, unix.Mkfifo(outside+"/pipe", 0600))
	rawFixture(t, os.Mkdir(outside+"/denied", 0))
	rawFixture(t, os.Symlink(outside+"/pipe", root+"/pipe"))
	rawFixture(t, os.Symlink(outside+"/denied/missing", root+"/denied"))
	rawFixture(t, os.Symlink("denied", root+"/indirect"))
	rawFixture(t, os.Symlink("../\xff", root+"/invalid"))
	rawFixture(t, os.Symlink("missing/../../other", root+"/lexical"))
	rawFixture(t, os.Symlink(outside+"/missing", root+"/missing"))
	calls := 0
	refuse := func() bool { calls++; return false }
	q := &pb.SessionFileQuery{Root: root}
	got := SessionFiles(t.Context(), q, true, refuse).GetListSessionFiles()
	if calls != 0 || len(got.GetEntries()) != 6 {
		t.Fatalf("parent listing requested %d outside slots: %v", calls, got)
	}
	for _, entry := range got.Entries {
		if entry.Kind != pb.SessionFileEntry_KIND_LINK || !entry.Symlink || entry.SizeBytes != nil || (entry.LinkTarget == "") != (entry.Name == "invalid") {
			t.Errorf("unexpected link: %v", entry)
		}
		// Failure to reserve a slot must precede even a failing target lookup.
		q.Path = entry.Name
		calls = 0
		if result := SessionFiles(t.Context(), q, true, refuse); result.GetError().GetCode() != pb.DeviceQueryError_CODE_BUSY || calls != 1 {
			t.Errorf("%s: %v, %d admissions", q.Path, result, calls)
		}
	}
	// Create the missing target only at admission. An earlier stat would fail.
	q.Path = "missing"
	result := SessionFiles(t.Context(), q, true, func() bool {
		rawFixture(t, os.Mkdir(outside+"/missing", 0700))
		return true
	})
	if result.GetListSessionFiles() == nil {
		t.Fatal(result)
	}
}

func TestSessionLinkText(t *testing.T) {
	prefix := strings.Repeat("a", 4095)
	for target, want := range map[string]string{
		prefix + "a": prefix + "a", prefix + "ab": prefix + "a",
		prefix + "é": prefix, prefix + "\xff": "", prefix + "a\xff": "", "a\xffb": "",
	} {
		if got := sessionLinkText(target); got != want {
			t.Errorf("target %q: got %q, want %q", target, got, want)
		}
	}
}

func TestSessionFilesDirectoryReplaced(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	rawFixture(t, os.Mkdir(root+"/dir", 0700))
	pin, err := os.OpenRoot(root)
	rawFixture(t, err)
	defer pin.Close()
	r := sessionRoot{pin, root, root}
	name, info, err := r.resolve(t.Context(), ".", "dir", 0)
	rawFixture(t, err)
	if !info.IsDir() {
		t.Fatal("expected a directory")
	}

	rawFixture(t, os.Rename(root+"/dir", root+"/old"))
	rawFixture(t, os.Symlink(outside, root+"/dir"))
	dir, err := pin.OpenFile(name, unix.O_DIRECTORY|unix.O_NONBLOCK, 0)
	if err == nil {
		dir.Close()
		t.Fatal("opened the replacement through the pinned root")
	}
	if got := sessionFileErrorCode(err, true); got != pb.DeviceQueryError_CODE_FILES_NOT_FOUND {
		t.Fatalf("opening a replaced directory: %v mapped to %v", err, got)
	}
	calls := 0
	got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "dir"}, true, func() bool {
		calls++
		return true
	})
	if calls != 1 || got.GetListSessionFiles() == nil {
		t.Fatalf("fresh request: %d outside admissions, %v", calls, got)
	}
}

func TestSessionFilesEntryReplaced(t *testing.T) {
	root := t.TempDir()
	rawFixture(t, os.Symlink("missing", root+"/entry"))
	dir, err := os.Open(root)
	rawFixture(t, err)
	defer dir.Close()
	fd := int(dir.Fd())
	var st unix.Stat_t
	rawFixture(t, unix.Fstatat(fd, "entry", &st, unix.AT_SYMLINK_NOFOLLOW))
	if st.Mode&unix.S_IFMT != unix.S_IFLNK {
		t.Fatal("expected a symlink")
	}
	rawFixture(t, os.WriteFile(root+"/new", nil, 0600))
	rawFixture(t, os.Rename(root+"/new", root+"/entry"))
	if entry, err := (sessionRoot{}).linkEntry(t.Context(), fd, ".", "entry"); entry != nil || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("replaced link should be skipped: %v, %v", entry, err)
	}
}

func TestSessionFilesFilesystemRoot(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	rawFixture(t, os.Mkdir(dir+"/sub", 0700))
	rawFixture(t, os.WriteFile(dir+"/sub/data", []byte("test"), 0600))
	target := "/../.." + dir + "/sub"
	rawFixture(t, os.Symlink(target, dir+"/link"))
	path := strings.TrimPrefix(dir, "/")
	list := func(path string) *pb.ListSessionFilesResponse {
		t.Helper()
		got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: "/", Path: path}, true, func() bool {
			t.Fatal("cannot leave the filesystem root")
			return false
		})
		if got.GetListSessionFiles() == nil {
			t.Fatal(got)
		}
		return got.GetListSessionFiles()
	}
	if got := list(path); len(got.Entries) != 2 || got.Entries[0].Kind != pb.SessionFileEntry_KIND_DIRECTORY || got.Entries[0].LinkTarget != target {
		t.Fatalf("root-relative link: %v", got)
	}
	if got := list(path + "/link"); len(got.Entries) != 1 || got.Entries[0].Name != "data" {
		t.Fatalf("following root-relative link: %v", got)
	}
}

func TestSessionFilesReturnedDirectoryIdentity(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	root := base + "/work"
	rawFixture(t, os.MkdirAll(root+"/sub", 0700))
	pin, err := os.OpenRoot(root)
	rawFixture(t, err)
	defer pin.Close()
	r := sessionRoot{pin, root, root}
	check := func(want string) {
		t.Helper()
		fd, err := unix.Open(root+"/sub", unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		rawFixture(t, err)
		dir := os.NewFile(uintptr(fd), "sub")
		defer dir.Close()
		if got := r.returnedDirectory(dir); got != want {
			t.Fatalf("returnedDirectory = %q, want %q", got, want)
		}
	}
	check("sub")
	// The same path still exists in both trees, with different inodes.
	rawFixture(t, os.Rename(root, base+"/old"))
	rawFixture(t, os.MkdirAll(root+"/sub", 0700))
	check("")
}
