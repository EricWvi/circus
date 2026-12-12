package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Provider bounds. The store checks every one of them in the transaction
// that writes the provider; the service validates the request first and
// reports each problem against its field.
const (
	// MaxProvidersPerUser bounds the providers of one user (ErrLimit).
	MaxProvidersPerUser = 32
	// MaxProviderNameRunes bounds a provider name in Unicode code points.
	MaxProviderNameRunes = 64
	// MaxProviderBaseURLBytes bounds a provider's API base URL.
	MaxProviderBaseURLBytes = 2048
	// MaxProviderModelBytes bounds each alias model id and a session's
	// model.
	MaxProviderModelBytes = 256
	// MaxProviderKeyBytes bounds the API key and the OAuth token.
	MaxProviderKeyBytes = 4096
	// MaxProviderEnv bounds a provider's custom environment variables.
	MaxProviderEnv = 64
	// MaxProviderEnvNameBytes bounds one custom variable name.
	MaxProviderEnvNameBytes = 128
	// MaxProviderEnvBytes bounds the names and values of a provider's
	// custom variables together.
	MaxProviderEnvBytes = 64 << 10
	// MaxProviderMaxSessions is the largest Provider.MaxSessions.
	MaxProviderMaxSessions = 1024
	// MaxProviderSecretsBytes bounds the sealed secrets: the key, every
	// variable value and their names, encoded, plus the nonce and the
	// authentication tag. JSON encoding may escape a byte as six.
	MaxProviderSecretsBytes = 6*(MaxProviderKeyBytes+MaxProviderEnvBytes) + 4096
	// MaxLast4Bytes bounds a stored last-four-characters string.
	MaxLast4Bytes = 16
	// MaxUsageWindows bounds the windows of a ProviderUsage.
	MaxUsageWindows = 16
	// MaxUsageWindowNameBytes bounds a usage window's name.
	MaxUsageWindowNameBytes = 64
)

// ProviderKind is what runs with a provider's credentials.
type ProviderKind string

const (
	ProviderKindClaudeCode ProviderKind = "claude_code"
	ProviderKindCodex      ProviderKind = "codex"
)

// ProviderCredential is what a provider's CLI authenticates with.
type ProviderCredential string

const (
	// ProviderCredentialAPI is an API endpoint: an optional base URL, a key
	// sent under a scheme and optional alias models.
	ProviderCredentialAPI ProviderCredential = "api"
	// ProviderCredentialOAuth is a Claude subscription's long-lived OAuth
	// token (CLAUDE_CODE_OAUTH_TOKEN) against Anthropic's endpoint. Such a
	// provider has no base URL, scheme or alias model overrides.
	ProviderCredentialOAuth        ProviderCredential = "oauth"
	ProviderCredentialCodexAPIKey  ProviderCredential = "codex_api_key"
	ProviderCredentialCodexChatGPT ProviderCredential = "codex_chatgpt"
)

// ProviderScheme is how the API key is sent.
type ProviderScheme string

const (
	// ProviderSchemeXAPIKey sends the key as x-api-key (ANTHROPIC_API_KEY).
	ProviderSchemeXAPIKey ProviderScheme = "x_api_key"
	// ProviderSchemeBearer sends it as a bearer token (ANTHROPIC_AUTH_TOKEN).
	ProviderSchemeBearer ProviderScheme = "bearer"
)

// ErrProviderInUse reports a DeleteProvider while a live worker's agent
// uses the provider or a lease acquired under it is live. Nothing was
// written.
var ErrProviderInUse = errors.New("store: provider in use by a worker or a leased session")

// ErrProviderStale reports an UpdateProvider whose ExpectedUpdatedAt differs
// from the provider's UpdatedAt. Nothing was written.
var ErrProviderStale = errors.New("store: provider changed since it was read")

// ErrProviderUnavailable refuses an AcquireLease for a new holder when the
// worker chose no provider for the session's agent, or its provider does
// not offer the session's model. Nothing was written.
var ErrProviderUnavailable = errors.New("store: no provider of this worker runs the session")

