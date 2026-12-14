package webapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

type RawFileClient interface {
	RawFile(context.Context, string, string, *pb.RawFileRequest) (*pb.RawFileResult, error)
}

type IssueLink struct {
	Store       store.Store
	Clock       clock.Clock
	Files       RawFileClient
	QueueReason func(string) pb.QueueReason
	Logger      *slog.Logger
}

type issueRejection struct {
	code    pb.IssueReply_Rejected_Code
	message string
}

func (e issueRejection) Error() string { return e.message }

func (s IssueLink) reject(ctx context.Context, err error) *pb.IssueReply {
	var fenced *store.FencedError
	var r issueRejection
	switch {
	case errors.As(err, &fenced):
		return &pb.IssueReply{Result: &pb.IssueReply_Fenced{Fenced: &pb.SessionReply_Fenced{Epoch: uint64(max(0, fenced.Epoch))}}}
	case errors.As(err, &r):
	case errors.Is(err, store.ErrInvalid):
		r = issueRejection{pb.IssueReply_Rejected_CODE_INVALID, err.Error()}
	case errors.Is(err, store.ErrNotFound):
		r = issueRejection{pb.IssueReply_Rejected_CODE_NOT_FOUND, err.Error()}
	case errors.Is(err, store.ErrLimit):
		r = issueRejection{pb.IssueReply_Rejected_CODE_LIMIT, err.Error()}
	case errors.Is(err, store.ErrIssueNotParticipant):
		r = issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, err.Error() + "; comment on it to participate"}
	case errors.Is(err, store.ErrIssueCycle):
		r = issueRejection{pb.IssueReply_Rejected_CODE_CYCLE, err.Error()}
	case errors.Is(err, store.ErrIssueChildrenOpen):
		r = issueRejection{pb.IssueReply_Rejected_CODE_CHILDREN_OPEN, err.Error()}
	case errors.Is(err, store.ErrIssueSummaryMissing):
		r = issueRejection{pb.IssueReply_Rejected_CODE_SUMMARY_MISSING, err.Error()}
	default:
		if ctx.Err() == nil && s.Logger != nil {
			s.Logger.WarnContext(ctx, "issue operation failed", "error", err)
		}
		r = issueRejection{pb.IssueReply_Rejected_CODE_UNAVAILABLE, "issue store unavailable; retry"}
	}
	return &pb.IssueReply{Result: &pb.IssueReply_Rejected_{Rejected: &pb.IssueReply_Rejected{
		Code: r.code, Message: clipAgentText(r.message, 12<<10),
	}}}
}

func issueCaller(ctx context.Context, tx store.Ops, f store.Fence, userID string, req *pb.IssueRequest) (store.Session, error) {
	if _, err := tx.CheckFence(ctx, f); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Session{}, &store.FencedError{}
		}
		return store.Session{}, err
	}
	caller, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
	if err != nil {
		return caller, err
	}
	if caller.UserID != userID {
		return caller, &store.FencedError{}
	}
	if caller.Deleting {
		return caller, issueRejection{pb.IssueReply_Rejected_CODE_DELETING, "the calling session is being deleted"}
	}
	project, err := tx.GetProject(ctx, userID, caller.ProjectID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return caller, issueRejection{pb.IssueReply_Rejected_CODE_DELETING, "the project is being deleted"}
		}
		return caller, err
	}
	if !project.LedgerAndIssues {
		return caller, issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, "Issues are off for this project."}
	}
	switch req.GetOp().(type) {
	case *pb.IssueRequest_Create_, *pb.IssueRequest_Update_, *pb.IssueRequest_Close_, *pb.IssueRequest_Reopen_, *pb.IssueRequest_Brief_:
		if caller.ParentSessionID != "" {
			return caller, issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, "only a main session can perform this issue operation"}
		}
	case *pb.IssueRequest_Updates_:
		if caller.ParentSessionID == "" {
			return caller, issueRejection{pb.IssueReply_Rejected_CODE_NOT_ALLOWED, "issue_updates is for agents; use issue_brief"}
		}
	}
	if req.GetCreate() != nil {
		return caller, requireIssueTools(caller)
	}
	return caller, nil
}

