package webapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"path"
	"strconv"
	"syscall"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

// A browser transfer only accepts a single file declaration and a contiguous
// stream. The terminal result confirms the daemon's final descriptor check.
type sessionFileTransfer struct {
	run            gateway.LibraryRunner
	order          *pb.AttachmentTransfer
	name           string
	size, received int64
}

func (s *Service) fileTransfer(ctx context.Context, userID, sessionID, selected string) (*sessionFileTransfer, *fileFailure) {
	if !wire.ValidSessionFilePath(selected, false) {
		return nil, &filesInvalid
	}
	device, root, failure := s.sessionFileTarget(ctx, userID, sessionID)
	if failure != nil {
		return nil, failure
	}
	if s.library == nil || s.library.deviceLibrary == nil {
		return nil, &filesOffline
	}
	run, err := s.library.deviceLibrary(ctx, userID, device)
	if err != nil {
		return nil, transferFailure(nil, err)
	}
	id, err := libraryID("take_")
	if err != nil {
		return nil, &filesInternal
	}
	order := &pb.AttachmentTransfer{
		TransferId: id, SessionId: sessionID, Cwd: root,
		Op: &pb.AttachmentTransfer_TakeFile_{TakeFile: &pb.AttachmentTransfer_TakeFile{Path: selected}},
	}
	return &sessionFileTransfer{run: run, order: order, name: path.Base(selected), size: -1}, nil
}

func (t *sessionFileTransfer) receive(ctx context.Context, begin func(context.Context, int64) error, write func([]byte, bool, func()) error) (*fileFailure, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var failure *fileFailure
	var localErr error
	step := func(ctx context.Context, r *pb.AttachmentTransferRequest, _ int, progress func()) *pb.AttachmentTransferReply {
		if ctx.Err() != nil || failure != nil || localErr != nil {
			return transferEnded()
		}
		switch {
		case r.GetProgress() != nil:
		case r.GetBeginUpload() != nil:
			b := r.GetBeginUpload()
			switch {
			case t.size >= 0 || b.Kind != pb.LibraryItem_KIND_FILE || b.FileCount != 1 || b.TotalBytes < 0:
				failure = &filesInternal
			case b.TotalBytes > store.MaxLibraryFileBytes:
				failure = &filesTooLarge
			default:
				t.size = b.TotalBytes
				if begin != nil {
					localErr = begin(ctx, t.size)
				}
			}
		case r.GetWriteChunk() != nil:
			c := r.GetWriteChunk()
			n := int64(len(c.Data))
			if c.Path != "" || c.Offset != t.received || n == 0 || n > wire.LibraryChunkBytes || n > t.size-t.received {
				failure = &filesInternal
			} else {
				t.received += n
				localErr = write(c.Data, t.received == t.size, progress)
			}
		default:
			failure = &filesInternal
		}
		if failure != nil || localErr != nil {
			cancel()
			return transferEnded()
		}
		return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ok_{Ok: &pb.AttachmentTransferReply_Ok{}}}
	}
	result, err := t.run(ctx, t.order, step, func() {})
	if failure != nil || localErr != nil {
		return failure, localErr
	}
	if err != nil || result.GetTaken() == nil || t.received != t.size {
		return transferFailure(result.GetError(), err), nil
	}
	return nil, nil
}

func transferEnded() *pb.AttachmentTransferReply {
	return &pb.AttachmentTransferReply{Result: &pb.AttachmentTransferReply_Ended_{Ended: &pb.AttachmentTransferReply_Ended{}}}
}

func transferFailure(device *pb.AttachmentDeviceError, err error) *fileFailure {
	switch {
	case errors.Is(err, gateway.ErrLibraryBusy):
		return &filesBusy
	case errors.Is(err, gateway.ErrNoRoute):
		return &filesOffline
	case errors.Is(err, context.DeadlineExceeded):
		return &filesTimeout
	case err != nil:
		return &filesInternal
	}
	switch device.GetCode() {
	case pb.AttachmentDeviceError_CODE_INVALID:
		return &filesInvalid
	case pb.AttachmentDeviceError_CODE_NOT_FOUND:
		return &fileFailure{connect.CodeNotFound, "FILES_PATH_NOT_FOUND"}
	case pb.AttachmentDeviceError_CODE_PERMISSION_DENIED:
		return &fileFailure{connect.CodePermissionDenied, "FILES_PERMISSION_DENIED"}
	case pb.AttachmentDeviceError_CODE_BUSY:
		return &filesBusy
	case pb.AttachmentDeviceError_CODE_NOT_REGULAR:
		return &filesNotRegular
	case pb.AttachmentDeviceError_CODE_TOO_LARGE:
		return &filesTooLarge
	case pb.AttachmentDeviceError_CODE_CHANGED:
		return &filesChanged
	case pb.AttachmentDeviceError_CODE_CANCELED, pb.AttachmentDeviceError_CODE_SHUTTING_DOWN:
		return &filesOffline
	default:
		return &filesInternal
	}
}

