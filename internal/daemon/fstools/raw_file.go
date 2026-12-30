package fstools

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/sessionfile"
	"github.com/EricWvi/circus/internal/daemon/workspace/library"
	"github.com/EricWvi/circus/internal/identifier"
	"golang.org/x/sys/unix"
)

const (
	rawFileMaxBytes = 256 << 10
	rawFileMaxPath  = 4096
	rawFileMaxError = 1024
	rawCircusDir    = ".circus"
	rawCircusPrefix = rawCircusDir + string(filepath.Separator)
)

var (
	rawTmpPath     = filepath.Join(rawCircusDir, "tmp")
	errRawSize     = errors.New("file content exceeds max_bytes")
	errRawUTF8     = errors.New("file content must be valid UTF-8")
	errRawChanged  = sessionfile.ErrChanged
	errRawReserved = errors.New(".circus and .circus/.gitignore are reserved output paths")
	errRawType     = sessionfile.ErrNotRegular
)

// RawFile handles one whole-file order and returns its single reply.
func RawFile(ctx context.Context, req *pb.RawFileRequest) *pb.RawFileResult {
	result := &pb.RawFileResult{RequestId: req.GetRequestId()}
	path, allowedRoot := req.GetPath(), req.GetAllowedRoot()
	fail := func(code pb.RawFileResult_Failure_Code, message string) *pb.RawFileResult {
		message = rawDiagnostic(message)
		result.Outcome = &pb.RawFileResult_Failure_{Failure: &pb.RawFileResult_Failure{Code: code, Message: message}}
		return result
	}
	failed := func(rule, path string, err error) *pb.RawFileResult {
		return fail(rawFailureCode(err), fmt.Sprintf("%s for %q: %v", rule, path, err))
	}

	switch {
	case !identifier.Valid(req.GetRequestId(), false):
		return fail(pb.RawFileResult_Failure_CODE_INVALID, "request_id must match [A-Za-z0-9_-]{1,128}")
	case !validRawPath(path):
		return fail(pb.RawFileResult_Failure_CODE_INVALID, fmt.Sprintf("path must be absolute, clean UTF-8 and at most %d bytes without NUL: %q", rawFileMaxPath, path))
	case !validRawPath(allowedRoot):
		return fail(pb.RawFileResult_Failure_CODE_INVALID, fmt.Sprintf("allowed_root must be absolute, clean UTF-8 and at most %d bytes without NUL: %q", rawFileMaxPath, allowedRoot))
	case req.GetMaxBytes() == 0 || req.GetMaxBytes() > rawFileMaxBytes:
		return fail(pb.RawFileResult_Failure_CODE_INVALID, fmt.Sprintf("max_bytes must be between 1 and %d for %q", rawFileMaxBytes, path))
	case req.GetRead() == nil && req.GetWrite() == nil:
		return fail(pb.RawFileResult_Failure_CODE_INVALID, fmt.Sprintf("read or write operation is required for %q", path))
	}

	relative, inside := insideRoot(allowedRoot, path)
	if !inside || relative == "." {
		return fail(pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT, fmt.Sprintf("path %q must be strictly inside allowed_root %q", path, allowedRoot))
	}
	write := req.GetWrite()
	if write != nil {
		if reservedRawPath(relative) {
			return failed("validate output path", path, errRawReserved)
		}
		if err := validateRawContent(write.GetContent(), req.GetMaxBytes()); err != nil {
			return failed("validate write content", path, err)
		}
	}

	// The trailing separator makes the kernel require a directory before
	// opening it, even if the path names a FIFO or another special file.
	root, err := os.OpenRoot(allowedRoot + string(filepath.Separator))
	if err != nil {
		return failed("open allowed_root directory", allowedRoot, err)
	}
	defer root.Close()
	if write != nil && strings.HasPrefix(relative, rawCircusPrefix) {
		// Reject a symlink or other non-directory before resolving the target.
		info, err := root.Lstat(rawCircusDir)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return failed("inspect .circus directory", path, err)
		}
		if info != nil && !info.IsDir() {
			return failed(".circus must be a real directory", path, syscall.ENOTDIR)
		}
	}
	realRoot, err := resolvedRoot(root, allowedRoot)
	if err != nil {
		return failed("resolve allowed_root directory", allowedRoot, err)
	}
	name, dangling, err := confinedName(realRoot, path, path, allowedRoot)
	if err != nil {
		return failed("resolve confined file path", path, err)
	}
	if write != nil && reservedRawPath(name) {
		return failed("validate resolved output path", path, errRawReserved)
	}
	if dangling {
		return failed("resolve symlink referent", path, os.ErrNotExist)
	}

	if write == nil {
		content, err := readRawFile(root, name, req.GetMaxBytes())
		if err != nil {
			return failed("read regular file within max_bytes as UTF-8", path, err)
		}
		result.Outcome = &pb.RawFileResult_Content{Content: content}
		return result
	}
	if err := writeRawFile(ctx, root, relative, name, write.GetContent()); err != nil {
		return failed("atomically write confined regular file", path, err)
	}
	result.Outcome = &pb.RawFileResult_Written_{Written: &pb.RawFileResult_Written{ByteCount: uint32(len(write.GetContent()))}}
	return result
}

