package fstools

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/gitenv"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"golang.org/x/sys/unix"
)

// ScanNativeMemory reads the daemon user's native memory for a Git checkout.
func ScanNativeMemory(ctx context.Context, req *pb.ScanNativeMemoryRequest) *pb.ScanNativeMemoryResult {
	result := &pb.ScanNativeMemoryResult{RequestId: req.GetRequestId()}
	fail := func(code pb.MemoryImportFailure_Code, dir string, err error) *pb.ScanNativeMemoryResult {
		result.Outcome = &pb.ScanNativeMemoryResult_Failure{Failure: &pb.MemoryImportFailure{
			Code: code, NativeDir: dir, Message: rawDiagnostic(err.Error()),
		}}
		return result
	}
	location := req.GetLocationPath()
	if !identifier.Valid(req.GetRequestId(), false) || !filepath.IsAbs(location) || len(location) > rawFileMaxPath ||
		!utf8.ValidString(location) || strings.ContainsRune(location, 0) {
		return fail(pb.MemoryImportFailure_CODE_INVALID_REQUEST, "", errors.New("invalid request_id or location_path"))
	}
	root, err := nativeMemoryGitRoot(ctx, location)
	if err != nil {
		return fail(nativeMemoryGitFailure(err), "", err)
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || len(home) > rawFileMaxPath || !utf8.ValidString(home) {
		return fail(pb.MemoryImportFailure_CODE_IO, "", errors.New("cannot resolve the daemon user's home directory"))
	}
	path := filepath.Join(home, ".claude", "projects", nativeMemoryKey(root), "memory")
	// Opening the directory resolves the user's configuration symlinks
	// once. All subsequent entry operations use this descriptor.
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		code := pb.MemoryImportFailure_CODE_IO
		switch {
		case errors.Is(err, fs.ErrNotExist):
			code = pb.MemoryImportFailure_CODE_NATIVE_DIRECTORY_MISSING
		case errors.Is(err, fs.ErrPermission), errors.Is(err, unix.ENOTDIR), errors.Is(err, unix.ELOOP):
			code = pb.MemoryImportFailure_CODE_UNREADABLE
		}
		return fail(code, path, fmt.Errorf("open memory directory: %w", err))
	}
	dir := os.NewFile(uintptr(fd), path)
	defer dir.Close()
	scan, count, total, err := scanNativeMemoryDirectory(ctx, dir)
	if err != nil {
		code := pb.MemoryImportFailure_CODE_IO
		if errors.Is(err, fs.ErrPermission) {
			code = pb.MemoryImportFailure_CODE_UNREADABLE
		}
		return fail(code, path, err)
	}
	if err := ctx.Err(); err != nil {
		return fail(pb.MemoryImportFailure_CODE_IO, path, err)
	}
	if problems := memoryfmt.TreeLimitProblems(count, total); len(problems) != 0 {
		fail(pb.MemoryImportFailure_CODE_OVER_LIMIT, path, errors.New(strings.Join(problems, "\n")))
		result.GetFailure().FileCount = uint64(count)
		result.GetFailure().TotalBytes = uint64(total)
		return result
	}
	scan.NativeDir = path
	result.Outcome = &pb.ScanNativeMemoryResult_Scan_{Scan: scan}
	return result
}

func nativeMemoryGitFailure(err error) pb.MemoryImportFailure_Code {
	var exit *exec.ExitError
	if !errors.As(err, &exit) && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, unix.ENOTDIR) && !errors.Is(err, errNativeMainWorktree) {
		return pb.MemoryImportFailure_CODE_IO
	}
	return pb.MemoryImportFailure_CODE_NOT_GIT_REPOSITORY
}

var errNativeMainWorktree = errors.New("cannot resolve Git main working tree")

