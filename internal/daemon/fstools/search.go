package fstools

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/ripgrep"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/sys/unix"
)

// SearchSession adapts the device query to ripgrep. The link discards
// canceled results unless its own time budget expired.
func SearchSession(ctx context.Context, e *ripgrep.Engine, q *pb.DeviceQuery) *pb.DeviceQueryResult {
	fail := func(code pb.DeviceQueryError_Code, msg string) *pb.DeviceQueryResult {
		return &pb.DeviceQueryResult{Outcome: &pb.DeviceQueryResult_Error{Error: &pb.DeviceQueryError{Code: code, Message: msg}}}
	}
	names, contents := q.GetSearchSessionFiles(), q.GetSearchSessionFileContents()
	root := names.GetRoot()
	if contents != nil {
		root = contents.Root
	}
	if !filepath.IsAbs(root) || len(root) > rawFileMaxPath || !utf8.ValidString(root) || strings.ContainsRune(root, 0) {
		return fail(pb.DeviceQueryError_CODE_FILES_INVALID_PATH, "")
	}
	if message := wire.FileSearchInputError(q); message != "" {
		return fail(pb.DeviceQueryError_CODE_FILES_INVALID_QUERY, message)
	}
	fd, err := unix.Open(root, unix.O_DIRECTORY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return fail(sessionFileErrorCode(err, true), "")
	}
	unix.Close(fd)
	result := &pb.DeviceQueryResult{}
	if names != nil {
		var paths []string
		var cut bool
		paths, cut, err = e.Files(ctx, root, names.Request.Query, wire.MaxSearchFiles)
		result.Outcome = &pb.DeviceQueryResult_SearchSessionFiles{SearchSessionFiles: &pb.SearchSessionFilesResponse{Root: root, Paths: paths, Truncated: cut || ctx.Err() != nil}}
	} else {
		r := contents.Request
		var files []ripgrep.File
		var cut bool
		files, cut, err = e.Contents(ctx, root, ripgrep.Options{Pattern: r.Pattern, Regex: r.Regex, CaseSensitive: r.CaseSensitive, WholeWord: r.WholeWord}, ripgrep.Limits{
			Files: wire.MaxSearchFiles, Lines: wire.MaxSearchLines, LineBytes: wire.MaxSearchLineBytes,
			// Reserve the uplink, query result and search response.
			Objects: wire.MaxDecodeNodes - 3,
		})
		out := &pb.SearchSessionFileContentsResponse{Root: root, Truncated: cut || ctx.Err() != nil}
		for _, f := range files {
			file := &pb.SessionFileContentMatches{Path: f.Path}
			for _, l := range f.Lines {
				line := &pb.SessionFileLineMatch{Line: l.Number, Text: l.Text, Cut: l.Cut}
				for _, r := range l.Ranges {
					line.Ranges = append(line.Ranges, &pb.SessionFileTextRange{Start: uint32(r.Start), End: uint32(r.End)})
				}
				file.Lines = append(file.Lines, line)
			}
			out.Files = append(out.Files, file)
		}
		result.Outcome = &pb.DeviceQueryResult_SearchSessionFileContents{SearchSessionFileContents: out}
	}
	var invalid *ripgrep.InvalidPattern
	switch {
	case err == nil || ctx.Err() != nil:
		return result
	case errors.Is(err, ripgrep.ErrUnavailable):
		return fail(pb.DeviceQueryError_CODE_FILES_SEARCH_UNAVAILABLE, "")
	case errors.As(err, &invalid):
		return fail(pb.DeviceQueryError_CODE_FILES_INVALID_QUERY, invalid.Message)
	default:
		return fail(sessionFileErrorCode(err, true), "")
	}
}