func rawDiagnostic(message string) string {
	message = strings.ToValidUTF8(message, "\uFFFD")
	if len(message) > rawFileMaxError {
		end := rawFileMaxError
		for !utf8.RuneStart(message[end]) {
			end--
		}
		message = message[:end]
	}
	return message
}

func validRawPath(path string) bool {
	return len(path) <= rawFileMaxPath && utf8.ValidString(path) && !strings.ContainsRune(path, 0) &&
		filepath.IsAbs(path) && filepath.Clean(path) == path
}

func reservedRawPath(path string) bool {
	dir, name := filepath.Split(path)
	return dir == "" && strings.EqualFold(name, rawCircusDir) ||
		strings.EqualFold(dir, rawCircusPrefix) && strings.EqualFold(name, ".gitignore")
}

func validateRawContent(content []byte, limit uint32) error {
	if len(content) > int(limit) {
		return errRawSize
	}
	if !utf8.Valid(content) {
		return errRawUTF8
	}
	return nil
}

func rawFailureCode(err error) pb.RawFileResult_Failure_Code {
	var outside *outsideRootError
	var pathErr *os.PathError
	switch {
	case errors.Is(err, errRawReserved):
		return pb.RawFileResult_Failure_CODE_INVALID
	case errors.As(err, &outside):
		return pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT
	case errors.As(err, &pathErr) && pathErr.Err.Error() == "path escapes from parent":
		// os.Root uses an unexported error for a symlink escape.
		return pb.RawFileResult_Failure_CODE_OUTSIDE_ROOT
	case errors.Is(err, os.ErrNotExist):
		return pb.RawFileResult_Failure_CODE_NOT_FOUND
	case errors.Is(err, errRawType), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.EISDIR):
		return pb.RawFileResult_Failure_CODE_NOT_REGULAR
	case errors.Is(err, errRawSize):
		return pb.RawFileResult_Failure_CODE_TOO_LARGE
	case errors.Is(err, errRawUTF8):
		return pb.RawFileResult_Failure_CODE_NOT_UTF8
	case errors.Is(err, os.ErrPermission), errors.Is(err, syscall.EROFS):
		return pb.RawFileResult_Failure_CODE_PERMISSION_DENIED
	default:
		return pb.RawFileResult_Failure_CODE_IO
	}
}

