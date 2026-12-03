package webapi

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/protobuf/encoding/protojson"
)

func libraryRawRequest(t *testing.T, f libraryFixture, method, path, headers string, useCookie bool) (net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", f.server.Listener.Addr().String(), wait.Timeout)
	libraryMust(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	libraryMust(t, conn.SetDeadline(time.Now().Add(wait.Timeout)))
	if useCookie {
		headers += fmt.Sprintf("Cookie: %s=%s\r\n", auth.SessionCookie, f.token)
	}
	_, err = fmt.Fprintf(conn, "%s %s HTTP/1.1\r\nHost: %s\r\n%s\r\n", method, path, f.server.Listener.Addr(), headers)
	libraryMust(t, err)
	return conn, bufio.NewReader(conn)
}

func libraryRawStatus(t *testing.T, r *bufio.Reader, method string, code int, reason string) *http.Response {
	t.Helper()
	res, err := http.ReadResponse(r, &http.Request{Method: method})
	libraryMust(t, err)
	if res.StatusCode != code || res.Header.Get(libraryErrorReason) != reason {
		res.Body.Close()
		t.Fatalf("%s response = %d %q, want %d %q", method, res.StatusCode, res.Header.Get(libraryErrorReason), code, reason)
	}
	return res
}

func libraryReason(t *testing.T, err error, code connect.Code, reason string) {
	t.Helper()
	var rpc *connect.Error
	if !errors.As(err, &rpc) || rpc.Code() != code {
		t.Fatalf("RPC error = %v, want %s/%s", err, code, reason)
	}
	for _, detail := range rpc.Details() {
		data, e := detail.Value()
		libraryMust(t, e)
		if info, ok := data.(*errdetails.ErrorInfo); ok && info.Domain == errorDomain && info.Reason == reason {
			return
		}
	}
	t.Fatalf("RPC error = %v without reason %s", err, reason)
}

func TestLibraryManifestAdmission(t *testing.T) {
	f := newLibraryFixture(t, nil, 10, nil)
	path := circusv1connect.LibraryServiceCreateFolderUploadProcedure
	headers := "Content-Length: 2000000\r\nContent-Type: application/json\r\nExpect: 100-continue\r\n"
	_, reader := libraryRawRequest(t, f, http.MethodPost, path, headers, false)
	libraryRawStatus(t, reader, http.MethodPost, http.StatusUnauthorized, "").Body.Close()
	_, reader = libraryRawRequest(t, f, http.MethodPost, path, headers+"Origin: https://elsewhere.example\r\n", true)
	libraryRawStatus(t, reader, http.MethodPost, http.StatusForbidden, "").Body.Close()

	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	request := connect.NewRequest(&pb.CreateFolderUploadRequest{Name: "one", Files: []*pb.CreateFolderUploadRequest_File{{Path: "x"}}})
	conn, reader := libraryRawRequest(t, f, http.MethodPost, path, headers, true)
	libraryRawStatus(t, reader, http.MethodPost, http.StatusContinue, "").Body.Close()
	_, err := api.CreateFolderUpload(wait.Ctx(t), request)
	libraryReason(t, err, connect.CodeResourceExhausted, "TOO_MANY_UPLOADS")
	libraryMust(t, conn.Close())
	wait.For(t, func() bool {
		if f.library.manifests.take(libraryTestUser) {
			f.library.manifests.release(libraryTestUser)
			return true
		}
		return false
	})
	for i := range maxLibraryManifests {
		if !f.library.manifests.take(fmt.Sprintf("other-%d", i)) {
			t.Fatal("global manifest slot unavailable")
		}
	}
	_, err = api.CreateFolderUpload(wait.Ctx(t), request)
	libraryReason(t, err, connect.CodeResourceExhausted, ledgerBusy)
	for i := range maxLibraryManifests {
		f.library.manifests.release(fmt.Sprintf("other-%d", i))
	}
	_, err = api.CreateFolderUpload(wait.Ctx(t), request)
	libraryMust(t, err)
}

func TestLibraryManifestCodecBounds(t *testing.T) {
	const count = store.MaxLibraryFiles + 1
	for _, tt := range []struct {
		codec libraryManifestCodec
		data  []byte
	}{
		{"proto", bytes.Repeat([]byte{0x12, 0x00}, count)},
		{"json", []byte(`{"files":[` + strings.Repeat(`{},`, count-1) + `{}]}`)},
	} {
		var msg pb.CreateFolderUploadRequest
		err := tt.codec.Unmarshal(tt.data, &msg)
		if err != nil || len(msg.GetFiles()) != count || msg.GetFiles()[0] != nil {
			t.Fatalf("%s manifest did not reach validation as a count-only message, files=%d error=%v",
				tt.codec, len(msg.GetFiles()), err)
		}
	}
	f := newLibraryFixture(t, nil, 10, nil)
	file := &pb.CreateFolderUploadRequest_File{Path: "x"}
	files := make([]*pb.CreateFolderUploadRequest_File, count)
	for i := range files {
		files[i] = file
	}
	for _, option := range [][]connect.ClientOption{nil, {connect.WithProtoJSON()}} {
		api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL, option...)
		_, err := api.CreateFolderUpload(wait.Ctx(t), connect.NewRequest(&pb.CreateFolderUploadRequest{Name: "folder", Files: files}))
		var rpc *connect.Error
		if !errors.As(err, &rpc) || rpc.Code() != connect.CodeInvalidArgument || len(rpc.Details()) != 1 {
			t.Fatalf("manifest count error = %v", err)
		}
		detail, err := rpc.Details()[0].Value()
		libraryMust(t, err)
		bad, ok := detail.(*errdetails.BadRequest)
		if !ok || len(bad.GetFieldViolations()) != 1 || bad.GetFieldViolations()[0].GetField() != "files" {
			t.Fatalf("manifest count violation = %v, want files", detail)
		}
	}
}

