package library

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/proto"
)

const (
	maxUploadDirectories = 10000
	maxUploadEntries     = 100000
)

type fileIdentity struct {
	Size, Modified, Changed int64
	Device, Inode           uint64
}

func identity(info os.FileInfo) fileIdentity {
	stat := info.Sys().(*syscall.Stat_t)
	return fileIdentity{Size: info.Size(), Modified: info.ModTime().UnixNano(), Changed: changeTime(stat), Device: uint64(stat.Dev), Inode: stat.Ino}
}

type uploadFile struct {
	Path string
	Stat fileIdentity
}

type uploadPlan struct {
	root        string
	kind        pb.LibraryItem_Kind
	files       []uploadFile
	total       int64
	dirs        [sha256.Size]byte
	fingerprint string
}

func (p *uploadPlan) scan() *pb.LibraryTransferResult_Scanned {
	return &pb.LibraryTransferResult_Scanned{DevicePath: p.root, Kind: p.kind, FileCount: uint32(len(p.files)), SizeBytes: p.total, Fingerprint: p.fingerprint}
}

// walkUpload opens every component below the selected root relative to the
// directory just checked. Only ancestors of the selected root may be symlinks.
func (op *operation) walkUpload(cwd, path string) (*uploadPlan, error) {
	if !validPath(path) {
		return nil, failure(pb.LibraryDeviceError_CODE_INVALID_NAME, "invalid upload path %q", path)
	}
	if err := op.ctx.Err(); err != nil {
		return nil, err
	}
	info, err := os.Stat(cwd)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, failure(pb.LibraryDeviceError_CODE_NOT_FOUND, "working directory %q is not a directory", cwd)
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(cwd, path)
	}
	path = filepath.Clean(path)
	if !validPath(path) {
		return nil, failure(pb.LibraryDeviceError_CODE_INVALID_NAME, "invalid upload path %q", path)
	}
	skip, protected, err := excludedWorkspace(cwd, path)
	if err != nil {
		return nil, err
	}
	p := &uploadPlan{root: path, kind: pb.LibraryItem_KIND_FILE}
	stat, err := statUpload(unix.AT_FDCWD, path)
	if err != nil {
		return nil, err
	}
	if stat.Mode&unix.S_IFMT == unix.S_IFDIR {
		root, info, err := openUpload(unix.AT_FDCWD, path)
		if err != nil {
			return nil, err
		}
		defer root.Close()
		if !info.IsDir() || identity(info) != statIdentity(stat) {
			return nil, changed(path)
		}
		p.kind = pb.LibraryItem_KIND_FOLDER
		p.addDirectory("", identity(info))
		w := uploadWalk{operation: op, plan: p, pending: []string{""}, skip: skip, protected: protected}
		if err := w.walk(root); err != nil {
			return nil, err
		}
		if len(p.files) == 0 {
			return nil, failure(pb.LibraryDeviceError_CODE_INVALID, "A Library folder must contain at least one file. Folder: %q", path)
		}
	} else if err := p.addFile("", statIdentity(stat)); err != nil {
		return nil, err
	}
	slices.SortFunc(p.files, func(a, b uploadFile) int { return strings.Compare(a.Path, b.Path) })
	hash := sha256.New()
	encoder := json.NewEncoder(hash)
	_ = encoder.Encode(p.kind)
	_ = encoder.Encode(p.dirs)
	for _, f := range p.files {
		_ = encoder.Encode(f)
		op.advance()
	}
	p.fingerprint = hex.EncodeToString(hash.Sum(nil))
	return p, nil
}

// Resolve the ancestors of both paths so a symlinked cwd or upload
// ancestor cannot disguise the session's workspace below the selected root.
func excludedWorkspace(cwd, selected string) (string, os.FileInfo, error) {
	realCwd, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return "", nil, err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(selected))
	if err != nil {
		return "", nil, err
	}
	root := filepath.Join(parent, filepath.Base(selected))
	workspace := filepath.Join(realCwd, ".circus")
	protected, err := os.Lstat(workspace)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", nil, err
	}
	relative, err := filepath.Rel(root, workspace)
	return filepath.ToSlash(relative), protected, err
}