// ErrNotLocal refuses an AcquireLease for a new holder of a local session
// whose worker is not local to the session's device now
// (LeaseRequest.Local). Nothing was written.
var ErrNotLocal = errors.New("store: worker is not local to the session's device")

// ErrNoProvider and ErrModelNotOffered tell why AcquireLease refused with
// ErrProviderUnavailable (both match it): the worker chose no provider for
// the session's agent, or its provider does not offer the session's model.
var (
	ErrNoProvider      = fmt.Errorf("%w: no provider chosen", ErrProviderUnavailable)
	ErrModelNotOffered = fmt.Errorf("%w: model not offered", ErrProviderUnavailable)
)

// ErrEffortNotOffered refuses a new input whose Codex effort is unavailable
// for its model on the held lease's worker and provider.
var ErrEffortNotOffered = errors.New("store: effort not offered")

// ErrProviderExhausted refuses a new lease when a provider has exhausted quota for the model.
var ErrProviderExhausted = errors.New("store: provider quota exhausted for the model")

// ErrProviderFull refuses an AcquireLease for a new holder when the
// worker's provider's MaxSessions sessions already hold live leases.
// Nothing was written.
var ErrProviderFull = errors.New("store: provider at its session limit")

// ErrUnknownProvider reports a provider id that does not name a provider
// of the user (deleted, another user's, or never created) where a write
// needs one: a worker agent's provider choice. It matches ErrNotFound.
// Nothing was written.
var ErrUnknownProvider = fmt.Errorf("%w: unknown provider", ErrNotFound)

// ErrTurnRunning refuses a merge or
// a discard of a session's changeset while a turn runs or is about to
// start. Nothing was written.
var ErrTurnRunning = errors.New("store: a turn is running")

// Provider is a Web user's model provider: a credential (an API endpoint
// with alias models, or an OAuth token), custom environment variables and
// how many of its sessions may hold leases at once. It is plain configuration: a worker's agent uses one
// provider at a time (AgentOps.SetWorkerAgentProvider).
//
// The store keeps the key (or token) and the variable values only as
// Secrets, an opaque sealed blob it never opens; it keeps the variable
// names, their order and the last four characters of each secret in the
// clear.
//
// Usage and WorkerModels are agent observations, filled by reads and
// versioned independently of provider configuration.
type Provider struct {
	ID     string
	UserID string
	// Name is unique per user ignoring case (ProjectNameKey).
	Name               string
	Kind               ProviderKind
	Credential         ProviderCredential
	CodexWorkerID      string
	CodexAccount       CodexAccount
	CodexAccountConnID string
	// BaseURL, Scheme and the alias models are the API endpoint's; empty
	// with an OAuth token.
	BaseURL string
	Scheme  ProviderScheme
	// The alias models; empty means not set.
	FableModel, OpusModel, SonnetModel, HaikuModel string
	// KeyLast4 is the last four characters of the key or the token.
	KeyLast4 string
	// EnvNames are the custom variables' names in order; EnvLast4 holds
	// each value's last four characters, index for index.
	EnvNames []string
	EnvLast4 []string
	// Secrets is the sealed key and variable values, at most
	// MaxProviderSecretsBytes.
	Secrets []byte
	// WorkerIDs, filled by reads and ignored by writes, are the live
	// workers whose agent of the provider's kind uses it, ordered by id.
	WorkerIDs []string
	// MaxSessions bounds the sessions that hold live leases acquired under
	// this provider at once; 0 means unlimited.
	MaxSessions int
	// LeasedSessions, filled by reads, counts the sessions holding a live
	// lease under this provider at the read's time.
	LeasedSessions int
	CreatedAt      int64
	// UpdatedAt is the version of every stored field but the reported
	// ones; on writes, the time of the change (see UpdateProvider).
	UpdatedAt int64
	// CredentialVersion is the configuration version of the last account change.
	CredentialVersion int64
	// Usage is the last usage reported, nil until one was.
	Usage *ProviderUsage
	// WorkerModels contains reports for UpdatedAt, ordered by worker ID.
	WorkerModels []WorkerModels
}

