package library

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/text/unicode/norm"
)

type downloadFile struct {
	path, target string
	size         int64
	digest       string
}

type downloadLayout struct {
	files  []downloadFile
	folder bool
	target string
}

type downloadDir struct {
	path  string
	names map[string]bool // true for a directory
}

func (op *operation) download() (*pb.AttachmentTransferResult_Downloaded, error) {
	order := op.order.GetDownload()
	id, sub := order.GetItemId(), order.GetPath()
	if err := store.CheckLibraryID(id, "att_"); err != nil || order.GetVersion() == 0 || order.GetVersion() > store.MaxAttachmentVersions {
		return nil, failure(pb.AttachmentDeviceError_CODE_INVALID, "invalid attachment id")
	}
	if sub != "" && store.CheckLibraryPath(sub) != nil {
		return nil, failure(pb.AttachmentDeviceError_CODE_INVALID_NAME, "invalid attachment path %q", sub)
	}
	if store.CheckLibraryName(order.GetName()) != nil || order.GetName() == "." || order.GetName() == ".." {
		return nil, failure(pb.AttachmentDeviceError_CODE_INVALID_NAME, "invalid attachment name")
	}
	name := path.Join(id, fmt.Sprintf("v%d", order.GetVersion()), order.GetName())
	if order.GetKind() == pb.LibraryItem_KIND_FILE {
		if sub != "" {
			return nil, failure(pb.AttachmentDeviceError_CODE_INVALID, "a file item has no subpaths")
		}

	} else if order.GetKind() != pb.LibraryItem_KIND_FOLDER {
		return nil, failure(pb.AttachmentDeviceError_CODE_INVALID, "invalid attachment kind")
	}
	layout, err := op.layout(name, sub, order.GetKind() == pb.LibraryItem_KIND_FOLDER)
	if err != nil {
		return nil, err
	}
	root, err := workspace(op.order.GetCwd())
	if err != nil {
		return nil, err
	}
	defer root.Close()
	info, err := root.Stat(".")
	if err != nil {
		return nil, err
	}
	dev := identity(info)
	unlock, err := op.copies.acquire(op, copyKey{device: dev.Device, inode: dev.Inode, item: id})
	if err != nil {
		return nil, err
	}
	defer unlock()
	normalize, err := op.checkNames(root, layout)
	if err != nil {
		return nil, err
	}
	if err := op.prepareLayout(root, layout, normalize); err != nil {
		return nil, err
	}

	var total, needed int64
	var missing []downloadFile
	for _, f := range layout.files {
		if err := op.ctx.Err(); err != nil {
			return nil, err
		}
		total += f.size
		cached, err := op.cachedCopy(root, f)
		if err != nil {
			return nil, err
		}
		if !cached {
			missing = append(missing, f)
			needed += f.size
		}
		op.advance()
	}
	if len(missing) != 0 {
		if err := op.copyMissing(root, dev.Device, missing, needed); err != nil {
			return nil, err
		}
	}
	if err := op.pruneLayout(root, layout, normalize); err != nil {
		return nil, err
	}
	return &pb.AttachmentTransferResult_Downloaded{DevicePath: filepath.Join(root.Name(), layout.target), FileCount: uint32(len(layout.files)), SizeBytes: total}, nil
}

func (op *operation) layout(item, sub string, folder bool) (downloadLayout, error) {
	layout := downloadLayout{target: path.Join(item, sub)}
	if folder {
		directory := true
		var selected *pb.FolderEntry
		if sub != "" {
			parent := path.Dir(sub)
			if parent == "." {
				parent = ""
			}
			found := false
			err := op.entries(parent, func(e *pb.FolderEntry) error {
				if e.GetPath() == sub {
					found, directory = true, e.GetDirectory()
					selected = e
				}
				return nil
			})
			if err != nil {
				return layout, err
			}
			if !found {
				return layout, failure(pb.AttachmentDeviceError_CODE_NOT_FOUND, "Attachment path %q was not found", sub)
			}
		}
		if directory {
			layout.folder = true
			err := op.directoryLayout(&layout, item, sub)
			slices.SortFunc(layout.files, func(a, b downloadFile) int { return comparePath(a.target, b.target) })
			return layout, err
		}
		f, err := listedFile(selected, layout.target)
		if err == nil {
			layout.files = []downloadFile{f}
		}
		return layout, err
	}
	f, err := op.fileMetadata(sub, layout.target)
	if err != nil {
		return layout, err
	}
	layout.files = []downloadFile{f}
	return layout, nil
}

