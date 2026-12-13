package fakeworker

import (
	"context"
	"errors"
	"fmt"
	"path"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/encoding/protojson"
)

// /fake issue takes an IssueRequest as JSON and records the IssueReply as
// the turn result. Like the agent requests, it uses the session's live lease.
func (s *session) scriptIssue(t *turn, arg string) error {
	if !s.issues {
		return s.stream(t, "Issue tools are unavailable in this session.", s.w.opts.StreamDelay, plainText)
	}
	request := &pb.IssueRequest{}
	if err := protojson.Unmarshal([]byte(arg), request); err != nil {
		return fmt.Errorf("decode issue request: %w", err)
	}
	file := issueScriptPath(request)
	if file != nil && *file != "" {
		if path.IsAbs(*file) {
			*file = path.Clean(*file)
		} else {
			*file = path.Join(s.cwd, *file)
		}
	}
	s.w.mu.Lock()
	link, epoch := s.w.link, s.epoch
	s.w.mu.Unlock()
	if link == nil || epoch == 0 {
		return errors.New("fakeworker: issue operation needs a connected lease")
	}
	request.SessionId, request.Epoch = s.id, epoch
	ctx, cancel := context.WithTimeout(s.ctx, opTimeout)
	defer cancel()
	reply, err := link.c.Issue(ctx, request)
	if err != nil {
		return err
	}
	result, err := protojson.Marshal(reply)
	if err != nil {
		return err
	}
	return s.stream(t, string(result), s.w.opts.StreamDelay, plainText)
}

func issueScriptPath(request *pb.IssueRequest) *string {
	switch op := request.GetOp().(type) {
	case *pb.IssueRequest_Create_:
		return op.Create.BodyPath
	case *pb.IssueRequest_Update_:
		return op.Update.BodyPath
	case *pb.IssueRequest_Comment_:
		return op.Comment.BodyPath
	case *pb.IssueRequest_Read_:
		return op.Read.ToPath
	case *pb.IssueRequest_Comments_:
		return op.Comments.ToPath
	default:
		return nil
	}
}