func TestLibraryUploadRefusalClosesUnreadHTTP1(t *testing.T) {
	f := newLibraryFixture(t, nil, 8, nil, func(l *Library) { l.uploadStall = 100 * time.Millisecond })
	for _, tc := range []struct {
		size, status int
		reason       string
	}{{9, http.StatusRequestEntityTooLarge, "STORAGE_FULL"}, {1, http.StatusBadRequest, ""}} {
		conn, reader := libraryRawRequest(t, f, http.MethodPut, "/v1/library/files?name=x", fmt.Sprintf("Content-Length: %d\r\n", tc.size), true)
		res := libraryRawStatus(t, reader, http.MethodPut, tc.status, tc.reason)
		_, err := io.Copy(io.Discard, res.Body)
		libraryMust(t, err)
		libraryMust(t, res.Body.Close())
		libraryMust(t, conn.SetReadDeadline(time.Now().Add(3*time.Second)))
		if _, err := reader.ReadByte(); !errors.Is(err, io.EOF) {
			t.Fatalf("connection after refusing %d bytes = %v, want EOF", tc.size, err)
		}
	}
}

type libraryErrorStore struct {
	store.Store
	err error
}

func (s libraryErrorStore) CheckLibraryFileQuota(context.Context, string, int64, int64, int64) error {
	return s.err
}

func (s libraryErrorStore) Tx(ctx context.Context, f func(context.Context, store.Ops) error) error {
	if s.err == nil {
		return s.Store.Tx(ctx, f)
	}
	return s.err
}

