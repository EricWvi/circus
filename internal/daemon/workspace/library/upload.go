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

func (p *uploadPlan) scan() *pb.AttachmentTransferResult_Scanned {
	return &pb.AttachmentTransferResult_Scanned{DevicePath: p.root, Kind: p.kind, FileCount: uint32(len(p.files)), SizeBytes: p.total, Fingerprint: p.fingerprint}
}

var errOutsideUpload = failure(pb.AttachmentDeviceError_CODE_INVALID,
	"Attachment uploads must stay inside the session start directory. Copy the file or folder into that directory first.")

// Resolve aliases inside the start directory, then open the actual parent
// through a confined root. A rename or symlink swap after resolution cannot
// redirect the final no-follow stat/open outside the session directory.
func uploadParent(cwd, selected string) (*os.File, string, error) {
	base, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return nil, "", err
	}
	// Reject an out-of-tree absolute selection before probing its parent.
	local := func(root string) bool {
		rel, err := filepath.Rel(root, selected)
		return err == nil && filepath.IsLocal(rel)
	}
	if !local(cwd) && !local(base) {
		return nil, "", errOutsideUpload
	}
	parent, name := filepath.Split(selected)
	if selected == cwd || selected == base {
		parent, name = base, "."
	}
	resolved, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return nil, "", err
	}
	relative, err := filepath.Rel(base, resolved)
	if err != nil || !filepath.IsLocal(relative) || name == ".." {
		return nil, "", errOutsideUpload
	}
	root, err := os.OpenRoot(cwd)
	if err != nil {
		return nil, "", err
	}
	defer root.Close()
	dir, err := root.OpenFile(relative, os.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, "", err
	}
	return dir, name, nil
}

func (op *operation) walkUpload(cwd, path string) (*uploadPlan, error) {
	if !validPath(path) {
		return nil, failure(pb.AttachmentDeviceError_CODE_INVALID_NAME, "invalid upload path %q", path)
	}
	if err := op.ctx.Err(); err != nil {
		return nil, err
	}
	cwdInfo, err := os.Stat(cwd)
	if err != nil {
		return nil, err
	}
	if !cwdInfo.IsDir() {
		return nil, failure(pb.AttachmentDeviceError_CODE_NOT_FOUND, "working directory %q is not a directory", cwd)
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(cwd, path)
	}
	path = filepath.Clean(path)
	if !validPath(path) {
		return nil, failure(pb.AttachmentDeviceError_CODE_INVALID_NAME, "invalid upload path %q", path)
	}
	parent, name, err := uploadParent(cwd, path)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	p := &uploadPlan{root: path, kind: pb.LibraryItem_KIND_FILE}
	stat, err := statUpload(int(parent.Fd()), name)
	if err != nil {
		return nil, err
	}
	if stat.Mode&unix.S_IFMT == unix.S_IFDIR {
		root, info, err := openUpload(int(parent.Fd()), name)
		if err != nil {
			return nil, err
		}
		defer root.Close()
		if !info.IsDir() || identity(info) != statIdentity(stat) {
			return nil, changed(path)
		}
		p.kind = pb.LibraryItem_KIND_FOLDER
		p.addDirectory("", identity(info))
		w := uploadWalk{operation: op, plan: p, pending: []string{""}}
		if os.SameFile(info, cwdInfo) {
			w.skip = ".circus"
			w.protected, err = os.Lstat(filepath.Join(cwd, ".circus"))
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
		if err := w.walk(root); err != nil {
			return nil, err
		}
		if len(p.files) == 0 {
			return nil, failure(pb.AttachmentDeviceError_CODE_INVALID, "An attachment folder must contain at least one file. Folder: %q", path)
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
		return st, failure(pb.AttachmentDeviceError_CODE_NOT_REGULAR, "cannot upload symbolic link or special file %q", name)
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
				return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "too many entries under %q", w.plan.root)
			}
			if len(path) > store.MaxLibraryPathBytes {
				// Leave room for the limit and the final path components in the device diagnostic.
				tail := path[len(path)-256:]
				for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
					tail = tail[1:]
				}
				return failure(pb.AttachmentDeviceError_CODE_INVALID_NAME, "Attachment paths are limited to %d bytes. Path ending: %q", store.MaxLibraryPathBytes, tail)
			}
			if store.CheckLibraryPath(path) != nil {
				return failure(pb.AttachmentDeviceError_CODE_INVALID_NAME, "Attachment names must be 1 to %d UTF-8 bytes without slashes or control characters. Invalid name %q in %q", store.MaxLibraryNameBytes, entry.Name(), path)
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
		var st unix.Stat_t
		if unix.Fstatat(int(dir.Fd()), name, &st, unix.AT_SYMLINK_NOFOLLOW) == nil {
			protected := identity(w.protected)
			if protected.Inode == st.Ino && protected.Device == uint64(st.Dev) {
				return nil
			}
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
		return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "too many directories under %q", w.plan.root)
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
		return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "Attachment file size or count limit exceeded at %q", filepath.Join(p.root, path))
	}
	p.total += id.Size
	p.files = append(p.files, uploadFile{Path: path, Stat: id})
	return nil
}