// openRawDirectory walks the already resolved components from the pinned
// root. Checking each directory before opening it prevents a replacement
// symlink from redirecting mkdir or rename, even within the allowed root.
func openRawDirectory(root *os.Root, name string, create bool) (*os.Root, error) {
	dir, err := root.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	if name == "." {
		return dir, nil
	}
	for part := range strings.SplitSeq(name, string(filepath.Separator)) {
		next, err := openRawChild(dir, part, create)
		_ = dir.Close()
		if err != nil {
			return nil, err
		}
		dir = next
	}
	return dir, nil
}

func openRawChild(dir *os.Root, name string, create bool) (*os.Root, error) {
	before, err := dir.Lstat(name)
	if errors.Is(err, os.ErrNotExist) && create {
		if err := dir.Mkdir(name, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		before, err = dir.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if before.Mode()&os.ModeSymlink != 0 {
		if name == rawCircusDir {
			return nil, fmt.Errorf("directory %q must be a real directory: %w", name, syscall.ENOTDIR)
		}
		return nil, fmt.Errorf("directory %q: %w", name, errRawChanged)
	}
	if !before.IsDir() {
		return nil, fmt.Errorf("directory %q: %w", name, syscall.ENOTDIR)
	}
	// Treat name as an intermediate component so the rooted open requires
	// a directory even if the Lstat result has gone stale.
	child, err := dir.OpenRoot(name + string(filepath.Separator) + ".")
	if err != nil {
		return nil, err
	}
	after, err := child.Stat(".")
	if err == nil && !os.SameFile(before, after) {
		err = fmt.Errorf("directory %q: %w", name, errRawChanged)
	}
	if err != nil {
		_ = child.Close()
		return nil, err
	}
	return child, nil
}

func rawFileInfo(dir *os.Root, name string) (os.FileInfo, error) {
	info, err := dir.Lstat(name)
	if err == nil && !info.Mode().IsRegular() {
		return nil, errRawType
	}
	return info, err
}

func readRawFile(root *os.Root, path string, limit uint32) ([]byte, error) {
	parent, name := filepath.Split(path)
	dir, err := openRawDirectory(root, filepath.Clean(parent), false)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	before, err := rawFileInfo(dir, name)
	if err != nil {
		return nil, err
	}
	if before.Size() > int64(limit) {
		return nil, errRawSize
	}
	f, err := dir.OpenFile(name, os.O_RDONLY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !after.Mode().IsRegular() {
		return nil, errRawType
	}
	if !os.SameFile(before, after) {
		return nil, errRawChanged
	}
	if after.Size() > int64(limit) {
		return nil, errRawSize
	}
	content, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return nil, err
	}
	return content, validateRawContent(content, limit)
}

func writeRawFile(ctx context.Context, root *os.Root, requested, resolved string, content []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	childOfTmp := func(path string) bool {
		relative, inside := insideRoot(rawTmpPath, path)
		return inside && relative != "."
	}
	create := childOfTmp(requested) && childOfTmp(resolved)
	parentRoot := root
	var circus *os.Root
	suffix, resolvedInCircus := strings.CutPrefix(resolved, rawCircusPrefix)
	if resolvedInCircus || strings.HasPrefix(requested, rawCircusPrefix) {
		var err error
		circus, err = openRawChild(root, rawCircusDir, create)
		if err != nil {
			return fmt.Errorf("open .circus directory: %w", err)
		}
		defer circus.Close()
		if resolvedInCircus {
			parentRoot, resolved = circus, suffix
		}
	}
	parent, name := filepath.Split(resolved)
	dir, err := openRawDirectory(parentRoot, filepath.Clean(parent), create)
	if err != nil {
		return fmt.Errorf("open parent directory (creation requires .circus/tmp): %w", err)
	}
	defer dir.Close()
	if circus != nil {
		if err := library.EnsureWorkspaceIgnore(circus); err != nil {
			return fmt.Errorf("prepare .circus/.gitignore: %w", err)
		}
	}
	info, err := rawFileInfo(dir, name)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return rootedFiles(dir).replaceFile(ctx, name, content, info)
}
