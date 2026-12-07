package webapi

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"sort"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

const issueFeedLimit = 4 << 20

func protoIssue(i store.Issue) *pb.Issue {
	return &pb.Issue{ProjectId: i.ProjectID, Number: i.Number, Title: i.Title, Body: i.Body,
		Type: pb.Issue_Type(i.Type), Priority: pb.Issue_Priority(i.Priority), ParentNumber: i.Parent, DependsOn: i.Dependencies,
		AuthorSessionId: i.AuthorID, AuthorSessionName: i.AuthorName, CreatedAtUnixMs: i.CreatedAt,
		OwnerSessionId: i.OwnerID, OwnerSessionName: i.OwnerName, UpdatedAtUnixMs: i.UpdatedAt, ClosedAtUnixMs: i.ClosedAt, ChildrenTotal: i.Children, ChildrenClosed: i.ClosedChildren}
}

func protoIssueRef(r *store.IssueRef) *pb.IssueReference {
	if r == nil {
		return nil
	}
	return &pb.IssueReference{Number: r.Number, Title: r.Title, Open: r.Open}
}

func protoIssueRefs(refs []store.IssueRef) []*pb.IssueReference {
	var out []*pb.IssueReference
	for i := range refs {
		out = append(out, protoIssueRef(&refs[i]))
	}
	return out
}

func protoIssueParticipant(p store.IssueParticipant) *pb.IssueParticipant {
	return &pb.IssueParticipant{AgentSessionId: p.SessionID, AgentSessionName: p.Name, JoinedAtUnixMs: p.JoinedAt}
}

func (s IssueLink) issueParticipants(rows []store.IssueParticipant) []*pb.IssueReply_Participant {
	var out []*pb.IssueReply_Participant
	for _, p := range rows {
		participant := &pb.IssueReply_Participant{Participant: protoIssueParticipant(p), State: protoState(p.State), Preparing: p.Preparing}
		if p.State == store.SessionQueued && s.QueueReason != nil {
			participant.QueueReason = s.QueueReason(p.SessionID)
		}
		out = append(out, participant)
	}
	return out
}

func protoIssueComments(comments []store.IssueComment) []*pb.IssueComment {
	var out []*pb.IssueComment
	for _, c := range comments {
		out = append(out, &pb.IssueComment{Id: c.ID, IssueNumber: c.Number, AuthorSessionId: c.AuthorID,
			AuthorSessionName: c.AuthorName, Body: c.Body, CreatedAtUnixMs: c.CreatedAt,
			Kind: pb.IssueComment_Kind(c.Kind), OwnerChange: protoIssueOwnerChange(c)})
	}
	return out
}

func protoIssueOwnerChange(c store.IssueComment) *pb.IssueComment_OwnerChange {
	if c.Kind != store.IssueCommentOwnerChange {
		return nil
	}
	change := c.OwnerChange
	return &pb.IssueComment_OwnerChange{PreviousOwnerSessionId: change.PreviousID,
		PreviousOwnerSessionName: change.PreviousName, NewOwnerSessionId: change.NewID, NewOwnerSessionName: change.NewName}
}

func issuePreview(c store.IssueComment, maxBytes int, mark bool) *pb.IssueReply_CommentPreview {
	text := c.Body
	if len(text) > maxBytes {
		end := maxBytes
		for !utf8.RuneStart(text[end]) {
			end--
		}
		text = text[:end]
		if mark {
			text += "\n[Truncated. Use issue_comments for the full comment.]"
		}
	}
	return &pb.IssueReply_CommentPreview{CommentId: c.ID, AuthorSessionId: c.AuthorID, AuthorSessionName: c.AuthorName, Text: text,
		Kind: pb.IssueComment_Kind(c.Kind), OwnerChange: protoIssueOwnerChange(c)}
}

func issuePreviews(comments []store.IssueComment) []*pb.IssueReply_CommentPreview {
	var out []*pb.IssueReply_CommentPreview
	for _, c := range comments {
		out = append(out, issuePreview(c, store.IssuePreviewBytes, true))
	}
	return out
}