func (s *Service) downloadSessionFile(w http.ResponseWriter, r *http.Request) {
	selected, err := libraryQuery(r, "path")
	if err != nil {
		filesInvalid.refuse(w)
		return
	}
	u, _ := auth.WebUser(r.Context())
	t, failure := s.fileTransfer(r.Context(), u.ID, r.PathValue("session"), selected)
	if failure != nil {
		failure.refuse(w)
		return
	}
	if !s.library.downloads.take(u.ID) {
		filesBusy.refuse(w)
		return
	}
	defer s.library.downloads.release(u.ID)

	started := false
	write := func(data []byte, progress func()) error {
		if !started {
			libraryAttachment(w, t.name)
			w.Header().Set("Content-Length", strconv.FormatInt(t.size, 10))
			started = true
			w.WriteHeader(http.StatusOK)
		}
		for len(data) > 0 {
			n := min(len(data), streamWriteChunk)
			if _, err := w.Write(data[:n]); err != nil {
				return err
			}
			data = data[n:]
			if progress != nil {
				progress()
			}
		}
		return http.NewResponseController(w).Flush()
	}
	// Even a complete Content-Length is a success to an HTTP/1 client.
	// Withhold the final chunk until Taken, including for one-chunk files.
	var tail []byte
	failure, err = t.receive(r.Context(), nil, func(data []byte, last bool, progress func()) error {
		if last {
			tail = data
			return nil
		}
		return write(data, progress)
	})
	if failure != nil && !started {
		failure.refuse(w)
		return
	}
	if failure != nil || err != nil || write(tail, nil) != nil {
		panic(http.ErrAbortHandler)
	}
}

func (s *Service) SaveSessionFileAsAttachment(ctx context.Context, req *connect.Request[pb.SaveSessionFileAsAttachmentRequest]) (*connect.Response[pb.SaveSessionFileAsAttachmentResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	sid := req.Msg.SessionId
	t, failure := s.fileTransfer(ctx, u.ID, sid, req.Msg.Path)
	if failure != nil {
		return nil, failure.rpcError()
	}
	l := s.library
	if !l.uploads.take(u.ID) {
		return nil, libraryLimitError("TOO_MANY_UPLOADS", errLibraryUploadRequests)
	}
	defer l.uploads.release(u.ID)

	item := store.LibraryItem{UserID: u.ID, Name: t.name, Kind: store.LibraryFile, FileCount: 1}
	var spool *libraryObjectSpool
	var pipe *io.PipeWriter
	var meta store.LibraryObject
	var spoolErr error
	done := make(chan struct{})
	begin := func(ctx context.Context, size int64) error {
		if err := store.CheckLibraryName(item.Name); err != nil {
			return err
		}
		item.Size = size
		if err := l.checkBackend(ctx); err != nil {
			return err
		}
		if err := l.cfg.Store.CheckAttachmentQuota(ctx, u.ID, sid, size, l.cfg.Quota, l.cfg.Now().UnixMilli()); err != nil {
			return err
		}
		var err error
		spool, err = l.newLibraryObjectSpool(size)
		if err != nil {
			return err
		}
		// Use the same one-pass compression and hashing as browser PUTs. The
		// pipe has no buffer and the runner joins every step before returning.
		reader, writer := io.Pipe()
		pipe = writer
		go func() {
			defer close(done)
			meta, spoolErr = spoolLibraryFile(reader, spool, size)
			_ = reader.CloseWithError(spoolErr)
		}()
		return nil
	}
	failure, err = t.receive(ctx, begin, func(data []byte, _ bool, _ func()) error {
		_, err := pipe.Write(data)
		return err
	})
	if spool != nil {
		defer spool.Close()
		_ = pipe.Close()
		<-done
	}
	if failure != nil {
		return nil, failure.rpcError()
	}
	if err == nil {
		err = spoolErr
	}
	if err == nil {
		meta.UserID = u.ID
		item, err = l.publishSessionFile(ctx, sid, item, meta, spool)
	}
	if err != nil {
		if errors.Is(err, syscall.ENOSPC) {
			err = store.ErrDiskFull
		}
		return nil, l.rpcError(ctx, err)
	}
	if item.Size > 0 {
		l.cfg.StorageChanged(u.ID)
	}
	return connect.NewResponse(&pb.SaveSessionFileAsAttachmentResponse{AttachmentId: item.ID, Name: item.Name, SizeBytes: item.Size}), nil
}

func (l *Library) publishSessionFile(ctx context.Context, sid string, item store.LibraryItem, meta store.LibraryObject, spool *libraryObjectSpool) (store.LibraryItem, error) {
	// As with browser PUTs, S3 bounds stalls on the network. A multipart
	// upload can keep sending bytes long after reading a part from disk.
	err := l.publish(ctx, meta, spool.put(l.cfg.Objects), func(key store.LibraryObjectKey) error {
		id, err := libraryID("att_")
		if err != nil {
			return err
		}
		item.ID, item.SHA256, item.CreatedAt = id, key.SHA256, l.cfg.Now().UnixMilli()
		item, err = l.cfg.Store.CreateAttachmentFile(ctx, sid, item, l.cfg.Quota)
		return err
	})
	return item, err
}
