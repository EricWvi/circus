package webapi

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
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
	"github.com/johannesboyne/gofakes3"
	"github.com/johannesboyne/gofakes3/backend/s3mem"
	"github.com/klauspost/compress/zstd"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/protobuf/encoding/protojson"
)

const libraryTestUser = "library-user"

type libraryFixture struct {
	library *Library
	store   store.Store
	now     *atomic.Int64
	server  *httptest.Server
	client  *http.Client
	token   string
}

func libraryMust(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func newLibraryFixture(t *testing.T, objects objstore.Store, quota int64, wrapStore func(store.Store) store.Store, options ...func(*Library)) libraryFixture {
	t.Helper()
	st, err := sqlite.Open(t.Context(), sqlitetest.Path(t), sqlite.Options{})
	libraryMust(t, err)
	t.Cleanup(func() { _ = st.Close() })
	var now atomic.Int64
	now.Store(time.Now().UnixMilli())
	currentTime := func() time.Time { return time.UnixMilli(now.Load()) }
	libraryMust(t, st.CreateUser(t.Context(), store.User{ID: libraryTestUser, Email: "library@example.com", Role: store.RoleUser, CreatedAt: now.Load()}))
	token, err := auth.NewToken()
	libraryMust(t, err)
	libraryMust(t, st.CreateWebSession(t.Context(), store.WebSession{TokenHash: auth.HashToken(token), UserID: libraryTestUser,
		CreatedAt: now.Load(), LastUsedAt: now.Load(), ExpiresAt: now.Load() + time.Hour.Milliseconds()}))
	if objects == nil {
		local, err := objstore.OpenLocal(t.TempDir())
		libraryMust(t, err)
		t.Cleanup(func() { _ = local.Close() })
		objects = local
	}
	var backend store.Store = st
	if wrapStore != nil {
		backend = wrapStore(st)
	}
	library := NewLibrary(LibraryConfig{Store: backend, Objects: objects, SpoolDir: t.TempDir(), Quota: quota,
		Now: currentTime, Logger: slog.New(slog.DiscardHandler), StorageChanged: func(string) {}})
	for _, option := range options {
		option(library)
	}
	mux := http.NewServeMux()
	server := httptest.NewUnstartedServer(mux)
	t.Cleanup(server.Close)
	base := "http://" + server.Listener.Addr().String()
	webAuth, err := auth.NewWebService(t.Context(), backend, auth.WebConfig{
		DevInsecure: true, PublicURL: base, Now: currentTime, BcryptCost: bcrypt.MinCost,
	})
	libraryMust(t, err)
	library.Register(mux, webAuth)
	server.Start()
	client := server.Client()
	client.Jar, err = cookiejar.New(nil)
	libraryMust(t, err)
	client.Jar.SetCookies(&url.URL{Scheme: "http", Host: server.Listener.Addr().String()}, []*http.Cookie{
		{Name: auth.SessionCookie, Value: token, Path: "/"},
	})
	return libraryFixture{library: library, store: backend, now: &now, client: client, server: server, token: token}
}

func (f libraryFixture) request(t *testing.T, method, path string, body io.Reader, status int) ([]byte, http.Header) {
	t.Helper()
	req, err := http.NewRequestWithContext(wait.Ctx(t), method, f.server.URL+path, body)
	libraryMust(t, err)
	req.Header.Set("Origin", f.server.URL)
	resp, err := f.client.Do(req)
	libraryMust(t, err)
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	libraryMust(t, err)
	if resp.StatusCode != status {
		t.Fatalf("%s %s returned %d, want %d (%s)", method, path, resp.StatusCode, status, data)
	}
	return data, resp.Header
}

func TestLibraryS3RoundTrip(t *testing.T) {
	fake := s3mem.New()
	libraryMust(t, fake.CreateBucket("test-library"))
	var parts atomic.Int32
	s3 := gofakes3.New(fake).Server()
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("partNumber") {
			parts.Add(1)
		}
		s3.ServeHTTP(w, r)
	}))
	t.Cleanup(endpoint.Close)
	credentials := filepath.Join(t.TempDir(), "credentials.json")
	libraryMust(t, os.WriteFile(credentials, []byte(`{"access_key_id":"test-id","secret_access_key":"test-secret"}`), 0600))
	backend, err := objstore.OpenS3(wait.Ctx(t), objstore.S3Config{Endpoint: endpoint.URL, Bucket: "test-library",
		Region: "us-east-1", Prefix: "circus/test", PathStyle: true, CredentialsFile: credentials})
	libraryMust(t, err)
	t.Cleanup(func() { _ = backend.Close() })
	f := newLibraryFixture(t, backend, 20<<20, nil)
	body := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte("body"), (8<<20)/4)...)
	data, _ := f.request(t, http.MethodPut, "/v1/library/files?name=image.png", bytes.NewReader(body), http.StatusCreated)
	var item pb.LibraryItem
	libraryMust(t, protojson.Unmarshal(data, &item))
	if parts.Load() < 2 {
		t.Fatalf("large object made %d multipart requests", parts.Load())
	}
	key := objstore.Key(libraryTestUser, fmt.Sprintf("%x", sha256.Sum256(body)))
	var listing []string
	libraryMust(t, backend.List(t.Context(), "objects/"+libraryTestUser+"/", func(key string) error {
		listing = append(listing, key)
		return nil
	}))
	if len(listing) != 1 || listing[0] != key {
		t.Fatalf("S3 list = %v, want %q", listing, key)
	}
	path := "/v1/library/items/" + item.GetItemId()
	untrusted, err := http.NewRequestWithContext(wait.Ctx(t), http.MethodGet, f.server.URL+path, nil)
	libraryMust(t, err)
	untrusted.Header.Set("Origin", "https://elsewhere.example")
	rejected, err := f.client.Do(untrusted)
	libraryMust(t, err)
	rejected.Body.Close()
	if rejected.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin download status = %d", rejected.StatusCode)
	}
	got, headers := f.request(t, http.MethodGet, path, nil, http.StatusOK)
	if !bytes.Equal(got, body) || headers.Get("Content-Length") != strconv.Itoa(len(body)) {
		t.Fatalf("download length %d, headers %v", len(got), headers)
	}
	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	_, err = api.DeleteLibraryItem(t.Context(), connect.NewRequest(&pb.DeleteLibraryItemRequest{ItemId: item.GetItemId()}))
	libraryMust(t, err)
	f.request(t, http.MethodGet, path, nil, http.StatusNotFound)
	f.now.Add(store.LibraryObjectGrace.Milliseconds())
	libraryMust(t, f.library.Sweep(t.Context()))
	if r, err := backend.Get(t.Context(), key); !errors.Is(err, objstore.ErrNotFound) {
		if r != nil {
			r.Close()
		}
		t.Fatalf("physical S3 delete: %v", err)
	}
}

