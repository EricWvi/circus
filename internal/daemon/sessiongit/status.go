package sessiongit

import (
	"bufio"
	"cmp"
	"errors"
	"io"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
)

type object struct{ mode, oid string }

type change struct {
	entry    *pb.SessionGitChange
	old, new object
	worktree bool
	source   string // Original bytes, even when the path cannot be sent as UTF-8.
}

type listing struct {
	status  *pb.SessionGitStatus
	summary bool
	query   *pb.SessionGitDiffQuery
	match   *change
}

func (r *repository) status(summary bool, q *pb.SessionGitDiffQuery) (*pb.SessionGitStatus, *change, error) {
	s := &pb.SessionGitStatus{Repository: true, Root: r.root, WorkingDirectory: r.relative, Head: &pb.SessionGitHead{}}
	l := listing{status: s, summary: summary, query: q}
	cmd := r.command("-c", "status.submoduleSummary=false", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ahead-behind", "--no-show-stash", "--ignore-submodules=dirty")
	if err := stream(cmd, l.parse); err != nil {
		return nil, nil, err
	}
	if q != nil {
		return s, l.match, nil
	}
	if s.Head.Branch == "(detached)" {
		// Porcelain uses this literal for both a branch and a detached HEAD.
		var exit *exec.ExitError
		ref, err := r.read("symbolic-ref", "--quiet", "HEAD")
		switch {
		case err == nil:
			s.Head.Branch = strings.TrimPrefix(ref, "refs/heads/")
		case errors.As(err, &exit) && exit.ExitCode() == 1:
			s.Head.Branch = ""
		default:
			return nil, nil, err
		}
	}
	var err error
	s.Operation, err = r.operation(len(s.Head.Commit))
	remaining := wire.MaxSessionGitChanges
	for _, group := range []*[]*pb.SessionGitChange{&s.Conflicts, &s.Staged, &s.Unstaged} {
		trim(group, remaining)
		remaining -= len(*group)
	}
	s.Truncated = uint64(s.ConflictCount)+uint64(s.StagedCount)+uint64(s.UnstagedCount) > uint64(wire.MaxSessionGitChanges-remaining)
	return s, nil, err
}

func trim(group *[]*pb.SessionGitChange, limit int) {
	slices.SortFunc(*group, func(a, b *pb.SessionGitChange) int { return cmp.Compare(a.Path, b.Path) })
	if len(*group) > limit {
		clear((*group)[limit:])
		*group = (*group)[:limit]
	}
}

func (l *listing) add(c change) {
	s := l.status
	count, group := &s.StagedCount, &s.Staged
	if c.entry.Kind == pb.SessionGitChange_KIND_CONFLICT {
		count, group = &s.ConflictCount, &s.Conflicts
	} else if c.worktree {
		count, group = &s.UnstagedCount, &s.Unstaged
	}
	*count++
	if l.summary || !wire.ValidSessionFilePath(c.entry.Path, true) {
		return
	}
	c.source = c.entry.OriginalPath
	if !wire.ValidSessionFilePath(c.source, true) {
		c.entry.OriginalPath = ""
	}
	if l.query != nil {
		if c.entry.Path == l.query.Path && c.worktree == (l.query.Side == pb.SessionGitSide_SESSION_GIT_SIDE_UNSTAGED) {
			l.match = &c
		}
		return
	}
	*group = append(*group, c.entry)
	// Keep only candidates for the first page, even in a huge checkout.
	if len(*group) == 2*wire.MaxSessionGitChanges {
		trim(group, wire.MaxSessionGitChanges)
	}
}

func validOID(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for _, b := range s {
		if !(b >= 'a' && b <= 'f' || b >= '0' && b <= '9') {
			return false
		}
	}
	return true
}

func number(s string) (uint32, error) {
	n, err := strconv.ParseUint(s, 10, 32)
	return uint32(n), err
}

func (l *listing) parse(in io.Reader) error {
	b := bufio.NewReaderSize(in, 64<<10)
	next := func() (string, error) {
		raw, err := b.ReadSlice(0)
		if err == io.EOF && len(raw) > 0 {
			return "", errMalformed
		}
		if err != nil {
			return "", err
		}
		if len(raw) < 2 {
			return "", errMalformed
		}
		return string(raw[:len(raw)-1]), nil
	}
	head := l.status.Head
	seen := map[string]bool{}
	for {
		rec, err := next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		typ, body, ok := strings.Cut(rec, " ")
		if !ok || body == "" {
			return errMalformed
		}
		switch typ {
		case "#":
			name, value, ok := strings.Cut(body, " ")
			if !ok || seen[name] || value == "" || !utf8.ValidString(value) {
				return errMalformed
			}
			seen[name] = true
			switch name {
			case "branch.oid":
				if value != "(initial)" {
					if !validOID(value) {
						return errMalformed
					}
					head.Commit = value
				}
			case "branch.head":
				head.Branch = value
			case "branch.upstream":
				head.Upstream = value
			case "branch.ab":
				a, d, ok := strings.Cut(value, " -")
				if !ok || !strings.HasPrefix(a, "+") {
					return errMalformed
				}
				ahead, e1 := number(a[1:])
				behind, e2 := number(d)
				if e1 != nil || e2 != nil {
					return errMalformed
				}
				head.Ahead, head.Behind = &ahead, &behind
			default:
				return errMalformed
			}
		case "?":
			// Git represents an embedded untracked repository as a directory.
			path := strings.TrimSuffix(body, "/")
			if path == "" {
				return errMalformed
			}
			l.add(change{entry: &pb.SessionGitChange{Path: path, Kind: pb.SessionGitChange_KIND_UNTRACKED, Submodule: path != body}, worktree: true})
		case "1", "2", "u":
			if err := l.tracked(typ, body, next); err != nil {
				return err
			}
		default:
			return errMalformed
		}
	}
	if !seen["branch.oid"] || !seen["branch.head"] || head.Ahead != nil && head.Upstream == "" {
		return errMalformed
	}
	return nil
}

var conflicts = map[string]pb.SessionGitChange_Conflict{
	"UU": pb.SessionGitChange_CONFLICT_BOTH_MODIFIED, "AA": pb.SessionGitChange_CONFLICT_BOTH_ADDED,
	"DD": pb.SessionGitChange_CONFLICT_BOTH_DELETED, "AU": pb.SessionGitChange_CONFLICT_ADDED_BY_US,
	"UA": pb.SessionGitChange_CONFLICT_ADDED_BY_THEM, "DU": pb.SessionGitChange_CONFLICT_DELETED_BY_US,
	"UD": pb.SessionGitChange_CONFLICT_DELETED_BY_THEM,
}
var kinds = map[byte]pb.SessionGitChange_Kind{
	'M': pb.SessionGitChange_KIND_MODIFIED, 'A': pb.SessionGitChange_KIND_ADDED,
	'D': pb.SessionGitChange_KIND_DELETED, 'T': pb.SessionGitChange_KIND_TYPE_CHANGED,
	'R': pb.SessionGitChange_KIND_RENAMED, 'C': pb.SessionGitChange_KIND_COPIED,
}

func (l *listing) tracked(typ, body string, next func() (string, error)) error {
	fields := map[string]int{"1": 8, "2": 9, "u": 10}[typ]
	f := strings.SplitN(body, " ", fields)
	if len(f) != fields || len(f[0]) != 2 || f[0] == ".." || f[fields-1] == "" {
		return errMalformed
	}
	xy, sub, path := f[0], f[1], f[fields-1]
	if sub != "N..." && (len(sub) != 4 || sub[0] != 'S' || !strings.ContainsAny(sub[1:2], ".C") || !strings.ContainsAny(sub[2:3], ".M") || !strings.ContainsAny(sub[3:], ".U")) {
		return errMalformed
	}
	modes := 3
	if typ == "u" {
		modes = 4
	}
	for _, m := range f[2 : 2+modes] {
		switch m {
		case "000000", "100644", "100755", "120000", "160000":
		default:
			return errMalformed
		}
	}
	for _, oid := range f[2+modes : 1+2*modes] {
		if !validOID(oid) || len(oid) != len(f[2+modes]) {
			return errMalformed
		}
	}
	if typ == "u" {
		conflict, ok := conflicts[xy]
		if !ok {
			return errMalformed
		}
		l.add(change{entry: &pb.SessionGitChange{Path: path, Kind: pb.SessionGitChange_KIND_CONFLICT, Conflict: conflict, Submodule: sub[0] == 'S'}, worktree: true, new: object{mode: f[5]}})
		return nil
	}
	original := ""
	if typ == "2" {
		score := f[7]
		if len(score) < 2 || !strings.ContainsAny(score[:1], "RC") || !strings.Contains(xy, score[:1]) {
			return errMalformed
		}
		n, err := number(score[1:])
		if err != nil || n > 100 {
			return errMalformed
		}
		original, err = next()
		if err != nil {
			return errMalformed
		}
	}
	objects := [3]object{{f[2], f[5]}, {f[3], f[6]}, {mode: f[4]}}
	for i := range 2 {
		if xy[i] == '.' {
			continue
		}
		kind, ok := kinds[xy[i]]
		if !ok {
			return errMalformed
		}
		entry := &pb.SessionGitChange{Path: path, Kind: kind, Submodule: sub[0] == 'S' || objects[i].mode == "160000" || objects[i+1].mode == "160000"}
		if xy[i] == 'R' || xy[i] == 'C' {
			if original == "" || xy[i] != f[7][0] {
				return errMalformed
			}
			entry.OriginalPath = original
		}
		l.add(change{entry: entry, old: objects[i], new: objects[i+1], worktree: i == 1})
	}
	return nil
}