func statIdentity(st unix.Stat_t) fileIdentity {
	return fileIdentity{Size: st.Size, Modified: st.Mtim.Nano(), Changed: st.Ctim.Nano(), Device: uint64(st.Dev), Inode: st.Ino}
}

func statUpload(parent int, name string) (unix.Stat_t, error) {
	var st unix.Stat_t
	if err := unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return st, &os.PathError{Op: "stat upload", Path: name, Err: err}
	}
	mode := st.Mode & unix.S_IFMT
	if mode != unix.S_IFREG && mode != unix.S_IFDIR {
		return st, failure(pb.LibraryDeviceError_CODE_NOT_REGULAR, "cannot upload symbolic link or special file %q", name)
	}
	return st, nil
}

func openUpload(parent int, name string) (*os.File, os.FileInfo, error) {
	st, err := statUpload(parent, name)
	if err != nil {
		return nil, nil, err
	}
	mode := st.Mode & unix.S_IFMT
	flags := unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC
	if mode == unix.S_IFDIR {
		flags |= unix.O_DIRECTORY
	}
	fd, err := unix.Openat(parent, name, flags, 0)
	if err != nil {
		return nil, nil, &os.PathError{Op: "open upload", Path: name, Err: err}
	}
	file := os.NewFile(uintptr(fd), name)
	info, err := file.Stat()
	if err == nil {
		got := identity(info)
		if got.Device != uint64(st.Dev) || got.Inode != st.Ino || info.IsDir() != (mode == unix.S_IFDIR) {
			err = changed(name)
		}
	}
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	return file, info, nil
}

type uploadWalk struct {
	*operation
	plan          *uploadPlan
	pending       []string
	skip          string
	protected     os.FileInfo
	dirs, entries int
}