type libraryBlockedDelete struct {
	objstore.Store
	entered, proceed chan struct{}
}

func (b libraryBlockedDelete) Delete(ctx context.Context, key string) error {
	close(b.entered)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-b.proceed:
		return b.Store.Delete(ctx, key)
	}
}

func TestLibraryGCSerializesObjectReuse(t *testing.T) {
	local, err := objstore.OpenLocal(t.TempDir())
	libraryMust(t, err)
	t.Cleanup(func() { _ = local.Close() })
	block := libraryBlockedDelete{Store: local, entered: make(chan struct{}), proceed: make(chan struct{})}
	f := newLibraryFixture(t, block, 100, nil)
	ctx := wait.Ctx(t)
	data := "the same bytes"
	key := store.LibraryObjectKey{UserID: libraryTestUser, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(data)))}
	publish := func(id string) error {
		return f.library.publish(ctx, store.LibraryObject{LibraryObjectKey: key, Size: int64(len(data)), StoredSize: int64(len(data)),
			Encoding: store.LibraryRaw}, func(ctx context.Context, key string, size int64) error {
			return block.Put(ctx, key, strings.NewReader(data), size)
		}, func(k store.LibraryObjectKey) error {
			return f.store.CreateLibraryFile(ctx, store.LibraryItem{ID: id, Name: data, UserID: k.UserID, SHA256: k.SHA256,
				Kind: store.LibraryFile, Size: int64(len(data)), FileCount: 1, CreatedAt: f.now.Load()}, 100)
		})
	}
	libraryMust(t, publish("lib_old"))
	_, err = f.store.DeleteLibraryItem(ctx, libraryTestUser, "lib_old", f.now.Load())
	libraryMust(t, err)
	f.now.Add(store.LibraryObjectGrace.Milliseconds())
	gcDone := make(chan error, 1)
	go func() { gcDone <- f.library.Sweep(ctx) }()
	var released bool
	defer func() {
		if !released {
			close(block.proceed)
		}
	}()
	select {
	case <-block.entered:
	case err := <-gcDone:
		t.Fatalf("GC stopped before physical delete: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if pending, err := f.store.HasLibraryObjectDeletion(ctx, key); err != nil || !pending {
		t.Fatalf("physical deletion preceded removal of metadata: pending=%v err=%v", pending, err)
	}
	uploadDone := make(chan error, 1)
	go func() { uploadDone <- publish("lib_new") }()
	wait.For(t, func() bool {
		select {
		case err := <-uploadDone:
			t.Fatalf("upload escaped the GC key lock: %v", err)
		default:
		}
		f.library.keys.mu.Lock()
		defer f.library.keys.mu.Unlock()
		lock := f.library.keys.active[key]
		return lock != nil && lock.refs == 2
	})
	close(block.proceed)
	released = true
	libraryMust(t, <-gcDone)
	libraryMust(t, <-uploadDone)
	got, _ := f.request(t, http.MethodGet, "/v1/library/items/lib_new", nil, http.StatusOK)
	if string(got) != data {
		t.Fatalf("content after reusing collected key = %q", got)
	}
}

