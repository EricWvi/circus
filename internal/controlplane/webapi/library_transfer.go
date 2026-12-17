package webapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"

	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/tooltext"
	"github.com/EricWvi/circus/internal/store"
)

type DeviceLibrary func(context.Context, string, string) (gateway.LibraryRunner, error)

// SetDeviceLibrary wires the Library to the daemon gateway at startup.
func (l *Library) SetDeviceLibrary(resolve DeviceLibrary) { l.deviceLibrary = resolve }

type libraryDeviceTransfer struct {
	library *Library
	fence   store.Fence
	user    string
	order   *pb.LibraryTransfer
	upload  *linkUpload
	item    *pb.LibraryItem
	refusal *pb.LibraryReply
	reader  *deviceLibraryRead
}

func (l *Library) transferLibrary(ctx context.Context, user string, f store.Fence, request *pb.LibraryRequest) (*pb.LibraryReply, error) {
	if context.Cause(ctx) == gateway.ErrLibraryCanceled {
		return libraryRejection(pb.LibraryReply_Rejected_CODE_CANCELED, tooltext.Canceled), nil
	}
	session, err := l.cfg.Store.GetSession(ctx, f.SessionID, f.Now)
	if err != nil {
		return nil, err
	}
	// Copies land in, and relative upload paths start from, the session's
	// start directory, whatever directory the main
	// thread has moved to: the one .circus the session prepared.
	cwd, err := sessions.StartDirectory(ctx, l.cfg.Store, session)
	if err != nil {
		return nil, err
	}
	if l.deviceLibrary == nil || session.DeviceID == "" || !filepath.IsAbs(cwd) {
		return libraryRejection(pb.LibraryReply_Rejected_CODE_DEVICE_UNAVAILABLE, fmt.Sprintf(tooltext.DeviceDirectory, session.Name)), nil
	}
	run, err := l.deviceLibrary(ctx, user, session.DeviceID)
	if errors.Is(err, gateway.ErrNoRoute) {
		return libraryRejection(pb.LibraryReply_Rejected_CODE_DEVICE_UNAVAILABLE, fmt.Sprintf(tooltext.LibraryDevice, session.Name)), nil
	}
	if err != nil {
		return nil, err
	}
	id, err := libraryID("wup_")
	if err != nil {
		return nil, err
	}
	order := &pb.LibraryTransfer{TransferId: id, SessionId: f.SessionID, Cwd: cwd}
	switch op := request.GetOp().(type) {
	case *pb.LibraryRequest_DownloadToDevice_:
		id, path := op.DownloadToDevice.GetItemId(), op.DownloadToDevice.GetPath()
		if err := store.CheckLibraryID(id, "lib_"); err != nil {
			return nil, err
		}
		if path != "" {
			if err := checkLinkPath(path); err != nil {
				return nil, err
			}
		}
		item, err := l.cfg.Store.GetLibraryItem(ctx, user, id)
		if err != nil {
			return nil, err
		}
		if path != "" && item.Kind != store.LibraryFolder {
			return nil, store.ErrInvalid
		}
		info := libraryProtoItem(item)
		order.Op = &pb.LibraryTransfer_Download_{Download: &pb.LibraryTransfer_Download{ItemId: id, Kind: info.GetKind(), Name: info.GetName(), Path: path}}
	case *pb.LibraryRequest_PrepareDevice_:
		script := op.PrepareDevice.SetupScript
		if script != nil && (session.ParentSessionID != "" || store.CheckSetupScript(*script) != nil) {
			return nil, store.ErrInvalid
		}
		order.Op = &pb.LibraryTransfer_Prepare_{Prepare: &pb.LibraryTransfer_Prepare{SetupScript: script}}
	case *pb.LibraryRequest_ScanDeviceUpload_:
		if err := checkDevicePath(op.ScanDeviceUpload.GetPath()); err != nil {
			return nil, err
		}
		order.Op = &pb.LibraryTransfer_Scan_{Scan: &pb.LibraryTransfer_Scan{Path: op.ScanDeviceUpload.GetPath()}}
	case *pb.LibraryRequest_UploadFromDevice_:
		req := op.UploadFromDevice
		if err := checkDevicePath(req.GetPath()); err != nil {
			return nil, err
		}
		if len(req.GetName()) > store.MaxLibraryNameBytes {
			return nil, errNameSize
		}
		if err := store.CheckLibraryName(req.GetName()); err != nil {
			return nil, err
		}
		if !validLibraryDigest(req.GetFingerprint()) {
			return nil, store.ErrInvalid
		}
		order.Op = &pb.LibraryTransfer_Upload_{Upload: &pb.LibraryTransfer_Upload{Path: req.GetPath(), Name: req.GetName(), Fingerprint: req.GetFingerprint()}}
	}
	work := &libraryDeviceTransfer{library: l, fence: f, user: user, order: order}
	result, err := run(ctx, order, work.step, work.closeReader)
	work.close()
	// A successful commit is the upload's point of completion even if
	// cancellation races with the device reporting that it received the item.
	if work.item != nil {
		return &pb.LibraryReply{Result: &pb.LibraryReply_Item{Item: work.item}}, nil
	}
	switch {
	case context.Cause(ctx) == gateway.ErrLibraryCanceled:
		return libraryRejection(pb.LibraryReply_Rejected_CODE_CANCELED, tooltext.Canceled), nil
	case errors.Is(err, gateway.ErrNoRoute):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_DEVICE_UNAVAILABLE, fmt.Sprintf(tooltext.LibraryDevice, session.Name)), nil
	case err != nil:
		return nil, err
	case result.GetError().GetCode() == pb.LibraryDeviceError_CODE_REFUSED && work.refusal != nil:
		return work.refusal, nil
	case result.GetError() != nil:
		failed := result.GetError()
		return &pb.LibraryReply{Result: &pb.LibraryReply_DeviceFailed{DeviceFailed: &pb.LibraryDeviceError{Code: failed.GetCode(), Message: libraryMessage(failed.GetMessage())}}}, nil
	case order.GetDownload() != nil && result.GetDownloaded() != nil:
		return &pb.LibraryReply{Result: &pb.LibraryReply_Downloaded{Downloaded: result.GetDownloaded()}}, nil
	case order.GetPrepare() != nil && result.GetPrepared() != nil:
		reply := libraryLinkOK()
		prepared := result.GetPrepared()
		reply.GetOk().SetupPath = prepared.GetSetupPath()
		reply.GetOk().WorkspaceError = libraryMessage(prepared.GetWorkspaceError())
		reply.GetOk().SetupError = libraryMessage(prepared.GetSetupError())
		return reply, nil
	case order.GetScan() != nil && result.GetScanned() != nil:
		return &pb.LibraryReply{Result: &pb.LibraryReply_Scanned{Scanned: result.GetScanned()}}, nil
	default:
		return libraryRejection(pb.LibraryReply_Rejected_CODE_DEVICE_UNAVAILABLE, tooltext.UnexpectedTransfer), nil
	}
}

