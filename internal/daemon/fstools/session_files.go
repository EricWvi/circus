package fstools

import (
	"cmp"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/preview"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
)

const maxSessionRawEntries = 20000

var (
	errSessionOutside = errors.New("link leaves the working directory")
	errOutsideBusy    = errors.New("outside read slots are full")
)

// SessionFiles follows links in the requested path. The caller reserves a
// slot for every preview up front. A listing calls tryOutside once, just
// before it needs to follow a link outside the pinned root.
func SessionFiles(ctx context.Context, q *pb.SessionFileQuery, list bool, tryOutside func() bool) *pb.DeviceQueryResult {
	fail := func(code pb.DeviceQueryError_Code) *pb.DeviceQueryResult {
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: code}}}
	}
	root := q.GetRoot()
	if !filepath.IsAbs(root) || !utf8.ValidString(root) || strings.ContainsRune(root, 0) ||
		len(root) > rawFileMaxPath || !wire.ValidSessionFilePath(q.GetPath(), list) {
		return fail(pb.DeviceQueryError_CODE_FILES_INVALID_PATH)
	}
	result, err := readSessionPath(ctx, q, list, tryOutside)
	if err == nil {
		return result
	}
	if ctx.Err() != nil {
		return fail(pb.DeviceQueryError_CODE_FILES_TIMEOUT)
	}
	return fail(sessionFileErrorCode(err, list))
}

func sessionFileErrorCode(err error, list bool) pb.DeviceQueryError_Code {
	if errors.Is(err, syscall.ELOOP) || !list && (errors.Is(err, syscall.ENOTDIR) || errors.Is(err, syscall.ENAMETOOLONG)) {
		return pb.DeviceQueryError_CODE_FILES_NOT_FOUND
	}
	if errors.Is(err, errRawType) {
		return pb.DeviceQueryError_CODE_FILES_NOT_REGULAR
	}
	if errors.Is(err, errOutsideBusy) {
		return pb.DeviceQueryError_CODE_BUSY
	}
	switch rawFailureCode(err) {
	case pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT, pb.RawFileResult_Failure_CODE_NOT_FOUND:
		// A directory can become an escaping link after classification.
		// Treat the original path as gone and let a fresh request resolve it.
		return pb.DeviceQueryError_CODE_FILES_NOT_FOUND
	case pb.RawFileResult_Failure_CODE_NOT_REGULAR:
		return pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY
	case pb.RawFileResult_Failure_CODE_PERMISSION_DENIED:
		return pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED
	default:
		return pb.DeviceQueryError_CODE_FILES_IO
	}
}

func readSessionPath(ctx context.Context, q *pb.SessionFileQuery, list bool, tryOutside func() bool) (*pb.DeviceQueryResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if list {
		listing, err := listSessionFiles(ctx, q, tryOutside)
		if err != nil {
			return nil, err
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_ListSessionFiles{ListSessionFiles: listing}}, nil
	}
	dir, name := unix.AT_FDCWD, q.Path
	if !filepath.IsAbs(name) {
		fd, err := unix.Open(q.Root, sessionDirFlags, 0)
		if err != nil {
			return nil, err
		}
		defer unix.Close(fd)
		dir = fd
		if name == "" {
			name = "."
		}
	}
	var info unix.Stat_t
	if err := unix.Fstatat(dir, name, &info, 0); err != nil {
		return nil, err
	}
	if info.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, errRawType
	}
	file, err := openSessionFile(dir, name, &info)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := readSessionPreview(ctx, file, &info)
	if err != nil {
		return nil, err
	}
	return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: data}}, nil
}

type previewFile interface {
	io.Reader
	io.ReaderAt
	Fd() uintptr
	Stat() (os.FileInfo, error)
}

// An editor may truncate the file after Stat. Retry a short read once
// from byte zero on the same pinned inode, including size and type checks.
func readSessionPreview(ctx context.Context, file previewFile, before *unix.Stat_t) (*pb.SessionFilePreview, error) {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		opened, err := file.Stat()
		if err != nil {
			return nil, err
		}
		st := opened.Sys().(*syscall.Stat_t)
		if !opened.Mode().IsRegular() || before.Dev != st.Dev || before.Ino != st.Ino || opened.Size() < 0 {
			return nil, errRawChanged
		}
		if virtualSessionFile(int(file.Fd())) {
			data, size, err := preview.ReadUnknownSize(file)
			if err != nil {
				return nil, err
			}
			return &pb.SessionFilePreview{SizeBytes: size, Data: data}, nil
		}
		size := opened.Size()
		data, err := preview.Read(io.NewSectionReader(file, 0, size), size)
		if attempt == 0 && (errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)) {
			continue
		}
		if err != nil {
			return nil, err
		}
		return &pb.SessionFilePreview{SizeBytes: size, Data: data}, nil
	}
}