func TestLibrarySpoolsOriginalHashAndEncoding(t *testing.T) {
	for _, tt := range []struct {
		input string
		raw   bool
	}{
		{"", false},
		{strings.Repeat("plain text ", 70000), false},
		{"\x1f\x8bmore", true},
		{"\x28\xb5\x2f\xfdmore", true},
		{"PK\x03\x04more", true},
		{"\xfd7zXZ\x00more", true},
		{"BZhmore", true},
		{"7z\xbc\xaf\x27\x1cmore", true},
		{"\x89PNG\r\n\x1a\nmore", true},
		{"\xff\xd8\xffmore", true},
		{"GIF89amore", true},
		{"RIFFFFFFWEBP", true},
		{"\x00\x00\x00\x18ftypmp42", true},
		{"\xff\xfb\x90\x64mp3", true},
		{"OggSmore", true},
		{"%PDF-more", true},
	} {
		var stored bytes.Buffer
		meta, err := spoolLibraryFile(strings.NewReader(tt.input), &stored, int64(len(tt.input)))
		libraryMust(t, err)
		if (meta.Encoding == store.LibraryRaw) != tt.raw || meta.SHA256 != fmt.Sprintf("%x", sha256.Sum256([]byte(tt.input))) ||
			meta.StoredSize != int64(stored.Len()) {
			t.Fatalf("spooled metadata for %q = %+v", tt.input[:min(16, len(tt.input))], meta)
		}
		var got []byte
		if tt.raw {
			got = stored.Bytes()
		} else {
			reader, err := zstd.NewReader(&stored, zstd.WithDecoderMaxWindow(libraryZstdWindow))
			libraryMust(t, err)
			got, err = io.ReadAll(reader)
			reader.Close()
			libraryMust(t, err)
		}
		if string(got) != tt.input {
			t.Fatalf("round trip: got %d bytes, want %d", len(got), len(tt.input))
		}
	}
}

type precheckedLibraryStore struct {
	store.Store
	checked chan struct{}
}

func (s precheckedLibraryStore) CheckLibraryFileQuota(ctx context.Context, userID string, size, quota, now int64) error {
	err := s.Store.CheckLibraryFileQuota(ctx, userID, size, quota, now)
	if err == nil {
		s.checked <- struct{}{}
	}
	return err
}

