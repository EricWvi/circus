package webapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	api "github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
)

const takeURL = "/v1/sessions/session/files/download?path="

func fileTransferFixture(t *testing.T, quota int64, run gateway.LibraryRunner) libraryFixture {
	t.Helper()
	f := newLibraryFixture(t, nil, quota, nil)
	libraryTestFence(t, f)
	web, err := auth.NewWebService(t.Context(), f.store, auth.WebConfig{DevInsecure: true, PublicURL: f.server.URL, Now: f.library.cfg.Now})
	libraryMust(t, err)
	f.library.SetDeviceLibrary(func(_ context.Context, user, device string) (gateway.LibraryRunner, error) {
		if user != libraryTestUser || device != string(store.KindDevice) {
			t.Errorf("target %s/%s", user, device)
		}
		return run, nil
	})
	s := &Service{st: f.store, library: f.library, now: f.library.cfg.Now, interceptor: web.Interceptor(), writeTimeout: time.Minute, online: func(context.Context, string) (map[string]bool, error) {
		return map[string]bool{string(store.KindDevice): true}, nil
	}}
	mux := f.server.Config.Handler.(*http.ServeMux)
	s.Register(mux)
	s.RegisterSessionFilePreview(mux, web)
	return f
}

func declareTake(size int64) *pb.AttachmentTransferRequest {
	return &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_BeginUpload_{BeginUpload: &pb.AttachmentTransferRequest_BeginUpload{Kind: pb.LibraryItem_KIND_FILE, FileCount: 1, TotalBytes: size}}}
}

func takeChunk(offset int64, data string) *pb.AttachmentTransferRequest {
	return &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_WriteChunk_{WriteChunk: &pb.AttachmentTransferRequest_WriteChunk{Offset: offset, Data: []byte(data)}}}
}

func saveDeviceFile(ctx context.Context, f libraryFixture, path string) error {
	_, err := api.NewSessionFileServiceClient(f.client, f.server.URL).SaveSessionFileAsAttachment(ctx, connect.NewRequest(&pb.SaveSessionFileAsAttachmentRequest{SessionId: "session", Path: path}))
	return err
}

func assertTakeClean(t *testing.T, f libraryFixture) {
	t.Helper()
	for _, slots := range []*ledgerSlots{&f.library.downloads, &f.library.uploads} {
		wait.For(t, func() bool { slots.mu.Lock(); defer slots.mu.Unlock(); return slots.total == 0 })
	}
	f.library.disk.mu.Lock()
	reserved := f.library.disk.outstanding
	f.library.disk.mu.Unlock()
	entries, err := os.ReadDir(f.library.disk.path)
	libraryMust(t, err)
	items, err := f.store.ListAttachments(t.Context(), libraryTestUser, "session", nil, 10)
	libraryMust(t, err)
	usage, err := f.store.GetStorageUsage(t.Context(), libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if reserved != 0 || len(entries) != 0 || len(items) != 0 || usage.AttachmentBytes != 0 || usage.UploadBytes != 0 {
		t.Fatalf("reserved %d, spool %v, items %v, usage %v", reserved, entries, items, usage)
	}
}

func TestSessionFileTransferCancel(t *testing.T) {
	started, stopped := make(chan struct{}, 1), make(chan struct{}, 1)
	f := fileTransferFixture(t, 100, func(ctx context.Context, o *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
		defer closeRead()
		if _, ok := ctx.Deadline(); ok {
			t.Error("unexpected absolute deadline")
		}
		for _, req := range []*pb.AttachmentTransferRequest{declareTake(8), takeChunk(0, "half")} {
			if reply := step(ctx, req, wire.DefaultMaxFragmentBytes, func() {}); reply.GetOk() == nil {
				t.Errorf("step: %v", reply)
			}
		}
		started <- struct{}{}
		<-ctx.Done()
		stopped <- struct{}{}
		return nil, ctx.Err()
	})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- saveDeviceFile(ctx, f, "file") }()
	wait.Recv(t, started)
	cancel()
	if err := wait.Recv(t, done); connect.CodeOf(err) != connect.CodeCanceled {
		t.Fatal(err)
	}
	wait.Recv(t, stopped)
	assertTakeClean(t, f)

	req, err := http.NewRequestWithContext(wait.Ctx(t), http.MethodGet, f.server.URL+takeURL+"file", nil)
	libraryMust(t, err)
	res, err := f.client.Do(req)
	libraryMust(t, err)
	wait.Recv(t, started)
	data := make([]byte, 4)
	_, err = io.ReadFull(res.Body, data)
	libraryMust(t, err)
	if string(data) != "half" || res.ContentLength != 8 {
		t.Fatal(res.Header, data)
	}
	libraryMust(t, res.Body.Close())
	wait.Recv(t, stopped)
	assertTakeClean(t, f)
}

