package webapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/objstore"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

func libraryTestFence(t *testing.T, f libraryFixture) store.Fence {
	t.Helper()
	ctx, now := t.Context(), f.now.Load()
	for _, kind := range []store.PrincipalKind{store.KindDevice, store.KindWorker} {
		libraryMust(t, f.store.CreateIdentity(ctx, store.Identity{Kind: kind, ID: string(kind), UserID: libraryTestUser,
			Name: "desk", MachineID: "machine", CreatedAt: now}))
	}
	providertest.Stored(ctx, t, f.store, nil, libraryTestUser, string(store.KindWorker))
	_, err := f.store.CreateProject(ctx, store.Project{ID: "project", UserID: libraryTestUser, Name: "Project", CreatedAt: now, UpdatedAt: now})
	libraryMust(t, err)
	_, err = f.store.CreateSession(ctx, store.Session{ID: "session", ProjectID: "project", UserID: libraryTestUser,
		ClientRequestID: "request", ClaudeSessionID: "claude", DeviceID: string(store.KindDevice),
		Model: providertest.Model, CreatedAt: now, StartDirectory: t.TempDir()}, store.DefaultMaxSessionsPerUser)
	libraryMust(t, err)
	lease, err := f.store.AcquireLease(ctx, store.LeaseRequest{SessionID: "session", WorkerID: string(store.KindWorker),
		BootID: "boot", ConnID: "conn", Now: now, ExpiresAt: now + time.Hour.Milliseconds()})
	libraryMust(t, err)
	return store.Fence{SessionID: "session", Epoch: lease.Lease.Epoch, WorkerID: string(store.KindWorker),
		BootID: "boot", ConnID: "conn", Now: now}
}

type testLibraryLink struct {
	t     *testing.T
	f     libraryFixture
	fence store.Fence
}

func newTestLibraryLink(t *testing.T, quota int64) testLibraryLink {
	t.Helper()
	f := newLibraryFixture(t, nil, quota, nil)
	t.Cleanup(func() { libraryMust(t, f.library.ReapLinkUploads(context.Background(), true)) })
	return testLibraryLink{t: t, f: f, fence: libraryTestFence(t, f)}
}

func (link testLibraryLink) op(req *pb.AttachmentRequest) *pb.AttachmentReply {
	link.t.Helper()
	ctx := link.t.Context()
	req.SessionId, req.Epoch = link.fence.SessionID, uint64(link.fence.Epoch)
	return link.f.library.LinkLibrary(ctx, ctx, libraryTestUser, link.fence, req, wire.DefaultMaxFragmentBytes)
}

func (link testLibraryLink) upload(id string) *libraryDeviceTransfer {
	return &libraryDeviceTransfer{library: link.f.library, fence: link.fence, user: libraryTestUser,
		order: &pb.AttachmentTransfer{TransferId: id, Op: &pb.AttachmentTransfer_Upload_{Upload: &pb.AttachmentTransfer_Upload{Name: "output"}}}}
}

func (t *libraryDeviceTransfer) begin(ctx context.Context, kind pb.LibraryItem_Kind, count uint32, size int64) *pb.AttachmentTransferReply {
	return t.step(ctx, &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_BeginUpload_{BeginUpload: &pb.AttachmentTransferRequest_BeginUpload{
		Kind: kind, FileCount: count, TotalBytes: size}}}, wire.DefaultMaxFragmentBytes, nil)
}

func (t *libraryDeviceTransfer) declare(ctx context.Context, files ...*pb.CreateFolderUploadRequest_File) *pb.AttachmentTransferReply {
	return t.step(ctx, &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_DeclareFiles_{DeclareFiles: &pb.AttachmentTransferRequest_DeclareFiles{
		Files: files}}}, wire.DefaultMaxFragmentBytes, nil)
}

func (t *libraryDeviceTransfer) write(ctx context.Context, path string, offset int64, data string) *pb.AttachmentTransferReply {
	return t.step(ctx, &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_WriteChunk_{WriteChunk: &pb.AttachmentTransferRequest_WriteChunk{
		Path: path, Offset: offset, Data: []byte(data)}}}, wire.DefaultMaxFragmentBytes, nil)
}

