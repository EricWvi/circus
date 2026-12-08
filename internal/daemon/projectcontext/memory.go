package projectcontext

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/memoryfmt"
)

func (t *Tool) readMemoryIndex(ctx context.Context, path string) *pb.ProjectContextResult_MemoryIndex {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return memoryIndexFailure(fmt.Errorf("memory directory %q must be absolute and clean", path))
	}
	var dir *os.File
	var err error
	if t.OpenMemorySnapshot != nil {
		dir, err = t.OpenMemorySnapshot(ctx, path)
	}
	if dir == nil && err == nil {
		dir, err = openMemoryDirectory(path)
	}
	if err != nil {
		return memoryIndexFailure(err)
	}
	defer dir.Close()

	// A case-insensitive filesystem can resolve MEMORY.md to a differently
	// spelled entry. Only the exact index name is eligible.
	listed, err := hasMemoryIndexName(ctx, dir)
	if err != nil {
		return memoryIndexFailure(err)
	}
	if !listed {
		return &pb.ProjectContextResult_MemoryIndex{Outcome: pb.ProjectContextResult_MemoryIndex_OUTCOME_ABSENT}
	}
	f, err := openMemoryFile(dir)
	if errors.Is(err, os.ErrNotExist) {
		return &pb.ProjectContextResult_MemoryIndex{Outcome: pb.ProjectContextResult_MemoryIndex_OUTCOME_ABSENT}
	}
	if err != nil {
		return memoryIndexFailure(err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return memoryIndexFailure(err)
	}
	if !info.Mode().IsRegular() {
		return memoryIndexFailure(fmt.Errorf("%s is not a regular file", memoryfmt.Index))
	}
	const limit = memoryfmt.MaxIndexReadBytes
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return memoryIndexFailure(err)
	}
	truncated := len(data) > limit
	if truncated {
		data = data[:limit]
		start := len(data) - 1
		for start > 0 && len(data)-start < utf8.UTFMax && !utf8.RuneStart(data[start]) {
			start--
		}
		if !utf8.FullRune(data[start:]) {
			data = data[:start]
		}
	}
	if !utf8.Valid(data) {
		return memoryIndexFailure(fmt.Errorf("%s is not valid UTF-8", memoryfmt.Index))
	}
	return &pb.ProjectContextResult_MemoryIndex{
		Outcome: pb.ProjectContextResult_MemoryIndex_OUTCOME_READ, Content: data, Truncated: truncated,
	}
}

const maxMemoryIndexEntries = 4096

func hasMemoryIndexName(ctx context.Context, dir *os.File) (bool, error) {
	found, count := false, 0
	for ctx.Err() == nil {
		names, err := dir.Readdirnames(min(128, maxMemoryIndexEntries+1-count))
		count += len(names)
		if count > maxMemoryIndexEntries {
			return false, fmt.Errorf("memory directory exceeds the %d-entry index lookup limit", maxMemoryIndexEntries)
		}
		found = found || slices.Contains(names, memoryfmt.Index)
		if errors.Is(err, io.EOF) {
			return found, nil
		}
		if err != nil {
			return false, err
		}
	}
	return false, ctx.Err()
}

func memoryIndexFailure(err error) *pb.ProjectContextResult_MemoryIndex {
	detail := strings.ToValidUTF8(err.Error(), "�")
	if len(detail) > 1024 {
		end := 1024
		for !utf8.RuneStart(detail[end]) {
			end--
		}
		detail = detail[:end]
	}
	return &pb.ProjectContextResult_MemoryIndex{Outcome: pb.ProjectContextResult_MemoryIndex_OUTCOME_FAILED, ErrorDetail: detail}
}
