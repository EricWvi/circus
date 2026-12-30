//go:build e2e && linux

package e2e

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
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

func TestSessionSearchOnDaemon(t *testing.T) {
	h := newHarness(t)
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	session := openFakeSession(t, sessions, project)
	client := api.NewSessionFileServiceClient(h.browser(), h.base)
	root, err := filepath.EvalSymlinks(h.dir)
	must(t, err)
	const path = "docs/agents/.claude-code.md"
	must(t, os.MkdirAll(filepath.Dir(filepath.Join(root, path)), 0700))
	must(t, os.WriteFile(filepath.Join(root, path), []byte("line one\n😀 CircusNeedle42!\ncircusneedle42\n"), 0600))
	link := filepath.Join(root, "docs/claude-link")
	must(t, os.Symlink("agents/.claude-code.md", link))
	_, err = os.Stat(link)
	must(t, err)
	names, err := client.SearchSessionFiles(session.ctx, connect.NewRequest(&pb.SearchSessionFilesRequest{SessionId: session.id, Query: "DOCS claude"}))
	must(t, err)
	if names.Msg.Root != h.dir || names.Msg.Truncated || len(names.Msg.Paths) != 1 || names.Msg.Paths[0] != path {
		t.Fatal(names.Msg)
	}
	contents, err := client.SearchSessionFileContents(session.ctx, connect.NewRequest(&pb.SearchSessionFileContentsRequest{
		SessionId: session.id, Pattern: "CircusNeedle[0-9]+", Regex: true, CaseSensitive: true, WholeWord: true,
	}))
	must(t, err)
	files := contents.Msg.Files
	if contents.Msg.Root != h.dir || contents.Msg.Truncated || len(files) != 1 || files[0].Path != path || len(files[0].Lines) != 1 {
		t.Fatal(contents.Msg)
	}
	line := files[0].Lines[0]
	if line.Line != 2 || line.Text != "😀 CircusNeedle42!" || line.Cut || len(line.Ranges) != 1 || line.Ranges[0].Start != 3 || line.Ranges[0].End != 17 {
		t.Fatal(line)
	}
	_, err = client.SearchSessionFileContents(session.ctx, connect.NewRequest(&pb.SearchSessionFileContentsRequest{SessionId: session.id, Pattern: "[", Regex: true}))
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Code() != connect.CodeInvalidArgument || len(ce.Details()) != 1 || !strings.Contains(ce.Message(), "unclosed character class") {
		t.Fatalf("regex error: %v", err)
	}
	detail, err := ce.Details()[0].Value()
	must(t, err)
	if info, ok := detail.(*errdetails.ErrorInfo); !ok || info.Reason != "FILES_INVALID_QUERY" {
		t.Fatal(detail)
	}
}

// Cancel the HTTP request while the daemon is blocked in a search. The
// process must disappear well before the 30-second search timeout.
func TestSessionSearchBrowserCancel(t *testing.T) {
	bin, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	must(t, os.WriteFile(filepath.Join(bin, "rg"), []byte("#!/bin/sh\nprintf '%s' $$ > search.pid\nexec /bin/sleep 60\n"), 0700))
	h := newHarnessWithEnv(t, true, []string{"PATH=" + bin + ":" + os.Getenv("PATH")})
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	session := openFakeSession(t, sessions, project)
	client := api.NewSessionFileServiceClient(h.browser(), h.base)
	ctx, cancel := context.WithCancel(session.ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := client.SearchSessionFileContents(ctx, connect.NewRequest(&pb.SearchSessionFileContentsRequest{SessionId: session.id, Pattern: "slow"}))
		done <- err
	}()
	pid := h.trackTool(filepath.Join(h.dir, "search.pid"))
	cancel()
	if err := testwait.Recv(t, done); connect.CodeOf(err) != connect.CodeCanceled {
		t.Fatalf("search returned %v", err)
	}
	testwait.For(t, func() bool { return syscall.Kill(-pid, 0) == syscall.ESRCH })
}

func TestSessionFileTransferOnDaemon(t *testing.T) {
	h := newHarness(t)
	sessions, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	session := openFakeSession(t, sessions, project)
	browser := h.browser()
	files := api.NewSessionFileServiceClient(browser, h.base)
	library := api.NewLibraryServiceClient(browser, h.base)
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	root, err := filepath.EvalSymlinks(h.dir)
	must(t, err)
	const name = "sample + file.bin"
	outside := filepath.Join(dir, name)
	must(t, os.Symlink(outside, filepath.Join(root, name)))
	base := h.base + "/v1/sessions/" + session.id
	get := func(route string, want []byte) {
		t.Helper()
		req, err := http.NewRequestWithContext(session.ctx, http.MethodGet, base+route, nil)
		must(t, err)
		res, err := browser.Do(req)
		must(t, err)
		defer res.Body.Close()
		data, err := io.ReadAll(res.Body)
		must(t, err)
		if res.StatusCode != 200 || res.ContentLength != int64(len(want)) || !bytes.Equal(want, data) ||
			res.Header.Get("Content-Type") != "application/octet-stream" || res.Header.Get("X-Content-Type-Options") != "nosniff" ||
			res.Header.Get("Content-Disposition") != "attachment; filename*=UTF-8''sample%20%2B%20file.bin" || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("GET %s: %v %v, %d bytes", route, res.Status, res.Header, len(data))
		}
	}
	var ids [2]string
	first := make([]byte, 5*wire.LibraryChunkBytes+37)
	for i := range first {
		first[i] = byte(i*31 + i/1021)
	}
	for i, selected := range []string{outside, name} {
		data := first
		if i == 1 {
			data = nil
		}
		must(t, os.WriteFile(outside, data, 0600))
		get("/files/download?path="+url.QueryEscape(selected), data)
		saved, err := files.SaveSessionFileAsAttachment(session.ctx, connect.NewRequest(&pb.SaveSessionFileAsAttachmentRequest{SessionId: session.id, Path: selected}))
		must(t, err)
		ids[i] = saved.Msg.AttachmentId
		if ids[i] == "" || saved.Msg.Name != name || saved.Msg.SizeBytes != int64(len(data)) {
			t.Fatal(saved.Msg)
		}
		get("/attachments/"+ids[i], data)
	}
	if ids[0] == ids[1] {
		t.Fatal("saving the same name reused an attachment")
	}
	get("/attachments/"+ids[0], first)
	get("/attachments/"+ids[0]+"?v=1", first)
	list, err := library.ListAttachments(session.ctx, connect.NewRequest(&pb.ListAttachmentsRequest{SessionId: session.id}))
	must(t, err)
	if len(list.Msg.Attachments) != len(ids) {
		t.Fatal(list.Msg)
	}
	want := map[string]int64{ids[0]: int64(len(first)), ids[1]: 0}
	for _, item := range list.Msg.Attachments {
		size, ok := want[item.ItemId]
		if !ok || item.Name != name || item.SizeBytes != size || item.Source != "user" || item.LatestVersion != 1 || len(item.Versions) != 1 || item.Versions[0].Version != 1 {
			t.Fatal(item)
		}
		delete(want, item.ItemId)
	}
}
