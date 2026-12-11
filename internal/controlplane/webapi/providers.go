package webapi

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

// ProviderService request and response limits. The largest request is a
// provider with a 4 KiB key and 64 KiB of variables, each byte up to six
// in JSON (worker ids are ignored); the largest response is
// ListProviders: 32 providers, each with variable names, workers, models
// and URLs but no secrets.
const (
	maxProviderRequestBytes  = 1 << 20
	maxProviderResponseBytes = 8 << 20
)

var (
	errProviderNotFound = errors.New("provider not found")
	errUnreadableValue  = "the stored secrets cannot be decrypted; enter every value again"
)

// Scheduler is what the user-facing API needs of the session scheduler
// beyond Waker: sessions.Service implements it.
type Scheduler interface {
	// QueueStatus describes why a queued session is waiting and when quota resets.
	QueueStatus(sessionID string) (circusv1.QueueReason, int64)
	// WorkerDisconnectedAt is when the worker holding the session's lease
	// lost its last connection (Unix ms). A boot change keeps the mark
	// while the session waits for Attach. Zero means no disconnect is tracked.
	WorkerDisconnectedAt(sessionID string) int64
	// WorkerRevoked drops disconnect marks after an identity is removed.
	WorkerRevoked(workerID string)
	// CodexLeaseChanged invalidates tunnel authority after a committed change.
	CodexLeaseChanged(session store.Session, worker, boot string)
	// Now is the scheduler's clock. Session reads judge leases on it
	// (Session.lease_provider_id), so the Web API and the scheduler agree
	// on which lease is live.
	Now() time.Time
	// ProvidersChanged re-evaluates the user's queued sessions after one
	// of the user's providers was created, changed or deleted.
	ProvidersChanged(userID string)
	StorageChanged(userID string)
	// RefreshWorkerAgents applies a change of the user's wishes or
	// provider choices for a worker's agents: the worker gets the wishes
	// at once (AgentsWanted) and its sessions are offered or withdrawn as
	// its agents and their providers now allow; a failed read is retried
	// in the background.
	RefreshWorkerAgents(ctx context.Context, workerID string) error
	PreviewSessionPlacements(context.Context, store.Ops, string, string, []store.Provider, []sessions.AgentModel, int64) ([]sessions.SessionPlacement, error)
}

// noScheduler stands in without a scheduler; its clock is the Web API's.
type noScheduler struct{ now func() time.Time }

func (n noScheduler) Now() time.Time                                  { return n.now() }
func (noScheduler) QueueStatus(string) (circusv1.QueueReason, int64)  { return 0, 0 }
func (noScheduler) WorkerDisconnectedAt(string) int64                 { return 0 }
func (noScheduler) WorkerRevoked(string)                              {}
func (noScheduler) CodexLeaseChanged(store.Session, string, string)   {}
func (noScheduler) StorageChanged(string)                             {}
func (noScheduler) ProvidersChanged(string)                           {}
func (noScheduler) RefreshWorkerAgents(context.Context, string) error { return nil }

// providerIDArg checks a request's provider id. An empty one is NOT_FOUND
// like any other unknown id.
func providerIDArg(id string) error {
	if len(id) > store.MaxIDBytes {
		return invalidField("provider_id", "provider id is too long")
	}
	if id == "" {
		return connect.NewError(connect.CodeNotFound, errProviderNotFound)
	}
	return nil
}

func (noScheduler) PreviewSessionPlacements(_ context.Context, _ store.Ops, _, _ string, _ []store.Provider, models []sessions.AgentModel, _ int64) ([]sessions.SessionPlacement, error) {
	return make([]sessions.SessionPlacement, len(models)), nil
}

func protoScheme(s store.ProviderScheme) circusv1.Provider_ApiEndpoint_Scheme {
	if s == store.ProviderSchemeBearer {
		return circusv1.Provider_ApiEndpoint_SCHEME_BEARER
	}
	return circusv1.Provider_ApiEndpoint_SCHEME_X_API_KEY
}

