package library

import (
	"errors"
	"io"
	"os"
	"syscall"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/sessionfile"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

func (op *operation) takeFile(path string) error {
	if !wire.ValidSessionFilePath(path, false) {
		return failure(pb.AttachmentDeviceError_CODE_INVALID, "invalid session file path")
	}
	f, before, err := sessionfile.Open(op.order.Cwd, path)
	if err != nil {
		switch {
		case errors.Is(err, sessionfile.ErrNotRegular):
			return failure(pb.AttachmentDeviceError_CODE_NOT_REGULAR, "not a regular file")
		case errors.Is(err, sessionfile.ErrChanged):
			return changed(path)
		case errors.Is(err, os.ErrPermission), errors.Is(err, syscall.EROFS):
			return failure(pb.AttachmentDeviceError_CODE_PERMISSION_DENIED, "permission denied")
		case errors.Is(err, syscall.ELOOP), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.ENAMETOOLONG):
			return failure(pb.AttachmentDeviceError_CODE_NOT_FOUND, "file not found")
		}
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !sessionfile.Matches(info, before) {
		return changed(path)
	}
	if sessionfile.Virtual(int(f.Fd())) {
		snapshot, err := op.snapshotVirtual(f)
		if err != nil {
			return err
		}
		defer snapshot.Close()
		after, err := f.Stat()
		if err != nil {
			return err
		}
		if identity(after) != identity(info) {
			return changed(path)
		}
		f = snapshot
		info, err = f.Stat()
		if err != nil {
			return err
		}
	}
	if info.Size() > store.MaxLibraryFileBytes {
		return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "session file exceeds attachment size limit")
	}
	if err := op.expectOK(&pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_BeginUpload_{BeginUpload: &pb.AttachmentTransferRequest_BeginUpload{
		Kind: pb.LibraryItem_KIND_FILE, FileCount: 1, TotalBytes: info.Size()}}}); err != nil {
		return err
	}
	return op.sendChunks(f, "", path, identity(info))
}

const maxVirtualFileBytes = 64 << 20

// procfs and sysfs report unreliable lengths. Count one bounded snapshot
// before declaring its size, even when the virtual file cannot be rewound.
func (op *operation) snapshotVirtual(f *os.File) (*os.File, error) {
	if op.readers.StateDir == "" {
		return nil, errors.New("missing daemon state directory")
	}
	out, err := os.CreateTemp(op.readers.StateDir, ".circus-session-file-")
	if err != nil {
		return nil, err
	}
	if err := os.Remove(out.Name()); err != nil {
		_ = out.Close()
		_ = os.Remove(out.Name())
		return nil, err
	}
	src := virtualReader{op, f}
	n, err := io.Copy(out, io.LimitReader(src, maxVirtualFileBytes))
	if err == nil && n == maxVirtualFileBytes {
		// Probe for overflow without writing more than the snapshot limit.
		var extra [1]byte
		if _, err = io.ReadFull(src, extra[:]); err == nil {
			err = failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "virtual file exceeds 64 MiB")
		} else if errors.Is(err, io.EOF) {
			err = nil
		}
	}
	if err == nil {
		_, err = out.Seek(0, io.SeekStart)
	}
	if err != nil {
		_ = out.Close()
		return nil, err
	}
	return out, nil
}

type virtualReader struct {
	op   *operation
	file *os.File
}

func (r virtualReader) Read(p []byte) (int, error) {
	if err := r.op.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := r.file.Read(p)
	if n > 0 {
		r.op.advance()
	}
	return n, err
}