// nativeMemoryKey matches the CLI's UTF-16 sanitizer and signed 32-bit
// hash of the original root. Widen before negating the minimum int32.
func nativeMemoryKey(root string) string {
	const prefixLimit = 200
	var key strings.Builder
	var hash int32
	units := utf16.Encode([]rune(root))
	for i, unit := range units {
		hash = hash*31 + int32(unit)
		if i >= prefixLimit {
			continue
		}
		if unit >= 'A' && unit <= 'Z' || unit >= 'a' && unit <= 'z' || unit >= '0' && unit <= '9' {
			key.WriteByte(byte(unit))
		} else {
			key.WriteByte('-')
		}
	}
	if len(units) > prefixLimit {
		magnitude := int64(hash)
		if magnitude < 0 {
			magnitude = -magnitude
		}
		key.WriteByte('-')
		key.WriteString(strconv.FormatInt(magnitude, 36))
	}
	return key.String()
}

func nativeMemoryGitRoot(ctx context.Context, path string) (string, error) {
	location, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	top, err := nativeGitPath(ctx, location, "--show-toplevel")
	if err != nil {
		return "", err
	}
	gitDir, err := nativeGitPath(ctx, location, "--absolute-git-dir")
	if err != nil {
		return "", err
	}
	common, err := nativeGitPath(ctx, location, "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", err
	}
	if gitDir == common {
		return top, nil
	}

	mainPath, err := firstNativeWorktree(ctx, location)
	if err != nil {
		return "", err
	}
	// With a separate Git directory, the record can name the metadata
	// directory. Git can still resolve the checkout there using core.worktree.
	main, err := nativeGitPath(ctx, mainPath, "--show-toplevel")
	if err != nil {
		return "", errNativeMainWorktree
	}
	mainCommon, err := nativeGitPath(ctx, main, "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", errNativeMainWorktree
	}
	if mainCommon != common {
		// Git can spell the same common directory through different symlinks.
		a, errA := os.Stat(mainCommon)
		b, errB := os.Stat(common)
		if errA != nil || errB != nil || !os.SameFile(a, b) {
			return "", errNativeMainWorktree
		}
	}
	return main, nil
}

func nativeGitCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = append(gitenv.WithoutRepository(os.Environ()), "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0")
	return cmd
}

func nativeGitPath(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := nativeGitCommand(ctx, dir, append([]string{"rev-parse"}, args...)...)
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		return "", err
	}
	data, err := io.ReadAll(io.LimitReader(pipe, rawFileMaxPath+2))
	if len(data) > rawFileMaxPath+1 || err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if err != nil {
			return "", err
		}
		return "", errNativeMainWorktree
	}
	if err := cmd.Wait(); err != nil {
		return "", err
	}
	path := strings.TrimSuffix(string(data), "\n")
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return "", errNativeMainWorktree
	}
	return path, nil
}

func firstNativeWorktree(ctx context.Context, dir string) (string, error) {
	cmd := nativeGitCommand(ctx, dir, "worktree", "list", "--porcelain", "-z")
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		return "", err
	}
	// The first field of the first record names the main working tree.
	// A NUL delimiter preserves line breaks. Stop Git as soon as it is read.
	reader := bufio.NewReaderSize(pipe, rawFileMaxPath+len("worktree ")+1)
	first, err := reader.ReadSlice(0)
	_ = cmd.Process.Kill()
	waitErr := cmd.Wait()
	if err != nil {
		if errors.Is(err, io.EOF) && waitErr != nil {
			return "", waitErr
		}
		return "", errNativeMainWorktree
	}
	path, ok := strings.CutPrefix(string(first[:len(first)-1]), "worktree ")
	if !ok || !filepath.IsAbs(path) {
		return "", errNativeMainWorktree
	}
	return path, nil
}

type nativeMemoryEntry struct {
	name    string
	regular bool
}

func scanNativeMemoryDirectory(ctx context.Context, dir *os.File) (*pb.ScanNativeMemoryResult_Scan, int, int64, error) {
	entries, count, err := listNativeMemoryEntries(ctx, dir)
	if err != nil || count > memoryfmt.MaxFiles {
		return nil, count, 0, err
	}
	return scanNativeMemoryEntries(ctx, int(dir.Fd()), entries)
}