// providerOnlineWorkers reads current attachments for provider model output.
func (s *Service) providerOnlineWorkers(ctx context.Context, userID string) map[string]bool {
	if s.onlineWorkers == nil {
		return nil
	}
	online, err := s.onlineWorkers(ctx, userID)
	if err != nil {
		s.logger.WarnContext(ctx, "could not read online workers for provider models", "error", err)
		return nil
	}
	return online
}

// protoProvider is p as the API shows it: no secret, only their last four
// characters.
func (s *Service) protoProvider(p store.Provider, online map[string]bool) *circusv1.Provider {
	out := &circusv1.Provider{
		ProviderId: p.ID, Name: p.Name, Kind: providers.ProtoKind(p.Kind),
		WorkerIds: append([]string{}, p.WorkerIDs...), MaxSessions: uint32(max(p.MaxSessions, 0)),
		LeasedSessions: uint32(max(p.LeasedSessions, 0)), SecretsUnreadable: !s.secrets.Readable(p),
		CreatedAtUnixMs: p.CreatedAt, UpdatedAtUnixMs: p.UpdatedAt,
		Usage: providers.ProtoUsage(p.Usage), WorkerModels: providers.ProtoWorkerModels(p, online),
	}
	switch p.Credential {
	case store.ProviderCredentialCodexAPIKey:
		out.Credential = &circusv1.Provider_CodexApiKey_{CodexApiKey: &circusv1.Provider_CodexApiKey{KeyLast4: p.KeyLast4}}
	case store.ProviderCredentialCodexChatGPT:
		chatgpt := &circusv1.Provider_CodexChatgpt{WorkerId: p.CodexWorkerID, Account: providers.ProtoCodexAccount(p.CodexAccount)}
		if accounts, ok := s.scheduler.(codexAccounts); ok {
			chatgpt.LoginId = accounts.ActiveCodexLoginID(p.ID)
			if chatgpt.LoginId != "" {
				chatgpt.Account = &circusv1.CodexAccount{State: circusv1.CodexAccount_STATE_LOGGING_IN}
			}
		}
		out.Credential = &circusv1.Provider_CodexChatgpt_{CodexChatgpt: chatgpt}
	case store.ProviderCredentialOAuth:
		out.Credential = &circusv1.Provider_Oauth{Oauth: &circusv1.Provider_OAuthToken{TokenLast4: p.KeyLast4}}
	default:
		out.Credential = &circusv1.Provider_Api{Api: &circusv1.Provider_ApiEndpoint{
			BaseUrl: p.BaseURL, Scheme: protoScheme(p.Scheme), KeyLast4: p.KeyLast4,
			FableModel: p.FableModel, OpusModel: p.OpusModel, SonnetModel: p.SonnetModel, HaikuModel: p.HaikuModel,
		}}
	}
	for i, n := range p.EnvNames {
		out.Env = append(out.Env, &circusv1.Provider_EnvVar{Name: n, ValueLast4: p.EnvLast4[i]})
	}
	return out
}

// checkProviderName trims a provider name and returns it, or a short
// reason it is refused.
func checkProviderName(raw string) (string, string) {
	name := jsTrim(raw)
	switch {
	case name == "":
		return "", "enter a provider name"
	case utf8.RuneCountInString(name) > store.MaxProviderNameRunes:
		return "", "provider name is longer than 64 characters"
	case strings.ContainsFunc(name, store.IsForbiddenDisplayRune):
		return "", "provider name has control or invisible characters"
	}
	return name, ""
}

