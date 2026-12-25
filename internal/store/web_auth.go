package store

import (
	"context"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
)

// UserRole is the Web user's authority.
type UserRole string

const (
	RoleUser                UserRole = "user"
	RoleSuper               UserRole = "super"
	WebSessionIdleTimeout            = 7 * 24 * time.Hour
	WebSessionMaxLifetime            = 30 * 24 * time.Hour
	WebSessionTouchInterval          = 5 * time.Minute
)

// NormalizeEmail returns the unique human identity in its storage form.
func NormalizeEmail(email string) string { return strings.ToLower(strings.TrimSpace(email)) }

// CheckEmail performs the deliberately minimal email validation shared by all callers.
func CheckEmail(email string) error {
	if len(email) > 254 || !utf8.ValidString(email) || strings.Count(email, "@") != 1 {
		return invalid("email must contain one @ and be at most 254 bytes")
	}
	local, domain, _ := strings.Cut(email, "@")
	if local == "" || domain == "" || strings.ContainsFunc(email, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return invalid("email needs a local part and domain without whitespace")
	}
	return nil
}

// UserIdentity binds an OIDC issuer and subject to one user.
type UserIdentity struct {
	Issuer, Subject, UserID string
	CreatedAt               int64
}

// WebSession stores only the hash of the browser's random bearer cookie.
// ExpiresAt is the sliding idle deadline capped at CreatedAt + max lifetime.
type WebSession struct {
	TokenHash                        []byte
	UserID                           string
	CreatedAt, LastUsedAt, ExpiresAt int64
}

// WebAuthOps stores Web users, login identities and sessions.
// All times are caller-supplied Unix milliseconds.
type WebAuthOps interface {
	// CreateSuperUser inserts the only super user and optional OIDC identity
	// atomically. ErrExists if any super user or unique identity already exists.
	CreateSuperUser(context.Context, User, *UserIdentity) error
	GetSuperUser(context.Context) (User, error)
	GetUserByEmail(context.Context, string) (User, error)
	// DeveloperMode reports whether to collect developer-only data for a user, or ErrNotFound if absent.
	DeveloperMode(ctx context.Context, userID string) (bool, error)
	// UpdateSettings atomically applies only supplied fields and returns the updated user.
	// An empty or invalid update returns ErrInvalid. A missing user returns ErrNotFound.
	UpdateSettings(ctx context.Context, userID string, settings UserSettings) (User, error)
	// CreateUserIdentity binds an identity; ErrExists if already bound.
	CreateUserIdentity(context.Context, UserIdentity) error
	GetUserIdentity(context.Context, string, string) (UserIdentity, error)
	// HasUserIdentityAtIssuer reports whether a user has any subject at this
	// issuer. Check and bind in one Tx to prevent concurrent email rebinding.
	HasUserIdentityAtIssuer(context.Context, string, string) (bool, error)
	// DeleteUser deletes a user and cascades web sessions/identities and empty
	// projects. Any session under its projects prevents deletion with
	// ErrHasSessions, deleting nothing; callers must remove those sessions
	// through the chunked deletion flow first. Existing
	// machine resources still prevent deletion (ErrNotFound for referenced rows).
	// Missing users are ignored. Like DeleteProject, it first deletes the
	// ledger rows of the user's projects in bounded transactions.
	DeleteUser(context.Context, string) error
	CreateWebSession(context.Context, WebSession) error
	// UseWebSession rejects expired sessions with ErrNotFound, and advances
	// LastUsedAt/ExpiresAt at most once per five minutes, in one transaction.
	UseWebSession(context.Context, []byte, int64) (WebSession, error)
	DeleteWebSession(context.Context, []byte) error
	// PurgeWebSessions deletes sessions whose ExpiresAt is at or before now.
	PurgeWebSessions(context.Context, int64) (int, error)
}

// DefaultAutoArchiveDays is the auto-archive setting of a newly created user.
const DefaultAutoArchiveDays uint32 = 14