func checkDevicePath(path string) error {
	if len(path) > 4096 {
		return errDevicePathSize
	}
	if path == "" || !utf8.ValidString(path) || strings.ContainsRune(path, 0) {
		return store.ErrInvalid
	}
	return nil
}

func validLibraryDigest(value string) bool {
	return len(value) == 64 && strings.IndexFunc(value, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) < 0
}

func (t *libraryDeviceTransfer) close() {
	t.closeReader()
	if t.upload != nil {
		t.library.closeLinkUpload(t.upload)
	}
}

func (t *libraryDeviceTransfer) step(ctx context.Context, req *pb.LibraryTransferRequest, frame int, progress func()) *pb.LibraryTransferReply {
	f := t.fence
	f.Now = t.library.cfg.Now().UnixMilli()
	if err := t.library.cfg.Store.CheckLibraryLinkFence(ctx, f, t.user); err != nil {
		return t.reject(ctx, err)
	}
	var reply *pb.LibraryTransferReply
	var err error
	switch {
	case req.GetProgress() != nil:
		if t.upload != nil && t.item == nil {
			err = t.library.libraryLinkTx(ctx, f, t.user, func(ctx context.Context, tx store.Ops, now int64) error {
				return tx.TouchLibraryLinkUpload(ctx, t.upload.meta, nil, false, now)
			})
		}
		reply = &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Ok_{Ok: &pb.LibraryTransferReply_Ok{}}}
	case t.order.GetDownload() != nil:
		reply, err = t.downloadStep(ctx, req, frame, progress)
	case t.order.GetUpload() != nil:
		reply, err = t.uploadStep(ctx, req, progress)
	default:
		err = store.ErrInvalid
	}
	if err != nil {
		return t.reject(ctx, err)
	}
	return reply
}

func (t *libraryDeviceTransfer) reject(ctx context.Context, err error) *pb.LibraryTransferReply {
	reply := t.library.libraryLinkError(ctx, err)
	if reply.GetFenced() != nil || reply.GetRejected().GetCode() == pb.LibraryReply_Rejected_CODE_DELETING {
		t.refusal = reply
		return &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Ended_{Ended: &pb.LibraryTransferReply_Ended{}}}
	}
	code := reply.GetRejected().GetCode()
	if code != pb.LibraryReply_Rejected_CODE_LIMIT {
		t.refusal = reply
	}
	transferCode := pb.LibraryTransferReply_Rejected_Code(code)
	if code == pb.LibraryReply_Rejected_CODE_USER_LIMIT {
		transferCode = pb.LibraryTransferReply_Rejected_CODE_USER_LIMIT
	}
	return &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Rejected_{Rejected: &pb.LibraryTransferReply_Rejected{
		Code: transferCode, Message: reply.GetRejected().GetMessage()}}}
}