func (op *operation) directoryLayout(layout *downloadLayout, item, dir string) error {
	return op.entries(dir, func(e *pb.FolderEntry) error {
		if e.GetDirectory() {
			return op.directoryLayout(layout, item, e.GetPath())
		}
		if len(layout.files) >= store.MaxLibraryFiles {
			return failure(pb.AttachmentDeviceError_CODE_TOO_LARGE, "too many files in attachment")
		}
		f, err := listedFile(e, path.Join(item, e.GetPath()))
		if err != nil {
			return err
		}
		layout.files = append(layout.files, f)
		return nil
	})
}

func listedFile(entry *pb.FolderEntry, target string) (downloadFile, error) {
	size, digest := entry.GetSizeBytes(), entry.GetSha256()
	if size < 0 || size > store.MaxLibraryFileBytes || !goodDigest(digest) {
		return downloadFile{}, failure(pb.AttachmentDeviceError_CODE_CORRUPT, "invalid attachment metadata for %q", entry.GetPath())
	}
	return downloadFile{path: entry.GetPath(), target: target, size: size, digest: digest}, nil
}

// Compare path segments so a directory's descendants form one contiguous run.
func comparePath(a, b string) int {
	for {
		x, restA, _ := strings.Cut(a, "/")
		y, restB, _ := strings.Cut(b, "/")
		if order := strings.Compare(x, y); order != 0 {
			return order
		}
		if restA == "" || restB == "" {
			return strings.Compare(restA, restB)
		}
		a, b = restA, restB
	}
}

func (layout downloadLayout) eachDirectory(visit func(downloadDir) error) error {
	if !layout.folder {
		return nil
	}
	return walkLayout(layout.target, layout.files, visit)
}

// Derive directory groups from the bounded leaf list, including folders
// with long single-child chains, without retaining every implicit directory.
func walkLayout(parent string, files []downloadFile, visit func(downloadDir) error) error {
	dir := downloadDir{path: parent, names: make(map[string]bool)}
	prefix := parent + "/"
	for _, file := range files {
		name, _, isDir := strings.Cut(strings.TrimPrefix(file.target, prefix), "/")
		dir.names[name] = isDir
	}
	if err := visit(dir); err != nil {
		return err
	}
	for len(files) != 0 {
		name, _, isDir := strings.Cut(strings.TrimPrefix(files[0].target, prefix), "/")
		if !isDir {
			files = files[1:]
			continue
		}
		child := prefix + name
		end := 1
		for end < len(files) && strings.HasPrefix(files[end].target, child+"/") {
			end++
		}
		if err := walkLayout(child, files[:end], visit); err != nil {
			return err
		}
		files = files[end:]
	}
	return nil
}

func (op *operation) entries(dir string, visit func(*pb.FolderEntry) error) error {
	seen := make(map[string]bool)
	page := ""
	for {
		r, err := op.request(&pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_ListFolder_{ListFolder: &pb.AttachmentTransferRequest_ListFolder{
			Path: dir, PageToken: page}}})
		if err != nil {
			return err
		}
		reply := r.GetEntries()
		if reply == nil {
			return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "missing attachment folder listing")
		}
		for _, e := range reply.GetEntries() {
			name, relative := e.GetName(), e.GetPath()
			if store.CheckLibraryName(name) != nil || name == "." || name == ".." || store.CheckLibraryPath(relative) != nil || relative != path.Join(dir, name) ||
				seen[name] || len(seen) >= store.MaxLibraryFiles {
				return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "invalid attachment folder entry %q", relative)
			}
			seen[name] = true
			if err := visit(e); err != nil {
				return err
			}
		}
		next := reply.GetNextPageToken()
		if next == "" {
			return nil
		}
		if next == page || len(reply.GetEntries()) == 0 {
			return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "invalid attachment folder page")
		}
		page = next
	}
}

