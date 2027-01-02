package webapi

import (
	"context"
	"errors"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"github.com/EricWvi/circus/internal/wire"
)

func (s *Service) GetSessionGitStatus(ctx context.Context, req *connect.Request[pb.GetSessionGitStatusRequest]) (*connect.Response[pb.GetSessionGitStatusResponse], error) {
	result, err := s.sessionGit(ctx, req.Msg.SessionId, &pb.DeviceQuery{Query: &pb.DeviceQuery_SessionGitStatus{SessionGitStatus: &pb.SessionGitStatusQuery{SummaryOnly: req.Msg.SummaryOnly}}})
	if err != nil {
		return nil, err
	}
	if result.GetSessionGitStatus().GetStatus() == nil {
		return nil, filesInternal.rpcError()
	}
	return connect.NewResponse(result.GetSessionGitStatus()), nil
}

func (s *Service) GetSessionGitDiff(ctx context.Context, req *connect.Request[pb.GetSessionGitDiffRequest]) (*connect.Response[pb.GetSessionGitDiffResponse], error) {
	result, err := s.sessionGit(ctx, req.Msg.SessionId, &pb.DeviceQuery{Query: &pb.DeviceQuery_SessionGitDiff{SessionGitDiff: &pb.SessionGitDiffQuery{Path: req.Msg.Path, Side: req.Msg.Side}}})
	if err != nil {
		return nil, err
	}
	if result.GetSessionGitDiff() == nil {
		return nil, filesInternal.rpcError()
	}
	return connect.NewResponse(result.GetSessionGitDiff()), nil
}

func (s *Service) sessionGit(ctx context.Context, id string, q *pb.DeviceQuery) (*pb.DeviceQueryResult, error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	busy := fileFailure{connect.CodeResourceExhausted, "GIT_BUSY"}
	invalid := fileFailure{connect.CodeInvalidArgument, "GIT_INVALID_PATH"}
	if !s.takeDeviceQuery(u.ID) {
		return nil, busy.rpcError()
	}
	defer s.releaseDeviceQuery(u.ID)
	diff := q.GetSessionGitDiff()
	if diff != nil && !wire.ValidSessionGitDiff(diff.Path, diff.Side) {
		return nil, invalid.rpcError()
	}
	device, root, failure := s.sessionReadTarget(ctx, u.ID, id, "GIT_")
	if failure != nil {
		return nil, failure.rpcError()
	}
	if diff != nil {
		diff.Root = root
	} else {
		q.GetSessionGitStatus().Root = root
	}
	result, err := s.query(ctx, device, q)
	code := result.GetError().GetCode()
	switch {
	case errors.Is(err, context.DeadlineExceeded), code == pb.DeviceQueryError_CODE_GIT_TIMEOUT:
		return nil, fileFailure{connect.CodeUnavailable, "GIT_TIMEOUT"}.rpcError()
	case errors.Is(err, gateway.ErrDeviceOffline), errors.Is(err, gateway.ErrQueryLinkClosed), errors.Is(err, gateway.ErrQueryUnsupported), code == pb.DeviceQueryError_CODE_SHUTTING_DOWN, code == pb.DeviceQueryError_CODE_UNSUPPORTED:
		return nil, fileFailure{connect.CodeUnavailable, "GIT_DEVICE_OFFLINE"}.rpcError()
	case errors.Is(err, gateway.ErrQueryBusy), code == pb.DeviceQueryError_CODE_BUSY:
		return nil, busy.rpcError()
	case code == pb.DeviceQueryError_CODE_GIT_INVALID_PATH:
		return nil, invalid.rpcError()
	case code == pb.DeviceQueryError_CODE_GIT_UNAVAILABLE:
		return nil, fileFailure{connect.CodeFailedPrecondition, "GIT_UNAVAILABLE"}.rpcError()
	case code == pb.DeviceQueryError_CODE_GIT_UNSAFE_REPOSITORY:
		return nil, fileFailure{connect.CodeFailedPrecondition, "GIT_UNSAFE_REPOSITORY"}.rpcError()
	case code == pb.DeviceQueryError_CODE_GIT_NOT_REPOSITORY:
		return nil, fileFailure{connect.CodeFailedPrecondition, "GIT_NOT_REPOSITORY"}.rpcError()
	case code == pb.DeviceQueryError_CODE_GIT_PATH_NOT_CHANGED:
		return nil, fileFailure{connect.CodeNotFound, "GIT_PATH_NOT_CHANGED"}.rpcError()
	case err != nil || result.GetError() != nil:
		return nil, filesInternal.rpcError()
	}
	return result, nil
}

// The cookie interceptor populates the context but permits anonymous
// requests. Require a user even for the generated unimplemented methods.
func requireGitUser(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		if _, err := user(ctx); err != nil {
			return nil, err
		}
		return next(ctx, req)
	}
}