// ProviderUsage is a subscription's rate-limit windows as a CLI reported
// them.
type ProviderUsage struct {
	// ObservedAt is when the control plane received them (Unix ms), positive.
	ObservedAt int64 `json:"observed_at"`
	// Windows have distinct names, at most MaxUsageWindows.
	Windows []UsageWindow `json:"windows"`
}

// UsageWindow is one rate-limit window.
type UsageWindow struct {
	// Name is 1 to MaxUsageWindowNameBytes bytes of [a-z0-9_].
	Name string `json:"name"`
	// Utilization is the fraction used, 0 to 1.
	Utilization float64 `json:"utilization"`
	// ResetsAt is when the window resets (Unix ms), 0 when unknown.
	ResetsAt        int64       `json:"resets_at"`
	Status          UsageStatus `json:"status"`
	CodexLimitID    string      `json:"codex_limit_id,omitempty"`
	DurationMinutes uint32      `json:"duration_minutes,omitempty"`
	ModelScoped     bool        `json:"model_scoped,omitempty"`
	ModelMatch      string      `json:"model_match,omitempty"`
}

// UsageStatus is a window's status; "" when the CLI gave none the store
// knows.
type UsageStatus string

const (
	UsageAllowed        UsageStatus = "allowed"
	UsageAllowedWarning UsageStatus = "allowed_warning"
	UsageRejected       UsageStatus = "rejected"
)

// CheckClaudeUsage validates the fields used by Claude Code reports.
func CheckClaudeUsage(u ProviderUsage) error {
	if err := CheckProviderUsage(u); err != nil {
		return err
	}
	for _, w := range u.Windows {
		if w.CodexLimitID != "" || (w.DurationMinutes != 0 && !w.ModelScoped) {
			return invalid("Claude Code usage has no Codex bucket or account window duration")
		}
	}
	return nil
}

// MergeClaudeUsage replaces account windows, then retains the newest
// model windows by name. Both input slices are already in report order.
func MergeClaudeUsage(previous, report []UsageWindow) []UsageWindow {
	out := make([]UsageWindow, 0, MaxUsageWindows)
	seen := make(map[string]bool, MaxUsageWindows)
	for _, w := range report {
		seen[w.Name] = true
		if !w.ModelScoped {
			out = append(out, w)
		}
	}
	for _, w := range report {
		if w.ModelScoped {
			out = append(out, w)
		}
	}
	for _, w := range previous {
		if len(out) == MaxUsageWindows {
			break
		}
		if w.ModelScoped && !seen[w.Name] {
			out = append(out, w)
			seen[w.Name] = true
		}
	}
	return out
}

// CheckProviderUsage validates a usage report as the store keeps it.
func CheckProviderUsage(u ProviderUsage) error {
	if u.ObservedAt <= 0 {
		return invalid("usage needs an observation time")
	}
	if len(u.Windows) > MaxUsageWindows {
		return invalid("at most %d usage windows", MaxUsageWindows)
	}
	names := make(map[[2]string]bool, len(u.Windows))
	for _, w := range u.Windows {
		if w.Name == "" || len(w.Name) > MaxUsageWindowNameBytes ||
			strings.ContainsFunc(w.Name, func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_') }) {
			return invalid("a usage window name must be 1 to %d bytes of [a-z0-9_]", MaxUsageWindowNameBytes)
		}
		if len(w.ModelMatch) > 64 || (!w.ModelScoped && w.ModelMatch != "") {
			return invalid("usage window model match requires model scope and can have at most 64 bytes")
		}
		key := [2]string{w.CodexLimitID, w.Name}
		if names[key] {
			return invalid("usage window %q listed twice", w.Name)
		}
		names[key] = true
		// NaN fails both comparisons.
		if !(w.Utilization >= 0 && w.Utilization <= 1) {
			return invalid("usage window utilization must be 0 to 1")
		}
		if w.ResetsAt < 0 {
			return invalid("usage window reset time must not be negative")
		}
		switch w.Status {
		case "", UsageAllowed, UsageAllowedWarning, UsageRejected:
		default:
			return invalid("unknown usage window status %q", w.Status)
		}
	}
	return nil
}