func TestLibraryRefusalReasons(t *testing.T) {
	f := newLibraryFixture(t, nil, 8, nil)
	_, reader := libraryRawRequest(t, f, http.MethodPut, "/v1/library/files?name=x",
		"Content-Length: 2147483649\r\nExpect: 100-continue\r\n", true)
	libraryRawStatus(t, reader, http.MethodPut, http.StatusRequestEntityTooLarge, "FILE_TOO_LARGE").Body.Close()
	for _, tc := range []struct {
		err    error
		reason string
		status int
	}{
		{store.ErrStorageFull, "STORAGE_FULL", http.StatusRequestEntityTooLarge},
		{store.ErrLibraryUploadLimit, "TOO_MANY_UPLOADS", http.StatusTooManyRequests},
		{store.ErrLibraryItemLimit, "TOO_MANY_ITEMS", http.StatusConflict},
		{store.ErrDiskFull, "DISK_FULL", http.StatusInsufficientStorage},
		{store.ErrBusy, ledgerBusy, http.StatusServiceUnavailable},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			f := newLibraryFixture(t, nil, 8, func(st store.Store) store.Store { return libraryErrorStore{Store: st, err: tc.err} })
			api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
			_, err := api.CreateFolderUpload(wait.Ctx(t), connect.NewRequest(&pb.CreateFolderUploadRequest{Name: "folder",
				Files: []*pb.CreateFolderUploadRequest_File{{Path: "x"}}}))
			libraryReason(t, err, connect.CodeResourceExhausted, tc.reason)
			_, header := f.request(t, http.MethodPut, "/v1/library/files?name=x", strings.NewReader("x"), tc.status)
			want := tc.reason
			if tc.err == store.ErrBusy {
				want = ""
			}
			if header.Get(libraryErrorReason) != want {
				t.Fatalf("HTTP reason = %q, want %q", header.Get(libraryErrorReason), want)
			}
		})
	}
}

type libraryFullStore struct{ objstore.Store }

func (l libraryFullStore) Put(context.Context, string, io.Reader, int64) error {
	return &os.PathError{Op: "write", Path: "object", Err: syscall.ENOSPC}
}

func TestLibraryDiskAdmissionAndPublish(t *testing.T) {
	f := newLibraryFixture(t, nil, 100, nil, func(l *Library) {
		l.cfg.SpoolDir = l.cfg.SpoolDir + "/missing"
		l.disk.free = func(string) (int64, error) { return l.disk.reserve + librarySpoolOverhead + 8, nil }
	})
	_, r := libraryRawRequest(t, f, http.MethodPut, "/v1/library/files?name=x", "Content-Length: 9\r\nExpect: 100-continue\r\n", true)
	libraryRawStatus(t, r, http.MethodPut, http.StatusInsufficientStorage, "DISK_FULL").Body.Close()
	local := f.library.cfg.Objects.(*objstore.Local)
	clean := func() {
		t.Helper()
		pending, err := os.ReadDir(local.StagingDir())
		libraryMust(t, err)
		if len(pending) != 0 {
			t.Fatalf("left %d unpublished files", len(pending))
		}
	}
	reservation, err := f.library.disk.admit(8)
	libraryMust(t, err)
	_, r = libraryRawRequest(t, f, http.MethodPut, "/v1/library/files?name=x", "Content-Length: 1\r\nExpect: 100-continue\r\n", true)
	libraryRawStatus(t, r, http.MethodPut, http.StatusInsufficientStorage, "DISK_FULL").Body.Close()
	reservation.release(reservation.remaining)
	clean()
	payload, _ := f.request(t, http.MethodPut, "/v1/library/files?name=x", strings.NewReader("12345678"), http.StatusCreated)
	var item pb.LibraryItem
	libraryMust(t, protojson.Unmarshal(payload, &item))
	got, _ := f.request(t, http.MethodGet, "/v1/library/items/"+item.GetItemId(), nil, http.StatusOK)
	if string(got) != "12345678" {
		t.Fatalf("renamed stage returned %q", got)
	}
	clean()
	other := newLibraryFixture(t, libraryFullStore{Store: local}, 100, nil)
	_, headers := other.request(t, http.MethodPut, "/v1/library/files?name=x", strings.NewReader("abc"), http.StatusInsufficientStorage)
	if headers.Get(libraryErrorReason) != "DISK_FULL" {
		t.Fatalf("ENOSPC reason = %q", headers.Get(libraryErrorReason))
	}
	usage, err := other.store.GetStorageUsage(t.Context(), libraryTestUser, other.now.Load())
	libraryMust(t, err)
	if usage.FileBytes != 0 {
		t.Fatalf("failed publication charged the user: %v", usage)
	}
}

type libraryReadBody struct {
	io.Reader
	closed chan struct{}
}

func (r libraryReadBody) Close() error { close(r.closed); return nil }

type libraryReadStore struct {
	objstore.Store
	open    func(context.Context, string) (io.ReadCloser, error)
	deleted atomic.Int32
}