func goodDigest(s string) bool {
	if len(s) != 64 || s != strings.ToLower(s) {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func (op *operation) fileMetadata(relative, target string) (downloadFile, error) {
	// An offset at or beyond the file limit returns only size and digest,
	// even when the file is empty or its local copy is already cached.
	r, err := op.readChunk(relative, store.MaxLibraryFileBytes, 1)
	if err != nil {
		return downloadFile{}, err
	}
	if len(r.GetData()) != 0 || r.GetSizeBytes() < 0 || r.GetSizeBytes() > store.MaxLibraryFileBytes || !goodDigest(r.GetSha256()) {
		return downloadFile{}, failure(pb.AttachmentDeviceError_CODE_CORRUPT, "invalid attachment metadata for %q", relative)
	}
	return downloadFile{path: relative, target: target, size: r.GetSizeBytes(), digest: r.GetSha256()}, nil
}

func (op *operation) readChunk(path string, offset int64, length uint32) (*pb.AttachmentTransferReply_Chunk, error) {
	req := &pb.AttachmentTransferRequest{Op: &pb.AttachmentTransferRequest_ReadChunk_{ReadChunk: &pb.AttachmentTransferRequest_ReadChunk{
		Path: path, Offset: offset, Length: length}}}
	r, err := op.request(req)
	if err != nil {
		return nil, err
	}
	if r.GetChunk() == nil {
		return nil, failure(pb.AttachmentDeviceError_CODE_CORRUPT, "missing attachment chunk for %q", path)
	}
	return r.GetChunk(), nil
}

func recordPath(target string) string {
	return fmt.Sprintf("%s/%x", cacheDir, sha256.Sum256([]byte(target)))
}

type copyRecord struct {
	Digest                  string
	Size, Modified, Changed int64
	Device, Inode           uint64
}

func record(info os.FileInfo, digest string) copyRecord {
	id := identity(info)
	return copyRecord{Digest: digest, Size: id.Size, Modified: id.Modified, Changed: id.Changed, Device: id.Device, Inode: id.Inode}
}

func (op *operation) cachedCopy(root *os.Root, copy downloadFile) (bool, error) {
	data, err := smallRecord(root, recordPath(copy.target), 512)
	if err != nil {
		return false, err
	}
	var stored copyRecord
	if json.Unmarshal(data, &stored) != nil || stored.Digest != copy.digest {
		return false, nil
	}
	file, err := noFollow(root, copy.target, os.O_RDONLY, 0)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ELOOP) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return false, err
	}
	if !owns(info) || !info.Mode().IsRegular() || info.Size() != copy.size {
		return false, nil
	}
	if info.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0400 {
		if err := file.Chmod(0400); err != nil {
			return false, err
		}
		info, err = file.Stat()
		if err != nil {
			return false, err
		}
	}
	current := record(info, copy.digest)
	if current == stored {
		return true, nil
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(copyHashReader{op, file}, copy.size+1))
	if err != nil {
		return false, err
	}
	if n != copy.size || hex.EncodeToString(hash.Sum(nil)) != copy.digest {
		return false, nil
	}
	after, err := file.Stat()
	if err != nil {
		return false, err
	}
	live, err := root.Lstat(copy.target)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if record(after, copy.digest) != current || !os.SameFile(after, live) || record(live, copy.digest) != current {
		return false, nil
	}
	return true, saveRecord(root, copy.target, current)
}

type copyHashReader struct {
	op *operation
	r  io.Reader
}

func (r copyHashReader) Read(p []byte) (int, error) {
	if err := r.op.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := r.r.Read(p)
	if n > 0 {
		r.op.advance()
	}
	return n, err
}

func saveRecord(root *os.Root, target string, r copyRecord) error {
	data, _ := json.Marshal(r)
	return atomicRecord(root, cacheDir, recordPath(target), data)
}

