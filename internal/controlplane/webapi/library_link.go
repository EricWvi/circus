package webapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/controlplane/tooltext"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

const libraryChunkBytes = wire.LibraryChunkBytes

// LinkLibrary is called by the worker link with its authenticated identity
// and the fence of the request. Storage work runs on the operation context.
func (l *Library) LinkLibrary(ctx, connection context.Context, userID string, f store.Fence, req *pb.LibraryRequest, frameBytes int) *pb.LibraryReply {
	if !identifier.Valid(f.SessionID, false) || f.BootID == "" || req.GetEpoch() == 0 || req.GetEpoch() > math.MaxInt64 {
		return libraryRejection(pb.LibraryReply_Rejected_CODE_INVALID, tooltext.InvalidLease)
	}
	f.Now = l.cfg.Now().UnixMilli()
	fenceCtx := ctx
	if ctx.Err() != nil {
		fenceCtx = connection
	}
	if err := l.cfg.Store.CheckLibraryLinkFence(fenceCtx, f, userID); err != nil {
		return l.libraryLinkError(ctx, err)
	}
	reply, err := l.serveLibraryLink(ctx, userID, f, req, min(frameBytes, wire.DefaultMaxFragmentBytes))
	if err != nil {
		if context.Cause(ctx) == gateway.ErrLibraryCanceled {
			return libraryRejection(pb.LibraryReply_Rejected_CODE_CANCELED, tooltext.Canceled)
		}
		if ctx.Err() != nil && connection.Err() == nil {
			f.Now = l.cfg.Now().UnixMilli()
			if fenceErr := l.cfg.Store.CheckLibraryLinkFence(connection, f, userID); fenceErr != nil {
				return l.libraryLinkError(connection, fenceErr)
			}
		}
		return l.libraryLinkError(ctx, err)
	}
	return reply
}

func libraryRejection(code pb.LibraryReply_Rejected_Code, msg string) *pb.LibraryReply {
	return &pb.LibraryReply{Result: &pb.LibraryReply_Rejected_{Rejected: &pb.LibraryReply_Rejected{Code: code, Message: libraryMessage(msg)}}}
}

func libraryMessage(msg string) string {
	msg = strings.ToValidUTF8(msg, "�")
	if len(msg) > 1024 {
		msg = msg[:1024]
		for !utf8.ValidString(msg) {
			msg = msg[:len(msg)-1]
		}
	}
	return msg
}

func (l *Library) libraryLinkError(ctx context.Context, err error) *pb.LibraryReply {
	var fenced *store.FencedError
	var missing *store.MissingLibraryFile
	var rpc *connect.Error
	switch {
	case errors.As(err, &fenced):
		return &pb.LibraryReply{Result: &pb.LibraryReply_Fenced{Fenced: &pb.SessionReply_Fenced{Epoch: uint64(max(fenced.Epoch, 0))}}}
	case errors.Is(err, store.ErrDeleting):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_DELETING, tooltext.LibraryDeleting)
	case errors.Is(err, store.ErrNotFound):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_NOT_FOUND, tooltext.LibraryMissing)
	case errors.Is(err, store.ErrLibraryUploadLimit):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_USER_LIMIT, fmt.Sprintf(tooltext.Uploads, store.MaxLibraryUploads))
	case errors.Is(err, store.ErrLibraryItemLimit):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_QUOTA, fmt.Sprintf(tooltext.ItemLimit, store.MaxLibraryItems))
	case errors.Is(err, store.ErrStorageFull):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_QUOTA, fmt.Sprintf(tooltext.Quota, l.cfg.Quota))
	case errors.Is(err, errLibraryDownloadLimit):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_LIMIT, fmt.Sprintf(tooltext.Downloads, maxLibraryDownloadsPerUser, maxLibraryDownloads))
	case errors.Is(err, store.ErrLimit):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_LIMIT, tooltext.LibraryBusy)
	case errors.Is(err, errLibraryFileSize):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_TOO_LARGE, fmt.Sprintf(tooltext.LibraryFileLimit, store.MaxLibraryFileBytes))
	case errors.Is(err, errLibraryLinkSize):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_TOO_LARGE, tooltext.LibraryReplyLimit)
	case errors.Is(err, errNameSize):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_TOO_LARGE, fmt.Sprintf(tooltext.LibraryNameLimit, store.MaxLibraryNameBytes))
	case errors.Is(err, errPathSize):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_TOO_LARGE, fmt.Sprintf(tooltext.LibraryPathLimit, store.MaxLibraryPathBytes))
	case errors.Is(err, errDevicePathSize):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_TOO_LARGE, tooltext.DevicePathLimit)
	case errors.Is(err, errFileCount):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_TOO_LARGE, fmt.Sprintf(tooltext.LibraryCountLimit, store.MaxLibraryFiles))
	case errors.As(err, &missing):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_INVALID, fmt.Sprintf(tooltext.MissingFile, missing.Path))
	case errors.Is(err, errLibraryPage):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_INVALID, tooltext.LibraryPage)
	case errors.Is(err, store.ErrInvalid):
		return libraryRejection(pb.LibraryReply_Rejected_CODE_INVALID, tooltext.LibraryInvalid(err))
	case errors.As(err, &rpc) && rpc.Code() == connect.CodeInvalidArgument:
		return libraryRejection(pb.LibraryReply_Rejected_CODE_INVALID, tooltext.InvalidLibrary)
	default:
		if ctx.Err() == nil {
			l.cfg.Logger.WarnContext(ctx, "Library link operation unavailable", "error", err)
		}
		return libraryRejection(pb.LibraryReply_Rejected_CODE_UNAVAILABLE, tooltext.LibraryUnavailable)
	}
}