// Reopen each directory from the validated root. Even a deep path keeps
// only the root and at most two descendant descriptors open.
func (w *uploadWalk) walk(root *os.File) error {
	for len(w.pending) > 0 {
		if err := w.ctx.Err(); err != nil {
			return err
		}
		next := w.pending[0]
		w.pending = w.pending[1:]
		if next == "" {
			if err := w.directory(root, next); err != nil {
				return err
			}
			continue
		}
		dir, info, err := openUploadMember(root, next)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			_ = dir.Close()
			return changed(filepath.Join(w.plan.root, next))
		}
		w.plan.addDirectory(next, identity(info))
		err = w.directory(dir, next)
		_ = dir.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func openUploadMember(root *os.File, relative string) (*os.File, os.FileInfo, error) {
	dir := root
	var info os.FileInfo
	for _, part := range strings.Split(relative, "/") {
		next, nextInfo, err := openUpload(int(dir.Fd()), part)
		if dir != root {
			_ = dir.Close()
		}
		if err != nil {
			return nil, nil, err
		}
		dir, info = next, nextInfo
	}
	return dir, info, nil
}

func (w *uploadWalk) directory(dir *os.File, prefix string) error {
	for {
		if err := w.ctx.Err(); err != nil {
			return err
		}
		entries, readErr := dir.ReadDir(128)
		for _, entry := range entries {
			if err := w.ctx.Err(); err != nil {
				return err
			}
			w.entries++
			path := entry.Name()
			if prefix != "" {
				path = prefix + "/" + path
			}
			if path == w.skip {
				w.advance()
				continue
			}
			if w.entries > maxUploadEntries {
				return failure(pb.LibraryDeviceError_CODE_TOO_LARGE, "too many entries under %q", w.plan.root)
			}
			if len(path) > store.MaxLibraryPathBytes {
				// Leave room for the limit and the final path components in the device diagnostic.
				tail := path[len(path)-256:]
				for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
					tail = tail[1:]
				}
				return failure(pb.LibraryDeviceError_CODE_INVALID_NAME, "Library paths are limited to %d bytes. Path ending: %q", store.MaxLibraryPathBytes, tail)
			}
			if store.CheckLibraryPath(path) != nil {
				return failure(pb.LibraryDeviceError_CODE_INVALID_NAME, "Library names must be 1 to %d UTF-8 bytes without slashes or control characters. Invalid name %q in %q", store.MaxLibraryNameBytes, entry.Name(), path)
			}
			if err := w.member(dir, entry.Name(), path); err != nil {
				return err
			}
			w.advance()
		}
		if errors.Is(readErr, io.EOF) {
			w.advance()
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func (w *uploadWalk) member(dir *os.File, name, path string) error {
	if w.protected != nil && strings.EqualFold(name, ".circus") {
		if info, err := os.Lstat(filepath.Join(w.plan.root, path)); err == nil && os.SameFile(info, w.protected) {
			return nil
		}
	}
	stat, err := statUpload(int(dir.Fd()), name)
	if err != nil {
		return err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
		return w.plan.addFile(path, statIdentity(stat))
	}
	w.dirs++
	if w.dirs > maxUploadDirectories {
		return failure(pb.LibraryDeviceError_CODE_TOO_LARGE, "too many directories under %q", w.plan.root)
	}
	w.pending = append(w.pending, path)
	return nil
}

func (p *uploadPlan) addDirectory(path string, id fileIdentity) {
	id.Size = 0
	data, _ := json.Marshal(uploadFile{Path: path, Stat: id})
	sum := sha256.Sum256(data)
	// Relative paths make each directory distinct; XOR is independent of
	// readdir order and includes empty directories at constant memory cost.
	for i, b := range sum {
		p.dirs[i] ^= b
	}
}

func (p *uploadPlan) addFile(path string, id fileIdentity) error {
	if id.Size > store.MaxLibraryFileBytes || len(p.files) >= store.MaxLibraryFiles {
		return failure(pb.LibraryDeviceError_CODE_TOO_LARGE, "Library file size or count limit exceeded at %q", filepath.Join(p.root, path))
	}
	p.total += id.Size
	p.files = append(p.files, uploadFile{Path: path, Stat: id})
	return nil
}

func changed(path string) error {
	return failure(pb.LibraryDeviceError_CODE_CHANGED, "content changed since approval: %q", path)
}

func (op *operation) upload() error {
	order := op.order.GetUpload()
	plan, err := op.walkUpload(op.order.GetCwd(), order.GetPath())
	if err != nil {
		return changedSinceScan(op.ctx, order.GetPath(), err)
	}
	if plan.fingerprint != order.GetFingerprint() {
		return changed(plan.root)
	}
	if err := op.expectOK(&pb.LibraryTransferRequest{Op: &pb.LibraryTransferRequest_BeginUpload_{BeginUpload: &pb.LibraryTransferRequest_BeginUpload{
		Kind: plan.kind, FileCount: uint32(len(plan.files)), TotalBytes: plan.total}}}); err != nil {
		return err
	}
	if plan.kind == pb.LibraryItem_KIND_FOLDER {
		if err := op.declare(plan.files); err != nil {
			return err
		}
	}
	for _, file := range plan.files {
		if err := op.sendFile(plan.root, file); err != nil {
			return err
		}
	}
	verify := func() error {
		again, err := op.walkUpload(op.order.GetCwd(), plan.root)
		if err != nil {
			return changedSinceScan(op.ctx, plan.root, err)
		}
		if again.fingerprint != plan.fingerprint {
			return changed(plan.root)
		}
		return nil
	}
	r, err := op.requestChecked(&pb.LibraryTransferRequest{Op: &pb.LibraryTransferRequest_CommitUpload_{CommitUpload: &pb.LibraryTransferRequest_CommitUpload{}}}, verify)
	if err == nil && r.GetItem() == nil {
		return failure(pb.LibraryDeviceError_CODE_CORRUPT, "missing committed Library item")
	}
	return err
}

func changedSinceScan(ctx context.Context, path string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	switch deviceError(err).GetCode() {
	case pb.LibraryDeviceError_CODE_INVALID, pb.LibraryDeviceError_CODE_NOT_FOUND, pb.LibraryDeviceError_CODE_NOT_REGULAR, pb.LibraryDeviceError_CODE_INVALID_NAME, pb.LibraryDeviceError_CODE_TOO_LARGE:
		return changed(path)
	default:
		return err
	}
}

func (op *operation) expectOK(req *pb.LibraryTransferRequest) error {
	reply, err := op.request(req)
	if err == nil && reply.GetOk() == nil {
		return failure(pb.LibraryDeviceError_CODE_CORRUPT, "unexpected Library upload reply")
	}
	return err
}

func (op *operation) declare(files []uploadFile) error {
	batch := &pb.LibraryTransferRequest_DeclareFiles{}
	req := &pb.LibraryTransferRequest{RequestId: ^uint64(0), TransferId: op.order.GetTransferId(),
		Op: &pb.LibraryTransferRequest_DeclareFiles_{DeclareFiles: batch}}
	m := &pb.DaemonUplink{Payload: &pb.DaemonUplink_LibraryTransferRequest{LibraryTransferRequest: req}}
	for len(files) != 0 {
		batch.Files = batch.Files[:0]
		req.RequestId = ^uint64(0)
		for _, file := range files[:min(1000, len(files))] {
			batch.Files = append(batch.Files, &pb.CreateFolderUploadRequest_File{Path: file.Path, SizeBytes: file.Stat.Size})
			if proto.Size(m) > op.frame {
				batch.Files = batch.Files[:len(batch.Files)-1]
				break
			}
		}
		if len(batch.Files) == 0 {
			return failure(pb.LibraryDeviceError_CODE_TOO_LARGE, "Library declaration does not fit on this link")
		}
		if err := op.expectOK(req); err != nil {
			return err
		}
		files = files[len(batch.Files):]
	}
	return nil
}

func uploadIO(path string, err error) error {
	return failure(pb.LibraryDeviceError_CODE_IO, "read upload file %q: %v", path, err)
}

func uploadOpenError(path string, err error) error {
	var e *transferError
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) ||
		(errors.As(err, &e) && (e.code == pb.LibraryDeviceError_CODE_CHANGED || e.code == pb.LibraryDeviceError_CODE_NOT_REGULAR)) {
		return changed(path)
	}
	return uploadIO(path, err)
}

func approvedFile(root string, file uploadFile) (*os.File, error) {
	f, info, err := openUpload(unix.AT_FDCWD, root)
	if err != nil {
		return nil, uploadOpenError(filepath.Join(root, file.Path), err)
	}
	if file.Path != "" {
		rootDir := f
		f, info, err = openUploadMember(rootDir, file.Path)
		_ = rootDir.Close()
		if err != nil {
			return nil, uploadOpenError(filepath.Join(root, file.Path), err)
		}
	}
	if !info.Mode().IsRegular() || identity(info) != file.Stat {
		_ = f.Close()
		return nil, changed(filepath.Join(root, file.Path))
	}
	return f, nil
}

func (op *operation) sendFile(root string, file uploadFile) error {
	f, err := approvedFile(root, file)
	if err != nil {
		return err
	}
	defer f.Close()
	n := min(wire.LibraryChunkBytes, op.frame-len(file.Path)-len(op.order.GetTransferId())-64)
	if n <= 0 {
		return failure(pb.LibraryDeviceError_CODE_TOO_LARGE, "Library chunk does not fit on this link")
	}
	buffer := make([]byte, min(int64(n), file.Stat.Size))
	for offset := int64(0); offset < file.Stat.Size; {
		if err := op.ctx.Err(); err != nil {
			return err
		}
		data := buffer[:min(int64(len(buffer)), file.Stat.Size-offset)]
		if _, err := io.ReadFull(f, data); err != nil {
			if info, statErr := f.Stat(); statErr == nil && identity(info) != file.Stat {
				return changed(filepath.Join(root, file.Path))
			}
			return uploadIO(filepath.Join(root, file.Path), err)
		}
		if err := op.expectOK(&pb.LibraryTransferRequest{Op: &pb.LibraryTransferRequest_WriteChunk_{WriteChunk: &pb.LibraryTransferRequest_WriteChunk{
			Path: file.Path, Offset: offset, Data: data}}}); err != nil {
			return err
		}
		offset += int64(len(data))
	}
	info, err := f.Stat()
	if err != nil {
		return uploadIO(filepath.Join(root, file.Path), err)
	}
	if identity(info) != file.Stat {
		return changed(filepath.Join(root, file.Path))
	}
	again, err := approvedFile(root, file)
	if err != nil {
		return err
	}
	return again.Close()
}
