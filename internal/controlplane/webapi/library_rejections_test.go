package webapi

import (
	"context"
	"fmt"
	"strings"
	"testing"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

func TestLibraryLinkRejections(t *testing.T) {
	link := newTestLibraryLink(t, 1<<30)
	lib := link.f.library
	ctx := t.Context()
	session, err := link.f.store.GetSession(ctx, link.fence.SessionID, link.f.now.Load())
	libraryMust(t, err)
	check := func(reply *pb.LibraryReply, code pb.LibraryReply_Rejected_Code, want string) {
		t.Helper()
		linkCode(t, reply, code)
		if got := reply.GetRejected().GetMessage(); got != want {
			t.Fatalf("message = %q, want %q", got, want)
		}
	}
	invalid, large, offline := pb.LibraryReply_Rejected_CODE_INVALID, pb.LibraryReply_Rejected_CODE_TOO_LARGE, pb.LibraryReply_Rejected_CODE_DEVICE_UNAVAILABLE
	folder := func(path, token string) *pb.LibraryRequest {
		return &pb.LibraryRequest{Op: &pb.LibraryRequest_ListFolder_{ListFolder: &pb.LibraryRequest_ListFolder{ItemId: "lib_folder", Path: path, PageToken: token}}}
	}
	check(lib.LinkLibrary(ctx, ctx, libraryTestUser, link.fence, &pb.LibraryRequest{}, 1<<20), invalid, "The session or its lease is invalid.")
	check(link.op(&pb.LibraryRequest{}), invalid, "The Library request is invalid.")
	check(link.op(&pb.LibraryRequest{Op: &pb.LibraryRequest_ListItems_{ListItems: &pb.LibraryRequest_ListItems{PageToken: "!"}}}), invalid, "The Library page token is invalid.")
	check(link.op(folder("", "!")), invalid, "The Library page token is invalid.")
	check(link.op(folder("..", "")), invalid, "The Library path contains an invalid relative segment.")
	check(link.op(folder(strings.Repeat("a", 256), "")), large, "A Library name exceeds the limit of 255 bytes.")
	check(link.op(folder(strings.Repeat("a", 1025), "")), large, "The Library path exceeds the limit of 1024 bytes.")
	get := &pb.LibraryRequest{Op: &pb.LibraryRequest_GetItem_{GetItem: &pb.LibraryRequest_GetItem{ItemId: "lib_missing"}}}
	check(link.op(get), pb.LibraryReply_Rejected_CODE_NOT_FOUND, "The Library item or path was not found.")
	get.GetGetItem().ItemId = "bad"
	check(link.op(get), invalid, "The Library item ID is invalid.")
	prepare := &pb.LibraryRequest{Op: &pb.LibraryRequest_PrepareDevice_{PrepareDevice: &pb.LibraryRequest_PrepareDevice{}}}
	check(link.op(prepare), offline, "The device or working directory for session "+session.Name+" is unavailable.")
	lib.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) { return nil, gateway.ErrNoRoute })
	check(link.op(prepare), offline, "The device for session "+session.Name+" is unavailable.")
	canceled, cancel := context.WithCancelCause(ctx)
	cancel(gateway.ErrLibraryCanceled)
	check(lib.LinkLibrary(canceled, ctx, libraryTestUser, link.fence, prepare, wire.DefaultMaxFragmentBytes), pb.LibraryReply_Rejected_CODE_CANCELED, "The Library transfer was canceled.")
	badPage := folder("", "!")
	badPage.Epoch = uint64(link.fence.Epoch)
	check(lib.LinkLibrary(canceled, ctx, libraryTestUser, link.fence, badPage, wire.DefaultMaxFragmentBytes), pb.LibraryReply_Rejected_CODE_CANCELED, "The Library transfer was canceled.")
	stale := link
	stale.fence.Epoch++
	if got := stale.op(badPage); got.GetFenced() == nil {
		t.Fatalf("stale page request = %v, want lost lease", got)
	}

	// Drive transfer failures through the normal link boundary and its error classification.
	var runErr error
	lib.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) {
		return func(context.Context, *pb.LibraryTransfer, gateway.LibraryStep, func()) (*pb.LibraryTransferResult, error) {
			return &pb.LibraryTransferResult{}, runErr
		}, nil
	})
	check(link.op(prepare), offline, "The device returned an unexpected Library transfer result.")
	scan := &pb.LibraryRequest{Op: &pb.LibraryRequest_ScanDeviceUpload_{ScanDeviceUpload: &pb.LibraryRequest_ScanDeviceUpload{Path: strings.Repeat("x", 4097)}}}
	check(link.op(scan), large, "The device path exceeds the limit of 4096 bytes.")
	upload := &pb.LibraryRequest{Op: &pb.LibraryRequest_UploadFromDevice_{UploadFromDevice: &pb.LibraryRequest_UploadFromDevice{Path: "src", Name: "bad/name", Fingerprint: strings.Repeat("a", 64)}}}
	check(link.op(upload), invalid, "A Library name must contain 1 to 255 UTF-8 bytes without slashes or control characters.")
	upload.GetUploadFromDevice().Name = "src"
	for _, tc := range []struct {
		err  error
		code pb.LibraryReply_Rejected_Code
		want string
	}{
		{gateway.ErrNoRoute, offline, "The device for session " + session.Name + " is unavailable."},
		{store.ErrDeleting, pb.LibraryReply_Rejected_CODE_DELETING, "The session is being deleted."},
		{store.ErrLibraryUploadLimit, pb.LibraryReply_Rejected_CODE_USER_LIMIT, "The user already has 4 Library uploads in progress."},
		{store.ErrLibraryItemLimit, pb.LibraryReply_Rejected_CODE_QUOTA, "The Library has reached its limit of 10000 items."},
		{store.ErrStorageFull, pb.LibraryReply_Rejected_CODE_QUOTA, "The upload would exceed the storage quota of 1073741824 bytes."},
		{errLibraryDownloadLimit, pb.LibraryReply_Rejected_CODE_LIMIT, "The concurrent Library download limit has been reached (8 per user, 64 overall)."},
		{store.ErrLimit, pb.LibraryReply_Rejected_CODE_LIMIT, "Too many requests in progress."},
		{errLibraryLinkSize, large, "The Library reply exceeds the link limit."},
		{&store.MissingLibraryFile{Path: "a/x"}, invalid, `The upload is missing file "a/x".`},
		{store.ErrInvalid, invalid, "The Library request is invalid."},
		{invalidField("input", "private detail"), invalid, "The Library request is invalid."},
		{fmt.Errorf("store: %w", store.ErrBusy), pb.LibraryReply_Rejected_CODE_UNAVAILABLE, "The Library is temporarily unavailable."},
	} {
		runErr = tc.err
		check(link.op(upload), tc.code, tc.want)
	}
	for _, tc := range []struct {
		count uint32
		size  int64
		code  pb.LibraryReply_Rejected_Code
		want  string
	}{
		{10001, 0, large, "The upload exceeds the limit of 10000 files."},
		{1, store.MaxLibraryFileBytes + 1, large, "The file exceeds the Library limit of 2147483648 bytes."},
		{1, 1<<30 + 1, pb.LibraryReply_Rejected_CODE_QUOTA, "The upload would exceed the storage quota of 1073741824 bytes."},
	} {
		lib.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) {
			return func(ctx context.Context, _ *pb.LibraryTransfer, step gateway.LibraryStep, closeRead func()) (*pb.LibraryTransferResult, error) {
				defer closeRead()
				r := step(ctx, &pb.LibraryTransferRequest{Op: &pb.LibraryTransferRequest_BeginUpload_{BeginUpload: &pb.LibraryTransferRequest_BeginUpload{
					Kind: pb.LibraryItem_KIND_FOLDER, FileCount: tc.count, TotalBytes: tc.size}}}, wire.DefaultMaxFragmentBytes, nil)
				if got := r.GetRejected().GetMessage(); got != tc.want {
					t.Fatalf("device reply = %q, want %q", got, tc.want)
				}
				return &pb.LibraryTransferResult{Outcome: &pb.LibraryTransferResult_Error{Error: &pb.LibraryDeviceError{Code: pb.LibraryDeviceError_CODE_REFUSED}}}, nil
			}, nil
		})
		check(link.op(upload), tc.code, tc.want)
	}
}