func libraryLinkOK() *pb.LibraryReply {
	return &pb.LibraryReply{Result: &pb.LibraryReply_Ok_{Ok: &pb.LibraryReply_Ok{}}}
}

func libraryLinkItem(item store.LibraryItem) *pb.LibraryReply {
	return &pb.LibraryReply{Result: &pb.LibraryReply_Item{Item: libraryProtoItem(item)}}
}

func (l *Library) serveLibraryLink(ctx context.Context, userID string, f store.Fence, req *pb.LibraryRequest, frameBytes int) (*pb.LibraryReply, error) {
	switch op := req.GetOp().(type) {
	case *pb.LibraryRequest_ListItems_:
		return l.linkListItems(ctx, userID, op.ListItems.GetPageToken(), frameBytes)
	case *pb.LibraryRequest_GetItem_:
		id := op.GetItem.GetItemId()
		if err := store.CheckLibraryID(id, "lib_"); err != nil {
			return nil, err
		}
		item, err := l.cfg.Store.GetLibraryItem(ctx, userID, id)
		if err != nil {
			return nil, err
		}
		return libraryLinkItem(item), nil
	case *pb.LibraryRequest_ListFolder_:
		return l.linkListFolder(ctx, userID, op.ListFolder, frameBytes)
	case *pb.LibraryRequest_ReadChunk_:
		return l.linkReadChunk(ctx, userID, op.ReadChunk, frameBytes)
	case *pb.LibraryRequest_DownloadToDevice_, *pb.LibraryRequest_ScanDeviceUpload_, *pb.LibraryRequest_UploadFromDevice_, *pb.LibraryRequest_PrepareDevice_:
		return l.transferLibrary(ctx, userID, f, req)
	case *pb.LibraryRequest_CancelTransfer_:
		if op.CancelTransfer.GetRequestId() == 0 {
			return nil, store.ErrInvalid
		}
		return libraryLinkOK(), nil
	default:
		return nil, store.ErrInvalid
	}
}

// The request ID and the envelope tags need at most 16 bytes.
const libraryReplyEnvelope = 16

func (l *Library) linkListItems(ctx context.Context, userID, token string, frameBytes int) (*pb.LibraryReply, error) {
	after, err := decodeLibraryCursor(token, "lib_")
	if err != nil {
		return nil, errLibraryPage
	}
	const page = 100
	items, err := l.cfg.Store.ListLibraryItems(ctx, userID, after, page+1)
	if err != nil {
		return nil, err
	}
	out := &pb.LibraryReply_Items{}
	reply := &pb.LibraryReply{Result: &pb.LibraryReply_Items_{Items: out}}
	for i, item := range items[:min(page, len(items))] {
		out.Items = append(out.Items, libraryProtoItem(item))
		prior := out.NextPageToken
		out.NextPageToken = ""
		if i+1 < len(items) {
			out.NextPageToken = encodeLibraryCursor(item.CreatedAt, item.ID)
		}
		if proto.Size(reply)+libraryReplyEnvelope > frameBytes {
			out.Items = out.Items[:i]
			out.NextPageToken = prior
			break
		}
	}
	if len(items) != 0 && len(out.Items) == 0 {
		return nil, errLibraryLinkSize
	}
	return reply, nil
}

