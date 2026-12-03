package auth_test

import (
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/crypto/bcrypt"
)

func wantSettingsUser(t *testing.T, got, account *circusv1.User, enabled bool, days uint32) {
	t.Helper()
	if got == nil || got.UserId != account.UserId || got.Email != account.Email ||
		got.Role != account.Role || got.DeveloperMode != enabled || got.AutoArchiveDays != days {
		t.Fatalf("user = %v, want account %s with developer mode %t and auto-archive after %d days", got, account.UserId, enabled, days)
	}
}

func TestUpdateSettingsDefaultsOff(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	if account == nil || account.DeveloperMode || account.AutoArchiveDays != 14 {
		t.Fatalf("setup user = %v, want developer mode off and auto-archive after 14 days", account)
	}
	wantSettingsUser(t, who(t, h.rpc).GetUser(), account, false, 14)
}

func TestUpdateSettingsRoundTrip(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)

	// Sign in from a second browser after enabling the setting in the first.
	second := circusv1connect.NewAuthServiceClient(h.browser(t), h.server.URL)
	for _, enabled := range []bool{true, false} {
		req := connect.NewRequest(&circusv1.UpdateSettingsRequest{DeveloperMode: &enabled})
		req.Header().Set("Origin", h.server.URL)
		res, err := h.rpc.UpdateSettings(t.Context(), req)
		if err != nil {
			t.Fatal(err)
		}
		wantSettingsUser(t, res.Msg.GetUser(), account, enabled, 14)
		wantSettingsUser(t, who(t, h.rpc).GetUser(), account, enabled, 14)

		if enabled {
			login, err := second.Login(t.Context(), connect.NewRequest(&circusv1.LoginRequest{
				Email: account.Email, Password: "password-123",
			}))
			if err != nil {
				t.Fatal(err)
			}
			wantSettingsUser(t, login.Msg.GetUser(), account, true, 14)
		}
		wantSettingsUser(t, who(t, second).GetUser(), account, enabled, 14)
		stored, err := h.st.DeveloperMode(t.Context(), account.UserId)
		if err != nil || stored != enabled {
			t.Fatalf("store developer mode = %t, %v, want %t", stored, err, enabled)
		}
	}
}

func TestUpdateSettingsRequiresSession(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	anonymous := circusv1connect.NewAuthServiceClient(h.browser(t), h.server.URL)

	_, err := anonymous.UpdateSettings(t.Context(), connect.NewRequest(&circusv1.UpdateSettingsRequest{DeveloperMode: new(true)}))
	wantCode(t, err, connect.CodeUnauthenticated)
	wantSettingsUser(t, who(t, h.rpc).GetUser(), account, false, 14)
}

func TestUpdateSettingsRejectsCrossOrigin(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	req := connect.NewRequest(&circusv1.UpdateSettingsRequest{DeveloperMode: new(true)})
	req.Header().Set("Origin", "https://other.example")

	_, err := h.rpc.UpdateSettings(t.Context(), req)
	wantCode(t, err, connect.CodePermissionDenied)
	wantSettingsUser(t, who(t, h.rpc).GetUser(), account, false, 14)
}

func TestUpdateSettingsIsScopedToSignedInUser(t *testing.T) {
	h := newWebHarness(t, nil)
	admin := h.setup(t)
	const password = "other-password"
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	other := store.User{ID: "other", Email: "other@example.com", Role: store.RoleUser, PasswordHash: string(hash), CreatedAt: h.clock.Load()}
	if err := h.st.CreateUser(t.Context(), other); err != nil {
		t.Fatal(err)
	}
	otherBrowser := circusv1connect.NewAuthServiceClient(h.browser(t), h.server.URL)
	_, err = otherBrowser.Login(t.Context(), connect.NewRequest(&circusv1.LoginRequest{Email: other.Email, Password: password}))
	if err != nil {
		t.Fatal(err)
	}
	account := &circusv1.User{UserId: other.ID, Email: other.Email, Role: circusv1.User_ROLE_USER, DeveloperMode: false}

	res, err := otherBrowser.UpdateSettings(t.Context(), connect.NewRequest(&circusv1.UpdateSettingsRequest{DeveloperMode: new(true)}))
	if err != nil {
		t.Fatal(err)
	}
	wantSettingsUser(t, res.Msg.GetUser(), account, true, 14)
	wantSettingsUser(t, who(t, otherBrowser).GetUser(), account, true, 14)
	wantSettingsUser(t, who(t, h.rpc).GetUser(), admin, false, 14)
}

func TestUpdateSettingsFields(t *testing.T) {
	for _, tc := range []struct {
		name        string
		msg         *circusv1.UpdateSettingsRequest
		initialMode bool
		mode        bool
		days        uint32
		code        connect.Code
	}{
		{"developer-mode", &circusv1.UpdateSettingsRequest{DeveloperMode: new(true)}, false, true, 14, 0},
		{"auto-archive", &circusv1.UpdateSettingsRequest{AutoArchiveDays: new(uint32(7))}, true, true, 7, 0},
		{"both", &circusv1.UpdateSettingsRequest{AutoArchiveDays: new(uint32(0)), DeveloperMode: new(false)}, true, false, 0, 0},
		{"empty", &circusv1.UpdateSettingsRequest{}, false, false, 14, connect.CodeInvalidArgument},
		{"invalid-days", &circusv1.UpdateSettingsRequest{AutoArchiveDays: new(uint32(15)), DeveloperMode: new(true)}, false, false, 14, connect.CodeInvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newWebHarness(t, nil)
			account := h.setup(t)
			if tc.initialMode {
				if _, err := h.st.UpdateSettings(t.Context(), account.UserId, store.UserSettings{DeveloperMode: new(true)}); err != nil {
					t.Fatal(err)
				}
			}
			res, err := h.rpc.UpdateSettings(t.Context(), connect.NewRequest(tc.msg))
			if tc.code != 0 {
				wantCode(t, err, tc.code)
			} else {
				if err != nil {
					t.Fatal(err)
				}
				wantSettingsUser(t, res.Msg.GetUser(), account, tc.mode, tc.days)
			}
			wantSettingsUser(t, who(t, h.rpc).GetUser(), account, tc.mode, tc.days)
		})
	}
}

func TestUpdateSettingsAutoArchiveDays(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	ctx := t.Context()
	for _, days := range []uint32{0, 7, 14, 30, 90} {
		res, err := h.rpc.UpdateSettings(ctx, connect.NewRequest(&circusv1.UpdateSettingsRequest{AutoArchiveDays: &days}))
		if err != nil {
			t.Fatalf("update to %d days: %v", days, err)
		}
		wantSettingsUser(t, res.Msg.GetUser(), account, false, days)
		user, err := h.st.GetUser(ctx, account.GetUserId())
		if err != nil || user.AutoArchiveDays != days {
			t.Fatalf("stored auto-archive days = %d, err = %v, want %d", user.AutoArchiveDays, err, days)
		}
	}
	_, err := h.rpc.UpdateSettings(ctx, connect.NewRequest(&circusv1.UpdateSettingsRequest{AutoArchiveDays: new(uint32(15))}))
	wantCode(t, err, connect.CodeInvalidArgument)
	wantSettingsUser(t, who(t, h.rpc).GetUser(), account, false, 90)
}
