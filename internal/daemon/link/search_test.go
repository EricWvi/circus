//go:build !embed_rg

package link_test

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

func searchQuery(id, root string, names bool) *pb.DeviceQuery {
	if names {
		return &pb.DeviceQuery{RequestId: id, Query: &pb.DeviceQuery_SearchSessionFiles{SearchSessionFiles: &pb.SearchSessionFilesQuery{
			Root: root, Request: &pb.SearchSessionFilesRequest{SessionId: "session", Query: "match"},
		}}}
	}
	return &pb.DeviceQuery{RequestId: id, Query: &pb.DeviceQuery_SearchSessionFileContents{SearchSessionFileContents: &pb.SearchSessionFileContentsQuery{
		Root: root, Request: &pb.SearchSessionFileContentsRequest{SessionId: "session", Pattern: "match"},
	}}}
}

func TestSearchUnavailable(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	requireDirectoryFixture(t, err)
	t.Setenv("PATH", root)
	h := start(t, nil, nil)
	l, _, _ := h.handshake(t)
	for _, names := range []bool{true, false} {
		sendDeviceQuery(t, l, searchQuery("missing", root, names))
		wantDeviceQueryError(t, l, "missing", pb.DeviceQueryError_CODE_FILES_SEARCH_UNAVAILABLE)
	}
	// Lookup succeeds, but the kernel cannot execute this file.
	requireDirectoryFixture(t, os.WriteFile(filepath.Join(root, "rg"), []byte("invalid executable"), 0700))
	for _, names := range []bool{true, false} {
		sendDeviceQuery(t, l, searchQuery("format", root, names))
		wantDeviceQueryError(t, l, "format", pb.DeviceQueryError_CODE_FILES_SEARCH_UNAVAILABLE)
	}

}

func TestSearchLifetime(t *testing.T) {
	for _, mode := range []string{"supersede", "cancel", "timeout", "disconnect", "shutdown", "limit"} {
		t.Run(mode, func(t *testing.T) {
			root, err := filepath.EvalSymlinks(t.TempDir())
			requireDirectoryFixture(t, err)
			const script = `#!/bin/sh
case " $* " in
  *" --json "*) exit 1 ;;
esac
/bin/sleep 3600 &
printf './match\0'
printf '%s %s\n' "$$" "$!" > ready
if [ "$LIMIT" = yes ]; then
  while :; do printf './match\0%.0s' 1 2 3 4 5 6 7 8; done
fi
wait
`
			requireDirectoryFixture(t, os.WriteFile(root+"/rg", []byte(script), 0700))
			t.Setenv("PATH", root)
			if mode == "limit" {
				t.Setenv("LIMIT", "yes")
			}
			h := start(t, nil, nil)
			l, _, _ := h.handshake(t)
			sendDeviceQuery(t, l, searchQuery("old", root, true))
			var group, child int
			eventually(t, func() bool {
				group, child = gitProcessIDs(root)
				return group > 0 && child > 0
			})
			defer func() {
				if syscall.Kill(-group, 0) == nil {
					_ = syscall.Kill(-group, syscall.SIGKILL)
				}
			}()
			if slots := h.client.DeviceQuerySlotsInUseForTest(); slots != 0 {
				t.Fatalf("search used %d slots", slots)
			}
			switch mode {
			case "supersede":
				sendDeviceQuery(t, l, searchQuery("new", root, false))
				wantDeviceQueryError(t, l, "old", pb.DeviceQueryError_CODE_FILES_SEARCH_SUPERSEDED)
				if res := receive(t, l).GetDeviceQueryResult(); res.RequestId != "new" || res.GetSearchSessionFileContents() == nil {
					t.Fatal(res)
				}
			case "cancel":
				send(t, l, &pb.DaemonDownlink{Payload: &pb.DaemonDownlink_CancelDeviceQuery{CancelDeviceQuery: &pb.CancelDeviceQuery{RequestId: "old"}}})
			case "timeout", "limit":
				if mode == "timeout" {
					h.clk.Advance(30 * time.Second)
				}
				res := receive(t, l).GetDeviceQueryResult()
				if res.GetRequestId() != "old" || !res.GetSearchSessionFiles().GetTruncated() {
					t.Fatal(res)
				}
				if mode == "limit" && len(res.GetSearchSessionFiles().Paths) != 200 {
					t.Fatal("missing partial results")
				}
			case "disconnect":
				requireDirectoryFixture(t, l.Close())
			case "shutdown":
				h.cancel()
			}
			eventually(t, func() bool { return syscall.Kill(-group, 0) == syscall.ESRCH })
		})
	}
}
