package webapi

import (
	"context"
	"errors"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

type codexAccounts interface {
	ActiveCodexLoginID(string) string
	CodexOperationActive(string) bool
	ForgetCodexLogin(string)
	StartCodexLogin(context.Context, string, string) (*pb.CodexLogin, error)
	GetCodexLogin(context.Context, string, string, string) (*pb.CodexLogin, error)
	WatchCodexLogin(context.Context, string, string, string, func(*pb.CodexLogin) error) error
	CancelCodexLogin(context.Context, string, string, string) (*pb.CodexLogin, error)
	LogoutCodex(context.Context, string, string) error
}

func (s *Service) codexArgs(ctx context.Context, provider string, login *string) (store.User, codexAccounts, error) {
	u, err := user(ctx)
	if err != nil {
		return u, nil, err
	}
	if store.CheckID("provider id", provider) != nil {
		return u, nil, invalidField("provider_id", "provider id must be 1 to 128 bytes")
	}
	if login != nil && store.CheckID("login id", *login) != nil {
		return u, nil, invalidField("login_id", "login id must be 1 to 128 bytes")
	}
	if accounts, ok := s.scheduler.(codexAccounts); ok {
		return u, accounts, nil
	}
	p, err := s.st.GetProvider(ctx, u.ID, provider, s.now().UnixMilli())
	if err == nil {
		if p.Credential != store.ProviderCredentialCodexChatGPT {
			err = sessions.ErrCodexPrecondition
		} else {
			err = errors.New("the bound worker must be attached with Codex installed")
			return u, nil, connect.NewError(connect.CodeFailedPrecondition, err)
		}
	}
	return u, nil, s.codexError(ctx, err)
}

func (s *Service) codexError(ctx context.Context, err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, errors.New("provider or login not found"))
	case errors.Is(err, sessions.ErrCodexPrecondition):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, sessions.ErrCodexDisconnected):
		return connect.NewError(connect.CodeUnavailable, err)
	case errors.Is(err, sessions.ErrCodexTimeout):
		return connect.NewError(connect.CodeDeadlineExceeded, err)
	}
	var ce *connect.Error
	if errors.As(err, &ce) {
		return ce
	}
	return s.internal(ctx, "Codex account operation", err)
}

func (s *Service) StartCodexLogin(ctx context.Context, req *connect.Request[pb.StartCodexLoginRequest]) (*connect.Response[pb.StartCodexLoginResponse], error) {
	provider := req.Msg.GetProviderId()
	u, a, err := s.codexArgs(ctx, provider, nil)
	if err != nil {
		return nil, err
	}
	l, err := a.StartCodexLogin(ctx, u.ID, provider)
	if err != nil {
		return nil, s.codexError(ctx, err)
	}
	return connect.NewResponse(&pb.StartCodexLoginResponse{Login: l}), nil
}

func (s *Service) GetCodexLogin(ctx context.Context, req *connect.Request[pb.GetCodexLoginRequest]) (*connect.Response[pb.GetCodexLoginResponse], error) {
	provider, id := req.Msg.GetProviderId(), req.Msg.GetLoginId()
	u, a, err := s.codexArgs(ctx, provider, &id)
	if err != nil {
		return nil, err
	}
	l, err := a.GetCodexLogin(ctx, u.ID, provider, id)
	if err != nil {
		return nil, s.codexError(ctx, err)
	}
	return connect.NewResponse(&pb.GetCodexLoginResponse{Login: l}), nil
}

func (s *Service) WatchCodexLogin(ctx context.Context, req *connect.Request[pb.WatchCodexLoginRequest], stream *connect.ServerStream[pb.WatchCodexLoginResponse]) error {
	provider, id := req.Msg.GetProviderId(), req.Msg.GetLoginId()
	u, a, err := s.codexArgs(ctx, provider, &id)
	if err != nil {
		return err
	}
	return s.codexError(ctx, a.WatchCodexLogin(ctx, u.ID, provider, id, func(l *pb.CodexLogin) error {
		return stream.Send(&pb.WatchCodexLoginResponse{Login: l})
	}))
}

func (s *Service) CancelCodexLogin(ctx context.Context, req *connect.Request[pb.CancelCodexLoginRequest]) (*connect.Response[pb.CancelCodexLoginResponse], error) {
	provider, id := req.Msg.GetProviderId(), req.Msg.GetLoginId()
	u, a, err := s.codexArgs(ctx, provider, &id)
	if err != nil {
		return nil, err
	}
	l, err := a.CancelCodexLogin(ctx, u.ID, provider, id)
	if err != nil {
		return nil, s.codexError(ctx, err)
	}
	return connect.NewResponse(&pb.CancelCodexLoginResponse{Login: l}), nil
}

func (s *Service) LogoutCodex(ctx context.Context, req *connect.Request[pb.LogoutCodexRequest]) (*connect.Response[pb.LogoutCodexResponse], error) {
	provider := req.Msg.GetProviderId()
	u, a, err := s.codexArgs(ctx, provider, nil)
	if err != nil {
		return nil, err
	}
	if err := a.LogoutCodex(ctx, u.ID, provider); err != nil {
		return nil, s.codexError(ctx, err)
	}
	p, err := s.st.GetProvider(ctx, u.ID, provider, s.now().UnixMilli())
	if err != nil {
		return nil, s.providerError(ctx, "read signed-out provider", err)
	}
	return connect.NewResponse(&pb.LogoutCodexResponse{Provider: s.protoProvider(p, s.providerOnlineWorkers(ctx, p.UserID))}), nil
}
