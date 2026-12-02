package auth

import (
	"context"
	"errors"

	"connectrpc.com/connect"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// SetDeveloperMode turns the signed-in user's developer mode on or off.
func (s *WebService) SetDeveloperMode(ctx context.Context, req *connect.Request[circusv1.SetDeveloperModeRequest]) (*connect.Response[circusv1.SetDeveloperModeResponse], error) {
	u, ok := WebUser(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, ErrUnauthenticated)
	}
	updated, err := s.st.SetDeveloperMode(ctx, u.ID, req.Msg.GetDeveloperMode())
	if errors.Is(err, store.ErrNotFound) {
		return nil, connect.NewError(connect.CodeUnauthenticated, ErrUnauthenticated)
	}
	if err != nil {
		return nil, s.rpcError(ctx, err)
	}
	return connect.NewResponse(&circusv1.SetDeveloperModeResponse{User: protoUser(updated)}), nil
}
