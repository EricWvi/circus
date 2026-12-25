package auth

import (
	"context"
	"errors"
	"strings"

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
	var displayName *string
	if req.Msg.DisplayName != nil {
		name, err := checkedDisplayName(*req.Msg.DisplayName)
		if err != nil {
			return nil, err
		}
		displayName = &name
	}
	var terminalFontFamily *string
	if req.Msg.TerminalFontFamily != nil {
		family := strings.TrimSpace(*req.Msg.TerminalFontFamily)
		if err := store.CheckCodeFontFamily(family); err != nil {
			return nil, fieldError(connect.CodeInvalidArgument, "terminal_font_family", err.Error())
		}
		terminalFontFamily = &family
	}
	var codeFontFamily *string
	if req.Msg.CodeFontFamily != nil {
		family := strings.TrimSpace(*req.Msg.CodeFontFamily)
		if err := store.CheckCodeFontFamily(family); err != nil {
			return nil, fieldError(connect.CodeInvalidArgument, "code_font_family", err.Error())
		}
		codeFontFamily = &family
	}
	updated, err := s.st.UpdateSettings(ctx, u.ID, store.UserSettings{
		DeveloperMode: req.Msg.DeveloperMode, AutoArchiveDays: req.Msg.AutoArchiveDays, DisplayName: displayName,
		Theme: req.Msg.Theme, Language: req.Msg.Language,
		TerminalFontFamily: terminalFontFamily, TerminalFontSize: req.Msg.TerminalFontSize,
		CodeFontFamily: codeFontFamily, CodeFontSize: req.Msg.CodeFontSize,
		UISize: req.Msg.UiSize, ContentSize: req.Msg.ContentSize,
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

func checkedDisplayName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if err := store.CheckDisplayName(name); err != nil {
		return "", fieldError(connect.CodeInvalidArgument, "display_name", err.Error())
	}
	return name, nil
}