func listNativeMemoryEntries(ctx context.Context, dir *os.File) ([]nativeMemoryEntry, int, error) {
	var entries []nativeMemoryEntry
	fd := int(dir.Fd())
	for {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		batch, err := dir.Readdirnames(32)
		for _, name := range batch {
			var stat unix.Stat_t
			if err := unix.Fstatat(fd, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					continue
				}
				return nil, 0, fmt.Errorf("inspect memory entry %q: %w", name, err)
			}
			kind := stat.Mode & unix.S_IFMT
			if kind != unix.S_IFDIR {
				if len(entries) == memoryfmt.MaxFiles {
					return nil, len(entries) + 1, nil
				}
				entries = append(entries, nativeMemoryEntry{name: name, regular: kind == unix.S_IFREG})
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, fmt.Errorf("list memory directory: %w", err)
		}
	}
	return entries, len(entries), nil
}

func scanNativeMemoryEntries(ctx context.Context, fd int, entries []nativeMemoryEntry) (*pb.ScanNativeMemoryResult_Scan, int, int64, error) {
	folded := make(map[string]int)
	for _, entry := range entries {
		folded[memoryfmt.FoldKey(entry.name)]++
	}
	slices.SortFunc(entries, func(a, b nativeMemoryEntry) int { return strings.Compare(a.name, b.name) })
	scan := &pb.ScanNativeMemoryResult_Scan{}
	var total int64
	count := len(entries)
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, 0, 0, err
		}
		name := entry.name
		var reason pb.NativeMemorySkippedFile_Reason
		var content []byte
		switch {
		case !entry.regular:
			reason = pb.NativeMemorySkippedFile_REASON_NOT_REGULAR
		case !memoryfmt.ValidName(name):
			reason = pb.NativeMemorySkippedFile_REASON_INVALID_NAME
		case folded[memoryfmt.FoldKey(name)] > 1:
			reason = pb.NativeMemorySkippedFile_REASON_CASE_COLLISION
		default:
			var err error
			content, reason, err = readNativeMemoryFile(fd, name)
			if errors.Is(err, fs.ErrNotExist) {
				count--
				continue
			}
			if err != nil {
				return nil, 0, 0, fmt.Errorf("read memory file %q: %w", name, err)
			}
		}
		if reason == pb.NativeMemorySkippedFile_REASON_UNSPECIFIED {
			total += int64(len(content))
			if total <= memoryfmt.MaxTotalBytes {
				scan.Files = append(scan.Files, &pb.ScanNativeMemoryResult_File{Name: name, Content: content})
			}
		} else {
			scan.Skipped = append(scan.Skipped, &pb.NativeMemorySkippedFile{Name: nativeMemoryDisplayName(name), Reason: reason})
		}
	}
	return scan, count, total, nil
}

func nativeMemoryDisplayName(name string) string {
	if utf8.ValidString(name) {
		return name
	}
	var display strings.Builder
	for len(name) > 0 {
		r, size := utf8.DecodeRuneInString(name)
		if r == utf8.RuneError && size == 1 {
			fmt.Fprintf(&display, "\\x%02x", name[0])
		} else {
			display.WriteString(name[:size])
		}
		name = name[size:]
	}
	return display.String()
}

func readNativeMemoryFile(dir int, name string) ([]byte, pb.NativeMemorySkippedFile_Reason, error) {
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ELOOP) {
		return nil, pb.NativeMemorySkippedFile_REASON_NOT_REGULAR, nil
	}
	if err != nil {
		return nil, 0, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		return nil, pb.NativeMemorySkippedFile_REASON_NOT_REGULAR, nil
	}
	if info.Size() > memoryfmt.MaxFileBytes {
		return nil, pb.NativeMemorySkippedFile_REASON_TOO_LARGE, nil
	}
	content, err := io.ReadAll(io.LimitReader(file, memoryfmt.MaxFileBytes+1))
	if err != nil {
		return nil, 0, err
	}
	if len(content) > memoryfmt.MaxFileBytes {
		return nil, pb.NativeMemorySkippedFile_REASON_TOO_LARGE, nil
	}
	if !utf8.Valid(content) {
		return nil, pb.NativeMemorySkippedFile_REASON_NOT_UTF8, nil
	}
	return content, pb.NativeMemorySkippedFile_REASON_UNSPECIFIED, nil
}
