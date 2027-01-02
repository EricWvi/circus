package wire

import (
	"iter"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

// The first diff part carries two whole 1 MiB texts, the change and up
// to 8186 hunks. The same minimum fits 5000 two-path renames in 20 parts.
const MinSessionGitBytes = (2 << 20) + (256 << 10)

func SessionGitFits(opts Options) bool {
	return min(opts.MaxMessageBytes, max(opts.MaxFragmentBytes, opts.MaxInFlightBytes)) >= MinSessionGitBytes
}

// GitParts keeps even 5000 long renames and highly fragmented text diffs
// within the per-envelope byte and node budgets. Send in request-ID order.
func GitParts(result *pb.DeviceQueryResult, maxBytes int) iter.Seq[*pb.DeviceQueryResult] {
	return func(yield func(*pb.DeviceQueryResult) bool) {
		// Leave space for the envelope, request ID and part fields.
		budget := min(maxBytes, MaxDirectoryResultBytes) - 1024
		if d := result.GetSessionGitDiff(); d != nil {
			const batch = MaxDecodeNodes - 6
			hunks := d.Hunks
			for len(hunks) > batch {
				d.Hunks, hunks = hunks[:batch], hunks[batch:]
				result.GitMore = true
				if !yield(result) {
					return
				}
				d = &pb.GetSessionGitDiffResponse{}
				result = &pb.DeviceQueryResult{RequestId: result.RequestId, GitPart: result.GitPart + 1, Outcome: &pb.DeviceQueryResult_SessionGitDiff{SessionGitDiff: d}}
			}
			d.Hunks = hunks
			yield(result)
			return
		}
		s := result.GetSessionGitStatus().Status
		for proto.Size(s) > budget {
			// Size the metadata separately. Keep a single prefix across
			// groups, never advancing past a change that did not fit.
			remaining := budget
			if result.GitPart == 0 {
				remaining -= proto.Size(s.Head) + len(s.Root) + len(s.WorkingDirectory) + 128
			}
			tail := &pb.SessionGitStatus{}
			split := func(group *[]*pb.SessionGitChange) []*pb.SessionGitChange {
				n := 0
				for _, change := range *group {
					remaining -= proto.Size(change) + 4
					if remaining < 0 {
						break
					}
					n++
				}
				rest := (*group)[n:]
				*group = (*group)[:n]
				return rest
			}
			tail.Conflicts = split(&s.Conflicts)
			tail.Staged = split(&s.Staged)
			tail.Unstaged = split(&s.Unstaged)
			result.GitMore = true
			if !yield(result) {
				return
			}
			s = tail
			result = &pb.DeviceQueryResult{RequestId: result.RequestId, GitPart: result.GitPart + 1, Outcome: &pb.DeviceQueryResult_SessionGitStatus{SessionGitStatus: &pb.GetSessionGitStatusResponse{Status: s}}}
		}
		yield(result)
	}
}

// GitPartsReader accumulates a single read under the original query
// deadline. Bound both the number of messages and retained payload.
type GitPartsReader struct {
	Diff         bool
	Result       *pb.DeviceQueryResult
	parts, bytes int
}

func (r *GitPartsReader) Append(part *pb.DeviceQueryResult) bool {
	if int(part.GitPart) != r.parts || r.Result != nil && (!r.Result.GitMore || part.RequestId != r.Result.RequestId) {
		return false
	}
	r.parts++
	r.bytes += proto.Size(part)
	if r.parts > 20 || r.parts == 20 && part.GitMore || r.bytes > 42<<20 {
		return false
	}
	if r.Diff {
		d := part.GetSessionGitDiff()
		if d == nil {
			return false
		}
		if r.Result != nil {
			head := r.Result.GetSessionGitDiff()
			if d.Change != nil || d.Old != nil || d.New != nil || d.Version != "" || len(head.Hunks)+len(d.Hunks) > MaxSessionGitHunks {
				return false
			}
			head.Hunks = append(head.Hunks, d.Hunks...)
		}
	} else {
		s := part.GetSessionGitStatus().GetStatus()
		if s == nil {
			return false
		}
		head := r.Result.GetSessionGitStatus().GetStatus()
		if len(head.GetConflicts())+len(head.GetStaged())+len(head.GetUnstaged())+len(s.Conflicts)+len(s.Staged)+len(s.Unstaged) > MaxSessionGitChanges {
			return false
		}
		if head != nil {
			if s.Repository || s.Root != "" || s.WorkingDirectory != "" || s.Head != nil || s.Operation != 0 || s.ConflictCount != 0 || s.StagedCount != 0 || s.UnstagedCount != 0 || s.Truncated {
				return false
			}
			head.Conflicts = append(head.Conflicts, s.Conflicts...)
			head.Staged = append(head.Staged, s.Staged...)
			head.Unstaged = append(head.Unstaged, s.Unstaged...)
		}
	}
	if r.Result == nil {
		r.Result = part
	}
	r.Result.GitMore = part.GitMore
	return true
}