// UserSettings holds the fields supplied in a settings update.
type UserSettings struct {
	DisplayName        *string
	DeveloperMode      *bool
	AutoArchiveDays    *uint32
	Theme              *circusv1.Theme
	Language           *circusv1.Language
	CodeFontFamily     *string
	TerminalFontFamily *string
	CodeFontSize       *uint32
	TerminalFontSize   *uint32
	UISize             *circusv1.TextSize
	ContentSize        *circusv1.TextSize
}

// CheckCodeFontFamily validates a trimmed font family. Empty selects the default.
func CheckCodeFontFamily(name string) error {
	if name != strings.TrimSpace(name) || !utf8.ValidString(name) ||
		utf8.RuneCountInString(name) > 128 || strings.ContainsFunc(name, unicode.IsControl) {
		return invalid("code font family must be trimmed and contain at most 128 Unicode code points and no control characters")
	}
	return nil
}

// Check validates the entire update before any settings are written.
func (s UserSettings) Check() error {
	if s == (UserSettings{}) {
		return invalid("supply at least one setting")
	}
	if days := s.AutoArchiveDays; days != nil {
		switch *days {
		case 0, 7, 14, 30, 90:
		default:
			return invalid("auto_archive_days must be 0, 7, 14, 30 or 90")
		}
	}
	if s.DisplayName != nil {
		if err := CheckDisplayName(*s.DisplayName); err != nil {
			return err
		}
	}
	if v := s.Theme; v != nil && (*v < circusv1.Theme_THEME_SYSTEM || *v > circusv1.Theme_THEME_DARK) {
		return invalid("invalid theme")
	}
	if v := s.Language; v != nil && (*v < circusv1.Language_LANGUAGE_SYSTEM || *v > circusv1.Language_LANGUAGE_ZH_CN) {
		return invalid("invalid language")
	}
	if s.CodeFontFamily != nil {
		if err := CheckCodeFontFamily(*s.CodeFontFamily); err != nil {
			return err
		}
	}
	if v := s.CodeFontSize; v != nil && (*v < 10 || *v > 24) {
		return invalid("code_font_size must be between 10 and 24")
	}
	if s.TerminalFontFamily != nil {
		if err := CheckCodeFontFamily(*s.TerminalFontFamily); err != nil {
			return err
		}
	}
	if v := s.TerminalFontSize; v != nil && *v != 0 && (*v < 10 || *v > 24) {
		return invalid("terminal_font_size must be zero or between 10 and 24")
	}
	if !validTextSize(s.UISize) {
		return invalid("invalid ui_size")
	}
	if !validTextSize(s.ContentSize) {
		return invalid("invalid content_size")
	}
	return nil
}

func validTextSize(v *circusv1.TextSize) bool {
	return v == nil || (*v >= circusv1.TextSize_TEXT_SIZE_SMALL && *v <= circusv1.TextSize_TEXT_SIZE_LARGE)
}

const maxDisplayNameRunes = 64

// CheckDisplayName validates a trimmed, user-supplied display name.
func CheckDisplayName(name string) error {
	if name == "" || name != strings.TrimSpace(name) || !utf8.ValidString(name) ||
		utf8.RuneCountInString(name) > maxDisplayNameRunes || strings.ContainsFunc(name, unicode.IsControl) {
		return invalid("display name must have 1 to 64 Unicode code points and no control characters")
	}
	return nil
}

// DerivedDisplayName normalizes a display name from an external source.
func DerivedDisplayName(name string) string {
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name))
	count := 0
	for i := range name {
		if count == maxDisplayNameRunes {
			name = strings.TrimSpace(name[:i])
			break
		}
		count++
	}
	if name == "" {
		return "user"
	}
	return name
}

// EmailDisplayName derives the display name from the email's local part.
func EmailDisplayName(email string) string {
	local, _, _ := strings.Cut(email, "@")
	return DerivedDisplayName(local)
}