func (t *libraryDeviceTransfer) commit(ctx context.Context) *pb.AttachmentTransferReply {
	return t.step(ctx, &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_CommitUpload_{CommitUpload: &pb.AttachmentTransferRequest_CommitUpload{}}}, wire.DefaultMaxFragmentBytes, nil)
}

func linkCode(t *testing.T, reply *pb.AttachmentReply, want pb.AttachmentReply_Rejected_Code) {
	t.Helper()
	if reply.GetRejected().GetCode() != want {
		t.Fatalf("reply = %v, want %s", reply, want)
	}
}

func transferCode(t *testing.T, reply *pb.AttachmentTransferReply, want pb.AttachmentTransferReply_Rejected_Code) {
	t.Helper()
	if reply.GetRejected().GetCode() != want {
		t.Fatalf("reply = %v, want %s", reply, want)
	}
}

func transferOK(t *testing.T, reply *pb.AttachmentTransferReply) {
	t.Helper()
	if reply.GetOk() == nil {
		t.Fatalf("reply = %v, want OK", reply)
	}
}

func TestLibraryLinkAuthorization(t *testing.T) {
	link := newTestLibraryLink(t, 1<<20)
	f := link.f
	const other = "other-owner"
	now := f.now.Load()
	libraryMust(t, f.store.CreateUser(t.Context(), store.User{ID: other, Name: other, CreatedAt: now}))
	data := "private"
	key := store.LibraryObjectKey{UserID: other, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(data)))}
	_, err := f.store.StageLibraryObject(t.Context(), store.LibraryObject{LibraryObjectKey: key, Size: int64(len(data)), StoredSize: int64(len(data)), Encoding: store.LibraryRaw}, now)
	libraryMust(t, err)
	item := store.LibraryItem{ID: "lib_private", UserID: other, SHA256: key.SHA256, Name: "private.txt", Kind: store.LibraryFile,
		Size: int64(len(data)), FileCount: 1, CreatedAt: now}
	libraryMust(t, f.store.CreateLibraryFile(t.Context(), item, 1<<20))
	_, err = f.store.CopyAttachment(t.Context(), store.AttachmentCopy{UserID: other, ID: item.ID, NewID: "att_private", Now: now, Quota: 1 << 20})
	libraryMust(t, err)
	item.ID = "att_private"
	get := &pb.AttachmentRequest{Op: &pb.AttachmentRequest_GetItem_{GetItem: &pb.AttachmentRequest_GetItem{ItemId: item.ID}}}
	linkCode(t, link.op(get), pb.AttachmentReply_Rejected_CODE_NOT_FOUND)
	linkCode(t, link.op(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ReadChunk_{ReadChunk: &pb.AttachmentRequest_ReadChunk{ItemId: item.ID, Length: 1}}}),
		pb.AttachmentReply_Rejected_CODE_NOT_FOUND)

	for _, change := range []struct {
		name string
		edit func(*store.Fence)
	}{
		{"epoch", func(f *store.Fence) { f.Epoch++ }},
		{"worker", func(f *store.Fence) { f.WorkerID = "other-worker" }},
		{"boot", func(f *store.Fence) { f.BootID = "other-boot" }},
		{"connection", func(f *store.Fence) { f.ConnID = "other-connection" }},
	} {
		t.Run(change.name, func(t *testing.T) {
			wrong := link
			wrong.t = t
			change.edit(&wrong.fence)
			reply := wrong.op(proto.CloneOf(get))
			if reply.GetFenced() == nil || reply.GetFenced().GetEpoch() != uint64(link.fence.Epoch) {
				t.Fatalf("reply = %v, want current epoch", reply)
			}
		})
	}
	libraryMust(t, f.store.MarkSessionDeleting(t.Context(), link.fence.SessionID, now))
	linkCode(t, link.op(get), pb.AttachmentReply_Rejected_CODE_DELETING)
}