func (s IssueLink) issueReadReply(i store.IssueDetails) *pb.IssueReply {
	return &pb.IssueReply{Result: &pb.IssueReply_Read{Read: &pb.IssueReply_ReadResult{
		Issue: protoIssue(i.Issue), Parent: protoIssueRef(i.ParentRef), Children: protoIssueRefs(i.ChildRefs),
		Dependencies: protoIssueRefs(i.DependsRefs), Participants: s.issueParticipants(i.Participants), Comments: issuePreviews(i.Comments),
	}}}
}

// The checksum binds the cursor to its RPC and scope. The position remains
// usable after concurrent updates and across server restarts.
func issueCursorChecksum(position []byte, scope string) []byte {
	sum := sha256.Sum256(append([]byte(scope), position...))
	return sum[:16]
}

func encodeIssueCursor(scope string, primary, secondary uint64) string {
	position := binary.BigEndian.AppendUint64(nil, primary)
	position = binary.BigEndian.AppendUint64(position, secondary)
	return base64.RawURLEncoding.EncodeToString(append(position, issueCursorChecksum(position, scope)...))
}

func decodeIssueCursor(token, scope string) (uint64, uint64, bool) {
	if len(token) != base64.RawURLEncoding.EncodedLen(32) {
		return 0, 0, false
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(token)
	if err != nil || string(b[16:]) != string(issueCursorChecksum(b[:16], scope)) {
		return 0, 0, false
	}
	return binary.BigEndian.Uint64(b), binary.BigEndian.Uint64(b[8:]), true
}

// Both feed replies nest their entry messages at field 1 within the result.
func issueEntryBytes(m proto.Message) int {
	return protowire.SizeTag(1) + protowire.SizeBytes(proto.Size(m))
}

func (b issueReplyBudget) feedBytes(resultField protowire.Number, resultBytes int) int {
	ridBytes := protowire.SizeTag(1) + protowire.SizeVarint(b.requestID)
	replyBytes := protowire.SizeTag(resultField) + protowire.SizeBytes(resultBytes)
	return ridBytes + protowire.SizeTag(16) + protowire.SizeBytes(replyBytes)
}

func (s IssueLink) issueUpdates(ctx context.Context, tx store.Ops, caller store.Session, req *pb.IssueRequest_Updates,
	budget issueReplyBudget) (*pb.IssueReply, error) {
	budget.limit = min(budget.limit, issueFeedLimit)
	scope := fmt.Sprintf("updates/%q/%q", caller.ProjectID, caller.ID)
	var after uint64
	switch {
	case req.Number != nil && (*req.Number == 0 || req.PageToken != ""):
		return nil, fmt.Errorf("%w: give a nonzero number without a page token, or omit the number", store.ErrInvalid)
	case req.PageToken != "":
		cursor, secondary, ok := decodeIssueCursor(req.PageToken, scope)
		if !ok || cursor == 0 || cursor > store.MaxProjectIssues || secondary != 0 {
			return nil, fmt.Errorf("%w: use a page token from an earlier issue_updates page for this session", store.ErrInvalid)
		}
		after = cursor
	}

	out := &pb.IssueReply_UpdatesResult{}
	reply := &pb.IssueReply{Result: &pb.IssueReply_Updates{Updates: out}}
	size, more := 0, false
	err := tx.VisitIssueUpdates(ctx, caller.ProjectID, caller.ID, req.GetNumber(), after, func(u store.IssueUpdate) bool {
		entry := &pb.IssueReply_UpdatesResult_Entry{Number: u.Number, Title: u.Title, Body: u.Body,
			Open: u.Open, Comments: issuePreviews(u.Comments)}
		size += issueEntryBytes(entry)
		if budget.feedBytes(14, size) > budget.limit {
			more = true
			return false
		}
		out.Issues = append(out.Issues, entry)
		return true
	})
	if err != nil {
		return nil, err
	}
	if !more && budget.fits(reply) {
		return reply, nil
	}
	if req.Number != nil || len(out.Issues) == 0 {
		return nil, issueReplyTooLarge
	}
	all := out.Issues
	maxPrefix := len(all)
	if !more {
		maxPrefix-- // A full response already failed the transport bounds.
	}
	fit := sort.Search(maxPrefix, func(i int) bool {
		out.Issues = all[:i+1]
		out.NextPageToken = encodeIssueCursor(scope, out.Issues[i].Number, 0)
		return !budget.fits(reply)
	})
	if fit == 0 {
		return nil, issueReplyTooLarge
	}
	out.Issues = all[:fit:fit]
	out.NextPageToken = encodeIssueCursor(scope, out.Issues[fit-1].Number, 0)
	return reply, nil
}

func (s IssueLink) issueBrief(ctx context.Context, tx store.Ops, caller store.Session, budget issueReplyBudget) (*pb.IssueReply, error) {
	budget.limit = min(budget.limit, issueFeedLimit)
	out := &pb.IssueReply_BriefResult{}
	reply := &pb.IssueReply{Result: &pb.IssueReply_Brief{Brief: out}}
	unowned, totalUnowned, total, err := tx.ListIssueBriefUnowned(ctx, caller.ProjectID, caller.ID)
	if err != nil {
		return nil, err
	}
	out.OmittedIssues, out.OmittedUnownedIssues = uint32(total), uint32(totalUnowned)
	for _, ref := range unowned {
		out.UnownedIssues = append(out.UnownedIssues, &pb.IssueReply_BriefResult_UnownedIssue{Number: ref.Number, Title: ref.Title})
		out.OmittedUnownedIssues--
		if !budget.fits(reply) {
			out.UnownedIssues = out.UnownedIssues[:len(out.UnownedIssues)-1]
			out.OmittedUnownedIssues++
			break
		}
	}
	size := proto.Size(out)
	if total != 0 {
		size -= protowire.SizeTag(2) + protowire.SizeVarint(uint64(total))
	}
	err = tx.VisitIssueBrief(ctx, caller.ProjectID, caller.ID, func(e store.IssueBriefEntry, count int) (bool, error) {
		entry := &pb.IssueReply_BriefResult_Entry{Number: e.Number, Title: e.Title,
			Type: pb.Issue_Type(e.Type), Priority: pb.Issue_Priority(e.Priority), ParentNumber: e.Parent,
			ChildrenTotal: e.Children, ChildrenClosed: e.ClosedChildren, NewCommentCount: e.NewComments,
			OpenDependencies: protoIssueRefs(e.OpenDependencies), Participants: s.issueParticipants(e.Participants)}
		if e.NewestComment != nil {
			entry.NewestComment = issuePreview(*e.NewestComment, store.IssueBriefTextBytes, false)
		}
		size += issueEntryBytes(entry)
		omitted := count - len(out.Issues) - 1
		resultBytes := size
		if omitted != 0 {
			resultBytes += protowire.SizeTag(2) + protowire.SizeVarint(uint64(omitted))
		}
		if budget.feedBytes(15, resultBytes) > budget.limit {
			return false, nil
		}
		out.Issues = append(out.Issues, entry)
		return true, nil
	})
	if err != nil {
		return nil, err
	}
	out.OmittedIssues = uint32(total - len(out.Issues))
	if !budget.fits(reply) {
		// The byte limit is only one of the link's limits. A forest of tiny
		// entries may also hit the codec's message-node or field budget.
		all := out.Issues
		fit := sort.Search(len(all), func(i int) bool {
			out.Issues, out.OmittedIssues = all[:i+1], uint32(total-i-1)
			return !budget.fits(reply)
		})
		out.Issues, out.OmittedIssues = all[:fit:fit], uint32(total-fit)
	}
	if !budget.fits(reply) {
		return nil, issueReplyTooLarge
	}
	return reply, nil
}