// checkBaseURL returns why raw may not be an API base URL, or "": empty,
// or, at most store.MaxProviderBaseURLBytes of printable ASCII (no space,
// no control character, no backslash; an international domain name is
// typed in its punycode form):
//
//   - the scheme http:// or https://, in any case;
//   - an authority without user info ("@"): a host, either a name or an
//     IPv6 address in brackets, then optionally ":" and a port of one to
//     five digits with a value of 1 to 65535. A name is at most 253
//     bytes of dot-separated labels of letters, digits, "-" and "_" (so
//     no "%"), each of 1 to 63 bytes, neither starting nor ending with
//     "-"; when its last
//     label is a number (decimal digits, or "0x" and hexadecimal digits,
//     which URL parsers read as part of an IPv4 address), the name must
//     be an IPv4 address of four decimal numbers 0 to 255 without leading
//     zeros;
//   - then nothing, or a path starting with "/" in which every "%" is
//     followed by two hexadecimal digits and none of the characters
//     " < > [ ] ^ ` { | } appears unescaped;
//   - no query ("?") and no fragment ("#") anywhere.
//
// The Web client implements the same rule; the parity fixture holds both
// to it, so it is spelled out here rather than left to net/url.
func checkBaseURL(raw string) string {
	if raw == "" {
		return ""
	}
	if len(raw) > store.MaxProviderBaseURLBytes {
		return "base URL is longer than 2048 bytes"
	}
	for i := 0; i < len(raw); i++ {
		if c := raw[i]; c <= ' ' || c >= 0x7f || c == '\\' {
			if c >= 0x80 && inAuthority(raw, i) {
				return "base URL host must be ASCII: type an international domain name in its punycode form (xn--)"
			}
			return "base URL may hold only printable ASCII, without spaces or backslashes"
		}
	}
	if strings.ContainsAny(raw, "?#") {
		return "base URL must not have a query or a fragment"
	}
	var rest string
	switch lower := strings.ToLower(raw); {
	case strings.HasPrefix(lower, "https://"):
		rest = raw[len("https://"):]
	case strings.HasPrefix(lower, "http://"):
		rest = raw[len("http://"):]
	default:
		return "base URL must start with http:// or https://"
	}
	authority, path := rest, ""
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		authority, path = rest[:i], rest[i:]
	}
	if strings.Contains(authority, "@") {
		return "base URL must not hold user info"
	}
	host, port, hasPort := authority, "", false
	if strings.HasPrefix(authority, "[") {
		end := strings.IndexByte(authority, ']')
		if end < 0 {
			return "base URL has an unterminated IPv6 address"
		}
		addr, err := netip.ParseAddr(authority[1:end])
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return "base URL has an invalid IPv6 address"
		}
		host = authority[:end+1]
		switch after := authority[end+1:]; {
		case after == "":
		case after[0] == ':':
			port, hasPort = after[1:], true
		default:
			return "base URL has text after its IPv6 address"
		}
	} else if i := strings.IndexByte(authority, ':'); i >= 0 {
		host, port, hasPort = authority[:i], authority[i+1:], true
		if strings.Contains(port, ":") {
			return "base URL needs brackets around an IPv6 address"
		}
	}
	if host == "" {
		return "base URL needs a host"
	}
	if !strings.HasPrefix(host, "[") {
		if problem := checkHostName(host); problem != "" {
			return problem
		}
	}
	if hasPort {
		n := 0
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return "base URL port must be a number"
			}
			n = n*10 + int(port[i]-'0')
		}
		if port == "" || len(port) > 5 || n < 1 || n > 65535 {
			return "base URL port must be 1 to 65535"
		}
	}
	for i := 0; i < len(path); i++ {
		if path[i] == '%' && (i+2 >= len(path) || !isHex(path[i+1]) || !isHex(path[i+2])) {
			return "base URL has a \"%\" not followed by two hexadecimal digits"
		}
		if strings.IndexByte(pathEscaped, path[i]) >= 0 {
			return "base URL path must percent-encode the characters \" < > [ ] ^ ` { | }"
		}
	}
	return ""
}

// pathEscaped are the printable ASCII characters (besides space, "\\",
// "?" and "#", refused on their own) a base URL's path must
// percent-encode.
const pathEscaped = "\"<>[]^`{|}"

