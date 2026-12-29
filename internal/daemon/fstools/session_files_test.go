package fstools

import (
	"bytes"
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
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/proto"
)

func TestSessionFiles(t *testing.T) {
	// Resolved: an absolute link counts as inside the root only when it
	// spells the resolved root, and macOS's temporary directory is reached
	// through a symbolic link.
	dir, err := filepath.EvalSymlinks(t.TempDir())
	rawFixture(t, err)
	root := filepath.Join(dir, "root")
	rawFixture(t, os.MkdirAll(root+"/z", 0700))
	rawFixture(t, os.WriteFile(root+"/z/file", []byte("inside"), 0600))
	rawFixture(t, os.WriteFile(root+"/.hidden", nil, 0600))
	rawFixture(t, os.WriteFile(dir+"/outside", []byte("outside"), 0600))
	rawFixture(t, unix.Mkfifo(root+"/pipe", 0600))
	rawFixture(t, os.Symlink(root, dir+"/alias"))
	for link, target := range map[string]string{"a": root + "/z", "broken": "missing", "link": "a/../z/file", "escape": "../outside", "far": dir + "/outside", "z/back": "../.hidden"} {
		rawFixture(t, os.Symlink(target, root+"/"+link))
	}
	query := func(path string, list bool) *pb.DeviceQueryResult {
		return SessionFiles(t.Context(), &pb.SessionFileQuery{Root: dir + "/alias", Path: path}, list)
	}
	listing := query("", true).GetListSessionFiles()
	want := &pb.ListSessionFilesResponse{Root: dir + "/alias", Entries: []*pb.SessionFileEntry{
		{Name: "a", Kind: pb.SessionFileEntry_KIND_DIRECTORY, Symlink: true},
		{Name: "z", Kind: pb.SessionFileEntry_KIND_DIRECTORY},
		{Name: ".hidden", Kind: pb.SessionFileEntry_KIND_FILE, SizeBytes: proto.Int64(0)},
		{Name: "broken", Kind: pb.SessionFileEntry_KIND_OTHER, Symlink: true},
		{Name: "escape", Kind: pb.SessionFileEntry_KIND_OTHER, Symlink: true},
		{Name: "far", Kind: pb.SessionFileEntry_KIND_OTHER, Symlink: true},
		{Name: "link", Kind: pb.SessionFileEntry_KIND_FILE, SizeBytes: proto.Int64(6), Symlink: true},
		{Name: "pipe", Kind: pb.SessionFileEntry_KIND_OTHER},
	}}
	if !proto.Equal(listing, want) {
		t.Fatalf("listing = %v, want %v", listing, want)
	}
	if got := query("a", true).GetListSessionFiles(); len(got.GetEntries()) != 2 || got.Entries[0].Name != "back" || got.Entries[0].Kind != pb.SessionFileEntry_KIND_FILE {
		t.Fatalf("nested = %v", got)
	}
	for _, path := range []string{"a/file", "link", "z/file"} {
		if got := query(path, false).GetPreviewSessionFile(); string(got.GetData()) != "inside" || got.GetSizeBytes() != 6 {
			t.Fatalf("%s = %v", path, got)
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
		{"escape", false, pb.DeviceQueryError_CODE_FILES_OUTSIDE_ROOT},
		{"far", true, pb.DeviceQueryError_CODE_FILES_OUTSIDE_ROOT},
		{"escape/sub", true, pb.DeviceQueryError_CODE_FILES_OUTSIDE_ROOT},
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
		if got := query("link", false).GetError().GetCode(); got != pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED {
			t.Fatal(got)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if result := SessionFiles(ctx, &pb.SessionFileQuery{Root: root}, true); result.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_TIMEOUT {
		t.Fatal(result)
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
		if got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "socket"}, false); got.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_REGULAR {
			t.Fatal(got)
		}
	}
	if got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: "/dev", Path: "null"}, false); got.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_REGULAR {
		t.Fatal(got)
	}
}

func TestSessionFilesCaps(t *testing.T) {
	root := t.TempDir()
	for i := range wire.MaxSessionFileEntries {
		rawFixture(t, os.WriteFile(fmt.Sprintf("%s/%05d", root, i), nil, 0600))
	}
	read := func() *pb.ListSessionFilesResponse {
		result := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root}, true)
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
	got, err := (sessionRoot{}).list(t.Context(), read, ".", "/work")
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
		got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "link/data"}, false)
		if p := got.GetPreviewSessionFile(); p != nil && !bytes.Equal(p.Data, []byte("safe")) {
			t.Fatal("read outside root")
		}
		got = SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "link"}, true)
		if listing := got.GetListSessionFiles(); listing != nil && (len(listing.Entries) != 1 || listing.Entries[0].Name != "data" || listing.Entries[0].GetSizeBytes() != 4) {
			t.Fatalf("outside listing: %v", listing)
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
	rawFixture(t, os.Mkdir(base+"/private", 0000))
	t.Cleanup(func() { rawFixture(t, os.Chmod(base+"/private", 0700)) })
	// An outside link leading back to a readable file must never be resolved.
	// A lookup below private would instead fail with EACCES for a normal user.
	rawFixture(t, os.Symlink(root+"/file", base+"/root-back"))
	rawFixture(t, os.Symlink(base+"/private/file", root+"/indirect"))
	rawFixture(t, os.Symlink("nested", root+"/dir"))
	targets := map[string]string{
		"back":           base + "/root-back",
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
	q := &pb.SessionFileQuery{Root: root, Path: "nested"}
	listing := SessionFiles(t.Context(), q, true).GetListSessionFiles()
	if len(listing.GetEntries()) != len(targets) {
		t.Fatalf("listing: %v", listing)
	}
	for _, entry := range listing.Entries {
		if entry.Kind != pb.SessionFileEntry_KIND_OTHER || !entry.Symlink || entry.SizeBytes != nil {
			t.Errorf("unexpected link metadata: %v", entry)
		}
		q.Path = "nested/" + entry.Name
		want := pb.DeviceQueryError_CODE_FILES_OUTSIDE_ROOT
		if strings.HasPrefix(entry.Name, "loop-") {
			want = pb.DeviceQueryError_CODE_FILES_NOT_FOUND
		}
		if got := SessionFiles(t.Context(), q, false).GetError().GetCode(); got != want {
			t.Errorf("preview %s: got %v, want %v", entry.Name, got, want)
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
			before, err := file.Stat()
			rawFixture(t, err)
			source := &shrinkingPreviewFile{File: file, sizes: tc.sizes}
			got, err := readSessionPreview(t.Context(), source, before)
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
