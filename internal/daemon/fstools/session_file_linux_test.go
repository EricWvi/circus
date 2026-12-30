package fstools

import (
	"bytes"
	"fmt"
	"os"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"golang.org/x/sys/unix"
)

func TestSessionVirtualFiles(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"/proc/version", "/sys/devices/system/cpu/online"} {
		want, err := os.ReadFile(name)
		rawFixture(t, err)
		rawFixture(t, os.Symlink(name, root+"/link"))
		for _, path := range []string{name, "link"} {
			got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, false, nil)
			p := got.GetPreviewSessionFile()
			if len(want) == 0 || !bytes.Equal(p.GetData(), want) || p.GetSizeBytes() != int64(len(want)) {
				t.Errorf("%s: %v, want %d bytes", path, got, len(want))
			}
		}
		rawFixture(t, os.Remove(root+"/link"))
	}
}

func TestSessionLongRelativePath(t *testing.T) {
	root := t.TempDir() + "/" + strings.Repeat("d", 100)
	rawFixture(t, os.Mkdir(root, 0700))
	dir, err := os.OpenRoot(root)
	rawFixture(t, err)
	defer dir.Close()
	path := strings.Repeat(strings.Repeat("x", 199)+"/", 20)
	rawFixture(t, dir.MkdirAll(path, 0700))
	rawFixture(t, dir.WriteFile(path+"x", []byte("deep"), 0600))
	got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path + "x"}, false, nil)
	if string(got.GetPreviewSessionFile().GetData()) != "deep" {
		t.Fatal(got)
	}
}

func TestSessionFilesOutsideTargetUntouched(t *testing.T) {
	root := t.TempDir()
	// Keep workspace watchers from traversing the probe independently.
	// Its parent allows search but not enumeration, and the listed link
	// names a descriptor in this process.
	parent := t.TempDir() + "/private"
	rawFixture(t, os.Mkdir(parent, 0300))
	t.Cleanup(func() { rawFixture(t, os.Chmod(parent, 0700)) })
	outside := parent + "/outside"
	rawFixture(t, os.Mkdir(outside, 0700))
	dir, err := os.Open(outside)
	rawFixture(t, err)
	defer dir.Close()
	rawFixture(t, unix.Mkfifo(outside+"/pipe", 0600))
	// Even an lstat of the target must traverse this intermediate link.
	// Backdate its access time so relatime mounts record the first lookup.
	probe := outside + "/probe"
	rawFixture(t, os.Symlink(".", probe))
	target := fmt.Sprintf("/proc/self/fd/%d/probe/pipe", dir.Fd())
	rawFixture(t, os.Symlink(target, root+"/link"))
	rawFixture(t, unix.UtimesNanoAt(unix.AT_FDCWD, probe, []unix.Timespec{{Sec: 1}, {Sec: 2}}, unix.AT_SYMLINK_NOFOLLOW))
	atime := func() unix.Timespec {
		var st unix.Stat_t
		rawFixture(t, unix.Lstat(probe, &st))
		return st.Atim
	}
	before := atime()
	got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root}, true, allowOutside).GetListSessionFiles()
	if len(got.GetEntries()) != 1 || got.Entries[0].Kind != pb.SessionFileEntry_KIND_LINK || got.Entries[0].LinkTarget != target {
		t.Fatal(got)
	}
	if atime() != before {
		t.Fatal("listing traversed the outside target")
	}
	_, err = os.Lstat(target)
	rawFixture(t, err)
	if atime() == before {
		t.Skip("filesystem does not record symlink access times")
	}
}

func TestSessionFilesOutsideLinkLimit(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	target := outside
	for i := range 40 {
		link := fmt.Sprintf("%s/link%d", outside, i)
		rawFixture(t, os.Symlink(target, link))
		target = link
	}
	rawFixture(t, os.Symlink(target, root+"/start"))
	got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: "start"}, true, allowOutside)
	if got.GetError().GetCode() != pb.DeviceQueryError_CODE_FILES_NOT_FOUND {
		t.Fatalf("41 links across the root: %v", got)
	}
}
