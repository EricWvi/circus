package workspace

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

func TestCheckDirectoryInvalidSymlinkTarget(t *testing.T) {
	root := t.TempDir()
	if err := os.Symlink("missing-\xff", filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	result, err := (CheckDirectory{}).Run(t.Context(), &pb.DeviceCall{Tool: &pb.DeviceCall_CheckDirectory{
		CheckDirectory: &pb.CheckDirectoryRequest{StartDirectory: root, Cwd: "link"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !result.GetOutput().GetIsError() || !strings.Contains(result.GetCheckDirectory().GetError(), "missing-") {
		t.Fatalf("unexpected directory result: %v", result)
	}
	if _, err := proto.Marshal(result); err != nil {
		t.Fatal(err)
	}
}