type sessionRoot struct {
	*os.Root
	supplied string
	real     string
}

func listSessionFiles(ctx context.Context, q *pb.SessionFileQuery, tryOutside func() bool) (*pb.ListSessionFilesResponse, error) {
	// Require a directory even if the configured root has become a FIFO.
	root, err := os.OpenRoot(q.Root + "/")
	if err != nil {
		return nil, err
	}
	defer root.Close()
	real, err := resolvedRoot(root, q.Root)
	if err != nil {
		return nil, err
	}
	r := sessionRoot{root, q.Root, real}
	name, info, err := r.resolve(ctx, ".", q.Path, 0)
	var dir *os.File
	const flags = unix.O_DIRECTORY | unix.O_NONBLOCK
	switch {
	case errors.Is(err, errSessionOutside):
		if !tryOutside() {
			return nil, errOutsideBusy
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Let the kernel apply its link limit to the entire original path,
		// including any links before the escape. Never reopen the named root.
		pin, err := root.OpenFile(".", sessionDirFlags, 0)
		if err != nil {
			return nil, err
		}
		defer pin.Close()
		fd, err := unix.Openat(int(pin.Fd()), q.Path, flags|unix.O_CLOEXEC, 0)
		if err != nil {
			return nil, err
		}
		dir = os.NewFile(uintptr(fd), q.Path)
		name = r.returnedDirectory(dir)
	case err != nil:
		return nil, err
	case !info.IsDir():
		return nil, syscall.ENOTDIR
	default:
		dir, err = root.OpenFile(name, flags, 0)
		if err != nil {
			return nil, err
		}
	}
	defer dir.Close()
	return r.list(ctx, dir.Readdirnames, int(dir.Fd()), name)
}

// An outside link may point back inside. Only resume resolving entries
// through the root if it still names the same opened directory.
func (r sessionRoot) returnedDirectory(dir *os.File) string {
	path, err := sessionDirectoryPath(dir, r.real)
	if err != nil {
		return ""
	}
	name, ok := insideRoot(r.real, path)
	if !ok {
		return ""
	}
	info, err := r.Lstat(name)
	if err != nil {
		return ""
	}
	if opened, err := dir.Stat(); err == nil && os.SameFile(info, opened) {
		return name
	}
	return ""
}

// Both spellings denote the pinned root. Strip only a complete prefix,
// leaving any ".." for the walk after it has followed preceding links.
func (r sessionRoot) relativeTarget(target string) (string, bool) {
	for _, root := range []string{r.supplied, r.real} {
		root = strings.TrimRight(root, "/")
		if target == root {
			return ".", true
		}
		if rel, ok := strings.CutPrefix(target, root+"/"); ok {
			return rel, true
		}
	}
	return "", false
}

// Stop before probing an outside target. Only an explicit request for
// the path may continue beyond that point.
func (r sessionRoot) resolve(ctx context.Context, name, path string, links int) (string, os.FileInfo, error) {
	for path != "" {
		if err := ctx.Err(); err != nil {
			return "", nil, err
		}
		part, rest, more := strings.Cut(path, "/")
		path = rest
		switch part {
		case "", ".":
			continue
		case "..":
			if name == "." && r.real != "/" {
				return "", nil, errSessionOutside
			}
			name = filepath.Dir(name)
			continue
		}
		next := filepath.Join(name, part)
		info, err := r.Lstat(next)
		if err != nil {
			return "", nil, err
		}
		if info.Mode()&os.ModeSymlink == 0 {
			if !more {
				return next, info, nil
			}
			if !info.IsDir() {
				return "", nil, syscall.ENOTDIR
			}
			name = next
			continue
		}
		target, err := r.Readlink(next)
		if err != nil {
			return "", nil, err
		}
		if more {
			rest = "/" + rest
		}
		return r.follow(ctx, name, target, rest, links+1)
	}
	info, err := r.Lstat(name)
	return name, info, err
}

func (r sessionRoot) follow(ctx context.Context, name, target, rest string, links int) (string, os.FileInfo, error) {
	if links > 40 {
		return "", nil, syscall.ELOOP
	}
	if filepath.IsAbs(target) {
		rel, ok := r.relativeTarget(target)
		if !ok {
			return "", nil, errSessionOutside
		}
		name, target = ".", rel
	}
	// At the filesystem root, ".." stays at "/" even in a link target.
	if r.real != "/" && !filepath.IsLocal(filepath.Join(name, target)) {
		return "", nil, errSessionOutside
	}
	return r.resolve(ctx, name, target+rest, links)
}

func sessionLinkText(target string) string {
	if !utf8.ValidString(target) {
		return ""
	}
	if len(target) > wire.MaxSessionLinkTargetBytes {
		end := wire.MaxSessionLinkTargetBytes
		for end > 0 && !utf8.RuneStart(target[end]) {
			end--
		}
		return target[:end]
	}
	return target
}

// Read each entry relative to the directory that supplied its name, even
// if a link in the requested path has since been replaced. An empty name
// means the directory is outside the root.
func (r sessionRoot) entry(ctx context.Context, fd int, name, base string) (*pb.SessionFileEntry, error) {
	var st unix.Stat_t
	if err := unix.Fstatat(fd, base, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return nil, err
	}
	if st.Mode&unix.S_IFMT == unix.S_IFLNK {
		return r.linkEntry(ctx, fd, name, base)
	}
	entry := &pb.SessionFileEntry{Name: base, Kind: pb.SessionFileEntry_KIND_OTHER}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFDIR:
		entry.Kind = pb.SessionFileEntry_KIND_DIRECTORY
	case unix.S_IFREG:
		size := st.Size
		entry.Kind, entry.SizeBytes = pb.SessionFileEntry_KIND_FILE, &size
	}
	return entry, nil
}

