package auth

import (
	"context"
	"errors"

	"connectrpc.com/connect"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// UpdateSettings changes the settings supplied by the signed-in user.
func (s *WebService) UpdateSettings(ctx context.Context, req *connect.Request[circusv1.UpdateSettingsRequest]) (*connect.Response[circusv1.UpdateSettingsResponse], error) {
	u, ok := WebUser(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, ErrUnauthenticated)
	}
	updated, err := s.st.UpdateSettings(ctx, u.ID, store.UserSettings{
		DeveloperMode: req.Msg.DeveloperMode, AutoArchiveDays: req.Msg.AutoArchiveDays,
	})
	if errors.Is(err, store.ErrInvalid) {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	if errors.Is(err, store.ErrNotFound) {
		return nil, connect.NewError(connect.CodeUnauthenticated, ErrUnauthenticated)
	}
	if err != nil {
		return nil, s.rpcError(ctx, err)
	}
	return connect.NewResponse(&circusv1.UpdateSettingsResponse{User: protoUser(updated)}), nil
}