func (op *operation) copyMissing(root *os.Root, device uint64, files []downloadFile, bytes int64) error {
	reservation, err := op.disk.reserve(root, device, bytes)
	if err != nil {
		return err
	}
	defer reservation.close()
	for _, file := range files {
		if err := op.copyFile(root, reservation, file); err != nil {
			return err
		}
		op.advance()
	}
	return nil
}

func (op *operation) copyFile(root *os.Root, reservation *diskReservation, copy downloadFile) error {
	f, tmp, err := temporary(root, cacheDir)
	if err != nil {
		return err
	}
	defer f.Close()
	defer root.Remove(tmp)
	hash := sha256.New()
	for offset := int64(0); offset < copy.size; {
		r, err := op.readChunk(copy.path, offset, uint32(min(wire.LibraryChunkBytes, copy.size-offset)))
		if err != nil {
			return err
		}
		if err := op.ctx.Err(); err != nil {
			return err
		}
		data := r.GetData()
		if r.GetSizeBytes() != copy.size || r.GetSha256() != copy.digest || len(data) == 0 ||
			len(data) > wire.LibraryChunkBytes || int64(len(data)) > copy.size-offset {
			return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "unexpected attachment chunk for %q", copy.path)
		}
		if err := reservation.write(f, data); err != nil {
			return err
		}
		_, _ = hash.Write(data)
		offset += int64(len(data))
		op.advance()
	}
	if hex.EncodeToString(hash.Sum(nil)) != copy.digest {
		return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "Attachment checksum mismatch for %q", copy.path)
	}
	if err := f.Chmod(0400); err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if info.Size() != copy.size {
		return failure(pb.AttachmentDeviceError_CODE_CORRUPT, "Attachment size mismatch for %q", copy.path)
	}
	if err := op.ctx.Err(); err != nil {
		return err
	}
	if err := root.Rename(tmp, copy.target); err != nil {
		return err
	}
	// Publishing the rename can change the inode's change time.
	info, err = f.Stat()
	if err != nil {
		return err
	}
	return saveRecord(root, copy.target, record(info, copy.digest))
}

func nameConflict(name string) error {
	return failure(pb.AttachmentDeviceError_CODE_NAME_CONFLICT, "Attachment name %q conflicts with another spelling on this file system", name)
}