func TestSessionFileTransferFailures(t *testing.T) {
	f := fileTransferFixture(t, 8, func(ctx context.Context, o *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
		defer closeRead()
		send := func(r *pb.AttachmentTransferRequest) { step(ctx, r, wire.DefaultMaxFragmentBytes, func() {}) }
		code := pb.AttachmentDeviceError_CODE_REFUSED
		switch o.GetTakeFile().Path {
		case "busy":
			return nil, gateway.ErrLibraryBusy
		case "stall":
			return nil, context.DeadlineExceeded
		case "gone":
			return nil, gateway.ErrNoRoute
		case "denied":
			code = pb.AttachmentDeviceError_CODE_PERMISSION_DENIED
		case "special":
			code = pb.AttachmentDeviceError_CODE_NOT_REGULAR
		case "large":
			send(declareTake(store.MaxLibraryFileBytes + 1))
		case "quota":
			send(declareTake(9))
		case "changed", "late":
			send(declareTake(8))
			if o.GetTakeFile().Path == "late" {
				send(takeChunk(0, "half"))
				send(takeChunk(4, "last"))
			} else {
				send(takeChunk(0, "halflast"))
			}
			code = pb.AttachmentDeviceError_CODE_CHANGED
		case "wrong-result":
			for _, r := range []*pb.AttachmentTransferRequest{declareTake(8), takeChunk(0, "half"), takeChunk(4, "last")} {
				if reply := step(ctx, r, wire.DefaultMaxFragmentBytes, func() {}); reply.GetOk() == nil {
					t.Errorf("step: %v", reply)
				}
			}
			// All bytes arrived and the daemon reported success for the wrong operation.
			return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Uploaded_{Uploaded: &pb.AttachmentTransferResult_Uploaded{}}}, nil
		case "gap":
			send(declareTake(8))
			send(takeChunk(1, "wrong"))
		case "short":
			send(declareTake(8))
			return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Taken_{Taken: &pb.AttachmentTransferResult_Taken{}}}, nil
		default:
			t.Errorf("unexpected path %s", o.GetTakeFile().Path)
		}
		return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Error{Error: &pb.AttachmentDeviceError{Code: code}}}, nil
	})
	for _, tc := range []struct {
		path   string
		status int
		code   connect.Code
		reason string
	}{
		{"../bad", 400, connect.CodeInvalidArgument, "FILES_INVALID_PATH"},
		{"busy", 429, connect.CodeResourceExhausted, "FILES_BUSY"},
		{"gone", 503, connect.CodeUnavailable, "FILES_DEVICE_OFFLINE"},
		{"stall", 503, connect.CodeUnavailable, "FILES_TIMEOUT"},
		{"denied", 403, connect.CodePermissionDenied, "FILES_PERMISSION_DENIED"},
		{"special", 415, connect.CodeInvalidArgument, "FILES_NOT_REGULAR"},
		{"large", 413, connect.CodeResourceExhausted, "FILES_TOO_LARGE"},
		{"changed", 409, connect.CodeAborted, "FILES_CHANGED"},
		{"gap", 500, connect.CodeInternal, "INTERNAL"},
		{"short", 500, connect.CodeInternal, "INTERNAL"},
	} {
		_, h := f.request(t, http.MethodGet, takeURL+tc.path, nil, tc.status)
		if h.Get(libraryErrorReason) != tc.reason {
			t.Fatal(tc.path, h)
		}
		libraryReason(t, saveDeviceFile(t.Context(), f, tc.path), tc.code, tc.reason)
	}
	libraryReason(t, saveDeviceFile(t.Context(), f, "quota"), connect.CodeResourceExhausted, "STORAGE_FULL")
	for _, tc := range []struct {
		path   string
		code   connect.Code
		reason string
	}{
		{"late", connect.CodeAborted, "FILES_CHANGED"},
		{"wrong-result", connect.CodeInternal, "INTERNAL"},
	} {
		libraryReason(t, saveDeviceFile(t.Context(), f, tc.path), tc.code, tc.reason)
		assertTakeClean(t, f)
		res, err := f.client.Get(f.server.URL + takeURL + tc.path)
		libraryMust(t, err)
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 || !errors.Is(err, io.ErrUnexpectedEOF) || string(data) != "half" {
			t.Fatalf("%s interrupted download: %s %q %v", tc.path, res.Status, data, err)
		}
		assertTakeClean(t, f)
	}
	for range maxLibraryDownloadsPerUser {
		if !f.library.downloads.take(libraryTestUser) {
			t.Fatal("missing download slot")
		}
		defer f.library.downloads.release(libraryTestUser)
	}
	if _, h := f.request(t, http.MethodGet, takeURL+"unreachable", nil, 429); h.Get(libraryErrorReason) != "FILES_BUSY" {
		t.Fatal(h)
	}
	for range store.MaxLibraryUploads {
		if !f.library.uploads.take(libraryTestUser) {
			t.Fatal("missing upload slot")
		}
		defer f.library.uploads.release(libraryTestUser)
	}
	libraryReason(t, saveDeviceFile(t.Context(), f, "unreachable"), connect.CodeResourceExhausted, "TOO_MANY_UPLOADS")
}