func TestLibraryDownloadRejectsInvalidPageToken(t *testing.T) {
	link := newTestLibraryLink(t, 1<<20)
	transfer := libraryDeviceTransfer{library: link.f.library, fence: link.fence, user: libraryTestUser,
		order: &pb.LibraryTransfer{Op: &pb.LibraryTransfer_Download_{Download: &pb.LibraryTransfer_Download{
			ItemId: "lib_folder", Kind: pb.LibraryItem_KIND_FOLDER,
		}}},
	}
	req := &pb.LibraryTransferRequest{Op: &pb.LibraryTransferRequest_ListFolder_{ListFolder: &pb.LibraryTransferRequest_ListFolder{PageToken: "!"}}}
	reply := transfer.step(t.Context(), req, wire.DefaultMaxFragmentBytes, nil)
	const want = "The Library page token is invalid."
	if reply.GetEntries() != nil || reply.GetRejected().GetCode() != pb.LibraryTransferReply_Rejected_CODE_INVALID || reply.GetRejected().GetMessage() != want {
		t.Fatalf("device page reply = %v", reply)
	}
	if got := transfer.refusal.GetRejected(); got.GetCode() != pb.LibraryReply_Rejected_CODE_INVALID || got.GetMessage() != want {
		t.Fatalf("worker rejection = %v", got)
	}
}