func (s *libraryReadStore) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	return s.open(ctx, key)
}
func (s *libraryReadStore) Delete(context.Context, string) error { s.deleted.Add(1); return nil }

func seedLibraryRead(t *testing.T, f libraryFixture, size int64) store.LibraryObject {
	t.Helper()
	v := store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{UserID: libraryTestUser, SHA256: strings.Repeat("a", 64)},
		Size: size, StoredSize: size, Encoding: store.LibraryRaw}
	_, err := f.store.StageLibraryObject(t.Context(), v, f.now.Load())
	libraryMust(t, err)
	libraryMust(t, f.store.CreateLibraryFile(t.Context(), store.LibraryItem{ID: "lib_file", UserID: v.UserID, SHA256: v.SHA256,
		Name: "x", Kind: store.LibraryFile, FileCount: 1, Size: size, CreatedAt: f.now.Load()}, 100<<20))
	return v
}

func TestLibraryDownloadPin(t *testing.T) {
	release, reading, closed := make(chan struct{}), make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	objects := &libraryReadStore{open: func(ctx context.Context, _ string) (io.ReadCloser, error) {
		return libraryReadBody{Reader: libraryReadFunc(func(p []byte) (int, error) {
			close(reading)
			select {
			case <-release:
				return copy(p, "x"), io.EOF
			case <-ctx.Done():
				return 0, ctx.Err()
			}
		}), closed: closed}, nil
	}}
	f := newLibraryFixture(t, objects, 100<<20, nil)
	v := seedLibraryRead(t, f, 1)
	done := make(chan error, 1)
	go func() {
		res, err := f.client.Get(f.server.URL + "/v1/library/items/lib_file")
		if err == nil {
			var payload []byte
			payload, err = io.ReadAll(res.Body)
			res.Body.Close()
			if string(payload) != "x" {
				err = fmt.Errorf("download bytes = %q", payload)
			}
		}
		done <- err
	}()
	wait.Recv(t, reading)
	_, err := f.store.DeleteLibraryItem(t.Context(), libraryTestUser, "lib_file", f.now.Load())
	libraryMust(t, err)
	f.now.Add(store.LibraryObjectGrace.Milliseconds())
	libraryMust(t, f.library.Sweep(t.Context()))
	if objects.deleted.Load() != 0 {
		t.Fatal("GC removed a pinned object")
	}
	keys, err := f.store.ListLibraryObjectDeletions(t.Context(), f.now.Load(), 10)
	libraryMust(t, err)
	if len(keys) != 0 {
		t.Fatalf("pinned object is already due for retry: %v", keys)
	}
	close(release)
	libraryMust(t, wait.Recv(t, done))
	wait.Recv(t, closed)
	wait.For(t, func() bool {
		f.library.pinsMu.Lock()
		defer f.library.pinsMu.Unlock()
		return f.library.pins[v.LibraryObjectKey] == 0
	})
	f.now.Add(time.Minute.Milliseconds())
	libraryMust(t, f.library.Sweep(t.Context()))
	if objects.deleted.Load() != 1 {
		t.Fatal("unpin did not allow GC")
	}
}

type libraryReadFunc func([]byte) (int, error)

func (f libraryReadFunc) Read(p []byte) (int, error) { return f(p) }