func (t *libraryDeviceTransfer) uploadStep(ctx context.Context, req *pb.LibraryTransferRequest, progress func()) (*pb.LibraryTransferReply, error) {
	l, f, u := t.library, t.fence, t.upload
	var err error
	switch op := req.GetOp().(type) {
	case *pb.LibraryTransferRequest_BeginUpload_:
		if u != nil {
			return nil, store.ErrInvalid
		}
		t.upload, err = l.linkBeginUpload(ctx, f, t.user, t.order.GetTransferId(), t.order.GetUpload().GetName(), op.BeginUpload)
	case *pb.LibraryTransferRequest_DeclareFiles_:
		if u == nil || t.item != nil {
			return nil, store.ErrInvalid
		}
		err = l.linkDeclareFiles(ctx, f, u, op.DeclareFiles.GetFiles())
	case *pb.LibraryTransferRequest_WriteChunk_:
		if u == nil || t.item != nil {
			return nil, store.ErrInvalid
		}
		err = l.linkWriteChunk(ctx, f, u, op.WriteChunk)
	case *pb.LibraryTransferRequest_CommitUpload_:
		if u == nil {
			return nil, store.ErrInvalid
		}
		if t.item == nil {
			t.item, err = l.publishLinkUpload(ctx, f, u, progress)
		}
		return &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Item{Item: t.item}}, err
	default:
		return nil, store.ErrInvalid
	}
	return &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Ok_{Ok: &pb.LibraryTransferReply_Ok{}}}, err
}

func (t *libraryDeviceTransfer) downloadStep(ctx context.Context, req *pb.LibraryTransferRequest, frame int, progress func()) (*pb.LibraryTransferReply, error) {
	id := t.order.GetDownload().GetItemId()
	switch op := req.GetOp().(type) {
	case *pb.LibraryTransferRequest_ListFolder_:
		reply, err := t.library.linkListFolder(ctx, t.user, &pb.LibraryRequest_ListFolder{ItemId: id, Path: op.ListFolder.GetPath(),
			PageToken: op.ListFolder.GetPageToken()}, frame-12)
		if err != nil {
			return nil, err
		}
		entries := reply.GetEntries()
		return &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Entries{Entries: &pb.ListFolderEntriesResponse{
			Entries: entries.GetEntries(), NextPageToken: entries.GetNextPageToken()}}}, nil
	case *pb.LibraryTransferRequest_ReadChunk_:
		r := op.ReadChunk
		chunk, err := t.library.libraryChunk(ctx, t.user, id, r.GetPath(), r.GetOffset(), r.GetLength(), frame,
			func(ctx context.Context, obj store.LibraryObject, offset int64, data []byte) error {
				return t.read(ctx, obj, offset, data, progress)
			})
		if err != nil {
			return nil, err
		}
		return &pb.LibraryTransferReply{Result: &pb.LibraryTransferReply_Chunk_{Chunk: &pb.LibraryTransferReply_Chunk{
			Data: chunk.GetData(), SizeBytes: chunk.GetSizeBytes(), Sha256: chunk.GetSha256()}}}, nil
	default:
		return nil, store.ErrInvalid
	}
}

type deviceLibraryRead struct {
	key      store.LibraryObjectKey
	body     io.ReadCloser
	position int64
}

func (t *libraryDeviceTransfer) closeReader() {
	if r := t.reader; r != nil {
		_ = r.body.Close()
		t.library.downloads.release(t.user)
		t.library.unpin(r.key)
		t.reader = nil
	}
}

// The daemon requests a file in order. Retain its object stream only for
// the lifetime of this transfer and close it as soon as the file is done.
func (t *libraryDeviceTransfer) read(ctx context.Context, obj store.LibraryObject, offset int64, data []byte, progress func()) error {
	l := t.library
	if t.reader != nil && (t.reader.key != obj.LibraryObjectKey || t.reader.position != offset) {
		t.closeReader()
	}
	if t.reader == nil {
		if !l.downloads.take(t.user) {
			return errLibraryDownloadLimit
		}
		body, err := l.openLibraryRange(ctx, obj, offset, progress)
		if err != nil {
			l.downloads.release(t.user)
			return err
		}
		l.pinsMu.Lock()
		l.pins[obj.LibraryObjectKey]++
		l.pinsMu.Unlock()
		t.reader = &deviceLibraryRead{key: obj.LibraryObjectKey, body: body, position: offset}
	}
	n, err := io.ReadFull(libraryProgressReader{libraryContextReader{ctx, t.reader.body}, progress}, data)
	t.reader.position += int64(n)
	if err != nil || t.reader.position == obj.Size {
		t.closeReader()
	}
	return err
}