func bodySource(body, file *string, required bool) (*string, error) {
	if body != nil && file != nil || (required && body == nil && file == nil) {
		return nil, fmt.Errorf("%w: give exactly one of body or body_path", store.ErrInvalid)
	}
	return file, nil
}

func issuePaths(req *pb.IssueRequest) (input, output *string, err error) {
	switch op := req.GetOp().(type) {
	case *pb.IssueRequest_Create_:
		input, err = bodySource(op.Create.Body, op.Create.BodyPath, true)
	case *pb.IssueRequest_Update_:
		input, err = bodySource(op.Update.Body, op.Update.BodyPath, false)
	case *pb.IssueRequest_Comment_:
		input, err = bodySource(op.Comment.Body, op.Comment.BodyPath, true)
	case *pb.IssueRequest_Read_:
		output = op.Read.ToPath
	case *pb.IssueRequest_Comments_:
		output = op.Comments.ToPath
	}
	return
}

func (s IssueLink) LinkIssue(ctx context.Context, userID string, f store.Fence, req *pb.IssueRequest, rid uint64, limit int) *pb.IssueReply {
	budget := issueReplyBudget{requestID: rid, limit: limit}
	check := func(ctx context.Context, tx store.Ops) (store.Session, error) {
		f.Now = s.Clock.Now().UnixMilli()
		return issueCaller(ctx, tx, f, userID, req)
	}
	input, output, validation := issuePaths(req)
	var fileBody *string
	if validation == nil && input != nil {
		checkInput := func(ctx context.Context, tx store.Ops) (store.Session, error) {
			caller, err := check(ctx, tx)
			if update := req.GetUpdate(); err == nil && update != nil {
				_, err = issueUpdateOwner(ctx, tx, caller, update, f.Now)
			}
			return caller, err
		}
		fetched, err := s.readIssueFile(ctx, checkInput, *input)
		if err != nil {
			return s.reject(ctx, err)
		}
		fileBody = &fetched
	}
	run := s.Store.ReadTx
	switch req.GetOp().(type) {
	case *pb.IssueRequest_Create_, *pb.IssueRequest_Update_, *pb.IssueRequest_Comment_,
		*pb.IssueRequest_Close_, *pb.IssueRequest_Reopen_, *pb.IssueRequest_Brief_:
		run = s.Store.Tx
	}
	var reply *pb.IssueReply
	err := run(ctx, func(ctx context.Context, tx store.Ops) error {
		caller, err := check(ctx, tx)
		if err != nil {
			return err
		}
		if validation != nil {
			return validation
		}
		reply, err = s.issueOperation(ctx, tx, caller, req, fileBody, f.Now, budget)
		if err == nil && output == nil && !budget.fits(reply) {
			err = issueReplyTooLarge
		}
		return err
	})
	if err != nil {
		return s.reject(ctx, err)
	}
	if output == nil {
		return reply
	}
	read := reply.GetRead()
	var content string
	if read != nil {
		content, read.Issue.Body = read.Issue.Body, ""
		// Check the whole reply before dispatching the write. The device's
		// confirmation must match this path and byte count.
		read.Written = &pb.IssueReply_Written{Path: *output, ByteCount: uint32(len(content))}
		if !budget.fits(reply) {
			return s.reject(ctx, issueReplyTooLarge)
		}
	} else {
		content = issueCommentsMarkdown(reply.GetComments())
	}
	written, err := s.writeIssueFile(ctx, check, *output, content)
	if err != nil {
		return s.reject(ctx, err)
	}
	if read != nil {
		read.Written = written
		return reply
	}
	return &pb.IssueReply{Result: &pb.IssueReply_Written_{Written: written}}
}

func firstBody(file, inline *string) *string {
	if file != nil {
		return file
	}
	return inline
}

func issueEnum[T ~int32, U ~int32](value *T) *U {
	if value == nil {
		return nil
	}
	return new(U(*value))
}

