package storetest

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func testWebUsers(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	u := store.User{ID: "human", Email: " Alice@Example.COM ", Role: store.RoleUser, PasswordHash: "hash", CreatedAt: t0}
	must(t, s.CreateUser(ctx, u))
	got, err := s.GetUserByEmail(ctx, " ALICE@example.com ")
	must(t, err)
	if got.Email != "alice@example.com" || got.Role != store.RoleUser || got.PasswordHash != "hash" {
		t.Fatalf("user = %+v", got)
	}
	u.ID = "dup"
	mustIs(t, s.CreateUser(ctx, u), store.ErrExists)
	u.Email = "bad"
	mustIs(t, s.CreateUser(ctx, u), store.ErrInvalid)
	u.Email = "root@example.com"
	u.Role = store.RoleSuper
	mustIs(t, s.CreateUser(ctx, u), store.ErrInvalid)
	has, err := s.HasUserIdentityAtIssuer(ctx, got.ID, "https://idp")
	must(t, err)
	if has {
		t.Fatal("new user has an identity")
	}

	identity := store.UserIdentity{Issuer: "https://idp", Subject: "alice", UserID: got.ID, CreatedAt: t0}
	must(t, s.CreateUserIdentity(ctx, identity))
	mustIs(t, s.CreateUserIdentity(ctx, identity), store.ErrExists)
	has, err = s.HasUserIdentityAtIssuer(ctx, got.ID, "https://idp")
	must(t, err)
	if !has {
		t.Fatal("bound issuer was not found")
	}
	has, err = s.HasUserIdentityAtIssuer(ctx, got.ID, "https://other-idp")
	must(t, err)
	if has {
		t.Fatal("another issuer matched")
	}

	id, err := s.GetUserIdentity(ctx, identity.Issuer, identity.Subject)
	must(t, err)
	mustEqual(t, "identity", id, identity)
	identity.Subject = "missing"
	identity.UserID = "absent"
	mustIs(t, s.CreateUserIdentity(ctx, identity), store.ErrNotFound)
	_, err = s.GetUserIdentity(ctx, "https://idp", "absent")
	mustIs(t, err, store.ErrNotFound)

	// An identity conflict must roll the new super user back, even if a caller
	// ignores the operation error and commits its surrounding transaction.
	u.ID = "super"
	u.Email = "super@example.com"
	identity.Subject = "alice"
	identity.UserID = u.ID
	must(t, s.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		mustIs(t, tx.CreateSuperUser(ctx, u, &identity), store.ErrExists)
		return nil
	}))
	_, err = s.GetUser(ctx, u.ID)
	mustIs(t, err, store.ErrNotFound)
	_, err = s.GetSuperUser(ctx)
	mustIs(t, err, store.ErrNotFound)
	identity.Subject = "root"
	must(t, s.CreateSuperUser(ctx, u, &identity))
	super, err := s.GetSuperUser(ctx)
	must(t, err)
	if super.ID != u.ID || super.Role != store.RoleSuper {
		t.Fatalf("super = %+v", super)
	}
	id, err = s.GetUserIdentity(ctx, identity.Issuer, identity.Subject)
	must(t, err)
	mustEqual(t, "super identity", id, identity)
	u.ID = "other"
	u.Email = "other@example.com"
	mustIs(t, s.CreateSuperUser(ctx, u, nil), store.ErrExists)
	_, err = s.GetUser(ctx, u.ID)
	mustIs(t, err, store.ErrNotFound)

	sess := store.WebSession{TokenHash: webHash("cookie"), UserID: got.ID, CreatedAt: t0, LastUsedAt: t0, ExpiresAt: t0 + store.WebSessionIdleTimeout.Milliseconds()}
	must(t, s.CreateWebSession(ctx, sess))
	must(t, s.DeleteUser(ctx, got.ID))
	_, err = s.GetUserIdentity(ctx, "https://idp", "alice")
	mustIs(t, err, store.ErrNotFound)
	_, err = s.UseWebSession(ctx, sess.TokenHash, t0+1)
	mustIs(t, err, store.ErrNotFound)
	must(t, s.DeleteUser(ctx, got.ID))
}

