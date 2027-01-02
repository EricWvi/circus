package sessiongit

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
)

func diffArgs(c *change, head string) []string {
	args := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--inter-hunk-context=0", "--ignore-submodules=dirty", "--submodule=short"}
	switch {
	case !c.worktree:
		args = append(args, "--cached")
	case c.entry.Kind == pb.SessionGitChange_KIND_CONFLICT && head != "":
		args = append(args, head)
	}
	switch c.entry.Kind {
	case pb.SessionGitChange_KIND_RENAMED:
		return append(args, "--find-renames", "--diff-filter=R", "--", c.source, c.entry.Path)
	case pb.SessionGitChange_KIND_COPIED:
		// Restricting the paths can turn a copy into a rename. Exclude the
		// source's own patch when it also changed.
		return append(args, "--find-copies-harder", "--diff-filter=RC", "--", c.source, c.entry.Path)
	}
	return append(args, "--", c.entry.Path)
}

// Read only the commit that the parent sees. Never start Git in a submodule.
func (r *repository) gitlink(c *change, head string) (string, error) {
	args := diffArgs(c, head)
	args = append([]string{"diff", "--full-index"}, args[1:]...)
	patch, err := r.read(args...)
	if err != nil {
		return "", err
	}
	if patch == "" && c.old.mode == "160000" {
		// An unmerged gitlink can still be checked out at HEAD's commit.
		return c.old.oid, nil
	}
	for line := range strings.Lines(patch) {
		if oid, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), "+Subproject commit "); ok && validOID(oid) {
			return oid, nil
		}
	}
	return "", errMalformed
}

func (r *repository) hunks(c *change, head, old, current string) ([]*pb.SessionGitHunk, error) {
	if c.entry.Kind == pb.SessionGitChange_KIND_UNTRACKED {
		// Use the pinned read. Git must not resolve the path a second time.
		if current == "" {
			return nil, nil
		}
		n := strings.Count(current, "\n")
		if !strings.HasSuffix(current, "\n") {
			n++
		}
		return []*pb.SessionGitHunk{{NewStart: 1, NewLines: uint32(n)}}, nil
	}
	var hunks []*pb.SessionGitHunk
	err := stream(r.command(diffArgs(c, head)...), func(in io.Reader) error {
		var err error
		hunks, err = readHunks(in, old, current)
		if errors.Is(err, errDifferentText) || errors.Is(err, bufio.ErrTooLong) {
			// A conversion can expand a single line past the entire text
			// budget. Drain the patch so Git still reports its exit status.
			_, err = io.Copy(io.Discard, in)
		}
		return err
	})
	return hunks, err
}

var errDifferentText = errors.New("Git compared different file contents")

// Count lines without allocating a slice per line. The final line can
// lack a terminator. A zero-length range starts after the preceding line.
type patchText struct {
	rest     string
	consumed uint32
}

func (t *patchText) take(n uint32) (string, bool) {
	before := t.rest
	for range n {
		if t.rest == "" {
			return "", false
		}
		_, t.rest, _ = strings.Cut(t.rest, "\n")
	}
	t.consumed += n
	return before[:len(before)-len(t.rest)], true
}

func (t *patchText) gap(start, lines uint32) (string, bool) {
	if lines != 0 {
		if start == 0 {
			return "", false
		}
		start--
	}
	if start < t.consumed {
		return "", false
	}
	return t.take(start - t.consumed)
}

// Git may normalize line endings, convert an encoding, or run a filter.
// Compare the gaps and the actual patch lines. Checking the ranges alone
// would allow a one-line LFS pointer in place of a one-line working file.
func readHunks(in io.Reader, old, current string) ([]*pb.SessionGitHunk, error) {
	a := patchText{rest: strings.ReplaceAll(old, "\r\n", "\n")}
	b := patchText{rest: strings.ReplaceAll(current, "\r\n", "\n")}
	scan := bufio.NewScanner(in)
	// A CR immediately before the patch's LF may be file content.
	scan.Split(func(data []byte, eof bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			return i + 1, data[:i], nil
		}
		if eof && len(data) > 0 {
			return len(data), data, nil
		}
		return 0, nil, nil
	})
	scan.Buffer(nil, wire.MaxSessionGitContent+1024)
	var hunks []*pb.SessionGitHunk
	var left, right uint32
	var missingNewline bool
	for scan.Scan() {
		line := scan.Text()
		marker := line == `\ No newline at end of file`
		if marker != missingNewline {
			return nil, errDifferentText
		}
		if marker {
			missingNewline = false
			continue
		}
		if left == 0 && right == 0 {
			if !strings.HasPrefix(line, "@@ ") {
				continue
			}
			h, err := parseHeader(line)
			if err != nil {
				return nil, err
			}
			first, ok1 := a.gap(h.OldStart, h.OldLines)
			second, ok2 := b.gap(h.NewStart, h.NewLines)
			if !ok1 || !ok2 || first != second {
				return nil, errDifferentText
			}
			left, right = h.OldLines, h.NewLines
			hunks = append(hunks, h)
			continue
		}
		if line == "" { // diff.suppressBlankEmpty
			line = " "
		}
		var text string
		var ok bool
		switch line[0] {
		case '-':
			if left == 0 {
				return nil, errDifferentText
			}
			left--
			text, ok = a.take(1)
		case '+':
			if right == 0 {
				return nil, errDifferentText
			}
			right--
			text, ok = b.take(1)
		case ' ':
			if left == 0 || right == 0 {
				return nil, errDifferentText
			}
			left--
			right--
			text, ok = a.take(1)
			other, valid := b.take(1)
			if !valid || other != text {
				return nil, errDifferentText
			}
		default:
			return nil, errDifferentText
		}
		missingNewline = !strings.HasSuffix(text, "\n")
		if !missingNewline {
			line = strings.TrimSuffix(line, "\r")
		}
		if !ok || strings.TrimSuffix(text, "\n") != line[1:] {
			return nil, errDifferentText
		}
	}
	if err := scan.Err(); err != nil {
		return nil, err
	}
	if left != 0 || right != 0 || missingNewline || a.rest != b.rest {
		return nil, errDifferentText
	}
	return hunks, nil
}

func parseHeader(line string) (*pb.SessionGitHunk, error) {
	fields := strings.SplitN(line, " ", 5)
	if len(fields) < 4 || fields[3] != "@@" {
		return nil, errMalformed
	}
	a, b, err := lineRange(fields[1], '-')
	if err != nil {
		return nil, err
	}
	c, d, err := lineRange(fields[2], '+')
	if err != nil {
		return nil, err
	}
	return &pb.SessionGitHunk{OldStart: a, OldLines: b, NewStart: c, NewLines: d}, nil
}

func lineRange(s string, sign byte) (uint32, uint32, error) {
	if len(s) < 2 || s[0] != sign {
		return 0, 0, errMalformed
	}
	start, count, ok := strings.Cut(s[1:], ",")
	a, err := number(start)
	if err != nil {
		return 0, 0, err
	}
	if !ok {
		return a, 1, nil
	}
	b, err := number(count)
	return a, b, err
}