func (op *operation) checkNames(root *os.Root, layout downloadLayout) (func(string) string, error) {
	normalize := func(s string) string { return s }
	if !layout.folder {
		return normalize, nil
	}
	probe := cacheDir + "/.layout-" + rand.Text()
	if err := root.Mkdir(probe, 0700); err != nil {
		return nil, err
	}
	defer root.RemoveAll(probe)
	if err := privateDirectory(root, probe); err != nil {
		return nil, err
	}
	for _, name := range []string{"Aa", "é"} {
		if err := root.Mkdir(probe+"/"+name, 0700); err != nil {
			return nil, err
		}
	}
	_, caseErr := root.Lstat(probe + "/aa")
	_, normErr := root.Lstat(probe + "/e\u0301")
	for _, err := range []error{caseErr, normErr} {
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	if normErr == nil {
		normalize = norm.NFD.String
	}
	if caseErr == nil || normErr == nil {
		scratch := probe + "/names"
		err := layout.eachDirectory(func(dir downloadDir) error {
			if len(dir.names) < 2 {
				return nil
			}
			if err := privateDirectory(root, scratch); err != nil {
				return err
			}
			if err := op.probeNames(dir, scratch, root.Mkdir); err != nil {
				return err
			}
			return root.RemoveAll(scratch)
		})
		if err != nil {
			return nil, err
		}
	}
	return normalize, nil
}

func (op *operation) probeNames(dir downloadDir, scratch string, mkdir func(string, os.FileMode) error) error {
	for name := range dir.names {
		if err := op.ctx.Err(); err != nil {
			return err
		}
		op.advance()
		if err := mkdir(path.Join(scratch, name), 0700); err != nil {
			if errors.Is(err, os.ErrExist) {
				return nameConflict(path.Join(dir.path, name))
			}
			return err
		}
	}
	return nil
}

func (op *operation) requireExact(root *os.Root, target string, normalize func(string) string) error {
	if _, err := root.Lstat(target); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	f, err := noFollow(root, path.Dir(target), os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	want := normalize(path.Base(target))
	for {
		if err := op.ctx.Err(); err != nil {
			return err
		}
		names, err := f.Readdirnames(128)
		for _, name := range names {
			if normalize(name) == want {
				return nil
			}
		}
		if errors.Is(err, io.EOF) {
			return nameConflict(target)
		}
		if err != nil {
			return err
		}
		op.advance()
	}
}

func (op *operation) prepareLayout(root *os.Root, layout downloadLayout, normalize func(string) string) error {
	parent := "."
	for part := range strings.SplitSeq(path.Dir(layout.target), "/") {
		if part == "." {
			continue
		}
		parent = path.Join(parent, part)
		if err := op.requireExact(root, parent, norm.NFD.String); err != nil {
			return err
		}
		if err := privateDirectory(root, parent); err != nil {
			return err
		}
		op.advance()
	}
	if err := op.requireExact(root, layout.target, norm.NFD.String); err != nil {
		return err
	}
	if !layout.folder {
		info, err := root.Lstat(layout.target)
		if errors.Is(err, os.ErrNotExist) || err == nil && info.Mode().IsRegular() {
			return nil
		}
		if err != nil {
			return err
		}
		return root.RemoveAll(layout.target)
	}
	return layout.eachDirectory(func(dir downloadDir) error {
		if err := op.ctx.Err(); err != nil {
			return err
		}
		if err := privateDirectory(root, dir.path); err != nil {
			return err
		}
		spellings, err := op.localSpellings(root, dir, normalize)
		if err != nil {
			return err
		}
		for name, isDir := range dir.names {
			if err := op.ctx.Err(); err != nil {
				return err
			}
			child := path.Join(dir.path, name)
			info, err := root.Lstat(child)
			if errors.Is(err, os.ErrNotExist) {
				op.advance()
				continue
			}
			if err != nil {
				return err
			}
			if !spellings[normalize(name)] || (isDir && !info.IsDir()) || (!isDir && !info.Mode().IsRegular()) {
				if err := root.RemoveAll(child); err != nil {
					return err
				}
			}
			op.advance()
		}
		return nil
	})
}

func (op *operation) localSpellings(root *os.Root, dir downloadDir, normalize func(string) string) (map[string]bool, error) {
	expected := make(map[string]bool, len(dir.names))
	for name := range dir.names {
		expected[normalize(name)] = true
	}
	exact := make(map[string]bool, len(expected))
	f, err := noFollow(root, dir.path, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	for {
		if err := op.ctx.Err(); err != nil {
			return nil, err
		}
		names, readErr := f.Readdirnames(128)
		for _, name := range names {
			if !utf8.ValidString(name) {
				continue
			}
			if key := normalize(name); expected[key] {
				exact[key] = true
			}
		}
		if errors.Is(readErr, io.EOF) {
			return exact, nil
		}
		if readErr != nil {
			return nil, readErr
		}
		op.advance()
	}
}

func (op *operation) pruneLayout(root *os.Root, layout downloadLayout, normalize func(string) string) error {
	err := layout.eachDirectory(func(dir downloadDir) error {
		expected := make(map[string]bool, len(dir.names))
		for name := range dir.names {
			expected[normalize(name)] = true
		}
		return op.pruneDirectory(root, dir.path, expected, normalize)
	})
	if err != nil {
		return err
	}
	return op.ctx.Err()
}

func (op *operation) pruneDirectory(root *os.Root, dir string, expected map[string]bool, normalize func(string) string) error {
	f, err := noFollow(root, dir, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		names, readErr := f.Readdirnames(128)
		for _, name := range names {
			if err := op.ctx.Err(); err != nil {
				return err
			}
			if !utf8.ValidString(name) || !expected[normalize(name)] {
				if err := root.RemoveAll(path.Join(dir, name)); err != nil {
					return err
				}
			}
			op.advance()
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}