func (s IssueLink) issueOperation(ctx context.Context, tx store.Ops, caller store.Session, req *pb.IssueRequest,
	file *string, now int64, budget issueReplyBudget) (*pb.IssueReply, error) {
	project := caller.ProjectID
	switch op := req.GetOp().(type) {
	case *pb.IssueRequest_Create_:
		r := op.Create
		number, err := tx.CreateIssue(ctx, store.Issue{ProjectID: project, AuthorID: caller.ID, AuthorName: caller.Name,
			Title: r.Title, Body: *firstBody(file, r.Body), Type: store.IssueType(r.Type), Priority: store.IssuePriority(r.Priority),
			Parent: r.ParentNumber, Dependencies: r.DependsOn, CreatedAt: now})
		return &pb.IssueReply{Result: &pb.IssueReply_Created_{Created: &pb.IssueReply_Created{Number: number}}}, err
	case *pb.IssueRequest_Update_:
		return updateOwnedIssue(ctx, tx, caller, op.Update, file, now)
	case *pb.IssueRequest_Comment_:
		r := op.Comment
		id, err := tx.AddIssueComment(ctx, project, r.Number, caller, *firstBody(file, r.Body), now)
		return &pb.IssueReply{Result: &pb.IssueReply_Commented_{Commented: &pb.IssueReply_Commented{CommentId: id}}}, err
	case *pb.IssueRequest_Close_:
		return issueOK(0), setOwnedIssueClosed(ctx, tx, caller, op.Close.GetNumber(), true, now)
	case *pb.IssueRequest_Reopen_:
		return issueOK(0), setOwnedIssueClosed(ctx, tx, caller, op.Reopen.GetNumber(), false, now)
	case *pb.IssueRequest_Read_:
		row, err := tx.GetIssue(ctx, project, op.Read.GetNumber(), true)
		if err != nil {
			return nil, err
		}
		return s.issueReadReply(row), nil
	case *pb.IssueRequest_Comments_:
		comments, err := tx.GetIssueComments(ctx, project, op.Comments.GetNumber(), op.Comments.GetCommentIds())
		return &pb.IssueReply{Result: &pb.IssueReply_Comments{Comments: &pb.IssueReply_CommentsResult{Comments: protoIssueComments(comments)}}}, err
	case *pb.IssueRequest_Updates_:
		return s.issueUpdates(ctx, tx, caller, op.Updates, budget)
	case *pb.IssueRequest_Brief_:
		return s.issueBrief(ctx, tx, caller, budget)
	case *pb.IssueRequest_Search_:
		hits, err := tx.SearchIssues(ctx, project, op.Search.GetQueries(), op.Search.GetIncludeClosed())
		out := &pb.IssueReply_SearchResult{}
		for _, h := range hits {
			out.Hits = append(out.Hits, &pb.IssueReply_SearchResult_Hit{Number: h.Number, Title: h.Title, Open: h.Open, Snippet: h.Snippet, Matched: h.Matched})
		}
		return &pb.IssueReply{Result: &pb.IssueReply_Search{Search: out}}, err
	default:
		return nil, fmt.Errorf("%w: give an issue operation", store.ErrInvalid)
	}
}

func issueOK(ownerChanged uint32) *pb.IssueReply {
	return &pb.IssueReply{Result: &pb.IssueReply_Ok_{Ok: &pb.IssueReply_Ok{OwnerChangedCount: ownerChanged}}}
}

var issueReplyTooLarge = issueRejection{pb.IssueReply_Rejected_CODE_LIMIT, "issue reply exceeds the link limit; request less data or use a file where supported"}

type issueReplyBudget struct {
	requestID uint64
	limit     int
}

func (b issueReplyBudget) fits(reply *pb.IssueReply) bool {
	_, err := wire.Charge(&pb.WorkerDownlink{RequestId: b.requestID, Payload: &pb.WorkerDownlink_IssueReply{IssueReply: reply}}, b.limit)
	return err == nil
}