// inAuthority reports whether byte i of raw lies in the authority of a URL
// starting with a scheme and "//" (none when raw does not).
func inAuthority(raw string, i int) bool {
	start := strings.Index(raw, "://")
	if start < 0 || i < start+3 {
		return false
	}
	end := strings.IndexAny(raw[start+3:], "/?#")
	return end < 0 || i < start+3+end
}

// checkHostName returns why host, a base URL's host other than a
// bracketed IPv6 address, is refused, or "" (see checkBaseURL).
func checkHostName(host string) string {
	if len(host) > 253 {
		return "base URL host is longer than 253 bytes"
	}
	labels := strings.Split(host, ".")
	for _, l := range labels {
		switch {
		case l == "":
			return "base URL host has an empty label (two dots in a row, or a dot at either end)"
		case len(l) > 63:
			return "base URL host has a label longer than 63 bytes"
		case l[0] == '-' || l[len(l)-1] == '-':
			return "base URL host has a label starting or ending with \"-\""
		}
		for i := 0; i < len(l); i++ {
			if c := l[i]; !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
				return "base URL has an invalid host"
			}
		}
	}
	if numericLabel(labels[len(labels)-1]) {
		if addr, err := netip.ParseAddr(host); err != nil || !addr.Is4() {
			return "base URL host ends in a number but is not an IPv4 address"
		}
	}
	return ""
}