func (l *Library) linkListFolder(ctx context.Context, userID string, req *pb.LibraryRequest_ListFolder, frameBytes int) (*pb.LibraryReply, error) {
	id, path := req.GetItemId(), req.GetPath()
	if err := store.CheckLibraryID(id, "lib_"); err != nil {
		return nil, err
	}
	if path != "" {
		if err := checkLinkPath(path); err != nil {
			return nil, err
		}
	}
	after, err := libraryFolderCursor(req.GetPageToken())
	if err != nil {
		return nil, errLibraryPage
	}
	const page = 200
	entries, err := l.cfg.Store.ListLibraryEntries(ctx, userID, id, path, after, page+1)
	if err != nil {
		return nil, err
	}
	out := &pb.LibraryReply_Entries{}
	reply := &pb.LibraryReply{Result: &pb.LibraryReply_Entries_{Entries: out}}
	for i, entry := range entries[:min(page, len(entries))] {
		out.Entries = append(out.Entries, libraryProtoEntry(entry))
		prior := out.NextPageToken
		out.NextPageToken = ""
		if i+1 < len(entries) {
			out.NextPageToken = encodeLibraryFolderCursor(out.Entries[i].GetName())
		}
		if proto.Size(reply)+libraryReplyEnvelope > frameBytes {
			out.Entries = out.Entries[:i]
			out.NextPageToken = prior
			break
		}
	}
	if len(entries) != 0 && len(out.Entries) == 0 {
		return nil, errLibraryLinkSize
	}
	return reply, nil
}

func (l *Library) linkReadChunk(ctx context.Context, userID string, req *pb.LibraryRequest_ReadChunk, frameBytes int) (*pb.LibraryReply, error) {
	result, err := l.libraryChunk(ctx, userID, req.GetItemId(), req.GetPath(), req.GetOffset(), req.GetLength(), frameBytes,
		func(ctx context.Context, obj store.LibraryObject, offset int64, data []byte) error {
			return l.readLibraryRange(ctx, obj, offset, data)
		})
	if err != nil {
		return nil, err
	}
	return &pb.LibraryReply{Result: &pb.LibraryReply_Chunk_{Chunk: result}}, nil
}

func (l *Library) libraryChunk(ctx context.Context, userID, id, path string, offset int64, length uint32, frameBytes int,
	read func(context.Context, store.LibraryObject, int64, []byte) error) (*pb.LibraryReply_Chunk, error) {
	if offset < 0 || length == 0 || length > libraryChunkBytes {
		return nil, store.ErrInvalid
	}
	if path != "" {
		if err := checkLinkPath(path); err != nil {
			return nil, err
		}
	}
	_, file, err := l.pinLibraryFile(ctx, userID, id, path)
	if err != nil {
		return nil, err
	}
	defer l.unpin(file.LibraryObjectKey)
	result := &pb.LibraryReply_Chunk{SizeBytes: file.Size, Sha256: file.SHA256}
	if offset < file.Size {
		// Allow room for the digest, size, nested tags and envelope.
		if frameBytes <= 128 {
			return nil, errLibraryLinkSize
		}
		result.Data = make([]byte, min(int64(length), file.Size-offset, int64(frameBytes-128)))
		if err := read(ctx, file.LibraryObject, offset, result.Data); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// Worker previews release the object and slot before returning the chunk.
func (l *Library) readLibraryRange(ctx context.Context, obj store.LibraryObject, offset int64, data []byte) error {
	if !l.downloads.take(obj.UserID) {
		return errLibraryDownloadLimit
	}
	defer l.downloads.release(obj.UserID)
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := time.AfterFunc(l.downloadStall, func() { cancel(context.DeadlineExceeded) })
	defer timer.Stop()
	progress := func() {
		if timer.Stop() {
			timer.Reset(l.downloadStall)
		}
	}
	body, err := l.openLibraryRange(ctx, obj, offset, progress)
	if err != nil {
		return err
	}
	defer body.Close()
	_, err = io.ReadFull(libraryProgressReader{libraryContextReader{ctx, body}, progress}, data)
	return err
}

func (l *Library) openLibraryRange(ctx context.Context, obj store.LibraryObject, offset int64, progress func()) (io.ReadCloser, error) {
	body, err := l.openLibraryObject(ctx, obj)
	if err != nil || offset == 0 {
		return body, err
	}
	if seeker, ok := body.(io.Seeker); ok {
		_, err = seeker.Seek(offset, io.SeekStart)
	} else {
		_, err = io.CopyN(io.Discard, libraryProgressReader{libraryContextReader{ctx, body}, progress}, offset)
	}
	if err != nil {
		_ = body.Close()
		return nil, err
	}
	return body, nil
}

type libraryContextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r libraryContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

var (
	errLibraryPage     = errors.New("invalid Library page token")
	errLibraryLinkSize = errors.New("Library size limit exceeded")
	errNameSize        = errors.New("Library name too long")
	errPathSize        = errors.New("Library path too long")
	errDevicePathSize  = errors.New("device path too long")
	errFileCount       = errors.New("too many Library files")
)

func checkLinkPath(path string) error {
	if len(path) > store.MaxLibraryPathBytes {
		return errPathSize
	}
	for segment := range strings.SplitSeq(path, "/") {
		if len(segment) > store.MaxLibraryNameBytes {
			return errNameSize
		}
	}
	return store.CheckLibraryPath(path)
}