func TestLibraryLinkUploads(t *testing.T) {
	link := newTestLibraryLink(t, 16)
	ctx := t.Context()
	api := circusv1connect.NewLibraryServiceClient(link.f.client, link.f.server.URL)
	browser, err := api.CreateFolderUpload(ctx, connect.NewRequest(&pb.CreateFolderUploadRequest{
		Name: "browser", Files: []*pb.CreateFolderUploadRequest_File{{Path: "browser.txt", SizeBytes: 1}},
	}))
	libraryMust(t, err)
	browserID := browser.Msg.GetUploadId()
	link.f.request(t, http.MethodPut, "/v1/library/uploads/"+browserID+"/files?path=browser.txt", strings.NewReader("b"), http.StatusNoContent)
	transferCode(t, link.upload(browserID).commit(ctx), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	original, err := api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: browserID}))
	libraryMust(t, err)
	if original.Msg.GetItem().GetSourceSessionId() != "" {
		t.Fatalf("browser upload recorded a source: %v", original.Msg)
	}
	const id = "wup_test"
	upload := link.upload(id)
	t.Cleanup(upload.close)
	transferCode(t, upload.begin(ctx, pb.LibraryItem_KIND_FILE, 1, 16), pb.AttachmentTransferReply_Rejected_CODE_QUOTA)
	transferCode(t, upload.begin(ctx, pb.LibraryItem_KIND_FILE, 1, store.MaxLibraryFileBytes+1), pb.AttachmentTransferReply_Rejected_CODE_TOO_LARGE)

	transferOK(t, upload.begin(ctx, pb.LibraryItem_KIND_FOLDER, 3, 5))
	link.f.request(t, http.MethodPut, "/v1/library/uploads/"+id+"/files?path=x", strings.NewReader("x"), http.StatusBadRequest)
	_, err = api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: id}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("browser committed link upload: %v", err)
	}
	{
		reply := upload.write(ctx, "a/x", 0, "xx")
		transferCode(t, reply, pb.AttachmentTransferReply_Rejected_CODE_INVALID)
		if got := reply.GetRejected().GetMessage(); got != "The upload contains an undeclared path, an incorrect offset or an invalid chunk size." {
			t.Errorf("unexpected rejection: %q", got)
		}
	}
	transferOK(t, upload.declare(ctx, &pb.CreateFolderUploadRequest_File{Path: "a/x", SizeBytes: 2}))
	transferCode(t, upload.declare(ctx, &pb.CreateFolderUploadRequest_File{Path: "z", SizeBytes: 3},
		&pb.CreateFolderUploadRequest_File{Path: "a"}), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	transferCode(t, upload.write(ctx, "z", 0, "z"), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	{
		reply := upload.declare(ctx, &pb.CreateFolderUploadRequest_File{Path: "z", SizeBytes: 4})
		transferCode(t, reply, pb.AttachmentTransferReply_Rejected_CODE_INVALID)
		if got := reply.GetRejected().GetMessage(); got != "The files exceed the declared upload size." {
			t.Errorf("unexpected rejection: %q", got)
		}
	}
	transferCode(t, upload.commit(ctx), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	transferOK(t, upload.declare(ctx, &pb.CreateFolderUploadRequest_File{Path: "z", SizeBytes: 3},
		&pb.CreateFolderUploadRequest_File{Path: "empty"}))
	if got := upload.commit(ctx); !strings.Contains(got.GetRejected().GetMessage(), "a/x") {
		t.Fatalf("first missing file = %v", got)
	}
	transferCode(t, upload.write(ctx, "a/x", 1, "a"), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	transferCode(t, upload.write(ctx, "a/x", 0, "abc"), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	transferOK(t, upload.write(ctx, "a/x", 0, "a"))
	transferOK(t, upload.write(ctx, "z", 0, "xyz"))
	transferCode(t, upload.write(ctx, "a/x", 0, "b"), pb.AttachmentTransferReply_Rejected_CODE_INVALID)
	transferOK(t, upload.write(ctx, "a/x", 1, "b"))
	item := upload.commit(ctx).GetItem()
	if item.GetSource() != "model" || item.GetVersion() != 1 || item.GetFileCount() != 3 || item.GetSizeBytes() != 5 {
		t.Fatalf("committed item = %v", item)
	}
	if same := upload.commit(ctx).GetItem(); !proto.Equal(item, same) {
		t.Fatalf("repeated commit = %v, want %v", same, item)
	}
	for _, tc := range []struct {
		offset int64
		want   string
	}{{0, "ab"}, {1, "b"}, {2, ""}, {9, ""}} {
		reply := link.op(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ReadChunk_{ReadChunk: &pb.AttachmentRequest_ReadChunk{
			ItemId: item.GetItemId(), Path: "a/x", Offset: tc.offset, Length: 2,
		}}})
		data := reply.GetChunk()
		if string(data.GetData()) != tc.want || data.GetSizeBytes() != 2 ||
			data.GetSha256() != fmt.Sprintf("%x", sha256.Sum256([]byte("ab"))) {
			t.Fatalf("read at %d = %v", tc.offset, reply)
		}
	}
}

func TestAttachmentTransferEmptyFile(t *testing.T) {
	link := newTestLibraryLink(t, 100)
	upload := link.upload("wup_empty")
	t.Cleanup(upload.close)
	transferOK(t, upload.begin(t.Context(), pb.LibraryItem_KIND_FILE, 1, 0))
	reply := upload.commit(t.Context())
	if item := reply.GetItem(); item.GetKind() != pb.LibraryItem_KIND_FILE || item.GetSizeBytes() != 0 || item.GetFileCount() != 1 {
		t.Fatalf("empty file commit = %v", reply)
	}
}

func TestAttachmentTransferReservationCleanup(t *testing.T) {
	link := newTestLibraryLink(t, 100)
	kind := pb.LibraryItem_KIND_FILE
	ctx := t.Context()
	var uploads []*libraryDeviceTransfer
	for i := range 4 {
		u := link.upload(fmt.Sprintf("wup_%d", i))
		transferOK(t, u.begin(ctx, kind, 1, 1))
		uploads = append(uploads, u)
	}
	t.Cleanup(func() {
		for _, u := range uploads {
			u.close()
		}
	})
	overflow := link.upload("wup_overflow")
	transferCode(t, overflow.begin(ctx, kind, 1, 1), pb.AttachmentTransferReply_Rejected_CODE_USER_LIMIT)
	linkCode(t, overflow.refusal, pb.AttachmentReply_Rejected_CODE_USER_LIMIT)
	quota := overflow.reject(ctx, store.ErrAttachmentLimit)
	transferCode(t, quota, pb.AttachmentTransferReply_Rejected_CODE_QUOTA)
	linkCode(t, overflow.refusal, pb.AttachmentReply_Rejected_CODE_QUOTA)
	uploads[0].close()
	transferOK(t, overflow.begin(ctx, kind, 1, 1))
	overflow.close()
	link.f.now.Add(time.Minute.Milliseconds() - 1)
	transferOK(t, uploads[1].write(ctx, "", 0, "x"))
	link.f.now.Add(1)
	libraryMust(t, link.f.library.ReapLinkUploads(ctx, false))
	transferCode(t, uploads[2].write(ctx, "", 0, "x"), pb.AttachmentTransferReply_Rejected_CODE_NOT_FOUND)
	count := func(want int64) {
		t.Helper()
		u, err := link.f.store.GetStorageUsage(ctx, libraryTestUser, link.f.now.Load())
		libraryMust(t, err)
		if u.UploadBytes != want {
			t.Fatalf("reserved = %d, want %d", u.UploadBytes, want)
		}
	}
	count(1)
	uploads[1].close()
	count(0)
}

type previewPrefixStore struct {
	objstore.Store
	body     string
	consumed atomic.Int64
}

func (s *previewPrefixStore) Get(context.Context, string) (io.ReadCloser, error) {
	return io.NopCloser(previewMeasuredReader{Reader: bytes.NewBufferString(s.body), consumed: &s.consumed}), nil
}

type previewMeasuredReader struct {
	io.Reader
	consumed *atomic.Int64
}

func (r previewMeasuredReader) Read(buf []byte) (int, error) {
	n, err := r.Reader.Read(buf)
	r.consumed.Add(int64(n))
	return n, err
}

func TestLibraryPreviewReadsOnlyTextPrefix(t *testing.T) {
	const limit = 1 << 20
	local, err := objstore.OpenLocal(t.TempDir())
	libraryMust(t, err)
	t.Cleanup(func() { _ = local.Close() })
	text := strings.Repeat("x", limit)
	objects := &previewPrefixStore{Store: local, body: text + "\x00"}
	f := newLibraryFixture(t, objects, 2*limit, nil)
	key := store.LibraryObjectKey{UserID: libraryTestUser, SHA256: strings.Repeat("0", 64)}
	now := f.now.Load()
	_, err = f.store.StageLibraryObject(t.Context(), store.LibraryObject{LibraryObjectKey: key, Size: limit + 1, StoredSize: limit + 1, Encoding: store.LibraryRaw}, now)
	libraryMust(t, err)
	libraryMust(t, f.store.CreateLibraryFile(t.Context(), store.LibraryItem{ID: "lib_prefix", UserID: libraryTestUser, SHA256: key.SHA256,
		Kind: store.LibraryFile, Name: "large.txt", FileCount: 1, Size: limit + 1, CreatedAt: now}, 2*limit))
	data, headers := f.request(t, http.MethodGet, "/v1/library/items/lib_prefix/preview", nil, http.StatusOK)
	if string(data) != text || headers.Get("Circus-Truncated") != "true" {
		t.Fatalf("preview size = %d, headers = %v", len(data), headers)
	}
	if n := objects.consumed.Load(); n != limit {
		t.Fatalf("preview read %d bytes, want %d", n, limit)
	}
}

type failLibraryAbort struct {
	store.Store
	fail bool
}

func (s *failLibraryAbort) AbortLibraryLinkUpload(ctx context.Context, u store.LibraryLinkUpload, now int64) error {
	if s.fail {
		s.fail = false
		return store.ErrBusy
	}
	return s.Store.AbortLibraryLinkUpload(ctx, u, now)
}

func TestLibraryReservationRetriesFailedCleanup(t *testing.T) {
	link := newTestLibraryLink(t, 100)
	lib := link.f.library
	lib.cfg.Store = &failLibraryAbort{Store: lib.cfg.Store, fail: true}
	ctx := t.Context()
	upload := link.upload("wup_retry")
	transferOK(t, upload.begin(ctx, pb.LibraryItem_KIND_FILE, 1, 1))
	// A commit interrupted during publishing can have an activity marker
	// protecting its reservation from the normal idle reaper.
	now := link.f.now.Load()
	libraryMust(t, lib.cfg.Store.TouchLibraryLinkUpload(ctx, upload.upload.meta, nil, true, now))
	upload.close()
	libraryMust(t, lib.ReapLinkUploads(ctx, false))
	usage, err := lib.cfg.Store.GetStorageUsage(ctx, libraryTestUser, now)
	libraryMust(t, err)
	if usage.UploadBytes != 0 {
		t.Fatalf("failed cleanup retained %d reserved bytes", usage.UploadBytes)
	}
}

func TestLibraryUploadProgressRenewsReservation(t *testing.T) {
	link := newTestLibraryLink(t, 100)
	upload := link.upload("wup_progress")
	t.Cleanup(upload.close)
	transferOK(t, upload.begin(t.Context(), pb.LibraryItem_KIND_FILE, 1, 1))
	for range 3 {
		link.f.now.Add(store.LibraryLinkUploadIdle.Milliseconds() / 2)
		transferOK(t, upload.step(t.Context(), &pb.AttachmentTransferRequest{
			Op: &pb.AttachmentTransferRequest_Progress_{Progress: &pb.AttachmentTransferRequest_Progress{}},
		}, wire.DefaultMaxFragmentBytes, nil))
		libraryMust(t, link.f.library.ReapLinkUploads(t.Context(), false))
	}
	transferOK(t, upload.write(t.Context(), "", 0, "x"))
	if item := upload.commit(t.Context()).GetItem(); item.GetSizeBytes() != 1 {
		t.Fatalf("item after progress = %v", item)
	}
}

func TestLibraryRefusedChunkRenewsReservation(t *testing.T) {
	link := newTestLibraryLink(t, 100)
	lib, ctx := link.f.library, t.Context()
	upload := link.upload("wup_limit_retry")
	t.Cleanup(upload.close)
	transferOK(t, upload.begin(ctx, pb.LibraryItem_KIND_FILE, 1, 1))
	func() {
		for range store.MaxLibraryUploads {
			if !lib.uploads.take(libraryTestUser) {
				t.Fatal("could not occupy an upload slot")
			}
			defer lib.uploads.release(libraryTestUser)
		}
		for range 3 {
			link.f.now.Add(store.LibraryLinkUploadIdle.Milliseconds() / 2)
			libraryMust(t, lib.ReapLinkUploads(ctx, false))
			transferCode(t, upload.write(ctx, "", 0, "x"), pb.AttachmentTransferReply_Rejected_CODE_LIMIT)
		}
	}()
	transferOK(t, upload.write(ctx, "", 0, "x"))
	if item := upload.commit(ctx).GetItem(); item.GetSizeBytes() != 1 {
		t.Fatalf("item after retry = %v", item)
	}
}

func TestLibraryCommittedItemWinsOverLateCancellation(t *testing.T) {
	for _, tc := range []struct {
		name  string
		cause error
	}{{"worker cancel", gateway.ErrLibraryCanceled}, {"lease end", context.Canceled}} {
		t.Run(tc.name, func(t *testing.T) {
			link := newTestLibraryLink(t, 100)
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			var committed *pb.LibraryItem
			link.f.library.SetDeviceLibrary(func(_ context.Context, user, device string) (gateway.LibraryRunner, error) {
				if user != libraryTestUser || device != string(store.KindDevice) {
					t.Fatalf("routed to %q/%q", user, device)
				}
				return func(ctx context.Context, order *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
					defer closeRead()
					transferOK(t, step(ctx, &pb.AttachmentTransferRequest{
						Op: &pb.AttachmentTransferRequest_BeginUpload_{BeginUpload: &pb.AttachmentTransferRequest_BeginUpload{
							Kind: pb.LibraryItem_KIND_FILE, FileCount: 1, TotalBytes: 1}},
					}, wire.DefaultMaxFragmentBytes, nil))
					transferOK(t, step(ctx, &pb.AttachmentTransferRequest{
						Op: &pb.AttachmentTransferRequest_WriteChunk_{WriteChunk: &pb.AttachmentTransferRequest_WriteChunk{Data: []byte("a")}},
					}, wire.DefaultMaxFragmentBytes, nil))
					committed = step(ctx, &pb.AttachmentTransferRequest{
						Op: &pb.AttachmentTransferRequest_CommitUpload_{CommitUpload: &pb.AttachmentTransferRequest_CommitUpload{}},
					}, wire.DefaultMaxFragmentBytes, nil).GetItem()
					if committed == nil {
						t.Fatal("commit did not create the item")
					}
					if tc.cause == context.Canceled {
						_, err := link.f.store.ReleaseLease(ctx, link.fence)
						libraryMust(t, err)
					}
					cancel(tc.cause)
					return &pb.AttachmentTransferResult{TransferId: order.GetTransferId(), Outcome: &pb.AttachmentTransferResult_Error{
						Error: &pb.AttachmentDeviceError{Code: pb.AttachmentDeviceError_CODE_CANCELED}}}, ctx.Err()
				}, nil
			})
			req := &pb.AttachmentRequest{SessionId: link.fence.SessionID, Epoch: uint64(link.fence.Epoch),
				Op: &pb.AttachmentRequest_UploadFromDevice_{UploadFromDevice: &pb.AttachmentRequest_UploadFromDevice{
					Path: "source", Name: "committed", Fingerprint: strings.Repeat("a", 64)}}}
			reply := link.f.library.LinkLibrary(ctx, t.Context(), libraryTestUser, link.fence, req, wire.DefaultMaxFragmentBytes)
			if !proto.Equal(reply.GetItem(), committed) || committed.GetSource() != "model" || committed.GetVersion() != 1 {
				t.Fatalf("late cancel returned %v, want committed item %v", reply, committed)
			}
			usage, err := link.f.store.GetStorageUsage(t.Context(), libraryTestUser, link.f.now.Load())
			libraryMust(t, err)
			if usage.UploadBytes != 0 || usage.AttachmentBytes != 1 || usage.FileBytes != 0 {
				t.Fatalf("storage usage after commit = %+v", usage)
			}
		})
	}
}

func TestAttachmentUploadsAndCopies(t *testing.T) {
	link := newTestLibraryLink(t, 1<<20)
	f := link.f
	ctx := t.Context()
	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	sid := link.fence.SessionID
	base := "/v1/sessions/" + sid + "/attachments/"
	f.request(t, http.MethodPut, "/v1/attachments/files?name=pending.txt", strings.NewReader("text"), http.StatusCreated)
	res, err := api.CreateFolderUpload(ctx, connect.NewRequest(&pb.CreateFolderUploadRequest{AttachmentSessionId: &sid, Name: "docs", Files: []*pb.CreateFolderUploadRequest_File{{Path: "dir/test.txt", SizeBytes: 4}}}))
	libraryMust(t, err)
	id := res.Msg.GetUploadId()
	f.request(t, http.MethodPut, "/v1/library/uploads/"+id+"/files?path=dir/test.txt", strings.NewReader("text"), http.StatusNoContent)
	commit := func() *pb.LibraryItem {
		result, err := api.CommitFolderUpload(ctx, connect.NewRequest(&pb.CommitFolderUploadRequest{UploadId: id}))
		libraryMust(t, err)
		return result.Msg.GetItem()
	}
	item := commit()
	if !proto.Equal(item, commit()) || item.GetSource() != "user" {
		t.Fatal("unstable upload receipt")
	}
	data, _ := f.request(t, http.MethodGet, base+item.GetItemId()+"/preview?v=1&path=dir/test.txt", nil, http.StatusOK)
	if string(data) != "text" {
		t.Fatalf("preview = %q", data)
	}
	saved, err := api.SaveAttachment(ctx, connect.NewRequest(&pb.SaveAttachmentRequest{SessionId: sid, AttachmentId: item.GetItemId(), Version: 1, Name: "saved"}))
	libraryMust(t, err)
	copied, err := api.CopyLibraryAttachment(ctx, connect.NewRequest(&pb.CopyLibraryAttachmentRequest{SessionId: sid, ItemId: saved.Msg.GetItem().GetItemId(), Path: "dir/test.txt"}))
	libraryMust(t, err)
	data, _ = f.request(t, http.MethodGet, base+copied.Msg.GetAttachment().GetItemId(), nil, http.StatusOK)
	if string(data) != "text" || copied.Msg.GetAttachment().GetName() != "test.txt" {
		t.Fatalf("copied = %v", copied.Msg)
	}
}

func TestAttachmentRejectionText(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code pb.AttachmentReply_Rejected_Code
		want string
	}{
		{store.ErrAttachmentCleared, pb.AttachmentReply_Rejected_CODE_INVALID, "The attachment content was cleared."},
		{store.ErrAttachmentImmutable, pb.AttachmentReply_Rejected_CODE_INVALID, "User attachments cannot be updated."},
		{store.ErrVersionLimit, pb.AttachmentReply_Rejected_CODE_QUOTA, "The attachment version limit has been reached."},
	} {
		reply := new(Library).libraryLinkError(t.Context(), fmt.Errorf("private: %w", tc.err))
		linkCode(t, reply, tc.code)
		if got := reply.GetRejected().GetMessage(); got != tc.want {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}
