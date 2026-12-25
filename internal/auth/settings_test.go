package auth_test

import (
	"strings"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/crypto/bcrypt"
	"google.golang.org/protobuf/proto"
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

func TestAppearanceSettings(t *testing.T) {
	h := newWebHarness(t, nil)
	want := h.setup(t)
	if want.Theme != circusv1.Theme_THEME_SYSTEM || want.Language != circusv1.Language_LANGUAGE_SYSTEM ||
		want.CodeFontFamily != "" || want.CodeFontSize != 14 ||
		want.UiSize != circusv1.TextSize_TEXT_SIZE_MEDIUM || want.ContentSize != circusv1.TextSize_TEXT_SIZE_MEDIUM {
		t.Fatalf("unexpected setup defaults: %v", want)
	}
	check := func(got *circusv1.User) {
		t.Helper()
		if !proto.Equal(got, want) {
			t.Fatalf("user = %v, want %v", got, want)
		}
	}
	check(who(t, h.rpc).GetUser())
	second := circusv1connect.NewAuthServiceClient(h.browser(t), h.server.URL)
	login, err := second.Login(t.Context(), connect.NewRequest(&circusv1.LoginRequest{
		Email: want.Email, Password: "password-123",
	}))
	if err != nil {
		t.Fatal(err)
	}
	check(login.Msg.GetUser())
	update := func(msg *circusv1.UpdateSettingsRequest) {
		t.Helper()
		res, err := h.rpc.UpdateSettings(t.Context(), connect.NewRequest(msg))
		if err != nil {
			t.Fatal(err)
		}
		check(res.Msg.GetUser())
		check(who(t, second).GetUser())
	}
	want.Theme = circusv1.Theme_THEME_DARK
	update(&circusv1.UpdateSettingsRequest{Theme: new(want.Theme)})
	want.Language = circusv1.Language_LANGUAGE_ZH_CN
	update(&circusv1.UpdateSettingsRequest{Language: new(want.Language)})
	want.CodeFontFamily = strings.Repeat("界", 128)
	update(&circusv1.UpdateSettingsRequest{CodeFontFamily: new("  " + want.CodeFontFamily + "  ")})
	want.CodeFontSize = 10
	update(&circusv1.UpdateSettingsRequest{CodeFontSize: new(want.CodeFontSize)})
	want.UiSize = circusv1.TextSize_TEXT_SIZE_LARGE
	update(&circusv1.UpdateSettingsRequest{UiSize: new(want.UiSize)})
	want.ContentSize = circusv1.TextSize_TEXT_SIZE_SMALL
	update(&circusv1.UpdateSettingsRequest{ContentSize: new(want.ContentSize)})
	want.CodeFontSize = 24
	update(&circusv1.UpdateSettingsRequest{CodeFontSize: new(want.CodeFontSize)})
	want.Theme = circusv1.Theme_THEME_LIGHT
	update(&circusv1.UpdateSettingsRequest{Theme: new(want.Theme)})
	want.Language = circusv1.Language_LANGUAGE_EN
	update(&circusv1.UpdateSettingsRequest{Language: new(want.Language)})

	for _, msg := range []*circusv1.UpdateSettingsRequest{
		{Theme: new(circusv1.Theme_THEME_UNSPECIFIED)},
		{Theme: new(circusv1.Theme(4))},
		{Language: new(circusv1.Language_LANGUAGE_UNSPECIFIED)},
		{Language: new(circusv1.Language(-1))},
		{CodeFontFamily: new(strings.Repeat("界", 129))},
		{CodeFontFamily: new("a\nb")},
		{CodeFontFamily: new("a\u0080b")},
		{CodeFontSize: new(uint32(0))},
		{CodeFontSize: new(uint32(9))},
		{CodeFontSize: new(uint32(25))},
		{UiSize: new(circusv1.TextSize_TEXT_SIZE_UNSPECIFIED)},
		{UiSize: new(circusv1.TextSize(4))},
		{ContentSize: new(circusv1.TextSize_TEXT_SIZE_UNSPECIFIED)},
		{ContentSize: new(circusv1.TextSize(-1))},
	} {
		msg.DeveloperMode = new(true)
		_, err := h.rpc.UpdateSettings(t.Context(), connect.NewRequest(msg))
		wantCode(t, err, connect.CodeInvalidArgument)
		if msg.CodeFontFamily != nil {
			wantField(t, err, "code_font_family")
		}
		check(who(t, second).GetUser())
	}
	want.CodeFontFamily = ""
	update(&circusv1.UpdateSettingsRequest{CodeFontFamily: new("  ")})
}

func TestTerminalFonts(t *testing.T) {
	h := newWebHarness(t, nil)
	u := h.setup(t)
	if u.TerminalFontFamily != "" || u.TerminalFontSize != 0 {
		t.Fatal("unexpected terminal font defaults")
	}
	for _, tc := range []struct {
		name  string
		size  uint32
		valid bool
	}{{" Mono ", 10, true}, {"Mono", 24, true}, {"bad\nfont", 12, false}, {"Mono", 9, false}, {"Mono", 25, false}, {"", 0, true}} {
		req := connect.NewRequest(&circusv1.UpdateSettingsRequest{TerminalFontFamily: &tc.name, TerminalFontSize: &tc.size})
		req.Header().Set("Origin", h.server.URL)
		_, err := h.rpc.UpdateSettings(t.Context(), req)
		if !tc.valid {
			wantCode(t, err, connect.CodeInvalidArgument)
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		got := who(t, h.rpc).GetUser()
		if got.TerminalFontFamily != strings.TrimSpace(tc.name) || got.TerminalFontSize != tc.size {
			t.Fatal("terminal fonts did not round trip")
		}
	}
}