func changed(path string) error {
	return failure(pb.AttachmentDeviceError_CODE_CHANGED, "content changed since the scan: %q", path)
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
	if err := op.expectOK(&pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_BeginUpload_{BeginUpload: &pb.AttachmentTransferRequest_BeginUpload{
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
	r, err := op.requestChecked(&pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_CommitUpload_{CommitUpload: &pb.AttachmentTransferRequest_CommitUpload{}}}, verify)
	if err == nil && r.GetItem() == nil {
		return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "missing committed attachment")
	}
	return err
}

func changedSinceScan(ctx context.Context, path string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, errOutsideUpload) {
		return err
	}
	switch deviceError(err).GetCode() {
	case pb.AttachmentDeviceError_CODE_INVALID, pb.AttachmentDeviceError_CODE_NOT_FOUND, pb.AttachmentDeviceError_CODE_NOT_REGULAR, pb.AttachmentDeviceError_CODE_INVALID_NAME, pb.AttachmentDeviceError_CODE_TOO_LARGE:
		return changed(path)
	default:
		return err
	}
}

func (op *operation) expectOK(req *pb.AttachmentTransferRequest) error {
	reply, err := op.request(req)
	if err == nil && reply.GetOk() == nil {
		return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "unexpected attachment upload reply")
	}
	return err
}

func (op *operation) declare(files []uploadFile) error {
	batch := &pb.AttachmentTransferRequest_DeclareFiles{}
	req := &pb.AttachmentTransferRequest{RequestId: ^uint64(0), TransferId: op.order.GetTransferId(),
		Op: &pb.AttachmentTransferRequest_DeclareFiles_{DeclareFiles: batch}}
	m := &pb.DaemonUplink{Payload: &pb.DaemonUplink_AttachmentTransferRequest{AttachmentTransferRequest: req}}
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
			return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "Attachment declaration does not fit on this link")
		}
		if err := op.expectOK(req); err != nil {
			return err
		}
		files = files[len(batch.Files):]
	}
	return nil
}

func uploadIO(path string, err error) error {
	return failure(pb.AttachmentDeviceError_CODE_IO, "read upload file %q: %v", path, err)
}

func uploadOpenError(path string, err error) error {
	var e *transferError
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) ||
		(errors.As(err, &e) && (e.code == pb.AttachmentDeviceError_CODE_CHANGED || e.code == pb.AttachmentDeviceError_CODE_NOT_REGULAR)) {
		return changed(path)
	}
	return uploadIO(path, err)
}

func scannedFile(cwd, root string, file uploadFile) (*os.File, error) {
	parent, name, err := uploadParent(cwd, root)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	f, info, err := openUpload(int(parent.Fd()), name)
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
	f, err := scannedFile(op.order.GetCwd(), root, file)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := op.sendChunks(f, file.Path, filepath.Join(root, file.Path), file.Stat); err != nil {
		return err
	}
	again, err := scannedFile(op.order.GetCwd(), root, file)
	if err != nil {
		return err
	}
	return again.Close()
}

// sendChunks waits for each write acknowledgement before reading again.
func (op *operation) sendChunks(f *os.File, path, name string, initial fileIdentity) error {
	size := initial.Size
	n := min(wire.LibraryChunkBytes, op.frame-len(path)-len(op.order.GetTransferId())-64)
	if n <= 0 {
		return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "Attachment chunk does not fit on this link")
	}
	buffer := make([]byte, min(int64(n), size))
	for offset := int64(0); offset < size; {
		if err := op.ctx.Err(); err != nil {
			return err
		}
		data := buffer[:min(int64(len(buffer)), size-offset)]
		if _, err := io.ReadFull(f, data); err != nil {
			if info, statErr := f.Stat(); statErr == nil && identity(info) != initial {
				return changed(name)
			}
			return uploadIO(name, err)
		}
		if err := op.expectOK(&pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_WriteChunk_{WriteChunk: &pb.AttachmentTransferRequest_WriteChunk{
			Path: path, Offset: offset, Data: data}}}); err != nil {
			return err
		}
		offset += int64(len(data))
	}
	info, err := f.Stat()
	if err != nil {
		return uploadIO(name, err)
	}
	if identity(info) != initial {
		return changed(name)
	}
	return nil
}