func TestLibraryUploadAdmission(t *testing.T) {
	checked := make(chan struct{}, 2)
	f := newLibraryFixture(t, nil, 8, func(st store.Store) store.Store {
		return precheckedLibraryStore{Store: st, checked: checked}
	})
	request := func(f libraryFixture, extra string) (net.Conn, *bufio.Reader) {
		t.Helper()
		conn, err := net.DialTimeout("tcp", f.server.Listener.Addr().String(), wait.Timeout)
		libraryMust(t, err)
		t.Cleanup(func() { _ = conn.Close() })
		libraryMust(t, conn.SetDeadline(time.Now().Add(wait.Timeout)))
		_, err = fmt.Fprintf(conn, "PUT /v1/library/files?name=file HTTP/1.1\r\nHost: %s\r\nCookie: %s=%s\r\n%s\r\n",
			f.server.Listener.Addr().String(), auth.SessionCookie, f.token, extra)
		libraryMust(t, err)
		return conn, bufio.NewReader(conn)
	}
	status := func(r *bufio.Reader, expected int) {
		t.Helper()
		resp, err := http.ReadResponse(r, &http.Request{Method: http.MethodPut})
		libraryMust(t, err)
		defer resp.Body.Close()
		if resp.StatusCode != expected {
			t.Fatalf("status = %d, want %d", resp.StatusCode, expected)
		}
	}
	_, r := request(f, "")
	status(r, http.StatusBadRequest)
	_, r = request(f, "Content-Length: 2147483649\r\nExpect: 100-continue\r\n")
	status(r, http.StatusRequestEntityTooLarge)
	_, r = request(f, "Content-Length: 9\r\nExpect: 100-continue\r\n")
	status(r, http.StatusRequestEntityTooLarge)
	stalled := newLibraryFixture(t, nil, 8, nil, func(l *Library) { l.uploadStall = 100 * time.Millisecond })
	_, r = request(stalled, "Content-Length: 1\r\n")
	status(r, http.StatusBadRequest) // No bytes ever arrived on this connection.
	_, r = request(f, "Content-Length: 1\r\nOrigin: https://elsewhere.example\r\nExpect: 100-continue\r\n")
	status(r, http.StatusForbidden)
	for range store.MaxLibraryUploads {
		if !f.library.uploads.take(libraryTestUser) {
			t.Fatal("available user slot was refused")
		}
	}
	_, r = request(f, "Content-Length: 1\r\nExpect: 100-continue\r\n")
	status(r, http.StatusTooManyRequests)
	for range store.MaxLibraryUploads {
		f.library.uploads.release(libraryTestUser)
	}
	for i := range maxLibraryUploadRequests {
		if !f.library.uploads.take(strconv.Itoa(i)) {
			t.Fatal("available global slot was refused")
		}
	}
	_, r = request(f, "Content-Length: 1\r\nExpect: 100-continue\r\n")
	status(r, http.StatusTooManyRequests)
	for i := range maxLibraryUploadRequests {
		f.library.uploads.release(strconv.Itoa(i))
	}
	first, a := request(f, "Content-Length: 6\r\nExpect: 100-continue\r\n")
	status(a, http.StatusContinue)
	second, b := request(f, "Content-Length: 6\r\nExpect: 100-continue\r\n")
	status(b, http.StatusContinue)
	// Both passed the preliminary check. Complete one body first so its
	// committed charge is visible to the second request's final check.
	_, err := io.WriteString(first, "first!")
	libraryMust(t, err)
	status(a, http.StatusCreated)
	_, err = io.WriteString(second, "second")
	libraryMust(t, err)
	status(b, http.StatusRequestEntityTooLarge)
}

func TestColdObjectSpoolsShareUploadReserve(t *testing.T) {
	f := newLibraryFixture(t, nil, store.DefaultUserStorageQuota, nil)
	disk := &f.library.disk
	free := disk.reserve + 3*librarySpoolOverhead + 8
	disk.free = func(string) (int64, error) { return free, nil }
	upload, err := disk.admit(librarySpoolOverhead + 8)
	libraryMust(t, err)
	defer func() { upload.release(upload.remaining) }()
	if spool, err := f.library.NewObjectSpool(64); !errors.Is(err, store.ErrDiskFull) {
		if spool != nil {
			spool.Close()
		}
		t.Fatalf("download reserved space belonging to an upload: %v", err)
	}

	spool, err := f.library.NewObjectSpool(-1)
	libraryMust(t, err)
	defer spool.Close()
	if _, err := spool.Write([]byte("one byte too many")); !errors.Is(err, store.ErrDiskFull) {
		t.Fatalf("encoder wrote through the upload reserve: %v", err)
	}
	free += librarySpoolOverhead + 1024
	_, err = spool.Write([]byte("allowed after space becomes available"))
	libraryMust(t, err)
}

func TestLibrarySessionLinks(t *testing.T) {
	f := newLibraryFixture(t, nil, store.DefaultUserStorageQuota, nil)
	fence := libraryTestFence(t, f)
	ctx, now := t.Context(), f.now.Load()
	main, err := f.store.GetSession(ctx, fence.SessionID, now)
	libraryMust(t, err)
	agent := store.Session{ID: "child", Name: "helper", ParentSessionID: main.ID, ProjectID: main.ProjectID,
		UserID: main.UserID, DeviceID: main.DeviceID, ClaudeSessionID: "claude-child",
		Model: main.Model, CreatedAt: now, StartDirectory: main.StartDirectory}
	_, err = f.store.CreateSession(ctx, agent, store.DefaultMaxSessionsPerUser)
	libraryMust(t, err)

	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	res, err := api.ListSessionStorage(ctx, connect.NewRequest(&pb.ListSessionStorageRequest{}))
	libraryMust(t, err)
	rows := make(map[string]*pb.SessionStorage)
	for _, row := range res.Msg.Sessions {
		rows[row.SessionId] = row
	}
	for _, want := range []store.Session{main, agent} {
		if got := rows[want.ID]; got == nil || got.ParentSessionId != want.ParentSessionID || got.Name != want.Name {
			t.Fatalf("storage for %s = %v", want.ID, got)
		}
	}
}