// numericLabel reports whether URL parsers read host label l as a number
// (an IPv4 part): decimal digits, or "0x" and hexadecimal digits.
func numericLabel(l string) bool {
	if len(l) >= 2 && l[0] == '0' && (l[1] == 'x' || l[1] == 'X') {
		for i := 2; i < len(l); i++ {
			if !isHex(l[i]) {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(l); i++ {
		if l[i] < '0' || l[i] > '9' {
			return false
		}
	}
	return l != ""
}

func isHex(c byte) bool { return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' }

// checkModel returns why m may not be an alias model id, or "".
func checkModel(m string) string {
	switch {
	case m == "" || store.ValidModel(m):
		return ""
	case len(m) > store.MaxProviderModelBytes:
		return "model id is longer than 256 bytes"
	}
	return "model id has whitespace or control characters"
}

// checkKey returns why a nonempty key or token (what) is refused, or "":
// longer than store.MaxProviderKeyBytes, or holding anything but printable
// ASCII (0x21 to 0x7E, so no space): the CLI sends it in an HTTP header,
// which carries nothing else as typed.
func checkKey(k, what string) string {
	if len(k) > store.MaxProviderKeyBytes {
		return what + " is longer than 4096 bytes"
	}
	for i := 0; i < len(k); i++ {
		if k[i] < 0x21 || k[i] > 0x7e {
			return what + " may hold only printable ASCII, without spaces"
		}
	}
	return ""
}

// secretField is the request field of the key or token of credential c,
// and what it is called in messages.
func secretField(c store.ProviderCredential) (field, what string) {
	switch c {
	case store.ProviderCredentialOAuth:
		return "oauth.token", "token"
	case store.ProviderCredentialCodexAPIKey:
		return "codex_api_key.key", "key"
	}
	return "api.key", "key"
}

// envInput is one requested variable; value nil keeps the stored one.
type envInput struct {
	name  string
	value *string
}

// providerInput is a checked provider request: everything but the
// secrets' merge, which needs the stored provider on update.
type providerInput struct {
	p   store.Provider // without secrets and their last four characters
	key string         // the key or token; "" keeps the stored one (update only)
	env []envInput
}

func envField(i int, f string) string { return fmt.Sprintf("env[%d].%s", i, f) }

// checkProvider validates a requested provider for user u, reporting the
// first problem in field order. On create the key and every value are
// required.
func checkProvider(u store.User, m *circusv1.Provider, create bool) (providerInput, error) {
	var in providerInput
	name, problem := checkProviderName(m.GetName())
	if problem != "" {
		return in, invalidField("name", problem)
	}
	in.p = store.Provider{UserID: u.ID, Name: name, MaxSessions: int(m.GetMaxSessions())}
	switch m.GetKind() {
	case circusv1.Provider_KIND_CODEX:
		in.p.Kind = store.ProviderKindCodex
		if err := checkCodexProvider(m, create, &in); err != nil {
			return in, err
		}
		return in, checkProviderCapacity(m.GetMaxSessions())
	case circusv1.Provider_KIND_CLAUDE_CODE:
		in.p.Kind = store.ProviderKindClaudeCode
	default:
		return in, invalidField("kind", "unknown provider kind")
	}
	switch c := m.GetCredential().(type) {
	case *circusv1.Provider_Api:
		if err := checkEndpoint(c.Api, create, &in); err != nil {
			return in, err
		}
	case *circusv1.Provider_Oauth:
		in.p.Credential, in.key = store.ProviderCredentialOAuth, c.Oauth.GetToken()
		if create && in.key == "" {
			return in, invalidField("oauth.token", "enter the token")
		}
		if problem := checkKey(in.key, "token"); problem != "" {
			return in, invalidField("oauth.token", problem)
		}
	default:
		return in, invalidField("credential", "an API endpoint or an OAuth token is required")
	}
	if len(m.GetEnv()) > store.MaxProviderEnv {
		return in, invalidField("env", fmt.Sprintf("at most %d variables", store.MaxProviderEnv))
	}
	seen := make(map[string]bool, len(m.GetEnv()))
	for i, e := range m.GetEnv() {
		if problem := providers.CheckEnvName(e.GetName()); problem != "" {
			return in, invalidField(envField(i, "name"), problem)
		}
		if in.p.Credential == store.ProviderCredentialOAuth && strings.HasPrefix(e.GetName(), providers.EnvAnthropicPrefix) {
			return in, invalidField(envField(i, "name"), "an OAuth token provider uses Anthropic's endpoint: no ANTHROPIC_* variable")
		}
		if seen[e.GetName()] {
			return in, invalidField(envField(i, "name"), "variable is listed twice")
		}
		seen[e.GetName()] = true
		if create && e.Value == nil {
			return in, invalidField(envField(i, "value"), "enter a value")
		}
		if e.Value != nil && strings.ContainsRune(e.GetValue(), 0) {
			return in, invalidField(envField(i, "value"), "value has a NUL character")
		}
		in.env = append(in.env, envInput{name: e.GetName(), value: e.Value})
	}
	if create {
		if problem := envBytes(in.env, providers.Secrets{}); problem != "" {
			return in, invalidField("env", problem)
		}
	}
	return in, checkProviderCapacity(m.GetMaxSessions())
}

func checkProviderCapacity(maxSessions uint32) error {
	if maxSessions > store.MaxProviderMaxSessions {
		return invalidField("max_sessions", fmt.Sprintf("max sessions is at most %d", store.MaxProviderMaxSessions))
	}
	return nil
}

func checkCodexProvider(m *circusv1.Provider, create bool, in *providerInput) error {
	if len(m.GetEnv()) != 0 {
		return invalidField("env", "Codex providers have no custom variables")
	}
	switch c := m.GetCredential().(type) {
	case *circusv1.Provider_CodexApiKey_:
		in.p.Credential, in.key = store.ProviderCredentialCodexAPIKey, c.CodexApiKey.GetKey()
		if create && in.key == "" || len(in.key) > store.MaxProviderKeyBytes {
			return invalidField("codex_api_key.key", "enter a key of 1 to 4096 bytes")
		}
	case *circusv1.Provider_CodexChatgpt_:
		in.p.Credential, in.p.CodexWorkerID = store.ProviderCredentialCodexChatGPT, c.CodexChatgpt.GetWorkerId()
		if len(in.p.CodexWorkerID) > store.MaxIDBytes || !create && in.p.CodexWorkerID == "" {
			return invalidField("codex_chatgpt.worker_id", "invalid worker id")
		}
		if create && in.p.CodexWorkerID == "" {
			return fieldError(connect.CodeNotFound, "codex_chatgpt.worker_id", "worker not found")
		}
	default:
		return invalidField("credential", "a Codex API key or ChatGPT account is required")
	}
	return nil
}

// checkEndpoint validates a requested API endpoint into in.
func checkEndpoint(api *circusv1.Provider_ApiEndpoint, create bool, in *providerInput) error {
	if api == nil {
		return invalidField("api", "an API endpoint is required")
	}
	if problem := checkBaseURL(api.GetBaseUrl()); problem != "" {
		return invalidField("api.base_url", problem)
	}
	var scheme store.ProviderScheme
	switch api.GetScheme() {
	case circusv1.Provider_ApiEndpoint_SCHEME_X_API_KEY:
		scheme = store.ProviderSchemeXAPIKey
	case circusv1.Provider_ApiEndpoint_SCHEME_BEARER:
		scheme = store.ProviderSchemeBearer
	default:
		return invalidField("api.scheme", "scheme must be x-api-key or bearer")
	}
	if create && api.GetKey() == "" {
		return invalidField("api.key", "enter the key")
	}
	if problem := checkKey(api.GetKey(), "key"); problem != "" {
		return invalidField("api.key", problem)
	}
	for _, f := range []struct{ field, v string }{
		{"api.fable_model", api.GetFableModel()}, {"api.opus_model", api.GetOpusModel()},
		{"api.sonnet_model", api.GetSonnetModel()}, {"api.haiku_model", api.GetHaikuModel()},
	} {
		if problem := checkModel(f.v); problem != "" {
			return invalidField(f.field, problem)
		}
	}
	in.key = api.GetKey()
	in.p.Credential, in.p.BaseURL, in.p.Scheme = store.ProviderCredentialAPI, api.GetBaseUrl(), scheme
	in.p.FableModel, in.p.OpusModel = api.GetFableModel(), api.GetOpusModel()
	in.p.SonnetModel, in.p.HaikuModel = api.GetSonnetModel(), api.GetHaikuModel()
	return nil
}

// envBytes returns why the variables, with kept values from stored, are
// over the byte budget, or "".
func envBytes(env []envInput, stored providers.Secrets) string {
	n := 0
	for _, e := range env {
		n += len(e.name)
		if e.value != nil {
			n += len(*e.value)
		} else if v, ok := stored.Value(e.name); ok {
			n += len(v)
		}
	}
	if n > store.MaxProviderEnvBytes {
		return "variables hold more than 64 KiB of names and values"
	}
	return ""
}

// seal completes in for provider id: the secrets merged with what is
// stored (old, readable or not, under credential oldCredential), sealed
// unless they did not change, and their last four characters. A stored
// key or token is kept only under the same credential.
func (s *Service) seal(id string, in providerInput, oldCredential store.ProviderCredential, old providers.Secrets, oldSealed []byte, readable bool) (store.Provider, error) {
	p := in.p
	p.ID = id
	if p.Credential == store.ProviderCredentialCodexChatGPT {
		return p, nil
	}
	next := providers.Secrets{Key: in.key}
	if next.Key == "" {
		field, what := secretField(p.Credential)
		switch {
		case oldCredential != p.Credential:
			return p, invalidField(field, "enter the "+what+": the provider used another credential")
		case !readable:
			return p, invalidField(field, "the stored secrets cannot be decrypted; enter the "+what+" again")
		}
		next.Key = old.Key
	}
	for i, e := range in.env {
		v := e.value
		if v == nil {
			if !readable {
				return p, invalidField(envField(i, "value"), errUnreadableValue)
			}
			stored, ok := old.Value(e.name)
			if !ok {
				return p, invalidField(envField(i, "value"), "enter a value for this new variable")
			}
			v = &stored
		}
		next.Env = append(next.Env, providers.EnvValue{Name: e.name, Value: *v})
		p.EnvNames = append(p.EnvNames, e.name)
		p.EnvLast4 = append(p.EnvLast4, providers.Last4(*v))
	}
	if problem := envBytes(in.env, old); problem != "" {
		return p, invalidField("env", problem)
	}
	p.KeyLast4 = providers.Last4(next.Key)
	if readable && next.Equal(old) {
		p.Secrets = oldSealed
		return p, nil
	}
	if s.secrets == nil {
		return p, errors.New("webapi: no provider key configured")
	}
	sealed, err := s.secrets.Seal(id, next)
	if err != nil {
		return p, err
	}
	p.Secrets = sealed
	return p, nil
}

// providerError maps the error of a provider write.
func (s *Service) providerError(ctx context.Context, op string, err error) error {
	var ce *connect.Error
	switch {
	case errors.As(err, &ce):
		return ce
	case ctx.Err() != nil:
		return s.internal(ctx, op, err)
	case errors.Is(err, store.ErrExists):
		return fieldError(connect.CodeAlreadyExists, "name", "a provider with this name already exists")
	case errors.Is(err, store.ErrProviderStale):
		return connect.NewError(connect.CodeAborted, errors.New("the provider changed since it was read"))
	case errors.Is(err, store.ErrLimit):
		return connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("at most %d providers", store.MaxProvidersPerUser))
	case errors.Is(err, store.ErrProviderInUse):
		return connect.NewError(connect.CodeFailedPrecondition,
			errors.New("a worker uses this provider, or a session holds a lease with it; choose another provider for those workers first"))
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, errProviderNotFound)
	}
	return s.internal(ctx, op, err)
}

func (s *Service) CreateProvider(ctx context.Context, req *connect.Request[circusv1.CreateProviderRequest]) (*connect.Response[circusv1.CreateProviderResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	in, err := checkProvider(u, req.Msg.GetProvider(), true)
	if err != nil {
		return nil, err
	}
	id, err := newID()
	if err != nil {
		return nil, s.internal(ctx, "provider id", err)
	}
	p, err := s.seal(id, in, in.p.Credential, providers.Secrets{}, nil, true)
	if err != nil {
		return nil, s.providerError(ctx, "seal provider", err)
	}
	p.CreatedAt = s.now().UnixMilli()
	p.UpdatedAt = p.CreatedAt
	got, err := s.st.CreateProvider(ctx, p)
	if err != nil {
		if p.Credential == store.ProviderCredentialCodexChatGPT {
			if errors.Is(err, store.ErrNotFound) {
				return nil, fieldError(connect.CodeNotFound, "codex_chatgpt.worker_id", "worker not found")
			}
			if errors.Is(err, store.ErrInvalid) {
				return nil, invalidField("codex_chatgpt.worker_id", "worker does not report Codex support")
			}
		}
		return nil, s.providerError(ctx, "create provider", err)
	}
	// No worker uses it yet; the user's queued sessions are evaluated
	// again all the same (a simple rescan).
	s.scheduler.ProvidersChanged(u.ID)
	return connect.NewResponse(&circusv1.CreateProviderResponse{Provider: s.protoProvider(got, s.providerOnlineWorkers(ctx, u.ID))}), nil
}

func (s *Service) ListProviders(ctx context.Context, _ *connect.Request[circusv1.ListProvidersRequest]) (*connect.Response[circusv1.ListProvidersResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	ps, err := s.st.ListProviders(ctx, u.ID, s.now().UnixMilli())
	if err != nil {
		return nil, s.internal(ctx, "list providers", err)
	}
	online := s.providerOnlineWorkers(ctx, u.ID)
	out := &circusv1.ListProvidersResponse{Providers: make([]*circusv1.Provider, 0, len(ps))}
	for _, p := range ps {
		out.Providers = append(out.Providers, s.protoProvider(p, online))
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetProvider(ctx context.Context, req *connect.Request[circusv1.GetProviderRequest]) (*connect.Response[circusv1.GetProviderResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	if err := providerIDArg(req.Msg.GetProviderId()); err != nil {
		return nil, err
	}
	p, err := s.st.GetProvider(ctx, u.ID, req.Msg.GetProviderId(), s.now().UnixMilli())
	if err != nil {
		return nil, s.providerError(ctx, "get provider", err)
	}
	return connect.NewResponse(&circusv1.GetProviderResponse{Provider: s.protoProvider(p, s.providerOnlineWorkers(ctx, u.ID))}), nil
}

func (s *Service) UpdateProvider(ctx context.Context, req *connect.Request[circusv1.UpdateProviderRequest]) (*connect.Response[circusv1.UpdateProviderResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	m := req.Msg.GetProvider()
	id := m.GetProviderId()
	if err := providerIDArg(id); err != nil {
		return nil, err
	}
	in, err := checkProvider(u, m, false)
	if err != nil {
		return nil, err
	}
	var expected *int64
	if req.Msg.ExpectedUpdatedAtUnixMs != nil {
		expected = new(req.Msg.GetExpectedUpdatedAtUnixMs())
	}
	var got store.Provider
	changed := false
	err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		now := s.now().UnixMilli()
		cur, err := tx.GetProvider(ctx, u.ID, id, now)
		if err != nil {
			return err
		}
		if expected != nil && *expected != cur.UpdatedAt {
			return store.ErrProviderStale
		}
		if cur.Kind != in.p.Kind {
			return invalidField("kind", "provider kind is fixed")
		}
		if cur.Kind == store.ProviderKindCodex && cur.Credential != in.p.Credential {
			return invalidField("credential", "Codex credential variant is fixed")
		}
		if cur.CodexWorkerID != in.p.CodexWorkerID {
			return invalidField("codex_chatgpt.worker_id", "bound worker is fixed")
		}
		old, openErr := s.secrets.OpenProvider(cur)
		p, err := s.seal(id, in, cur.Credential, old, cur.Secrets, openErr == nil)
		if err != nil {
			return err
		}
		p.CreatedAt, p.UpdatedAt = cur.CreatedAt, now
		if got, err = tx.UpdateProvider(ctx, u.ID, p, expected); err != nil {
			return err
		}
		changed = got.UpdatedAt != cur.UpdatedAt
		return nil
	})
	if err != nil {
		return nil, s.providerError(ctx, "update provider", err)
	}
	if changed {
		// The models, the cap or the secrets may let queued sessions run
		// or keep them waiting; leases are never revoked for it.
		s.scheduler.ProvidersChanged(u.ID)
	}
	return connect.NewResponse(&circusv1.UpdateProviderResponse{Provider: s.protoProvider(got, s.providerOnlineWorkers(ctx, u.ID))}), nil
}

func (s *Service) DeleteProvider(ctx context.Context, req *connect.Request[circusv1.DeleteProviderRequest]) (*connect.Response[circusv1.DeleteProviderResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	id := req.Msg.GetProviderId()
	if err := providerIDArg(id); err != nil {
		return nil, err
	}
	if err := s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.GetProvider(ctx, u.ID, id, s.now().UnixMilli()); err != nil {
			return err
		}
		if accounts, ok := s.scheduler.(codexAccounts); ok && accounts.CodexOperationActive(id) {
			return connect.NewError(connect.CodeFailedPrecondition, errors.New("a Codex account operation is in progress"))
		}
		return tx.DeleteProvider(ctx, u.ID, id, s.now().UnixMilli())
	}); err != nil {
		return nil, s.providerError(ctx, "delete provider", err)
	}
	if accounts, ok := s.scheduler.(codexAccounts); ok {
		accounts.ForgetCodexLogin(id)
	}

	// No worker used it; the user's queued sessions are evaluated again
	// all the same (a simple rescan).
	s.scheduler.ProvidersChanged(u.ID)
	return connect.NewResponse(&circusv1.DeleteProviderResponse{}), nil
}