type pausedFileStore struct {
	objstore.Store
	started chan struct{}
}

func (p pausedFileStore) Put(ctx context.Context, _ string, body io.Reader, _ int64) error {
	if _, err := io.Copy(io.Discard, body); err != nil {
		return err
	}
	close(p.started)
	<-ctx.Done()
	return ctx.Err()
}

func TestSessionFileCancelDuringPublication(t *testing.T) {
	f := fileTransferFixture(t, 100, func(ctx context.Context, o *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
		defer closeRead()
		for _, req := range []*pb.AttachmentTransferRequest{declareTake(4), takeChunk(0, "data")} {
			if reply := step(ctx, req, wire.DefaultMaxFragmentBytes, func() {}); reply.GetOk() == nil {
				t.Errorf("step: %v", reply)
			}
		}
		return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Taken_{Taken: &pb.AttachmentTransferResult_Taken{}}}, nil
	})
	started := make(chan struct{})
	f.library.cfg.Objects = pausedFileStore{Store: f.library.cfg.Objects, started: started}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- saveDeviceFile(ctx, f, "file") }()
	wait.Recv(t, started)
	cancel()
	if err := wait.Recv(t, done); connect.CodeOf(err) != connect.CodeCanceled {
		t.Fatal(err)
	}
	assertTakeClean(t, f)
}