func TestLibraryDownloadAdmissionAndStall(t *testing.T) {
	const size = 32 << 20
	closed := make(chan struct{})
	objects := &libraryReadStore{open: func(context.Context, string) (io.ReadCloser, error) {
		zeroes := libraryReadFunc(func(p []byte) (int, error) { clear(p); return len(p), nil })
		return libraryReadBody{Reader: io.LimitReader(zeroes, size), closed: closed}, nil
	}}
	f := newLibraryFixture(t, objects, 100<<20, nil, func(l *Library) {
		l.downloadStall = 100 * time.Millisecond
	})
	v := seedLibraryRead(t, f, size)
	path := "/v1/library/items/lib_file"
	for range maxLibraryDownloadsPerUser {
		if !f.library.downloads.take(libraryTestUser) {
			t.Fatal("download user slot unavailable")
		}
	}
	_, header := f.request(t, http.MethodGet, "/v1/library/items/lib_file", nil, http.StatusTooManyRequests)
	if header.Get(libraryErrorReason) != "TOO_MANY_DOWNLOADS" {
		t.Fatalf("download reason = %q", header.Get(libraryErrorReason))
	}
	for range maxLibraryDownloadsPerUser {
		f.library.downloads.release(libraryTestUser)
	}
	for i := range maxLibraryDownloads {
		if !f.library.downloads.take(fmt.Sprintf("other-%d", i)) {
			t.Fatal("download global slot unavailable")
		}
	}
	f.request(t, http.MethodGet, "/v1/library/items/lib_file", nil, http.StatusTooManyRequests)
	for i := range maxLibraryDownloads {
		f.library.downloads.release(fmt.Sprintf("other-%d", i))
	}
	_, r := libraryRawRequest(t, f, http.MethodGet, path, "", true)
	libraryRawStatus(t, r, http.MethodGet, http.StatusOK, "")
	wait.Recv(t, closed) // The peer reads no further, and the object closes.
	wait.For(t, func() bool {
		f.library.pinsMu.Lock()
		defer f.library.pinsMu.Unlock()
		f.library.downloads.mu.Lock()
		defer f.library.downloads.mu.Unlock()
		return f.library.pins[v.LibraryObjectKey] == 0 && f.library.downloads.total == 0
	})
}

func TestLibraryZipOpensFirstAndSetsTime(t *testing.T) {
	var broken atomic.Bool
	broken.Store(true)
	objects := &libraryReadStore{open: func(context.Context, string) (io.ReadCloser, error) {
		if broken.Load() {
			return nil, objstore.ErrUnavailable
		}
		return io.NopCloser(strings.NewReader("x")), nil
	}}
	f := newLibraryFixture(t, objects, 100<<20, nil)
	v := seedLibraryRead(t, f, 1)
	now := f.now.Load()
	up := store.LibraryUpload{ID: "upl_folder", UserID: v.UserID, Name: "folder", ExpiresAt: now + 1000,
		Files: []store.LibraryFileSpec{{Path: "a/x", Size: 1}}}
	libraryMust(t, f.store.CreateLibraryUpload(t.Context(), up, 10, now))
	libraryMust(t, f.store.SetLibraryUploadFile(t.Context(), v.UserID, up.ID, "a/x", v.SHA256, 1, now))
	_, err := f.store.CommitLibraryUpload(t.Context(), v.UserID, up.ID, "lib_folder", now)
	libraryMust(t, err)
	f.request(t, http.MethodGet, "/v1/library/items/lib_folder/zip", nil, http.StatusServiceUnavailable)
	broken.Store(false)
	data, _ := f.request(t, http.MethodGet, "/v1/library/items/lib_folder/zip", nil, http.StatusOK)
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	libraryMust(t, err)
	if len(archive.File) != 1 || archive.File[0].Modified.Unix() != time.UnixMilli(now).Unix() {
		t.Fatalf("ZIP modification time: %v", archive.File)
	}
}

func TestLibrarySweepDrainsBatchesAndExpiresIdle(t *testing.T) {
	objects := &libraryReadStore{}
	var changed atomic.Int32
	f := newLibraryFixture(t, objects, 100<<20, nil, func(l *Library) {
		l.cfg.StorageChanged = func(string) { changed.Add(1) }
	})
	now := f.now.Load()
	for i := range 260 {
		_, err := f.store.StageLibraryObject(t.Context(), store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{
			UserID: libraryTestUser, SHA256: fmt.Sprintf("%064x", i)}, Encoding: store.LibraryRaw}, now)
		libraryMust(t, err)
	}
	up := store.LibraryUpload{ID: "upl_idle", UserID: libraryTestUser, Name: "idle", ExpiresAt: now + (24 * time.Hour).Milliseconds(),
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}
	libraryMust(t, f.store.CreateLibraryUpload(t.Context(), up, 10, now))
	f.now.Add(store.LibraryUploadIdle.Milliseconds())
	libraryMust(t, f.library.Sweep(wait.Ctx(t)))
	usage, err := f.store.GetStorageUsage(t.Context(), libraryTestUser, f.now.Load())
	libraryMust(t, err)
	if changed.Load() != 1 || usage.UploadBytes != 0 || objects.deleted.Load() != 260 {
		t.Fatalf("sweep changed=%d usage=%v deleted=%d", changed.Load(), usage, objects.deleted.Load())
	}
}

