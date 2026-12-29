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

// SessionFiles runs one read-only query against a pinned working directory.
// The link splits a successful preview into chunks after the read completes.
func SessionFiles(ctx context.Context, q *pb.SessionFileQuery, list bool) *pb.DeviceQueryResult {
	fail := func(code pb.DeviceQueryError_Code) *pb.DeviceQueryResult {
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: code}}}
	}
	root := q.GetRoot()
	if !filepath.IsAbs(root) || !utf8.ValidString(root) || strings.ContainsRune(root, 0) ||
		len(root) > rawFileMaxPath || !wire.ValidSessionFilePath(q.GetPath()) {
		return fail(pb.DeviceQueryError_CODE_FILES_INVALID_PATH)
	}
	result, err := readSessionPath(ctx, q, list)
	if err == nil {
		return result
	}
	if ctx.Err() != nil {
		return fail(pb.DeviceQueryError_CODE_FILES_TIMEOUT)
	}
	if errors.Is(err, syscall.ELOOP) {
		return fail(pb.DeviceQueryError_CODE_FILES_NOT_FOUND)
	}
	if errors.Is(err, errRawType) {
		return fail(pb.DeviceQueryError_CODE_FILES_NOT_REGULAR)
	}
	switch rawFailureCode(err) {
	case pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT:
		return fail(pb.DeviceQueryError_CODE_FILES_OUTSIDE_ROOT)
	case pb.RawFileResult_Failure_CODE_NOT_FOUND:
		return fail(pb.DeviceQueryError_CODE_FILES_NOT_FOUND)
	case pb.RawFileResult_Failure_CODE_NOT_REGULAR:
		return fail(pb.DeviceQueryError_CODE_FILES_NOT_DIRECTORY)
	case pb.RawFileResult_Failure_CODE_PERMISSION_DENIED:
		return fail(pb.DeviceQueryError_CODE_FILES_PERMISSION_DENIED)
	default:
		return fail(pb.DeviceQueryError_CODE_FILES_IO)
	}
}

type sessionRoot struct {
	*os.Root
	real string
}

func readSessionPath(ctx context.Context, q *pb.SessionFileQuery, list bool) (*pb.DeviceQueryResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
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
	r := sessionRoot{root, real}
	name, info, err := r.resolve(ctx, q.Path)
	if err != nil {
		return nil, err
	}
	if list {
		if !info.IsDir() {
			return nil, syscall.ENOTDIR
		}
		dir, err := root.OpenFile(name, unix.O_DIRECTORY|unix.O_NONBLOCK, 0)
		if err != nil {
			return nil, err
		}
		defer dir.Close()
		listing, err := r.list(ctx, dir.Readdirnames, name, q.Root)
		if err != nil {
			return nil, err
		}
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_ListSessionFiles{ListSessionFiles: listing}}, nil
	}
	if !info.Mode().IsRegular() {
		return nil, errRawType
	}
	file, err := openSessionFile(root, name, info)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := readSessionPreview(ctx, file, info)
	if err != nil {
		return nil, err
	}
	return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_PreviewSessionFile{PreviewSessionFile: data}}, nil
}

type previewFile interface {
	io.ReaderAt
	Stat() (os.FileInfo, error)
}

// An editor may truncate the file after Stat. Retry a short read once
// from byte zero on the same pinned inode, including size and type checks.
func readSessionPreview(ctx context.Context, file previewFile, before os.FileInfo) (*pb.SessionFilePreview, error) {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		opened, err := file.Stat()
		if err != nil {
			return nil, err
		}
		if !opened.Mode().IsRegular() || !os.SameFile(before, opened) || opened.Size() < 0 {
			return nil, errRawChanged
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

// Walk link targets with the pinned root. Reject escapes before probing
// the target, even when an outside link would eventually point back in.
func (r sessionRoot) resolve(ctx context.Context, path string) (string, os.FileInfo, error) {
	name := "."
	for links := 0; path != ""; {
		if err := ctx.Err(); err != nil {
			return "", nil, err
		}
		part, rest, more := strings.Cut(path, "/")
		path = rest
		switch part {
		case "", ".":
			continue
		case "..":
			if name == "." {
				return "", nil, &outsideRootError{name, part, r.real}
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
		links++
		if links > 40 {
			return "", nil, syscall.ELOOP
		}
		target, err := r.Readlink(next)
		if err != nil {
			return "", nil, err
		}
		if filepath.IsAbs(target) {
			// Strip only the exact real root, preserving any ".." after a
			// symlink until we know which directory that link denotes.
			if target == r.real {
				target = "."
			} else {
				rel, ok := strings.CutPrefix(target, strings.TrimSuffix(r.real, "/")+"/")
				if !ok {
					return "", nil, &outsideRootError{next, target, r.real}
				}
				target = rel
			}
			name = "."
		}
		if !filepath.IsLocal(filepath.Join(name, target)) {
			return "", nil, &outsideRootError{next, target, r.real}
		}
		path = target
		if more {
			path += "/" + rest
		}
	}
	info, err := r.Lstat(name)
	return name, info, err
}

func (r sessionRoot) list(ctx context.Context, readNames func(int) ([]string, error), name, root string) (*pb.ListSessionFilesResponse, error) {
	out := &pb.ListSessionFilesResponse{Root: root}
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
			path := filepath.Join(name, base)
			info, err := r.Lstat(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return nil, err
			}
			entry := &pb.SessionFileEntry{Name: base, Kind: pb.SessionFileEntry_KIND_OTHER, Symlink: info.Mode()&os.ModeSymlink != 0}
			if entry.Symlink {
				_, info, _ = r.resolve(ctx, path)
			}
			switch {
			case info != nil && info.IsDir():
				entry.Kind = pb.SessionFileEntry_KIND_DIRECTORY
			case info != nil && info.Mode().IsRegular():
				size := info.Size()
				entry.Kind, entry.SizeBytes = pb.SessionFileEntry_KIND_FILE, &size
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
		out.Entries = out.Entries[:wire.MaxSessionFileEntries]
		out.Truncated = true
	}
	return out, nil
}
