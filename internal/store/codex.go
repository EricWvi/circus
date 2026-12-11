package store

import (
	"slices"
	"unicode/utf8"
)

var codexEfforts = [...]string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}

func ValidAgentEffort(kind AgentKind, effort string) bool {
	if kind == AgentCodex {
		return effort == "" || slices.Contains(codexEfforts[:], effort)
	}
	return ValidEffort(effort)
}

// ValidCodexPermissionMode reports whether mode is a native Codex main-session choice.
func ValidCodexPermissionMode(mode string) bool {
	return mode == "" || mode == "full-access" || mode == "ask" || mode == "auto-review"
}

// CanonicalCodexPermissionMode stores the full-access default as an empty string.
func CanonicalCodexPermissionMode(mode string) string {
	if mode == "full-access" {
		return ""
	}
	return mode
}

type CodexAccountState string

const (
	CodexNotLoggedIn CodexAccountState = "not_logged_in"
	CodexLoggedIn    CodexAccountState = "logged_in"
	CodexNeedsLogin  CodexAccountState = "needs_login"
)

type CodexAccount struct {
	State CodexAccountState `json:"state"`
	Email string            `json:"email,omitempty"`
	Plan  string            `json:"plan,omitempty"`
}

func (a CodexAccount) Validate() error {
	switch a.State {
	case CodexLoggedIn:
		if len(a.Email) <= 320 && len(a.Plan) <= 64 && utf8.ValidString(a.Email) && utf8.ValidString(a.Plan) {
			return nil
		}
	case CodexNotLoggedIn, CodexNeedsLogin:
		if a.Email == "" && a.Plan == "" {
			return nil
		}
	}
	return invalid("invalid Codex account")
}

type CodexProviderReport struct {
	Usage   *ProviderUsage
	Account *CodexAccount
	ConnID  string
}
