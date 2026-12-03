//go:build e2e && linux

package e2e

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

type libraryBrowser struct {
	h      *harness
	client *http.Client
	api    circusv1connect.LibraryServiceClient
}

func newLibraryBrowser(h *harness) libraryBrowser {
	client := h.browser()
	return libraryBrowser{h: h, client: client, api: circusv1connect.NewLibraryServiceClient(client, h.base)}
}

func (b libraryBrowser) http(method, path, body string, status int) ([]byte, http.Header) {
	t := b.h.t
	t.Helper()
	ctx := testwait.Ctx(t)
	var reader io.Reader
	if method == http.MethodPut {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, b.h.base+"/v1/library"+path, reader)
	must(t, err)
	req.Header.Set("Origin", b.h.base)
	resp, err := b.client.Do(req)
	must(t, err)
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	must(t, err)
	if resp.StatusCode != status {
		t.Fatalf("%s %s status = %d, want %d (%q)", method, path, resp.StatusCode, status, data)
	}
	return data, resp.Header
}

func (b libraryBrowser) usage(files, uploads int64) *pb.GetStorageUsageResponse {
	t := b.h.t
	t.Helper()
	res, err := b.api.GetStorageUsage(testwait.Ctx(t), connect.NewRequest(&pb.GetStorageUsageRequest{}))
	must(t, err)
	if res.Msg.GetFileBytes() != files || res.Msg.GetUploadBytes() != uploads {
		t.Fatalf("usage = %v, want file bytes %d and upload bytes %d", res.Msg, files, uploads)
	}
	return res.Msg
}

func (b libraryBrowser) put(name, data string) *pb.LibraryItem {
	b.h.t.Helper()
	body, _ := b.http(http.MethodPut, "/files?name="+url.QueryEscape(name), data, http.StatusCreated)
	item := &pb.LibraryItem{}
	must(b.h.t, protojson.Unmarshal(body, item))
	if item.GetName() != name || item.GetSizeBytes() != int64(len(data)) || item.GetKind() != pb.LibraryItem_KIND_FILE || item.GetFileCount() != 1 {
		b.h.t.Fatalf("uploaded file = %v", item)
	}
	return item
}

func (b libraryBrowser) download(path, name string, length int) []byte {
	t := b.h.t
	t.Helper()
	data, head := b.http(http.MethodGet, path, "", http.StatusOK)
	if head.Get("Content-Type") != "application/octet-stream" || head.Get("X-Content-Type-Options") != "nosniff" ||
		head.Get("Content-Disposition") != "attachment; filename*=UTF-8''"+name {
		t.Fatalf("download headers = %v", head)
	}
	if length >= 0 && head.Get("Content-Length") != strconv.Itoa(length) ||
		length < 0 && head.Get("Content-Length") != "" {
		t.Fatalf("download length header = %q, want %d (negative means absent)", head.Get("Content-Length"), length)
	}
	return data
}

func (b libraryBrowser) remove(id string) {
	b.h.t.Helper()
	_, err := b.api.DeleteLibraryItem(testwait.Ctx(b.h.t), connect.NewRequest(&pb.DeleteLibraryItemRequest{ItemId: id}))
	must(b.h.t, err)
}