// ValidModel reports whether m is a model id: 1 to MaxProviderModelBytes
// bytes without whitespace or control characters, as a provider's alias
// models and a session's model must be.
func ValidModel(m string) bool {
	return m != "" && len(m) <= MaxProviderModelBytes &&
		!strings.ContainsFunc(m, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) })
}

// ProviderOps stores providers. A provider is deleted outright, and only
// while no worker's agent uses it and no live lease was acquired under it.
type ProviderOps interface {
	// CreateProvider inserts p and returns it as stored (CheckProvider).
	// ErrExists if the id is taken or another provider of the user has a
	// name with the same ProjectNameKey; ErrLimit past
	// MaxProvidersPerUser; ErrNotFound if the user does not exist.
	CreateProvider(ctx context.Context, p Provider) (Provider, error)
	// GetProvider returns the user's provider, with LeasedSessions counted
	// at now, or ErrNotFound.
	GetProvider(ctx context.Context, userID, providerID string, now int64) (Provider, error)
	// ListProviders returns the user's providers ordered by ProjectNameKey
	// of the name, then id, with LeasedSessions counted at now.
	ListProviders(ctx context.Context, userID string, now int64) ([]Provider, error)
	// UpdateProvider replaces every stored field of the user's provider
	// p.ID with p's (the name, credential, base URL, scheme, models,
	// secrets and their last four characters, variable names and
	// MaxSessions; not the reported usage and worker models) in one
	// transaction, and returns the result. CreatedAt is
	// kept. With expectedUpdatedAt set and different from the stored
	// UpdatedAt it returns ErrProviderStale and writes nothing. UpdatedAt
	// becomes max(p.UpdatedAt, previous + 1) when something changed and
	// stays otherwise. Account configuration changes advance CredentialVersion
	// and clear usage. Errors as
	// CreateProvider, and ErrNotFound for an unknown provider. Leases are
	// never touched.
	UpdateProvider(ctx context.Context, userID string, p Provider, expectedUpdatedAt *int64) (Provider, error)
	// DeleteProvider deletes the user's provider. ErrProviderInUse,
	// writing nothing, while a live worker's agent uses it or a lease
	// acquired under it is live at now. ErrNotFound if absent.
	DeleteProvider(ctx context.Context, userID, providerID string, now int64) error
	// CountProviderLeases counts the live leases at now acquired under the
	// provider.
	CountProviderLeases(ctx context.Context, providerID string, now int64) (int, error)
	// SetProviderUsage merges a Claude Code report with the provider's usage
	// unless the stored report was received later. It reports whether it
	// wrote the observation. UpdatedAt does not move.
	SetProviderUsage(ctx context.Context, providerID string, u ProviderUsage) (bool, error)
	// SetCodexProviderReport applies observations from the current configuration.
	SetCodexProviderReport(ctx context.Context, p Provider, r CodexProviderReport) (bool, error)
	// WorkerUsesProvider reports whether the worker holds any current lease with the provider.
	WorkerUsesProvider(ctx context.Context, workerID, providerID string, now int64) (bool, error)
	// ProviderHasLease includes all current leases, regardless of capacity accounting.
	ProviderHasLease(ctx context.Context, providerID string, now int64) (bool, error)
	// SetWorkerProviderModels replaces a worker's report for the current configuration
	// unless a later receipt for that configuration is already stored. It reports whether it wrote the row.
	SetWorkerProviderModels(ctx context.Context, workerID, providerID string, providerUpdatedAt int64, version string, models []OfferedModel, at int64) (bool, error)
}