type libraryWaitingTx struct {
	store.Store
	entered, continueTx chan struct{}
}

func (s libraryWaitingTx) Tx(ctx context.Context, fn func(context.Context, store.Ops) error) error {
	close(s.entered)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.continueTx:
		return s.Store.Tx(ctx, fn)
	}
}

func TestLibraryCommitChecksExpiryAfterWaitingForWriter(t *testing.T) {
	entered, continueTx := make(chan struct{}), make(chan struct{})
	f := newLibraryFixture(t, nil, 10, func(s store.Store) store.Store {
		return libraryWaitingTx{Store: s, entered: entered, continueTx: continueTx}
	})
	now := f.now.Load()
	v := seedLibraryRead(t, f, 1)
	up := store.LibraryUpload{ID: "upl_wait", UserID: v.UserID, Name: "folder", ExpiresAt: now + 1000,
		Files: []store.LibraryFileSpec{{Path: "x", Size: 1}}}
	libraryMust(t, f.store.CreateLibraryUpload(t.Context(), up, 10, now))
	libraryMust(t, f.store.SetLibraryUploadFile(t.Context(), v.UserID, up.ID, "x", v.SHA256, 1, now))
	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	result := make(chan error, 1)
	ctx := wait.Ctx(t)
	go func() {
		_, err := api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: up.ID}))
		result <- err
	}()
	wait.Recv(t, entered)
	f.now.Add(1000)
	close(continueTx)
	if err := wait.Recv(t, result); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("commit after expiry = %v", err)
	}
}

func TestLibrarySweepReplaysPhysicalDeletesAfterRestart(t *testing.T) {
	for _, alreadyDeleted := range []bool{false, true} {
		t.Run(fmt.Sprint(alreadyDeleted), func(t *testing.T) {
			ctx := t.Context()
			path := sqlitetest.Path(t)
			st, err := sqlite.Open(ctx, path, sqlite.Options{})
			libraryMust(t, err)
			now := time.Now()
			libraryMust(t, st.CreateUser(ctx, store.User{ID: libraryTestUser, Name: libraryTestUser, CreatedAt: now.UnixMilli()}))
			objects, err := objstore.OpenLocal(t.TempDir())
			libraryMust(t, err)
			defer objects.Close()
			obj := store.LibraryObject{LibraryObjectKey: store.LibraryObjectKey{UserID: libraryTestUser, SHA256: strings.Repeat("a", 64)},
				Size: 1, StoredSize: 1, Encoding: store.LibraryRaw}
			key := objstore.Key(obj.UserID, obj.SHA256)
			_, err = st.StageLibraryObject(ctx, obj, now.UnixMilli())
			libraryMust(t, err)
			libraryMust(t, objects.Put(ctx, key, strings.NewReader("x"), 1))
			libraryMust(t, st.QueueLibraryObjectDeletion(ctx, obj.LibraryObjectKey, now.UnixMilli()))
			if alreadyDeleted {
				libraryMust(t, objects.Delete(ctx, key))
			}
			libraryMust(t, st.Close())
			st, err = sqlite.Open(ctx, path, sqlite.Options{})
			libraryMust(t, err)
			defer st.Close()
			now = now.Add(store.LibraryObjectGrace)
			l := NewLibrary(LibraryConfig{Store: st, Objects: objects, Logger: slog.New(slog.DiscardHandler), Now: func() time.Time { return now }})
			libraryMust(t, l.Sweep(ctx))
			pending, err := st.HasLibraryObjectDeletion(ctx, obj.LibraryObjectKey)
			libraryMust(t, err)
			file, err := objects.Get(ctx, key)
			if file != nil {
				file.Close()
			}
			if pending || !errors.Is(err, objstore.ErrNotFound) {
				t.Fatalf("delete replay left pending=%v, object error=%v", pending, err)
			}
		})
	}
}
