//go:build e2e && linux

package e2e

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
)

func TestSessionFilesOnDaemon(t *testing.T) {
	h := newHarness(t)
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	session := openFakeSession(t, sessions, project)
	browser := h.browser()
	dir := h.dir + "/files"
	must(t, os.Mkdir(dir, 0700))
	image := bytes.Repeat([]byte("abcdefgh"), (20<<20)/8)
	copy(image, "GIF89a")
	must(t, os.WriteFile(dir+"/.photo", image, 0600))
	must(t, os.Symlink("files", h.dir+"/alias"))
	outside := t.TempDir() + "/outside file"
	must(t, os.WriteFile(outside, []byte("outside"), 0600))
	must(t, os.Symlink(outside, dir+"/outside"))
	client := api.NewSessionFileServiceClient(browser, h.base)
	res, err := client.ListSessionFiles(session.ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: session.id, Path: "alias"}))
	must(t, err)
	entries := res.Msg.Entries
	if res.Msg.Root != h.dir || res.Msg.Truncated || len(entries) != 2 || entries[0].Name != ".photo" || entries[0].GetSizeBytes() != int64(len(image)) || entries[1].Kind != pb.SessionFileEntry_KIND_OTHER || !entries[1].Symlink {
		t.Fatalf("listing %v", res.Msg)
	}
	get := func(path string) (*http.Response, []byte) {
		req, err := http.NewRequestWithContext(session.ctx, "GET", h.base+"/v1/sessions/"+session.id+"/files/preview?path="+url.QueryEscape(path), nil)
		must(t, err)
		resp, err := browser.Do(req)
		must(t, err)
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		must(t, err)
		return resp, data
	}
	if resp, data := get("alias/.photo"); resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "image/gif" || resp.Header.Get("X-Circus-File-Size") != strconv.Itoa(len(image)) || !bytes.Equal(data, image) {
		t.Fatalf("preview %s, %v, %d bytes", resp.Status, resp.Header, len(data))
	}
	for _, path := range []string{outside, "files/outside"} {
		if resp, data := get(path); resp.StatusCode != 200 || resp.Header.Get("X-Circus-File-Size") != "7" || string(data) != "outside" {
			t.Fatalf("preview %s: %s, %v, %q", path, resp.Status, resp.Header, data)
		}
	}
	_, err = client.ListSessionFiles(session.ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: session.id, Path: "files/outside"}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("outside listing: %v", err)
	}
	must(t, os.Truncate(dir+"/.photo", int64(len(image))+1))
	if resp, _ := get("files/.photo"); resp.StatusCode != 413 || resp.Header.Get("X-Circus-File-Size") != strconv.Itoa(len(image)+1) {
		t.Fatalf("large image %s, %v", resp.Status, resp.Header)
	}
}
