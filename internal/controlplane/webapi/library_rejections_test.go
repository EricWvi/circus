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
	check := func(reply *pb.AttachmentReply, code pb.AttachmentReply_Rejected_Code, want string) {
		t.Helper()
		linkCode(t, reply, code)
		if got := reply.GetRejected().GetMessage(); got != want {
			t.Fatalf("message = %q, want %q", got, want)
		}
	}
	invalid, large, offline := pb.AttachmentReply_Rejected_CODE_INVALID, pb.AttachmentReply_Rejected_CODE_TOO_LARGE, pb.AttachmentReply_Rejected_CODE_DEVICE_UNAVAILABLE
	folder := func(path, token string) *pb.AttachmentRequest {
		return &pb.AttachmentRequest{Op: &pb.AttachmentRequest_ListFolder_{ListFolder: &pb.AttachmentRequest_ListFolder{ItemId: "att_folder", Path: path, PageToken: token}}}
	}
	check(lib.LinkLibrary(ctx, ctx, libraryTestUser, link.fence, &pb.AttachmentRequest{}, 1<<20), invalid, "The session or its lease is invalid.")
	check(link.op(&pb.AttachmentRequest{}), invalid, "The attachment request is invalid.")
	check(link.op(&pb.AttachmentRequest{Op: &pb.AttachmentRequest_ListItems_{ListItems: &pb.AttachmentRequest_ListItems{PageToken: "!"}}}), invalid, "The attachment page token is invalid.")
	check(link.op(folder("", "!")), invalid, "The attachment page token is invalid.")
	check(link.op(folder("..", "")), invalid, "The attachment path contains an invalid relative segment.")
	check(link.op(folder(strings.Repeat("a", 256), "")), large, "An attachment name exceeds the limit of 255 bytes.")
	check(link.op(folder(strings.Repeat("a", 1025), "")), large, "The attachment path exceeds the limit of 1024 bytes.")
	get := &pb.AttachmentRequest{Op: &pb.AttachmentRequest_GetItem_{GetItem: &pb.AttachmentRequest_GetItem{ItemId: "att_missing"}}}
	check(link.op(get), pb.AttachmentReply_Rejected_CODE_NOT_FOUND, "The attachment or path was not found.")
	get.GetGetItem().ItemId = "bad"
	check(link.op(get), invalid, "The attachment ID is invalid.")
	prepare := &pb.AttachmentRequest{Op: &pb.AttachmentRequest_PrepareDevice_{PrepareDevice: &pb.AttachmentRequest_PrepareDevice{}}}
	check(link.op(prepare), offline, "The device or working directory for session "+session.Name+" is unavailable.")
	lib.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) { return nil, gateway.ErrNoRoute })
	check(link.op(prepare), offline, "The device for session "+session.Name+" is unavailable.")
	canceled, cancel := context.WithCancelCause(ctx)
	cancel(gateway.ErrLibraryCanceled)
	check(lib.LinkLibrary(canceled, ctx, libraryTestUser, link.fence, prepare, wire.DefaultMaxFragmentBytes), pb.AttachmentReply_Rejected_CODE_CANCELED, "The attachment transfer was canceled.")
	badPage := folder("", "!")
	badPage.Epoch = uint64(link.fence.Epoch)
	check(lib.LinkLibrary(canceled, ctx, libraryTestUser, link.fence, badPage, wire.DefaultMaxFragmentBytes), pb.AttachmentReply_Rejected_CODE_CANCELED, "The attachment transfer was canceled.")
	stale := link
	stale.fence.Epoch++
	if got := stale.op(badPage); got.GetFenced() == nil {
		t.Fatalf("stale page request = %v, want lost lease", got)
	}

	// Drive transfer failures through the normal link boundary and its error classification.
	var runErr error
	lib.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) {
		return func(context.Context, *pb.AttachmentTransfer, gateway.LibraryStep, func()) (*pb.AttachmentTransferResult, error) {
			return &pb.AttachmentTransferResult{}, runErr
		}, nil
	})
	check(link.op(prepare), offline, "The device returned an unexpected attachment transfer result.")
	scan := &pb.AttachmentRequest{Op: &pb.AttachmentRequest_ScanDeviceUpload_{ScanDeviceUpload: &pb.AttachmentRequest_ScanDeviceUpload{Path: strings.Repeat("x", 4097)}}}
	check(link.op(scan), large, "The device path exceeds the limit of 4096 bytes.")
	upload := &pb.AttachmentRequest{Op: &pb.AttachmentRequest_UploadFromDevice_{UploadFromDevice: &pb.AttachmentRequest_UploadFromDevice{Path: "src", Name: "bad/name", Fingerprint: strings.Repeat("a", 64)}}}
	check(link.op(upload), invalid, "An attachment name must contain 1 to 255 UTF-8 bytes without slashes or control characters.")
	upload.GetUploadFromDevice().Name = "src"
	for _, tc := range []struct {
		err  error
		code pb.AttachmentReply_Rejected_Code
		want string
	}{
		{gateway.ErrNoRoute, offline, "The device for session " + session.Name + " is unavailable."},
		{store.ErrDeleting, pb.AttachmentReply_Rejected_CODE_DELETING, "The session is being deleted."},
		{store.ErrLibraryUploadLimit, pb.AttachmentReply_Rejected_CODE_USER_LIMIT, "The user already has 4 uploads in progress."},
		{store.ErrAttachmentLimit, pb.AttachmentReply_Rejected_CODE_QUOTA, "This session already has 1000 attachments."},
		{store.ErrStorageFull, pb.AttachmentReply_Rejected_CODE_QUOTA, "The upload would exceed the storage quota of 1073741824 bytes."},
		{errLibraryDownloadLimit, pb.AttachmentReply_Rejected_CODE_LIMIT, "The concurrent attachment download limit has been reached (8 per user, 64 overall)."},
		{store.ErrLimit, pb.AttachmentReply_Rejected_CODE_LIMIT, "Too many requests in progress."},
		{errLibraryLinkSize, large, "The attachment reply exceeds the link limit."},
		{&store.MissingLibraryFile{Path: "a/x"}, invalid, `The upload is missing file "a/x".`},
		{store.ErrInvalid, invalid, "The attachment request is invalid."},
		{invalidField("input", "private detail"), invalid, "The attachment request is invalid."},
		{fmt.Errorf("store: %w", store.ErrBusy), pb.AttachmentReply_Rejected_CODE_UNAVAILABLE, "The attachment service is temporarily unavailable."},
	} {
		runErr = tc.err
		check(link.op(upload), tc.code, tc.want)
	}
	for _, tc := range []struct {
		count uint32
		size  int64
		code  pb.AttachmentReply_Rejected_Code
		want  string
	}{
		{10001, 0, large, "The upload exceeds the limit of 10000 files."},
		{1, store.MaxLibraryFileBytes + 1, large, "The file exceeds the attachment limit of 2147483648 bytes."},
		{1, 1<<30 + 1, pb.AttachmentReply_Rejected_CODE_QUOTA, "The upload would exceed the storage quota of 1073741824 bytes."},
	} {
		lib.SetDeviceLibrary(func(context.Context, string, string) (gateway.LibraryRunner, error) {
			return func(ctx context.Context, _ *pb.AttachmentTransfer, step gateway.LibraryStep, closeRead func()) (*pb.AttachmentTransferResult, error) {
				defer closeRead()
				r := step(ctx, &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_BeginUpload_{BeginUpload: &pb.AttachmentTransferRequest_BeginUpload{
					Kind: pb.LibraryItem_KIND_FOLDER, FileCount: tc.count, TotalBytes: tc.size}}}, wire.DefaultMaxFragmentBytes, nil)
				if got := r.GetRejected().GetMessage(); got != tc.want {
					t.Fatalf("device reply = %q, want %q", got, tc.want)
				}
				return &pb.AttachmentTransferResult{Outcome: &pb.AttachmentTransferResult_Error{Error: &pb.AttachmentDeviceError{Code: pb.AttachmentDeviceError_CODE_REFUSED}}}, nil
			}, nil
		})
		check(link.op(upload), tc.code, tc.want)
	}
}

func TestLibraryDownloadRejectsInvalidPageToken(t *testing.T) {
	link := newTestLibraryLink(t, 1<<20)
	transfer := libraryDeviceTransfer{library: link.f.library, fence: link.fence, user: libraryTestUser,
		order: &pb.AttachmentTransfer{Op: &pb.AttachmentTransfer_Download_{Download: &pb.AttachmentTransfer_Download{
			ItemId: "att_folder", Kind: pb.LibraryItem_KIND_FOLDER,
		}}},
	}
	req := &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_ListFolder_{ListFolder: &pb.AttachmentTransferRequest_ListFolder{PageToken: "!"}}}
	reply := transfer.step(t.Context(), req, wire.DefaultMaxFragmentBytes, nil)
	const want = "The attachment page token is invalid."
	if reply.GetEntries() != nil || reply.GetRejected().GetCode() != pb.AttachmentTransferReply_Rejected_CODE_INVALID || reply.GetRejected().GetMessage() != want {
		t.Fatalf("device page reply = %v", reply)
	}
	if got := transfer.refusal.GetRejected(); got.GetCode() != pb.AttachmentReply_Rejected_CODE_INVALID || got.GetMessage() != want {
		t.Fatalf("worker rejection = %v", got)
	}
}
