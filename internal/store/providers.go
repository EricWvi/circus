package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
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
	// MaxResolvedModels bounds a provider's resolved models.
	MaxResolvedModels = 16
	// MaxResolvedNameBytes bounds a resolved model's display name.
	MaxResolvedNameBytes = 128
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
	// provider has no base URL, scheme or alias models, and offers the
	// four aliases.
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

// ErrNoProvider and ErrModelNotOffered tell why AcquireLease refused with
// ErrProviderUnavailable (both match it): the worker chose no provider for
// the session's agent, or its provider does not offer the session's model.
var (
	ErrNoProvider      = fmt.Errorf("%w: no provider chosen", ErrProviderUnavailable)
	ErrModelNotOffered = fmt.Errorf("%w: model not offered", ErrProviderUnavailable)
)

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
// Usage, ResolvedModels and ResolvedAt are what CLIs running with the
// provider last reported (SetProviderUsage, SetProviderResolvedModels):
// filled by reads, ignored by the other writes, and outside UpdatedAt.
type Provider struct {
	ID     string
	UserID string
	// Name is unique per user ignoring case (ProjectNameKey).
	Name               string
	Kind               ProviderKind
	Credential         ProviderCredential
	CodexWorkerID      string
	CodexCatalog       *CodexCatalog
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
	// Usage is the last usage reported, nil until one was.
	Usage *ProviderUsage
	// ResolvedModels are the resolved models last reported, those the
	// provider offered then, in the order of its Models then (see
	// Resolved); ResolvedAt is when the control plane received them, 0
	// until then.
	ResolvedModels []ResolvedModel
	ResolvedAt     int64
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
}

// UsageStatus is a window's status; "" when the CLI gave none the store
// knows.
type UsageStatus string

const (
	UsageAllowed        UsageStatus = "allowed"
	UsageAllowedWarning UsageStatus = "allowed_warning"
	UsageRejected       UsageStatus = "rejected"
)

// ResolvedModel is what one of a provider's model values resolves to in
// a CLI.
type ResolvedModel struct {
	// Value is a value of the provider's Models (ValidModel).
	Value string `json:"value"`
	// ModelID is the model it resolves to (ValidModel).
	ModelID string `json:"model_id"`
	// DisplayName is 1 to MaxResolvedNameBytes bytes of valid UTF-8
	// without control or invisible characters (IsForbiddenDisplayRune).
	DisplayName string `json:"display_name"`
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

// CheckResolvedModels validates resolved models as the store takes them:
// at most MaxResolvedModels, each as ResolvedModel says.
func CheckResolvedModels(ms []ResolvedModel) error {
	if len(ms) > MaxResolvedModels {
		return invalid("at most %d resolved models", MaxResolvedModels)
	}
	for _, m := range ms {
		if !ValidModel(m.Value) || !ValidModel(m.ModelID) {
			return invalid("a resolved model needs a value and a model id of at most %d bytes without whitespace or control characters", MaxProviderModelBytes)
		}
		if m.DisplayName == "" || len(m.DisplayName) > MaxResolvedNameBytes || !utf8.ValidString(m.DisplayName) ||
			strings.ContainsFunc(m.DisplayName, IsForbiddenDisplayRune) {
			return invalid("a resolved model's display name must be 1 to %d bytes of valid UTF-8 without control or invisible characters", MaxResolvedNameBytes)
		}
	}
	return nil
}

// OfferedModels returns those of ms whose value p offers, in the order of
// p's Models, the first of each value kept.
func (p Provider) OfferedModels(ms []ResolvedModel) []ResolvedModel {
	var out []ResolvedModel
	for _, v := range p.Models() {
		if i := slices.IndexFunc(ms, func(m ResolvedModel) bool { return m.Value == v }); i >= 0 {
			out = append(out, ms[i])
		}
	}
	return out
}

// Resolved returns the stored resolved models whose value p still offers,
// in the order of p's Models.
func (p Provider) Resolved() []ResolvedModel { return p.OfferedModels(p.ResolvedModels) }

// ValidModel reports whether m is a model id: 1 to MaxProviderModelBytes
// bytes without whitespace or control characters, as a provider's alias
// models and a session's model must be.
func ValidModel(m string) bool {
	return m != "" && len(m) <= MaxProviderModelBytes &&
		!strings.ContainsFunc(m, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) })
}

// Models returns the models the provider offers: for each of the fable,
// opus, sonnet and haiku aliases in that order, the configured model id,
// else the alias itself, which Claude Code resolves to its default model.
// An OAuth token provider has no alias models: it offers the four aliases.
// Distinct, first occurrence kept.
func (p Provider) Models() []string {
	if p.Kind == ProviderKindCodex {
		if p.CodexCatalog == nil {
			return nil
		}
		return p.CodexCatalog.ModelIDs()
	}
	out := make([]string, 0, 4)
	for _, m := range [...]struct{ id, alias string }{
		{p.FableModel, "fable"}, {p.OpusModel, "opus"}, {p.SonnetModel, "sonnet"}, {p.HaikuModel, "haiku"},
	} {
		v := m.id
		if v == "" {
			v = m.alias
		}
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out
}

// Offers reports whether model is one of the provider's Models.
func (p Provider) Offers(model string) bool { return OffersModel(p.Models(), model) }

// OffersModel reports whether a provider's model list includes model.
func OffersModel(models []string, model string) bool {
	return model != "" && slices.Contains(models, model)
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
	// MaxSessions; not the reported usage and resolved models) in one
	// transaction, and returns the result. CreatedAt is
	// kept. With expectedUpdatedAt set and different from the stored
	// UpdatedAt it returns ErrProviderStale and writes nothing. UpdatedAt
	// becomes max(p.UpdatedAt, previous + 1) when something changed and
	// stays otherwise; a byte-identical Secrets is no change. Errors as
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
	// SetProviderUsage stores u (CheckProviderUsage) as the provider's
	// usage unless the stored one was received later, and reports whether
	// it did. UpdatedAt does not move. ErrNotFound for an unknown
	// provider.
	SetProviderUsage(ctx context.Context, providerID string, u ProviderUsage) (bool, error)
	// SetCodexProviderReport applies observations from the current configuration.
	SetCodexProviderReport(ctx context.Context, p Provider, r CodexProviderReport) (bool, error)
	// WorkerUsesProvider reports whether the worker holds any current lease with the provider.
	WorkerUsesProvider(ctx context.Context, workerID, providerID string, now int64) (bool, error)
	// ProviderHasLease includes all current leases, regardless of capacity accounting.
	ProviderHasLease(ctx context.Context, providerID string, now int64) (bool, error)
	// SetProviderResolvedModels stores those of ms (CheckResolvedModels)
	// the provider offers (OfferedModels) as its resolved models, received
	// at at, replacing the stored ones unless those were received later, and
	// reports whether it did. UpdatedAt does not move. ErrNotFound for an
	// unknown provider.
	SetProviderResolvedModels(ctx context.Context, providerID string, ms []ResolvedModel, at int64) (bool, error)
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