func TestSessionFileSaveMatchesBrowserUpload(t *testing.T) {
	f := fileTransferFixture(t, 8, func(ctx context.Context, o *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
		defer closeRead()
		data := "data"
		if o.GetTakeFile().Path == "empty/same" {
			data = ""
		}
		if step(ctx, declareTake(int64(len(data))), wire.DefaultMaxFragmentBytes, nil).GetOk() == nil {
			return nil, ctx.Err()
		}
		if data != "" {
			if reply := step(ctx, takeChunk(0, data), wire.DefaultMaxFragmentBytes, nil); reply.GetOk() == nil {
				t.Errorf("chunk refused: %v", reply)
			}
		}
		return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Taken_{Taken: &pb.AttachmentTransferResult_Taken{}}}, nil
	})
	var changes atomic.Int32
	f.library.cfg.StorageChanged = func(user string) {
		if user != libraryTestUser {
			t.Errorf("notified wrong user %q", user)
		}
		changes.Add(1)
	}
	for i, data := range []string{"data", ""} {
		path := "same"
		if data == "" {
			path = "empty/same"
		}
		f.request(t, http.MethodPut, "/v1/sessions/session/attachments/files?name=same", strings.NewReader(data), http.StatusCreated)
		libraryMust(t, saveDeviceFile(t.Context(), f, path))
		items, err := f.store.ListAttachments(t.Context(), libraryTestUser, "session", nil, 10)
		libraryMust(t, err)
		if len(items) != 2*(i+1) || changes.Load() != 2 {
			t.Fatalf("after %s: %v, %d storage changes", path, items, changes.Load())
		}
		for _, item := range items {
			if item.Name != "same" || item.Source != "user" || item.Version != 1 || len(item.Versions) != 1 {
				t.Fatal(item)
			}
		}
	}
	libraryReason(t, saveDeviceFile(t.Context(), f, "same"), connect.CodeResourceExhausted, "STORAGE_FULL")
	usage, err := f.store.GetStorageUsage(t.Context(), libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if usage.AttachmentBytes != 8 || changes.Load() != 2 {
		t.Fatalf("usage %v, %d storage changes", usage, changes.Load())
	}
}

func TestDraftAttachmentActivity(t *testing.T) {
	ctx := t.Context()
	f := fileTransferFixture(t, 1024, func(ctx context.Context, _ *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
		defer closeRead()
		if reply := step(ctx, declareTake(0), wire.DefaultMaxFragmentBytes, nil); reply.GetOk() == nil {
			t.Errorf("empty file refused: %v", reply)
		}
		return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Taken_{Taken: &pb.AttachmentTransferResult_Taken{}}}, nil
	})
	_, err := f.store.CreateSession(ctx, store.Session{ID: "draft", Draft: true, ProjectID: "project", UserID: libraryTestUser, DeviceID: string(store.KindDevice), ClaudeSessionID: "draft-cli", Model: "model", StartDirectory: "/work", CreatedAt: f.now.Load()}, 10)
	libraryMust(t, err)
	activity := func(want int64) {
		t.Helper()
		s, err := f.store.GetDraftSession(ctx, libraryTestUser, "project", f.now.Load())
		libraryMust(t, err)
		if s.LastActivityAt != want {
			t.Fatalf("draft activity %d, want %d", s.LastActivityAt, want)
		}
	}
	uploaded := f.now.Add(100)
	f.request(t, http.MethodPut, "/v1/sessions/draft/attachments/files?name=data", strings.NewReader("abc"), http.StatusCreated)
	activity(uploaded)
	saved := f.now.Add(100)
	_, err = api.NewSessionFileServiceClient(f.client, f.server.URL).SaveSessionFileAsAttachment(ctx, connect.NewRequest(&pb.SaveSessionFileAsAttachmentRequest{SessionId: "draft", Path: "empty"}))
	libraryMust(t, err)
	activity(saved)
	library := api.NewLibraryServiceClient(f.client, f.server.URL)
	f.now.Add(100)
	folder, err := library.CreateFolderUpload(ctx, connect.NewRequest(&pb.CreateFolderUploadRequest{AttachmentSessionId: new("draft"), Name: "docs", Files: []*pb.CreateFolderUploadRequest_File{{Path: "doc", SizeBytes: 3}}}))
	libraryMust(t, err)
	id := folder.Msg.UploadId
	f.request(t, http.MethodPut, "/v1/library/uploads/"+id+"/files?path=doc", strings.NewReader("abc"), http.StatusNoContent)
	activity(saved)
	committed := f.now.Add(100)
	for range 2 {
		_, err = library.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: id}))
		libraryMust(t, err)
		activity(committed)
		f.now.Add(100)
	}
}