func TestLibrary(t *testing.T) {
	t.Run("files and folder snapshots", func(t *testing.T) {
		h := newHarnessWithDaemon(t, false)
		b := newLibraryBrowser(h)
		ctx := testwait.Ctx(t)
		if usage := b.usage(0, 0); usage.GetQuotaBytes() != store.DefaultUserStorageQuota || usage.GetSessionBytes() != 0 {
			t.Fatalf("initial usage = %v", usage)
		}
		text := "a file with original content\n"
		file := b.put("文档.txt", text)
		empty := b.put("文档.txt", "")
		if file.GetItemId() == empty.GetItemId() {
			t.Fatal("duplicate names collapsed")
		}
		folderFiles := []*pb.CreateFolderUploadRequest_File{
			{Path: "dir/note.txt", SizeBytes: int64(len(text))}, {Path: "zero", SizeBytes: 0},
		}
		_, err := b.api.CreateFolderUpload(ctx, connect.NewRequest(&pb.CreateFolderUploadRequest{
			Name: "invalid", Files: []*pb.CreateFolderUploadRequest_File{{Path: "dir"}, {Path: "dir!"}, {Path: "dir/nested"}},
		}))
		var connectErr *connect.Error
		if connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("colliding path = %v", err)
		}
		if ce, ok := err.(*connect.Error); ok {
			connectErr = ce
		}
		if connectErr == nil || len(connectErr.Details()) != 1 {
			t.Fatalf("invalid path detail = %v", err)
		}
		detail, err := connectErr.Details()[0].Value()
		must(t, err)
		bad, ok := detail.(*errdetails.BadRequest)
		if !ok || len(bad.GetFieldViolations()) != 1 || bad.GetFieldViolations()[0].GetField() != "files[2].path" {
			t.Fatalf("invalid path detail = %v", detail)
		}
		upload, err := b.api.CreateFolderUpload(ctx, connect.NewRequest(&pb.CreateFolderUploadRequest{Name: "Work", Files: folderFiles}))
		must(t, err)
		b.usage(int64(len(text)), int64(len(text)))
		id := upload.Msg.GetUploadId()
		_, err = b.api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: id}))
		if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "dir/note.txt") {
			t.Fatalf("commit with a missing file = %v", err)
		}
		base := "/uploads/" + id + "/files?path="
		b.http(http.MethodPut, base+"dir%2Fnote.txt", "wrong size", http.StatusBadRequest)
		b.http(http.MethodPut, base+"dir%2Fnote.txt", strings.Repeat("a", len(text)), http.StatusNoContent)
		b.http(http.MethodPut, base+"dir%2Fnote.txt", text, http.StatusNoContent)
		b.http(http.MethodPut, base+"zero", "", http.StatusNoContent)
		resp, err := b.api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: id}))
		must(t, err)
		folder := resp.Msg.GetItem()
		same, err := b.api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: id}))
		must(t, err)
		if !proto.Equal(folder, same.Msg.GetItem()) || folder.GetKind() != pb.LibraryItem_KIND_FOLDER ||
			folder.GetFileCount() != 2 || folder.GetSizeBytes() != int64(len(text)) {
			t.Fatalf("folder = %v, repeated commit = %v", folder, same.Msg)
		}
		b.usage(int64(2*len(text)), 0)
		page, err := b.api.ListLibraryItems(ctx, connect.NewRequest(&pb.ListLibraryItemsRequest{PageSize: 1}))
		must(t, err)
		if len(page.Msg.GetItems()) != 1 || !proto.Equal(folder, page.Msg.GetItems()[0]) || page.Msg.GetNextPageToken() == "" {
			t.Fatalf("newest items = %v", page.Msg)
		}
		page, err = b.api.ListLibraryItems(ctx, connect.NewRequest(&pb.ListLibraryItemsRequest{PageToken: page.Msg.GetNextPageToken()}))
		must(t, err)
		if len(page.Msg.GetItems()) != 2 || page.Msg.GetItems()[0].GetItemId() != empty.GetItemId() ||
			page.Msg.GetItems()[1].GetItemId() != file.GetItemId() {
			t.Fatalf("remaining items = %v", page.Msg)
		}
		gotItem, err := b.api.GetLibraryItem(ctx, connect.NewRequest(&pb.GetLibraryItemRequest{ItemId: folder.GetItemId()}))
		must(t, err)
		if !proto.Equal(gotItem.Msg.GetItem(), folder) {
			t.Fatalf("get folder = %v", gotItem.Msg)
		}
		root, err := b.api.ListFolderEntries(ctx, connect.NewRequest(&pb.ListFolderEntriesRequest{ItemId: folder.GetItemId()}))
		must(t, err)
		entries := root.Msg.GetEntries()
		if len(entries) != 2 || entries[0].GetPath() != "dir" || !entries[0].GetDirectory() ||
			entries[0].GetFileCount() != 1 || entries[0].GetSizeBytes() != int64(len(text)) || entries[1].GetPath() != "zero" || entries[0].GetSha256() != "" ||
			entries[1].GetSha256() != fmt.Sprintf("%x", sha256.Sum256(nil)) {
			t.Fatalf("root entries = %v", entries)
		}
		sub, err := b.api.ListFolderEntries(ctx, connect.NewRequest(&pb.ListFolderEntriesRequest{ItemId: folder.GetItemId(), Directory: "dir"}))
		must(t, err)
		if len(sub.Msg.GetEntries()) != 1 || sub.Msg.GetEntries()[0].GetName() != "note.txt" ||
			sub.Msg.GetEntries()[0].GetPath() != "dir/note.txt" ||
			sub.Msg.GetEntries()[0].GetSha256() != fmt.Sprintf("%x", sha256.Sum256([]byte(text))) {
			t.Fatalf("nested entries = %v", sub.Msg)
		}
		fileURL := "/items/" + file.GetItemId()
		folderURL := "/items/" + folder.GetItemId()
		if data := b.download(fileURL, "%E6%96%87%E6%A1%A3.txt", len(text)); string(data) != text {
			t.Fatalf("file content = %q", data)
		}
		b.download("/items/"+empty.GetItemId(), "%E6%96%87%E6%A1%A3.txt", 0)
		if data := b.download(folderURL+"/files?path=dir%2Fnote.txt", "note.txt", len(text)); string(data) != text {
			t.Fatalf("folder file content = %q", data)
		}
		data := b.download(folderURL+"/zip", "Work.zip", -1)
		zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		must(t, err)
		if len(zr.File) != 2 || zr.File[0].Name != "dir/note.txt" || zr.File[1].Name != "zero" {
			t.Fatalf("ZIP manifest = %v", zr.File)
		}
		for i, expected := range []string{text, ""} {
			if zr.File[i].Method != zip.Store {
				t.Fatalf("ZIP method = %d", zr.File[i].Method)
			}
			reader, err := zr.File[i].Open()
			must(t, err)
			content, err := io.ReadAll(reader)
			must(t, err)
			must(t, reader.Close())
			if string(content) != expected {
				t.Fatalf("ZIP %q content = %q", zr.File[i].Name, content)
			}
		}
		renamed, err := b.api.RenameLibraryItem(ctx, connect.NewRequest(&pb.RenameLibraryItemRequest{ItemId: file.GetItemId(), Name: "renamed.txt"}))
		must(t, err)
		if renamed.Msg.GetItem().GetItemId() != file.GetItemId() || renamed.Msg.GetItem().GetName() != "renamed.txt" {
			t.Fatalf("rename = %v", renamed.Msg)
		}
		b.download(fileURL, "renamed.txt", len(text))
		b.remove(file.GetItemId())
		b.http(http.MethodGet, fileURL, "", http.StatusNotFound)
		b.usage(int64(len(text)), 0)
		b.remove(folder.GetItemId())
		b.http(http.MethodGet, folderURL+"/files?path=zero", "", http.StatusNotFound)
		b.http(http.MethodGet, folderURL+"/zip", "", http.StatusNotFound)
		b.usage(0, 0)
	})

	t.Run("item quota queues a turn until deletion", func(t *testing.T) {
		const capBytes = 32768
		h := newHarnessWithEnv(t, true, []string{"CIRCUS_E2E_USER_TRANSCRIPT_BYTES=32768"})
		b := newLibraryBrowser(h)
		b.http(http.MethodPut, "/files?name=too-large", strings.Repeat("x", capBytes+1), http.StatusRequestEntityTooLarge)
		u := b.usage(0, 0)
		if u.GetQuotaBytes() != capBytes {
			t.Fatalf("quota = %d, want %d", u.GetQuotaBytes(), capBytes)
		}
		file := b.put("fills quota", strings.Repeat("x", capBytes))
		b.usage(capBytes, 0)
		api, project := browserSessionAPI(t, h)
		startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
		s := openFakeSession(t, api, project)
		s.send("waiting for Library space", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		wait(t, eventWait, func() bool {
			res, err := api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
			must(t, err)
			if res.Msg.GetTurnCount() != 0 {
				t.Fatal("a turn started at the combined storage cap")
			}
			return res.Msg.GetState() == pb.Session_STATE_QUEUED && res.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_STORAGE_FULL
		})
		b.remove(file.GetItemId())
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		usage := b.usage(0, 0)
		storage, err := b.api.ListSessionStorage(s.ctx, connect.NewRequest(&pb.ListSessionStorageRequest{}))
		must(t, err)
		rows := storage.Msg.GetSessions()
		if len(rows) != 1 || rows[0].GetSessionId() != s.id || rows[0].GetProjectId() != project ||
			rows[0].GetStage() != pb.SessionStorage_STAGE_ACTIVE || rows[0].GetTranscriptBytes() <= 0 ||
			rows[0].GetTranscriptBytes() != usage.GetSessionBytes() {
			t.Fatalf("session storage = %v, usage = %v", storage.Msg, usage)
		}
	})
}
