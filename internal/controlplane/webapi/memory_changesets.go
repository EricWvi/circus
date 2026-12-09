package webapi

import (
	"context"
	"errors"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func (s *Service) ListOpenMemoryChangesets(ctx context.Context, req *connect.Request[pb.ListOpenMemoryChangesetsRequest]) (*connect.Response[pb.ListOpenMemoryChangesetsResponse], error) {
	id := req.Msg.GetProjectId()
	if err := s.memoryProject(ctx, id); err != nil {
		return nil, err
	}
	out := &pb.ListOpenMemoryChangesetsResponse{}
	if s.memory != nil {
		rows, err := s.memory.ListOpenMemoryChangesets(ctx, id, s.st)
		if errors.Is(err, store.ErrNotFound) {
			return nil, connect.NewError(connect.CodeNotFound, errProjectNotFound)
		}
		if err != nil {
			return nil, s.internal(ctx, "list open memory changesets", err)
		}
		for _, row := range rows {
			out.Changesets = append(out.Changesets, &pb.OpenMemoryChangeset{
				ChangesetId: row.ID, SessionId: row.SessionID, SessionName: row.SessionName,
				ChangeCount: row.ChangeCount, ProblemCount: row.ProblemCount, FastForward: row.FastForward,
				OpenedAtUnixMs: row.OpenedAt, CollectedAtUnixMs: row.CollectedAt,
			})
		}
	}
	return connect.NewResponse(out), nil
}