func (r sessionRoot) linkEntry(ctx context.Context, fd int, name, base string) (*pb.SessionFileEntry, error) {
	var buf [wire.MaxSessionLinkTargetBytes + utf8.UTFMax]byte
	n, err := unix.Readlinkat(fd, base, buf[:])
	if errors.Is(err, unix.EINVAL) {
		// The link was replaced between fstatat and readlinkat.
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, err
	}
	target := string(buf[:n])
	entry := &pb.SessionFileEntry{Name: base, Kind: pb.SessionFileEntry_KIND_OTHER, Symlink: true, LinkTarget: sessionLinkText(target)}
	// Never resolve a truncated target as if it were the full path.
	if name == "" || n == len(buf) {
		entry.Kind = pb.SessionFileEntry_KIND_LINK
		return entry, nil
	}
	_, info, err := r.follow(ctx, name, target, "", 1)
	switch {
	case errors.Is(err, errSessionOutside):
		entry.Kind = pb.SessionFileEntry_KIND_LINK
	case err != nil:
		// Dangling and looping links remain OTHER.
	case info.IsDir():
		entry.Kind = pb.SessionFileEntry_KIND_DIRECTORY
	case info.Mode().IsRegular():
		size := info.Size()
		entry.Kind, entry.SizeBytes = pb.SessionFileEntry_KIND_FILE, &size
	}
	return entry, nil
}

func (r sessionRoot) list(ctx context.Context, readNames func(int) ([]string, error), fd int, name string) (*pb.ListSessionFilesResponse, error) {
	out := &pb.ListSessionFilesResponse{Root: r.supplied}
	for raw := 0; raw < maxSessionRawEntries; {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		names, err := readNames(min(256, maxSessionRawEntries-raw))
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		raw += len(names)
		for _, base := range names {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if !utf8.ValidString(base) {
				continue
			}
			entry, err := r.entry(ctx, fd, name, base)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return nil, err
			}
			out.Entries = append(out.Entries, entry)
		}
		if raw == maxSessionRawEntries {
			out.Truncated = true
		}
	}
	slices.SortFunc(out.Entries, func(a, b *pb.SessionFileEntry) int {
		ad, bd := a.Kind == pb.SessionFileEntry_KIND_DIRECTORY, b.Kind == pb.SessionFileEntry_KIND_DIRECTORY
		if ad != bd {
			if ad {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.Name, b.Name)
	})
	if len(out.Entries) > wire.MaxSessionFileEntries {
		out.Entries = slices.Delete(out.Entries, wire.MaxSessionFileEntries, len(out.Entries))
		out.Truncated = true
	}
	// Only displayed text consumes the budget. A shorter link later in
	// the sorted listing may still fit after a longer one is omitted.
	remaining := wire.MaxSessionListingLinkBytes
	for _, entry := range out.Entries {
		if len(entry.LinkTarget) > remaining {
			entry.LinkTarget = ""
		}
		remaining -= len(entry.LinkTarget)
	}
	return out, nil
}