func testSuperConcurrent(t *testing.T, b Backend) {
	s, dir := open(t, b)
	second := b.Open(t, dir)
	defer second.Close()
	var wg sync.WaitGroup
	outcomes := make(chan error, 16)
	start := make(chan struct{})
	for i := range 16 {
		wg.Go(func() {
			<-start
			st := s
			if i%2 == 1 {
				st = second
			}
			id := fmt.Sprintf("u%d", i)
			outcomes <- st.CreateSuperUser(t.Context(), store.User{ID: id, Email: id + "@example.com", Role: store.RoleSuper, CreatedAt: t0}, nil)
		})
	}
	close(start)
	wg.Wait()
	close(outcomes)
	winners := 0
	for err := range outcomes {
		if err == nil {
			winners++
		} else if !errors.Is(err, store.ErrExists) {
			t.Fatal(err)
		}
	}
	if winners != 1 {
		t.Fatalf("super winners = %d", winners)
	}
}

func testWebSessions(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	must(t, s.CreateUser(ctx, store.User{ID: "human", Email: "a@b", Role: store.RoleUser, CreatedAt: t0}))
	sess := store.WebSession{TokenHash: webHash("cookie"), UserID: "human", CreatedAt: t0, LastUsedAt: t0, ExpiresAt: t0 + store.WebSessionIdleTimeout.Milliseconds()}
	must(t, s.CreateWebSession(ctx, sess))
	mustIs(t, s.CreateWebSession(ctx, sess), store.ErrExists)
	bad := sess
	bad.TokenHash = []byte("plaintext")
	mustIs(t, s.CreateWebSession(ctx, bad), store.ErrInvalid)
	bad = sess
	bad.TokenHash = webHash("absent")
	bad.UserID = "absent"
	mustIs(t, s.CreateWebSession(ctx, bad), store.ErrNotFound)
	got, err := s.UseWebSession(ctx, sess.TokenHash, t0+time.Minute.Milliseconds())
	must(t, err)
	mustEqual(t, "not touched", got, sess)
	got, err = s.UseWebSession(ctx, sess.TokenHash, t0+store.WebSessionTouchInterval.Milliseconds())
	must(t, err)
	if got.LastUsedAt != t0+store.WebSessionTouchInterval.Milliseconds() || got.ExpiresAt != got.LastUsedAt+store.WebSessionIdleTimeout.Milliseconds() {
		t.Fatalf("touch = %+v", got)
	}
	_, err = s.UseWebSession(ctx, sess.TokenHash, got.ExpiresAt)
	mustIs(t, err, store.ErrNotFound)
	must(t, s.DeleteWebSession(ctx, sess.TokenHash))
	must(t, s.DeleteWebSession(ctx, sess.TokenHash))
	_, err = s.UseWebSession(ctx, sess.TokenHash, t0+1)
	mustIs(t, err, store.ErrNotFound)

	// Frequent use extends idle expiry, but never past the hard deadline.
	sess.TokenHash = webHash("active")
	must(t, s.CreateWebSession(ctx, sess))
	for day := int64(1); day < 30; day++ {
		got, err = s.UseWebSession(ctx, sess.TokenHash, t0+day*(24*time.Hour).Milliseconds())
		must(t, err)
		if got.ExpiresAt > t0+store.WebSessionMaxLifetime.Milliseconds() {
			t.Fatalf("past hard deadline: %+v", got)
		}
	}
	_, err = s.UseWebSession(ctx, sess.TokenHash, t0+store.WebSessionMaxLifetime.Milliseconds())
	mustIs(t, err, store.ErrNotFound)
	// Purge must physically remove expired rows and retain unexpired ones.
	sess.TokenHash = webHash("purge-expired")
	must(t, s.CreateWebSession(ctx, sess))
	active := sess
	active.TokenHash = webHash("purge-live")
	active.CreatedAt = t0 + 1
	active.LastUsedAt = t0 + 1
	active.ExpiresAt = sess.ExpiresAt + 1
	must(t, s.CreateWebSession(ctx, active))
	n, err := s.PurgeWebSessions(ctx, sess.ExpiresAt)
	must(t, err)
	// The original long-lived session was touched up to its max lifetime and
	// is still live at this earlier time; only purge-expired is due here.
	if n != 1 {
		t.Fatalf("purged %d, want 1", n)
	}
	must(t, s.CreateWebSession(ctx, sess)) // same hash can be inserted only after deletion
	mustIs(t, s.CreateWebSession(ctx, active), store.ErrExists)
	n, err = s.PurgeWebSessions(ctx, sess.ExpiresAt)
	must(t, err)
	if n != 1 {
		t.Fatalf("purged %d", n)
	}
	n, err = s.PurgeWebSessions(ctx, sess.ExpiresAt)
	must(t, err)
	if n != 0 {
		t.Fatal("purge not idempotent")
	}

}

