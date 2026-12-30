//go:build e2e && linux

package e2e

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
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
	shared := t.TempDir()
	outside := shared + "/outside file"
	must(t, os.WriteFile(outside, []byte("outside"), 0600))
	must(t, os.Symlink(outside, dir+"/outside"))
	client := api.NewSessionFileServiceClient(browser, h.base)
	res, err := client.ListSessionFiles(session.ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: session.id, Path: "alias"}))
	must(t, err)
	entries := res.Msg.Entries
	if res.Msg.Root != h.dir || res.Msg.Truncated || len(entries) != 2 || entries[0].Name != ".photo" || entries[0].GetSizeBytes() != int64(len(image)) || entries[1].Kind != pb.SessionFileEntry_KIND_LINK || !entries[1].Symlink || entries[1].LinkTarget != outside || entries[1].SizeBytes != nil {
		t.Fatalf("listing %v", res.Msg)
	}
	must(t, os.Symlink(shared, dir+"/shared"))
	must(t, os.Symlink("outside file", shared+"/alias"))
	res, err = client.ListSessionFiles(session.ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: session.id, Path: "alias/shared"}))
	must(t, err)
	entries = res.Msg.Entries
	if res.Msg.Root != h.dir || len(entries) != 2 || entries[0].Kind != pb.SessionFileEntry_KIND_LINK || entries[0].LinkTarget != "outside file" || entries[1].GetSizeBytes() != 7 {
		t.Fatalf("outside directory: %v", res.Msg)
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
	for _, path := range []string{outside, "files/outside", "alias/shared/alias"} {
		if resp, data := get(path); resp.StatusCode != 200 || resp.Header.Get("X-Circus-File-Size") != "7" || string(data) != "outside" {
			t.Fatalf("preview %s: %s, %v, %q", path, resp.Status, resp.Header, data)
		}
	}
	_, err = client.ListSessionFiles(session.ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: session.id, Path: "files/outside"}))
	var refusal *connect.Error
	if connect.CodeOf(err) != connect.CodeInvalidArgument || !errors.As(err, &refusal) || len(refusal.Details()) != 1 {
		t.Fatalf("outside listing: %v", err)
	}
	detail, err := refusal.Details()[0].Value()
	must(t, err)
	if info, ok := detail.(*errdetails.ErrorInfo); !ok || info.Reason != "FILES_NOT_DIRECTORY" {
		t.Fatalf("outside file: %v", detail)
	}

	// Create links in reverse order. Their text alone would exceed the
	// envelope. A short link near the end fits the last few bytes.
	must(t, os.Mkdir(shared+"/many", 0700))
	const budget = 2 << 20
	target := strings.Repeat("文", 1000)
	short := strings.Repeat("x", budget%len(target))
	for i := 1499; i >= 0; i-- {
		text := target
		switch i {
		case 1498:
			text = short
		case 1499:
			text = "../outside file"
		}
		must(t, os.Symlink(text, fmt.Sprintf("%s/many/%04d", shared, i)))
	}
	res, err = client.ListSessionFiles(session.ctx, connect.NewRequest(&pb.ListSessionFilesRequest{SessionId: session.id, Path: "alias/shared/many"}))
	must(t, err)
	if res.Msg.Root != h.dir || res.Msg.Truncated || len(res.Msg.Entries) != 1500 {
		t.Fatalf("large listing: root %q, truncated %v, count %d", res.Msg.Root, res.Msg.Truncated, len(res.Msg.Entries))
	}
	for i, entry := range res.Msg.Entries {
		want := ""
		if i < budget/len(target) {
			want = target
		} else if i == 1498 {
			want = short
		}
		if entry.Name != fmt.Sprintf("%04d", i) || entry.Kind != pb.SessionFileEntry_KIND_LINK || !entry.Symlink || entry.SizeBytes != nil || entry.LinkTarget != want {
			t.Fatalf("large listing entry %d: %v", i, entry)
		}
	}
	if resp, data := get("alias/shared/many/1499"); resp.StatusCode != 200 || string(data) != "outside" {
		t.Fatalf("preview without displayed link text: %s, %q", resp.Status, data)
	}
	must(t, os.Truncate(dir+"/.photo", int64(len(image))+1))
	if resp, _ := get("files/.photo"); resp.StatusCode != 413 || resp.Header.Get("X-Circus-File-Size") != strconv.Itoa(len(image)+1) {
		t.Fatalf("large image %s, %v", resp.Status, resp.Header)
	}
}
