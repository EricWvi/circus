package fstools

import (
	"bytes"
	"os"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func TestSessionVirtualFiles(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"/proc/version", "/sys/devices/system/cpu/online"} {
		want, err := os.ReadFile(name)
		rawFixture(t, err)
		rawFixture(t, os.Symlink(name, root+"/link"))
		for _, path := range []string{name, "link"} {
			got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path}, false)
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
	got := SessionFiles(t.Context(), &pb.SessionFileQuery{Root: root, Path: path + "x"}, false)
	if string(got.GetPreviewSessionFile().GetData()) != "deep" {
		t.Fatal(got)
	}
}