func webHash(s string) []byte { h := sha256.Sum256([]byte(s)); return h[:] }

func testUpdateSettings(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	user := store.User{ID: "user", Name: "Human", Email: "human@example.com", Role: store.RoleUser, CreatedAt: t0, AutoArchiveDays: 90}
	must(t, s.CreateUser(ctx, user))
	user.AutoArchiveDays = 14
	user.Theme = circusv1.Theme_THEME_SYSTEM
	user.Language = circusv1.Language_LANGUAGE_SYSTEM
	user.CodeFontSize = 14
	user.UISize, user.ContentSize = circusv1.TextSize_TEXT_SIZE_MEDIUM, circusv1.TextSize_TEXT_SIZE_MEDIUM
	user.DisplayName = "human"
	get := func() store.User {
		t.Helper()
		got, err := s.GetUser(ctx, user.ID)
		must(t, err)
		return got
	}
	mustEqual(t, "new user defaults", get(), user)

	update := func(settings store.UserSettings, want store.User) {
		t.Helper()
		got, err := s.UpdateSettings(ctx, user.ID, settings)
		must(t, err)
		mustEqual(t, "returned user", got, want)
		mustEqual(t, "stored user", get(), want)
	}
	user.DeveloperMode = true
	update(store.UserSettings{DeveloperMode: new(true)}, user)
	for _, days := range []uint32{0, 7, 14, 30, 90} {
		user.AutoArchiveDays = days
		update(store.UserSettings{AutoArchiveDays: &days}, user)
	}
	user.DeveloperMode = false
	update(store.UserSettings{DeveloperMode: new(false)}, user)
	user.DeveloperMode, user.AutoArchiveDays = true, 7
	update(store.UserSettings{DeveloperMode: new(true), AutoArchiveDays: new(uint32(7))}, user)

	user.Theme = circusv1.Theme_THEME_DARK
	update(store.UserSettings{Theme: new(user.Theme)}, user)
	user.Language = circusv1.Language_LANGUAGE_ZH_CN
	update(store.UserSettings{Language: new(user.Language)}, user)
	user.CodeFontFamily = strings.Repeat("界", 128)
	update(store.UserSettings{CodeFontFamily: new(user.CodeFontFamily)}, user)
	user.CodeFontSize = 10
	update(store.UserSettings{CodeFontSize: new(user.CodeFontSize)}, user)
	user.UISize = circusv1.TextSize_TEXT_SIZE_LARGE
	update(store.UserSettings{UISize: new(user.UISize)}, user)
	user.ContentSize = circusv1.TextSize_TEXT_SIZE_SMALL
	update(store.UserSettings{ContentSize: new(user.ContentSize)}, user)
	user.CodeFontSize = 24
	update(store.UserSettings{CodeFontSize: new(user.CodeFontSize)}, user)
	user.Theme = circusv1.Theme_THEME_LIGHT
	update(store.UserSettings{Theme: new(user.Theme)}, user)
	user.Language = circusv1.Language_LANGUAGE_EN
	update(store.UserSettings{Language: new(user.Language)}, user)

	for _, settings := range []store.UserSettings{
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
		{UISize: new(circusv1.TextSize_TEXT_SIZE_UNSPECIFIED)},
		{UISize: new(circusv1.TextSize(4))},
		{ContentSize: new(circusv1.TextSize_TEXT_SIZE_UNSPECIFIED)},
		{ContentSize: new(circusv1.TextSize(-1))},
		{CodeFontFamily: new(" untrimmed ")},
		{CodeFontFamily: new("\xff")},
	} {
		settings.DeveloperMode = new(false)
		mustIs(t, errOf(s.UpdateSettings(ctx, user.ID, settings)), store.ErrInvalid)
		mustEqual(t, "invalid appearance update", get(), user)
	}
	user.CodeFontFamily = ""
	update(store.UserSettings{CodeFontFamily: new("")}, user)

	mustIs(t, errOf(s.UpdateSettings(ctx, user.ID, store.UserSettings{})), store.ErrInvalid)
	mustIs(t, errOf(s.UpdateSettings(ctx, user.ID, store.UserSettings{
		DeveloperMode: new(false), AutoArchiveDays: new(uint32(15)),
	})), store.ErrInvalid)
	mustIs(t, errOf(s.UpdateSettings(ctx, "missing", store.UserSettings{AutoArchiveDays: new(uint32(7))})), store.ErrNotFound)
	mustEqual(t, "rejected updates leave existing settings intact", get(), user)
}
