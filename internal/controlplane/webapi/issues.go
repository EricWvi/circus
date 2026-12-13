package webapi

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/store"
)

var _ circusv1connect.IssueServiceHandler = (*Service)(nil)

const (
	maxIssueWebRequest  = 4 << 10
	maxIssueWebResponse = 100*(6*store.MaxIssueBodyBytes+4096) + 1024
)

func (s *Service) registerIssues(mux *http.ServeMux) {
	path, handler := circusv1connect.NewIssueServiceHandler(s, connect.WithReadMaxBytes(maxIssueWebRequest),
		connect.WithSendMaxBytes(maxIssueWebResponse), connect.WithInterceptors(s.interceptor),
		connect.WithCompression("gzip", nil, nil))
	mux.Handle(path, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), ledgerRequestTimeout)
		defer cancel()
		defer boundRequest(ctx, w)()
		limitBody(w, r, maxIssueWebRequest)
		handler.ServeHTTP(w, r.WithContext(ctx))
	}))
}

func issuePageSize(size uint32) (int, error) {
	switch {
	case size == 0:
		return 50, nil
	case size > 100:
		return 0, invalidField("page_size", "page size must be between 1 and 100")
	default:
		return int(size), nil
	}
}

func (s *Service) issueWebRead(ctx context.Context, project string, fn func(context.Context, store.Ops) error) error {
	u, err := user(ctx)
	if err != nil {
		return err
	}
	if err := store.CheckID("project id", project); err != nil {
		return invalidField("project_id", "give a valid project id")
	}
	err = s.st.ReadTx(ctx, func(ctx context.Context, tx store.Ops) error {
		p, err := tx.GetProject(ctx, u.ID, project)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return connect.NewError(connect.CodeNotFound, errProjectNotFound)
			}
			return err
		}
		if !p.LedgerAndIssues {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("issues are off for this project"))
		}
		return fn(ctx, tx)
	})
	var connectErr *connect.Error
	switch {
	case err == nil, errors.As(err, &connectErr):
		return err
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, errors.New("issue not found"))
	case ctx.Err() != nil:
		return s.internal(ctx, "read issues", err)
	default:
		s.logger.WarnContext(ctx, "issue read failed", "error", err)
		return connect.NewError(connect.CodeUnavailable, errors.New("issue store unavailable; retry"))
	}
}

func (s *Service) ListIssues(ctx context.Context, req *connect.Request[pb.ListIssuesRequest]) (*connect.Response[pb.ListIssuesResponse], error) {
	msg := req.Msg
	out := &pb.ListIssuesResponse{}
	err := s.issueWebRead(ctx, msg.ProjectId, func(ctx context.Context, tx store.Ops) error {
		f := store.IssueFilter{ProjectID: msg.ProjectId, State: store.IssueState(msg.State),
			Type: store.IssueType(msg.Type), Priority: store.IssuePriority(msg.Priority)}
		if f.State == 0 {
			f.State = store.IssueOpen
		}
		switch {
		case f.State < store.IssueOpen || f.State > store.IssueAll:
			return invalidField("state", "unknown issue state")
		case f.Type != 0 && !f.Type.Valid():
			return invalidField("type", "unknown issue type")
		case f.Priority != 0 && !f.Priority.Valid():
			return invalidField("priority", "unknown issue priority")
		}
		size, err := issuePageSize(msg.PageSize)
		if err != nil {
			return err
		}
		scope := fmt.Sprintf("issues/%s/%d/%d/%d", f.ProjectID, f.State, f.Type, f.Priority)
		if msg.PageToken != "" {
			updated, number, ok := decodeIssueCursor(msg.PageToken, scope)
			if !ok || number == 0 || number > store.MaxProjectIssues {
				return invalidField("page_token", "use a page token from this issue list with the same filters")
			}
			f.After = &store.IssueCursor{UpdatedAt: int64(updated), Number: number}
		}
		f.Limit = size + 1
		rows, err := tx.ListIssues(ctx, f)
		if err != nil {
			return err
		}
		if len(rows) > size {
			rows = rows[:size]
			last := rows[size-1]
			out.NextPageToken = encodeIssueCursor(scope, uint64(last.UpdatedAt), last.Number)
		}
		for _, i := range rows {
			out.Issues = append(out.Issues, protoIssue(i))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetIssue(ctx context.Context, req *connect.Request[pb.GetIssueRequest]) (*connect.Response[pb.GetIssueResponse], error) {
	msg := req.Msg
	out := &pb.GetIssueResponse{}
	err := s.issueWebRead(ctx, msg.ProjectId, func(ctx context.Context, tx store.Ops) error {
		if msg.Number == 0 {
			return invalidField("number", "give a nonzero issue number")
		}
		i, err := tx.GetIssue(ctx, msg.ProjectId, msg.Number, false)
		if err != nil {
			return err
		}
		out.Issue, out.Parent = protoIssue(i.Issue), protoIssueRef(i.ParentRef)
		out.Children, out.Dependencies = protoIssueRefs(i.ChildRefs), protoIssueRefs(i.DependsRefs)
		for _, p := range i.Participants {
			out.Participants = append(out.Participants, protoIssueParticipant(p))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(out), nil
}

func (s *Service) ListIssueComments(ctx context.Context, req *connect.Request[pb.ListIssueCommentsRequest]) (*connect.Response[pb.ListIssueCommentsResponse], error) {
	msg := req.Msg
	out := &pb.ListIssueCommentsResponse{}
	err := s.issueWebRead(ctx, msg.ProjectId, func(ctx context.Context, tx store.Ops) error {
		if msg.Number == 0 {
			return invalidField("number", "give a nonzero issue number")
		}
		size, err := issuePageSize(msg.PageSize)
		if err != nil {
			return err
		}
		scope := fmt.Sprintf("comments/%s/%d", msg.ProjectId, msg.Number)
		var after int64
		if msg.PageToken != "" {
			sequence, unused, ok := decodeIssueCursor(msg.PageToken, scope)
			if !ok || sequence == 0 || sequence > math.MaxInt64 || unused != 0 {
				return invalidField("page_token", "use a comment page token for this project and issue")
			}
			after = int64(sequence)
		}
		rows, err := tx.ListIssueComments(ctx, msg.ProjectId, msg.Number, after, size+1)
		if err != nil {
			return err
		}
		if len(rows) > size {
			rows = rows[:size]
			out.NextPageToken = encodeIssueCursor(scope, uint64(rows[size-1].Sequence), 0)
		}
		out.Comments = protoIssueComments(rows)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(out), nil
}
