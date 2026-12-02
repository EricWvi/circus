package auth_test

import (
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/crypto/bcrypt"
)

func wantDeveloperModeUser(t *testing.T, got, account *circusv1.User, enabled bool) {
	t.Helper()
	if got == nil || got.UserId != account.UserId || got.Email != account.Email ||
		got.Role != account.Role || got.DeveloperMode != enabled {
		t.Fatalf("user = %v, want account %s with developer mode %t", got, account.UserId, enabled)
	}
}

func TestDeveloperModeDefaultsOff(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	if account == nil || account.DeveloperMode {
		t.Fatalf("setup user = %v, want developer mode off", account)
	}
	wantDeveloperModeUser(t, who(t, h.rpc).GetUser(), account, false)
}

func TestDeveloperModeRoundTrip(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)

	// Sign in from a second browser after enabling the setting in the first.
	second := circusv1connect.NewAuthServiceClient(h.browser(t), h.server.URL)
	for _, enabled := range []bool{true, false} {
		req := connect.NewRequest(&circusv1.SetDeveloperModeRequest{DeveloperMode: enabled})
		req.Header().Set("Origin", h.server.URL)
		res, err := h.rpc.SetDeveloperMode(t.Context(), req)
		if err != nil {
			t.Fatal(err)
		}
		wantDeveloperModeUser(t, res.Msg.GetUser(), account, enabled)
		wantDeveloperModeUser(t, who(t, h.rpc).GetUser(), account, enabled)

		if enabled {
			login, err := second.Login(t.Context(), connect.NewRequest(&circusv1.LoginRequest{
				Email: account.Email, Password: "password-123",
			}))
			if err != nil {
				t.Fatal(err)
			}
			wantDeveloperModeUser(t, login.Msg.GetUser(), account, true)
		}
		wantDeveloperModeUser(t, who(t, second).GetUser(), account, enabled)
		stored, err := h.st.DeveloperMode(t.Context(), account.UserId)
		if err != nil || stored != enabled {
			t.Fatalf("store developer mode = %t, %v, want %t", stored, err, enabled)
		}
	}
}

func TestDeveloperModeRequiresSession(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	anonymous := circusv1connect.NewAuthServiceClient(h.browser(t), h.server.URL)

	_, err := anonymous.SetDeveloperMode(t.Context(), connect.NewRequest(&circusv1.SetDeveloperModeRequest{DeveloperMode: true}))
	wantCode(t, err, connect.CodeUnauthenticated)
	wantDeveloperModeUser(t, who(t, h.rpc).GetUser(), account, false)
}

func TestDeveloperModeRejectsCrossOrigin(t *testing.T) {
	h := newWebHarness(t, nil)
	account := h.setup(t)
	req := connect.NewRequest(&circusv1.SetDeveloperModeRequest{DeveloperMode: true})
	req.Header().Set("Origin", "https://other.example")

	_, err := h.rpc.SetDeveloperMode(t.Context(), req)
	wantCode(t, err, connect.CodePermissionDenied)
	wantDeveloperModeUser(t, who(t, h.rpc).GetUser(), account, false)
}

func TestDeveloperModeIsScopedToSignedInUser(t *testing.T) {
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

	res, err := otherBrowser.SetDeveloperMode(t.Context(), connect.NewRequest(&circusv1.SetDeveloperModeRequest{DeveloperMode: true}))
	if err != nil {
		t.Fatal(err)
	}
	wantDeveloperModeUser(t, res.Msg.GetUser(), account, true)
	wantDeveloperModeUser(t, who(t, otherBrowser).GetUser(), account, true)
	wantDeveloperModeUser(t, who(t, h.rpc).GetUser(), admin, false)
}