// CheckProvider validates what every backend requires of a provider before
// writing it: ids, a name of 1 to MaxProviderNameRunes code points, a known
// kind and credential, a known scheme with an API endpoint and no base URL,
// scheme or alias models with an OAuth token, the size of every string, a nonempty sealed secret of
// at most MaxProviderSecretsBytes, 0 to MaxProviderEnv distinct variable
// names with as many last-four strings, MaxSessions in
// 0..MaxProviderMaxSessions, and times. WorkerIDs is not checked: writes
// ignore it.
func CheckProvider(p Provider) error {
	if err := CheckID("provider id", p.ID); err != nil {
		return err
	}
	if err := CheckID("user id", p.UserID); err != nil {
		return err
	}
	if p.Name == "" || !utf8.ValidString(p.Name) || utf8.RuneCountInString(p.Name) > MaxProviderNameRunes {
		return invalid("provider name must be 1 to %d code points of valid UTF-8", MaxProviderNameRunes)
	}
	if p.Kind != ProviderKindClaudeCode && p.Kind != ProviderKindCodex {
		return invalid("unknown provider kind %q", p.Kind)
	}
	if p.Kind == ProviderKindCodex {
		if p.Scheme != "" || p.BaseURL != "" || p.FableModel != "" || p.OpusModel != "" || p.SonnetModel != "" || p.HaikuModel != "" || len(p.EnvNames) != 0 {
			return invalid("a Codex provider has no endpoint, alias models or environment variables")
		}
	} else if p.CodexWorkerID != "" {
		return invalid("only a Codex ChatGPT provider binds a worker")
	}
	switch p.Credential {
	case ProviderCredentialCodexAPIKey:
		if p.Kind != ProviderKindCodex || p.CodexWorkerID != "" {
			return invalid("invalid Codex API-key credential")
		}
	case ProviderCredentialCodexChatGPT:
		if p.Kind != ProviderKindCodex || len(p.Secrets) != 0 || p.KeyLast4 != "" {
			return invalid("invalid Codex ChatGPT credential")
		}
		if err := CheckID("bound worker id", p.CodexWorkerID); err != nil {
			return err
		}
	case ProviderCredentialAPI:
		if p.Kind != ProviderKindClaudeCode {
			return invalid("invalid Claude API credential")
		}
		if p.Scheme != ProviderSchemeXAPIKey && p.Scheme != ProviderSchemeBearer {
			return invalid("unknown provider scheme %q", p.Scheme)
		}
	case ProviderCredentialOAuth:
		if p.Kind != ProviderKindClaudeCode {
			return invalid("invalid Claude OAuth credential")
		}
		if p.Scheme != "" || p.BaseURL != "" || p.FableModel != "" || p.OpusModel != "" || p.SonnetModel != "" || p.HaikuModel != "" {
			return invalid("an OAuth token provider has no base URL, scheme or alias models")
		}
	default:
		return invalid("unknown provider credential %q", p.Credential)
	}
	if err := CheckText("base URL", p.BaseURL, MaxProviderBaseURLBytes, true); err != nil {
		return err
	}
	for _, m := range []string{p.FableModel, p.OpusModel, p.SonnetModel, p.HaikuModel} {
		if m != "" && !ValidModel(m) {
			return invalid("a model id must be at most %d bytes without whitespace or control characters", MaxProviderModelBytes)
		}
	}
	if err := CheckText("key last four", p.KeyLast4, MaxLast4Bytes, true); err != nil {
		return err
	}
	if p.Credential != ProviderCredentialCodexChatGPT && (len(p.Secrets) == 0 || len(p.Secrets) > MaxProviderSecretsBytes) {
		return invalid("sealed secrets must be 1 to %d bytes", MaxProviderSecretsBytes)
	}
	if len(p.EnvNames) > MaxProviderEnv || len(p.EnvLast4) != len(p.EnvNames) {
		return invalid("at most %d variables, each with its last four characters", MaxProviderEnv)
	}
	names := make(map[string]bool, len(p.EnvNames))
	for i, n := range p.EnvNames {
		if err := CheckText("variable name", n, MaxProviderEnvNameBytes, false); err != nil {
			return err
		}
		if err := CheckText("variable last four", p.EnvLast4[i], MaxLast4Bytes, true); err != nil {
			return err
		}
		if names[n] {
			return invalid("variable %q listed twice", n)
		}
		names[n] = true
	}
	if p.MaxSessions < 0 || p.MaxSessions > MaxProviderMaxSessions {
		return invalid("max sessions must be 0..%d", MaxProviderMaxSessions)
	}
	if p.CreatedAt <= 0 || p.UpdatedAt < p.CreatedAt {
		return invalid("provider needs creation and update times")
	}
	return nil
}
