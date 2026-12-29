package storetest

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

// newProvider configures a test provider for the model used in newSession.
func newProvider(id, user, name string) store.Provider {
	return store.Provider{
		ID: id, UserID: user, Name: name, Kind: store.ProviderKindClaudeCode, Credential: store.ProviderCredentialAPI,
		Scheme:  store.ProviderSchemeXAPIKey,
		BaseURL: "https://api.example.com", FableModel: "fable-x", OpusModel: "model", KeyLast4: "abcd", Secrets: []byte("sealed-" + id),
		EnvNames: []string{"FOO", "BAR"}, EnvLast4: []string{"1234", ""}, CreatedAt: t0, UpdatedAt: t0, CredentialVersion: t0,
	}
}

// read fills what reads add to a written provider: its lease count and
// the workers that use it.
func read(p store.Provider, leased int, workers ...string) store.Provider {
	p.LeasedSessions, p.WorkerIDs = leased, workers
	return p
}

func createProvider(t testing.TB, ops store.Ops, p store.Provider) store.Provider {
	t.Helper()
	got, err := ops.CreateProvider(context.Background(), p)
	must(t, err)
	return got
}

func getProvider(t testing.TB, ops store.Ops, user, id string, now int64) store.Provider {
	t.Helper()
	p, err := ops.GetProvider(context.Background(), user, id, now)
	must(t, err)
	return p
}

// useProvider chooses provider for u1's worker's Claude Code.
func useProvider(t testing.TB, ops store.Ops, worker, provider string) {
	t.Helper()
	must(t, errOf(ops.SetWorkerAgentProvider(context.Background(), "u1", worker, store.AgentClaudeCode, provider)))
}

func reportModels(t testing.TB, ops store.Ops, p store.Provider, worker string, ids ...string) {
	t.Helper()
	var models []store.OfferedModel
	for _, id := range ids {
		model := store.OfferedModel{ModelID: id, SupportedSpeeds: []string{"fast"}}
		if p.Kind == store.ProviderKindCodex {
			model.SupportedEfforts = []string{"medium"}
		}
		models = append(models, model)
	}
	ok, err := ops.SetWorkerProviderModels(context.Background(), worker, p.ID, p.UpdatedAt, "fake", models, p.UpdatedAt)
	must(t, err)
	mustEqual(t, "models stored", ok, true)
}

// acquireWith is acquire by worker once it uses provider and reports the model.
func acquireWith(t testing.TB, ops store.Ops, sessionID, worker, boot, provider string, now int64) store.Fence {
	t.Helper()
	useProvider(t, ops, worker, provider)
	reportModels(t, ops, getProvider(t, ops, "u1", provider, now), worker, "model")
	return acquire(t, ops, sessionID, worker, boot, now)
}

func testProviders(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	addWorker(t, s, "w2", "u1")
	must(t, s.CreateUser(ctx, store.User{ID: "u2", Name: "other", CreatedAt: t0}))
	addWorker(t, s, "wx", "u2")

	p := newProvider("p1", "u1", "Prod")
	mustEqual(t, "created", createProvider(t, s, p), read(p, 0))
	mustEqual(t, "get", getProvider(t, s, "u1", "p1", t0), read(p, 0))

	// Another user's provider does not exist for u1.
	_, err := s.GetProvider(ctx, "u2", "p1", t0)
	mustIs(t, err, store.ErrNotFound)

	// Names are unique per user ignoring case; another user may reuse one.
	mustIs(t, errOf(s.CreateProvider(ctx, newProvider("p2", "u1", "PROD"))), store.ErrExists)
	createProvider(t, s, newProvider("px", "u2", "Prod"))
	// The id is unique across users.
	mustIs(t, errOf(s.CreateProvider(ctx, newProvider("p1", "u2", "Other"))), store.ErrExists)
	mustIs(t, errOf(s.CreateProvider(ctx, newProvider("p2", "nobody", "Bad"))), store.ErrNotFound)

	p2 := newProvider("p2", "u1", "alpha")
	createProvider(t, s, p2)
	list, err := s.ListProviders(ctx, "u1", t0)
	must(t, err)
	mustEqual(t, "list by name key", list, []store.Provider{read(p2, 0), read(p, 0)})

	// Update replaces every field; the version moves once per change.
	// Workers in a write are ignored.
	q := newProvider("p1", "u1", "Prod 2")
	q.UpdatedAt, q.MaxSessions, q.Scheme, q.BaseURL = t0+5, 3, store.ProviderSchemeBearer, ""
	q.EnvNames, q.EnvLast4, q.Secrets = nil, nil, []byte("sealed-again")
	q.FableModel, q.HaikuModel, q.WorkerIDs = "fable-y", "haiku-y", []string{"wx"}
	got, err := s.UpdateProvider(ctx, "u1", q, ptr(t0))
	must(t, err)
	want := read(q, 0)
	want.CreatedAt = t0
	want.CredentialVersion = t0 + 5
	mustEqual(t, "updated", got, want)
	// Stale.
	mustIs(t, errOf(s.UpdateProvider(ctx, "u1", q, ptr(t0))), store.ErrProviderStale)
	// The same fields again are no change, even at a later time.
	q.UpdatedAt = t0 + 9
	got, err = s.UpdateProvider(ctx, "u1", q, ptr(t0+5))
	must(t, err)
	mustEqual(t, "unchanged version", got.UpdatedAt, t0+5)
	// A change within the same millisecond still moves forward.
	q.UpdatedAt, q.MaxSessions = t0+5, 4
	got, err = s.UpdateProvider(ctx, "u1", q, nil)
	must(t, err)
	mustEqual(t, "change", []any{got.UpdatedAt, got.MaxSessions}, []any{t0 + 6, 4})
	// Renaming onto another provider's name and unknown providers are
	// refused without a change.
	r := q
	r.Name = "ALPHA"
	mustIs(t, errOf(s.UpdateProvider(ctx, "u1", r, nil)), store.ErrExists)
	r = q
	r.ID = "nope"
	mustIs(t, errOf(s.UpdateProvider(ctx, "u1", r, nil)), store.ErrNotFound)
	mustIs(t, errOf(s.UpdateProvider(ctx, "u2", q, nil)), store.ErrInvalid)

	// The workers whose Claude Code uses a provider, ordered by id; the
	// choice does not move the provider's version.
	useProvider(t, s, "w2", "p1")
	useProvider(t, s, "w1", "p1")
	after := getProvider(t, s, "u1", "p1", t0)
	mustEqual(t, "workers", []any{after.WorkerIDs, after.UpdatedAt}, []any{[]string{"w1", "w2"}, t0 + 6})
	mustEqual(t, "unused", getProvider(t, s, "u1", "p2", t0).WorkerIDs, []string(nil))

	// Deletion is refused while a worker uses the provider.
	mustIs(t, s.DeleteProvider(ctx, "u1", "p1", t0), store.ErrProviderInUse)
	useProvider(t, s, "w1", "p2")
	// A deleted worker's choice goes with it.
	_, err = s.DeleteIdentity(ctx, store.KindWorker, "w2", t0+100)
	must(t, err)
	mustEqual(t, "worker dropped", getProvider(t, s, "u1", "p1", t0).WorkerIDs, []string(nil))
	must(t, s.DeleteProvider(ctx, "u1", "p1", t0))
	mustIs(t, errOf(s.GetProvider(ctx, "u1", "p1", t0)), store.ErrNotFound)
	mustIs(t, s.DeleteProvider(ctx, "u1", "p1", t0), store.ErrNotFound)
	mustIs(t, s.DeleteProvider(ctx, "u2", "p2", t0), store.ErrNotFound)
	mustIs(t, s.DeleteProvider(ctx, "u1", "p2", t0), store.ErrProviderInUse)
}

// testWorkerAgentProvider: a worker's agent chooses one of its user's
// providers, stored whether or not the agent is installed, kept across
// reports that leave the agent out, and raising the worker's revision
// only when it changes.
func testWorkerAgentProvider(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	addWorker(t, s, "w2", "u1")
	must(t, s.CreateUser(ctx, store.User{ID: "u2", Name: "other", CreatedAt: t0}))
	addWorker(t, s, "wx", "u2")
	createProvider(t, s, newProvider("p1", "u1", "One"))
	createProvider(t, s, newProvider("p2", "u1", "Two"))
	createProvider(t, s, newProvider("px", "u2", "Foreign"))
	connectWorker(t, s, "w1")

	set := func(user, worker, provider string) (bool, error) {
		return s.SetWorkerAgentProvider(ctx, user, worker, store.AgentClaudeCode, provider)
	}
	mustIs(t, errOf(set("u1", "nope", "p1")), store.ErrNotFound)
	mustIs(t, errOf(set("u1", "wx", "p1")), store.ErrNotFound)
	mustIs(t, errOf(set("u1", "w1", "px")), store.ErrUnknownProvider)
	mustIs(t, errOf(set("u1", "w1", "nope")), store.ErrUnknownProvider)
	mustIs(t, errOf(s.SetWorkerAgentProvider(ctx, "u1", "w1", "other", "p1")), store.ErrInvalid)
	got, err := s.ListWorkerAgents(ctx, "w1")
	must(t, err)
	mustEqual(t, "refusals wrote nothing", got, store.WorkerAgents{WorkerID: "w1"})

	// Chosen before the agent is installed or even reported.
	changed, err := set("u1", "w1", "p1")
	must(t, err)
	mustEqual(t, "changed", changed, true)
	got, err = s.ListWorkerAgents(ctx, "w1")
	must(t, err)
	mustEqual(t, "chosen", got, store.WorkerAgents{WorkerID: "w1", Rev: 1, Agents: []store.WorkerAgent{{
		WorkerID: "w1", Agent: store.AgentClaudeCode, Status: store.AgentStatus{Agent: store.AgentClaudeCode}, ProviderID: "p1"}}})
	changed, err = set("u1", "w1", "p1")
	must(t, err)
	mustEqual(t, "same again", changed, false)
	// A report without the agent keeps the choice.
	got, err = s.ReportWorkerAgents(ctx, "w1", reporter("w1"), nil, t0+1)
	must(t, err)
	mustEqual(t, "kept by a report", got.Agents, []store.WorkerAgent{{WorkerID: "w1", Agent: store.AgentClaudeCode,
		Status: store.AgentStatus{Agent: store.AgentClaudeCode}, ProviderID: "p1"}})
	got, err = s.ReportWorkerAgents(ctx, "w1", reporter("w1"), []store.AgentStatus{claudeStatus(store.AgentInstalled, "2.0", "2.0")}, t0+2)
	must(t, err)
	mustEqual(t, "installed", []any{got.Agents[0].ProviderID, got.Agents[0].Wanted}, []any{"p1", true})
	rev := got.Rev
	changed, err = set("u1", "w1", "p2")
	must(t, err)
	mustEqual(t, "changed again", changed, true)
	got, err = s.ListWorkerAgents(ctx, "w1")
	must(t, err)
	mustEqual(t, "new choice", []any{got.Rev, got.Agents[0].ProviderID}, []any{rev + 1, "p2"})
	users, err := s.ListUserWorkerAgents(ctx, "u1")
	must(t, err)
	mustEqual(t, "listed", len(users), 1)
	mustEqual(t, "listed provider", users[0].ProviderID, "p2")
}

func testProviderBounds(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	for i := range store.MaxProvidersPerUser {
		createProvider(t, s, newProvider(fmt.Sprintf("p%d", i), "u1", fmt.Sprintf("P %d", i)))
	}
	mustIs(t, errOf(s.CreateProvider(ctx, newProvider("extra", "u1", "Extra"))), store.ErrLimit)

	for name, mutate := range map[string]func(*store.Provider){
		"no id":      func(p *store.Provider) { p.ID = "" },
		"empty name": func(p *store.Provider) { p.Name = "" },
		"long name":  func(p *store.Provider) { p.Name = strings.Repeat("é", store.MaxProviderNameRunes+1) },
		"kind":       func(p *store.Provider) { p.Kind = "other" },
		"scheme":     func(p *store.Provider) { p.Scheme = "" },
		"credential": func(p *store.Provider) { p.Credential = "" },
		"oauth with url": func(p *store.Provider) {
			p.Credential, p.Scheme, p.OpusModel, p.FableModel = store.ProviderCredentialOAuth, "", "", ""
		},
		"oauth with model": func(p *store.Provider) {
			p.Credential, p.Scheme, p.BaseURL, p.FableModel = store.ProviderCredentialOAuth, "", "", ""
		},
		"base url":         func(p *store.Provider) { p.BaseURL = strings.Repeat("u", store.MaxProviderBaseURLBytes+1) },
		"model":            func(p *store.Provider) { p.HaikuModel = strings.Repeat("m", store.MaxProviderModelBytes+1) },
		"fable model":      func(p *store.Provider) { p.FableModel = strings.Repeat("m", store.MaxProviderModelBytes+1) },
		"model with space": func(p *store.Provider) { p.OpusModel = "has space" },
		"control in model": func(p *store.Provider) { p.SonnetModel = "ctl\x01" },
		"no secrets":       func(p *store.Provider) { p.Secrets = nil },
		"large secrets":    func(p *store.Provider) { p.Secrets = make([]byte, store.MaxProviderSecretsBytes+1) },
		"last4 mismatch":   func(p *store.Provider) { p.EnvLast4 = p.EnvLast4[:1] },
		"duplicate name":   func(p *store.Provider) { p.EnvNames = []string{"A", "A"} },
		"empty var name":   func(p *store.Provider) { p.EnvNames = []string{"", "B"} },
		"long var name":    func(p *store.Provider) { p.EnvNames[0] = strings.Repeat("A", store.MaxProviderEnvNameBytes+1) },
		"too many vars":    func(p *store.Provider) { p.EnvNames, p.EnvLast4 = make([]string, 65), make([]string, 65) },
		"max sessions":     func(p *store.Provider) { p.MaxSessions = store.MaxProviderMaxSessions + 1 },
		"negative max":     func(p *store.Provider) { p.MaxSessions = -1 },
		"no time":          func(p *store.Provider) { p.CreatedAt = 0 },
	} {
		p := newProvider("p0", "u1", "P 0")
		mutate(&p)
		mustIs(t, errOf(s.CreateProvider(ctx, p)), store.ErrInvalid)
		p.UpdatedAt = t0 + 1
		if name != "no time" {
			if _, err := s.UpdateProvider(ctx, "u1", p, nil); !isInvalid(err) {
				t.Fatalf("%s update: %v", name, err)
			}
		}
	}
	// The largest valid provider is accepted.
	p := newProvider("p0", "u1", "P 0")
	p.EnvNames, p.EnvLast4 = make([]string, store.MaxProviderEnv), make([]string, store.MaxProviderEnv)
	for i := range p.EnvNames {
		p.EnvNames[i] = fmt.Sprintf("V%03d%s", i, strings.Repeat("X", store.MaxProviderEnvNameBytes-4))
		p.EnvLast4[i] = "zzzz"
	}
	p.Secrets, p.MaxSessions, p.UpdatedAt = make([]byte, store.MaxProviderSecretsBytes), store.MaxProviderMaxSessions, t0+1
	p.FableModel = strings.Repeat("m", store.MaxProviderModelBytes)
	got, err := s.UpdateProvider(ctx, "u1", p, nil)
	must(t, err)
	mustEqual(t, "largest", []any{len(got.EnvNames), len(got.Secrets)}, []any{store.MaxProviderEnv, store.MaxProviderSecretsBytes})
}

func isInvalid(err error) bool { return errors.Is(err, store.ErrInvalid) }

// oauthProvider is newProvider with an OAuth token instead of an endpoint.
func oauthProvider(id, user, name string) store.Provider {
	p := newProvider(id, user, name)
	p.Credential, p.Scheme, p.BaseURL = store.ProviderCredentialOAuth, "", ""
	p.FableModel, p.OpusModel, p.SonnetModel, p.HaikuModel = "", "", "", ""
	return p
}

// testProviderOAuth: a provider's credential is an endpoint or an OAuth
// token; an update switches between them.
func testProviderOAuth(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	p := oauthProvider("p1", "u1", "Sub")
	got := createProvider(t, s, p)
	mustEqual(t, "created", got, read(p, 0))
	mustEqual(t, "awaiting the worker report", got.WorkerModels, []store.WorkerModels(nil))

	// To an endpoint and back; each switch is a change.
	q := newProvider("p1", "u1", "Sub")
	q.UpdatedAt = t0 + 1
	got, err := s.UpdateProvider(ctx, "u1", q, nil)
	must(t, err)
	mustEqual(t, "to api", []any{got.Credential, got.Scheme, got.FableModel, got.OpusModel, got.UpdatedAt},
		[]any{store.ProviderCredentialAPI, store.ProviderSchemeXAPIKey, "fable-x", "model", t0 + 1})
	p.UpdatedAt = t0 + 1
	got, err = s.UpdateProvider(ctx, "u1", p, nil)
	must(t, err)
	mustEqual(t, "to oauth", []any{got.Credential, got.Scheme, got.BaseURL, got.UpdatedAt},
		[]any{store.ProviderCredentialOAuth, store.ProviderScheme(""), "", t0 + 2})
}

func testProviderReports(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	seedBare(t, s)
	p := createProvider(t, s, newProvider("p1", "u1", "Prod"))
	mustEqual(t, "none yet", p.Usage, (*store.ProviderUsage)(nil))

	u := store.ProviderUsage{ObservedAt: t0 + 10, Windows: []store.UsageWindow{
		{Name: "five_hour", Utilization: 0.25, ResetsAt: t0 + 3600_000, Status: store.UsageAllowed},
		{Name: "seven_day", Utilization: 1, Status: store.UsageAllowedWarning},
		{Name: "model_", ModelScoped: true, DurationMinutes: 10080},
	}}
	stored, err := s.SetProviderUsage(ctx, "p1", u)
	must(t, err)
	mustEqual(t, "stored", stored, true)
	fable := store.UsageWindow{Name: "model_fable", ModelScoped: true, ModelMatch: "fable", DurationMinutes: 10080, Utilization: 0.4}
	second := store.ProviderUsage{ObservedAt: u.ObservedAt, Windows: append(slices.Clone(u.Windows[:2]), fable)}
	stored, err = s.SetProviderUsage(ctx, "p1", second)
	must(t, err)
	mustEqual(t, "second scope stored", stored, true)
	u.Windows = append(second.Windows, u.Windows[2])
	older := store.ProviderUsage{ObservedAt: t0 + 9, Windows: []store.UsageWindow{{Name: "five_hour", Utilization: 0.5}}}
	stored, err = s.SetProviderUsage(ctx, "p1", older)
	must(t, err)
	mustEqual(t, "older ignored", stored, false)
	mustEqual(t, "usage", getProvider(t, s, "u1", "p1", t0).Usage, &u)
	same := store.ProviderUsage{ObservedAt: t0 + 10, Windows: []store.UsageWindow{{Name: "five_hour", Utilization: 0.3, Status: store.UsageRejected}}}
	stored, err = s.SetProviderUsage(ctx, "p1", same)
	must(t, err)
	want := same
	want.Windows = append(want.Windows, u.Windows[2:]...)
	mustEqual(t, "same time replaces account windows and keeps scoped windows", []any{stored, getProvider(t, s, "u1", "p1", t0).Usage}, []any{true, &want})
	next := store.ProviderUsage{ObservedAt: t0 + 11}
	for i := range store.MaxUsageWindows - 1 {
		next.Windows = append(next.Windows, store.UsageWindow{Name: fmt.Sprintf("account_%d", i)})
	}
	next.Windows = append(next.Windows, store.UsageWindow{Name: "model_fable", ModelScoped: true, ModelMatch: "fable", Utilization: 0.8})
	stored, err = s.SetProviderUsage(ctx, p.ID, next)
	must(t, err)
	mustEqual(t, "new scoped window replaces old and cap drops older scopes", []any{stored, getProvider(t, s, "u1", "p1", t0).Usage}, []any{true, &next})
	unchanged, err := s.UpdateProvider(ctx, p.UserID, p, nil)
	must(t, err)
	mustEqual(t, "a no-op update preserves usage", unchanged.Usage, &next)

	q := newProvider("p1", "u1", "Renamed")
	q.UpdatedAt = t0 + 30
	got, err := s.UpdateProvider(ctx, "u1", q, nil)
	must(t, err)
	mustEqual(t, "renaming preserves usage", got.Usage, &next)
	mustEqual(t, "renaming preserves credential version", got.CredentialVersion, p.CredentialVersion)
	got.MaxSessions, got.OpusModel = 3, "another-model"
	got, err = s.UpdateProvider(ctx, "u1", got, nil)
	must(t, err)
	mustEqual(t, "capacity and alias edits preserve usage", got.Usage, &next)
	mustEqual(t, "capacity and alias edits preserve credential version", got.CredentialVersion, p.CredentialVersion)
	got.BaseURL = "https://other.example.com"
	got, err = s.UpdateProvider(ctx, "u1", got, nil)
	must(t, err)
	mustEqual(t, "endpoint change clears usage", got.Usage, (*store.ProviderUsage)(nil))
	mustEqual(t, "endpoint change advances credential version", got.CredentialVersion > p.CredentialVersion, true)
	mustIs(t, errOf(s.SetProviderUsage(ctx, "nope", u)), store.ErrNotFound)
	for name, bad := range map[string]store.ProviderUsage{
		"no time":        {Windows: u.Windows},
		"over one":       {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a", Utilization: 1.01}}},
		"negative":       {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a", Utilization: -0.1}}},
		"name":           {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "Five"}}},
		"empty name":     {ObservedAt: 1, Windows: []store.UsageWindow{{}}},
		"long name":      {ObservedAt: 1, Windows: []store.UsageWindow{{Name: strings.Repeat("a", store.MaxUsageWindowNameBytes+1)}}},
		"unscoped match": {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a", ModelMatch: "fable"}}},
		"long match":     {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a", ModelScoped: true, ModelMatch: strings.Repeat("é", 33)}}},
		"twice":          {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a"}, {Name: "a"}}},
		"status":         {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a", Status: "other"}}},
		"reset":          {ObservedAt: 1, Windows: []store.UsageWindow{{Name: "a", ResetsAt: -1}}},
		"too many":       {ObservedAt: 1, Windows: make([]store.UsageWindow, store.MaxUsageWindows+1)},
	} {
		if _, err := s.SetProviderUsage(ctx, "p1", bad); !isInvalid(err) {
			t.Fatalf("usage %s: %v", name, err)
		}
	}

}

// testProviderLeases: AcquireLease gates new holders by the provider their
// worker chose for the session's agent (chosen, offering the session's
// model, under its cap) in its transaction, records it on the lease and
// forgets it when the lease loses its holder; DeleteProvider refuses
// while a lease is live.
func testProviderLeases(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seedBare(t, s)
	addWorker(t, s, "w2", "u1")
	p := newProvider("p1", "u1", "Prod")
	p.MaxSessions = 1
	createProvider(t, s, p)
	other := newProvider("p2", "u1", "Other models")
	other.FableModel, other.OpusModel, other.SonnetModel, other.HaikuModel = "f", "o", "s", "h"
	createProvider(t, s, other)
	createSession(t, s, f, "s1")
	createSession(t, s, f, "s2")

	// No provider chosen: refused, nothing written.
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq("s1", "w2", "b2", "c2", t0))), store.ErrProviderUnavailable)
	l, err := s.GetLease(ctx, "s1")
	must(t, err)
	mustEqual(t, "untouched", l, store.Lease{SessionID: "s1"})
	// A provider that does not offer the session's model: refused too.
	useProvider(t, s, "w2", "p2")
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq("s1", "w2", "b2", "c2", t0))), store.ErrProviderUnavailable)

	f1 := acquireWith(t, s, "s1", "w1", "b1", "p1", t0)
	l, err = s.GetLease(ctx, "s1")
	must(t, err)
	mustEqual(t, "recorded", l.ProviderID, "p1")
	mustEqual(t, "leased", getProvider(t, s, "u1", "p1", t0).LeasedSessions, 1)
	n, err := s.CountProviderLeases(ctx, "p1", t0)
	must(t, err)
	mustEqual(t, "count", n, 1)

	// The cap: s2 is refused with nothing written.
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq("s2", "w1", "b1", "c1", t0+1))), store.ErrProviderFull)
	l, err = s.GetLease(ctx, "s2")
	must(t, err)
	mustEqual(t, "full untouched", l.Epoch, int64(0))

	// The holder re-attaching is not gated, and keeps its provider, after
	// its worker chose another.
	useProvider(t, s, "w1", "p2")
	r, err := s.AcquireLease(ctx, leaseReq("s1", "w1", "b1", "b1-c2", t0+2))
	must(t, err)
	mustEqual(t, "reattached", []any{r.Reattached, r.Lease.ProviderID, r.Lease.Epoch}, []any{true, "p1", f1.Epoch})
	// A fresh acquisition is a new holder: gated by the new choice.
	req := leaseReq("s1", "w1", "b1", "b1-c3", t0+3)
	req.Fresh = true
	mustIs(t, errOf(s.AcquireLease(ctx, req)), store.ErrProviderUnavailable)

	// Deleting is refused while the lease is live, though no worker uses
	// the provider any more.
	mustIs(t, s.DeleteProvider(ctx, "u1", "p1", t0+3), store.ErrProviderInUse)
	// An expired lease neither counts nor blocks.
	n, err = s.CountProviderLeases(ctx, "p1", t0+ttl+2)
	must(t, err)
	mustEqual(t, "expired not counted", n, 0)
	// w2 takes s2 now that s1's lease expired: the cap counts live leases.
	acquireWith(t, s, "s2", "w2", "b2", "p1", t0+ttl+3)

	// s1's expired lease is not taken over past the cap, and stays.
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq("s1", "w2", "b2", "c2", t0+ttl+4))), store.ErrProviderFull)
	l, err = s.GetLease(ctx, "s1")
	must(t, err)
	mustEqual(t, "expired lease kept", []any{l.WorkerID, l.Epoch, l.ProviderID}, []any{"w1", f1.Epoch, "p1"})
}

// testIdleLeases: ListIdleLeases lists the live leases of a provider whose
// sessions are idle, least recent activity first and in pages, and leaves
// out every session with work, a running turn, a pending tool approval (a
// pending question does not count), an owed
// or handed job notice, a background task of the lease's epoch or a ledger
// merge or discard still to apply (one problems stop does not count).
func testIdleLeases(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createProvider(t, s, newProvider("p1", "u1", "Prod"))
	createProvider(t, s, newProvider("p2", "u1", "Other"))
	list := func(now int64, after *store.SessionCursor, limit int) []store.IdleLease {
		t.Helper()
		ls, err := s.ListIdleLeases(ctx, "p1", now, after, limit)
		must(t, err)
		return ls
	}
	idle := func(now int64, want ...string) {
		t.Helper()
		var got []string
		for _, l := range list(now, nil, store.MaxPageSize) {
			if l.ProviderID != "p1" || l.WorkerID != "w1" || l.Epoch < 1 {
				t.Fatalf("lease %+v", l)
			}
			got = append(got, l.SessionID)
		}
		mustEqual(t, "idle leases", strings.Join(got, " "), strings.Join(want, " "))
	}
	ids := []string{"idle", "input", "taken", "running", "approval", "bgtask", "ledger", "problems", "jobowed", "jobhanded", "jobrunning", "question", "other"}
	fences := map[string]store.Fence{}
	for i, id := range ids {
		prov := "p1"
		if id == "other" {
			prov = "p2"
		}
		// Created in reverse order: least recent activity is not id order.
		sess := newSession(id, f)
		sess.CreatedAt = t0 - int64(i)
		must(t, errOf(s.CreateSession(ctx, sess, store.DefaultMaxSessionsPerUser)))
		fences[id] = acquireWith(t, s, id, "w1", "b1", prov, t0+int64(i))
	}
	useProvider(t, s, "w1", "p1")
	// A session without a lease is never listed.
	createSession(t, s, f, "unleased")
	all := []string{"question", "jobrunning", "jobhanded", "jobowed", "problems", "ledger", "bgtask", "approval", "running", "taken", "input", "idle"}
	idle(t0+20, all...)
	// Pages: each strictly after the last lease of the one before.
	var paged []string
	var after *store.SessionCursor
	for {
		page := list(t0+20, after, 3)
		for _, l := range page {
			paged = append(paged, l.SessionID)
		}
		if len(page) < 3 {
			break
		}
		last := page[len(page)-1]
		after = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.SessionID}
	}
	mustEqual(t, "paged", strings.Join(paged, " "), strings.Join(all, " "))

	submit(t, s, newInput("input", 1))
	submit(t, s, newInput("taken", 1))
	// A deferred note alone is no work: "idle" stays idle with one.
	note := newInput("idle", 1)
	note.Kind, note.Note, note.Deferred = store.InputNote, "ledger_merged", true
	submit(t, s, note)
	_, err := s.TakeInputs(ctx, at(fences["taken"], t0+20))
	must(t, err)
	report(t, s, at(fences["running"], t0+20), store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	_, err = s.RequestApproval(ctx, at(fences["approval"], t0+20), store.Approval{ApprovalID: "a1", Tool: "bash", DeviceID: f.device.ID,
		MatchKey: mk("ls"), CreatedAt: t0 + 20})
	must(t, err)
	// A pending question never expires, and does not keep the lease: its
	// answers are an input, which queues the session again.
	_, err = s.RequestApproval(ctx, at(fences["question"], t0+20), newQuestion("q1", "tu-q1", t0+20))
	must(t, err)
	mustEqual(t, "the question is pending", getSessionAt(t, s, "question", t0+21).PendingApprovalCount, uint32(1))
	must(t, s.PatchSessionRecords(ctx, at(fences["bgtask"], t0+20), store.RecordsPatch{BgTasksStarted: []store.BgTask{{TaskID: "t1", Kind: "agent"}}}))
	for i, id := range []string{"ledger", "problems"} {
		l := newSessionLedger(id, f)
		l.State, l.Path = store.SessionLedgerReady, "/snap-"+id
		must(t, s.CreateSessionLedger(ctx, l))
		c := newChangeset("cs-"+id, "session-project", t0)
		c.OpenerWorkerID, c.SessionID = "", id
		must(t, s.CreateLedgerChangeset(ctx, c))
		_, err = s.DiscardLedgerChangeset(ctx, "cs-"+id, "no", true, t0+20+int64(i))
		must(t, err)
	}
	// Problems stop the discard's reset until the agent fixes them: that
	// session is idle.
	got, err := s.GetSessionLedger(ctx, "problems")
	must(t, err)
	withProblems := got
	withProblems.ProblemCount, withProblems.Problems, withProblems.UpdatedAt = 1, []store.LedgerProblem{{Path: "x", Message: "y"}}, got.UpdatedAt+1
	ok, err := s.UpdateSessionLedger(ctx, withProblems, got.UpdatedAt)
	must(t, err)
	mustEqual(t, "updated", ok, true)
	// Jobs: an ended job whose notice is owed, an ended one handed and not
	// persisted, and one still running (not work yet).
	for i, j := range []struct {
		session string
		state   store.JobState
		handed  bool
	}{{"jobowed", store.JobExited, false}, {"jobhanded", store.JobExited, true}, {"jobrunning", store.JobRunning, false}} {
		call, job := "c-"+j.session, fmt.Sprintf("j%d", i)
		sessionCall(t, s, f, call, j.session, store.CallCompleted)
		_, err = s.PutJob(ctx, store.Job{DeviceID: "d1", BootID: "b1", JobID: job, UserID: "u1", SessionID: j.session, CallID: call, State: j.state, LastSeq: 1})
		must(t, err)
		patch := store.RecordsPatch{Jobs: []store.SessionJob{{CallID: call, JobID: job}}}
		if j.handed {
			patch.HandedJobCalls = []string{call}
		}
		must(t, s.PatchSessionRecords(ctx, at(fences[j.session], t0+20), patch))
	}
	idle(t0+21, "question", "jobrunning", "problems", "approval", "idle")

	idle(t0+100, "question", "jobrunning", "problems", "approval", "idle")
	_, err = s.ResolveApproval(ctx, store.ApprovalResolution{ApprovalID: "a1", At: t0 + 100})
	must(t, err)
	// Pending requests do not hold leases. The running turn's end and a
	// persisted input make their sessions idle again.
	idle(t0+100, "question", "jobrunning", "problems", "approval", "idle")
	report(t, s, at(fences["running"], t0+21), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded})
	idle(t0+100, "question", "jobrunning", "problems", "approval", "running", "idle")
	// The background task of an earlier epoch is lost, not running: a new
	// epoch's session is idle.
	_, err = s.ReleaseLease(ctx, at(fences["bgtask"], t0+22))
	must(t, err)
	acquire(t, s, "bgtask", "w1", "b1", t0+23)
	idle(t0+100, "question", "jobrunning", "problems", "bgtask", "approval", "running", "idle")
	// The limit and an expired lease.
	mustEqual(t, "limited", len(list(t0+100, nil, 1)), 1)
	// Released, the note is still pending, and the session idle.
	_, err = s.ReleaseLease(ctx, at(fences["idle"], t0+24))
	must(t, err)
	mustEqual(t, "idle after the release", getSession(t, s, "idle").State, store.SessionIdle)
	n, err := s.TakeInputs(ctx, acquire(t, s, "idle", "w1", "b1", t0+25))
	must(t, err)
	mustEqual(t, "the note alone is not taken", len(n), 0)
	idle(t0 + ttl + 30)
	mustIs(t, errOf(s.ListIdleLeases(ctx, "p1", t0, nil, 0)), store.ErrInvalid)
}

// testIdleLeasesTakenHeldNote: a held note taken along with an input
// keeps the session busy until the turn persists it, even once that input
// is persisted: released then, the note's delivery would be unconfirmed.
func testIdleLeasesTakenHeldNote(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createProvider(t, s, newProvider("p1", "u1", "Prod"))
	createSession(t, s, f, "s1")
	fence := acquireWith(t, s, "s1", "w1", "b1", "p1", t0)
	listed := func(now int64) int {
		t.Helper()
		ls, err := s.ListIdleLeases(ctx, "p1", now, nil, store.MaxPageSize)
		must(t, err)
		return len(ls)
	}
	note := newInput("s1", 1)
	note.InputID, note.ClientMsgID = "s1-note", "note-1"
	note.Kind, note.Note, note.Deferred = store.InputNote, "ledger_merged", true
	submit(t, s, note)
	mustEqual(t, "held note pending", listed(t0+1), 1)
	in := newInput("s1", 2)
	submit(t, s, in)
	taken, err := s.TakeInputs(ctx, at(fence, t0+3))
	must(t, err)
	mustEqual(t, "taken together", len(taken), 2)
	report(t, s, at(fence, t0+4), store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	report(t, s, at(fence, t0+5), store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Persisted: store.TurnPersisted{InputIDs: []string{in.InputID}}})
	mustEqual(t, "state", getSession(t, s, "s1").State, store.SessionIdle)
	mustEqual(t, "held note taken, not persisted", listed(t0+6), 0)
	must(t, s.PatchSessionRecords(ctx, at(fence, t0+7), store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: []string{"s1-note"}}}))
	mustEqual(t, "held note persisted", listed(t0+8), 1)
}

// testProviderLeaseRelease: the provider recorded on a lease is cleared
// when it loses its holder, and deletion is refused until then.
// testSessionLeaseProvider: a session read tells the provider of its
// lease live at the read's time: none before, after it expired, or once
// released.
func testSessionLeaseProvider(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createProvider(t, s, newProvider("p1", "u1", "Prod"))
	createSession(t, s, f, "s1")
	leaseProvider := func(now int64) []string {
		t.Helper()
		got, err := s.GetSession(ctx, "s1", now)
		must(t, err)
		list, err := s.ListSessions(ctx, store.SessionFilter{UserID: "u1", Now: now, Limit: 10})
		must(t, err)
		out := []string{got.LeaseProviderID, got.LeaseWorkerID}
		for _, l := range list {
			out = append(out, l.LeaseProviderID, l.LeaseWorkerID)
		}
		return out
	}
	mustEqual(t, "before", leaseProvider(t0), []string{"", "", "", ""})
	fence := acquireWith(t, s, "s1", "w1", "b1", "p1", t0)
	mustEqual(t, "held", leaseProvider(t0+1), []string{"p1", "w1", "p1", "w1"})
	mustEqual(t, "expired", leaseProvider(t0+ttl), []string{"", "", "", ""})
	_, err := s.ReleaseLease(ctx, at(fence, t0+2))
	must(t, err)
	mustEqual(t, "released", leaseProvider(t0+3), []string{"", "", "", ""})
}

func testProviderLeaseRelease(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	createProvider(t, s, newProvider("p1", "u1", "Prod"))
	createSession(t, s, f, "s1")
	fence := acquireWith(t, s, "s1", "w1", "b1", "p1", t0)
	useProvider(t, s, "w1", baseProvider)
	mustIs(t, s.DeleteProvider(ctx, "u1", "p1", t0+1), store.ErrProviderInUse)
	loss, err := s.ReleaseLease(ctx, at(fence, t0+1))
	must(t, err)
	mustEqual(t, "released under", loss.Released.ProviderID, "p1")
	l, err := s.GetLease(ctx, "s1")
	must(t, err)
	mustEqual(t, "cleared", l.ProviderID, "")
	must(t, s.DeleteProvider(ctx, "u1", "p1", t0+2))
	// The next holder takes its worker's provider.
	r, err := s.AcquireLease(ctx, leaseReq("s1", "w1", "b1", "c1", t0+3))
	must(t, err)
	mustEqual(t, "next provider", r.Lease.ProviderID, baseProvider)
}

// testSessionModel checks creation, retries and per-input selections.
func testSessionModel(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)

	bad := newSession("s0", f)
	bad.Effort = "extreme"
	mustIs(t, errOf(s.CreateSession(ctx, bad, 10)), store.ErrInvalid)
	bad = newSession("s0", f)
	bad.Model = "has space"
	mustIs(t, errOf(s.CreateSession(ctx, bad, 10)), store.ErrInvalid)
	long := newSession("long", f)
	long.Model = strings.Repeat("m", store.MaxProviderModelBytes)
	must(t, errOf(s.CreateSession(ctx, long, 10)))
	sess := newSession("s1", f)
	sess.Effort = "high"
	must(t, errOf(s.CreateSession(ctx, sess, 10)))
	mustEqual(t, "created", []string{getSession(t, s, "s1").Model, getSession(t, s, "s1").Effort}, []string{"model", "high"})
	repeat := newSession("s1-again", f)
	repeat.ClientRequestID, repeat.Effort = "s1", "low"
	mustIs(t, errOf(s.CreateSession(ctx, repeat, 10)), store.ErrExists)
	repeat.Effort, repeat.Model = "high", "other"
	mustIs(t, errOf(s.CreateSession(ctx, repeat, 10)), store.ErrExists)
	repeat.Model = "model"
	res, err := s.CreateSession(ctx, repeat, 10)
	must(t, err)
	mustEqual(t, "repeat", []any{res.Created, res.Session.ID}, []any{false, "s1"})
	got := getSession(t, s, "s1")
	mustEqual(t, "matches", []bool{
		got.MatchesCreate(nil, "", "model", "high", got.PermissionMode, got.Speed),
		got.MatchesCreate(nil, "", "model", "", got.PermissionMode, got.Speed),
		got.MatchesCreate(nil, "", "claude-opus-5-5", "high", got.PermissionMode, got.Speed),
	}, []bool{true, false, false})

	in := newInput("s1", 1)
	in.Model, in.Effort = ptr("claude-opus-5-5"), ptr("")
	mustIs(t, errOf(s.SubmitInput(ctx, in)), store.ErrInvalid)
	in.Effort = ptr("medium")
	a, err := s.SubmitInput(ctx, in)
	must(t, err)
	mustEqual(t, "selection", []string{a.Session.Model, a.Session.Effort}, []string{"claude-opus-5-5", "medium"})
	res, err = s.CreateSession(ctx, repeat, 10)
	must(t, err)
	mustEqual(t, "original request after selection", res.Created, false)
	repeat.Model, repeat.Effort = "claude-opus-5-5", "medium"
	mustIs(t, errOf(s.CreateSession(ctx, repeat, 10)), store.ErrExists)
	in.Effort = nil
	mustIs(t, errOf(s.SubmitInput(ctx, in)), store.ErrExists)

}

func testModelQueueCapacity(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	sess := newSession("queued", seed(t, s))
	sess.Model = "unavailable"
	must(t, errOf(s.CreateSession(ctx, sess, 10)))
	for i := range store.MaxOpenInputs - 1 {
		must(t, errOf(s.SubmitInput(ctx, newInput(sess.ID, i+1))))
	}
	last := newInput(sess.ID, store.MaxOpenInputs)
	mustIs(t, errOf(s.SubmitInput(ctx, last)), store.ErrLimit)
	for _, kind := range []store.InputKind{store.InputAnswer, store.InputApproval} {
		reply := newInput(sess.ID, 50)
		reply.Kind = kind
		mustIs(t, errOf(s.SubmitInput(ctx, reply)), store.ErrLimit)
	}
	for i := range store.MaxNoteOverflow + 1 {
		note := newInput(sess.ID, 100+i)
		note.Kind, note.Note = store.InputNote, "ledger_problems"
		_, err := s.SubmitInput(ctx, note)
		if i == store.MaxNoteOverflow {
			mustIs(t, err, store.ErrLimit)
		} else {
			must(t, err)
		}
	}
	codex := createProvider(t, s, store.Provider{ID: "codex-only", UserID: sess.UserID, Name: "Codex",
		Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey,
		Secrets: []byte("sealed"), CreatedAt: t0, UpdatedAt: t0})
	reportModels(t, s, codex, "w1", "codex-model")
	must(t, errOf(s.SetWorkerAgentProvider(ctx, sess.UserID, "w1", store.AgentCodex, codex.ID)))
	last.Model = ptr("codex-model")
	_, blocked := s.SubmitInput(ctx, last)
	mustIs(t, blocked, store.ErrModelQueueFull)
	mustAgentLimit(t, blocked, "The last input slot for otter requires an available model.")

	// A child with an offered model has the same ordinary queue capacity
	// as a main session.
	child := sess
	child.ID, child.Name, child.ClaudeSessionID = "child", "child", "child-claude"
	child.ClientRequestID, child.ParentSessionID, child.Model = "", sess.ID, "model"
	child.StartDirectory = "/work"
	must(t, errOf(s.CreateSession(ctx, child, 10)))
	for i := range store.MaxOpenInputs {
		must(t, errOf(s.SubmitInput(ctx, newInput(child.ID, i+1))))
	}
	mustAgentLimit(t, errOf(s.SubmitInput(ctx, newInput(child.ID, store.MaxOpenInputs+1))), "The input queue for otter is full with 32 pending inputs.")

	last.Model = ptr("model")
	must(t, errOf(s.SubmitInput(ctx, last)))
	mustIs(t, errOf(s.SubmitInput(ctx, newInput(sess.ID, store.MaxOpenInputs+1))), store.ErrLimit)
	fence := acquire(t, s, sess.ID, "w1", "boot", last.CreatedAt+1)
	inputs, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "recovered ordinary inputs", len(inputs), store.MaxOpenInputs)
	for _, input := range inputs {
		if input.Kind == store.InputUser {
			mustEqual(t, "recovered selection", input.Model, last.Model)
		}
	}
	must(t, s.PatchSessionRecords(ctx, fence, store.RecordsPatch{Persisted: store.TurnPersisted{InputIDs: inputIDs(inputs)}}))
	remaining, err := s.TakeInputs(ctx, fence)
	must(t, err)
	mustEqual(t, "recovered note overflow", len(remaining), store.MaxNoteOverflow)
	for i, in := range remaining {
		mustEqual(t, "note overflow order", in.InputID, newInput(sess.ID, 100+i).InputID)
	}
}

// testProviderConcurrentAcquire: two workers race AcquireLease for two
// sessions of a provider capped at one, on two handles: exactly one wins,
// the other is refused as full, and only one lease exists.
func testProviderConcurrentAcquire(t *testing.T, b Backend) {
	s, dir := open(t, b)
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	p := newProvider("p1", "u1", "Prod")
	p.MaxSessions = 1
	p = createProvider(t, s, p)
	useProvider(t, s, "w1", "p1")
	useProvider(t, s, "w2", "p1")
	reportModels(t, s, p, "w1", "model")
	reportModels(t, s, p, "w2", "model")
	other := reopen(t, b, dir)
	for round := range 5 {
		ids := []string{fmt.Sprintf("a%d", round), fmt.Sprintf("b%d", round)}
		for _, id := range ids {
			createSession(t, s, f, id)
		}
		now := t0 + int64(round)*(ttl+10)
		handles := []store.Store{s, other}
		var wg sync.WaitGroup
		errs := make([]error, 2)
		start := make(chan struct{})
		for i, w := range []string{"w1", "w2"} {
			wg.Go(func() {
				<-start
				errs[i] = retryBusy(func() error {
					return within(t, func(ctx context.Context) error {
						return errOf(handles[i].AcquireLease(ctx, leaseReq(ids[i], w, "b-"+w, "c-"+w, now)))
					})
				})
			})
		}
		close(start)
		wg.Wait()
		wins := 0
		for _, err := range errs {
			if err == nil {
				wins++
			} else {
				mustIs(t, err, store.ErrProviderFull)
			}
		}
		mustEqual(t, "winners", wins, 1)
		n, err := s.CountProviderLeases(t.Context(), "p1", now)
		must(t, err)
		mustEqual(t, "leases", n, 1)
	}
}

// testProviderRestartCap: a lease under a provider that ran out before a
// control-plane restart is not extended past the provider's cap (or for a
// deleted provider), while one with room is.
func testProviderRestartCap(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	addWorker(t, s, "w2", "u1")
	capped := newProvider("p1", "u1", "Capped")
	capped.MaxSessions = 1
	createProvider(t, s, capped)
	roomy := newProvider("p2", "u1", "Roomy")
	roomy.MaxSessions = 2
	createProvider(t, s, roomy)
	createProvider(t, s, newProvider("p3", "u1", "Gone"))
	for _, id := range []string{"s1", "s2", "r1", "g1", "local"} {
		createSession(t, s, f, id)
	}
	acquireWith(t, s, "s1", "w1", "b1", "p1", t0) // expires t0+ttl, unswept
	acquireWith(t, s, "g1", "w1", "b1", "p3", t0)
	acquireWith(t, s, "r1", "w1", "b1", "p2", t0)
	acquireWith(t, s, "local", "w1", "b1", "p2", t0)
	// s1's lease ran out: s2 takes the provider's one place.
	acquireWith(t, s, "s2", "w2", "b2", "p1", t0+ttl+1)
	must(t, s.DeleteProvider(ctx, "u1", "p3", t0+ttl+1)) // only an expired lease names it
	restart := t0 + ttl + 2
	n := extendAfterRestart(t, s, restart, restart+ttl, store.MaxPageSize)
	mustEqual(t, "extended", n, 3) // s2 (live), r1 and local (room)
	for id, want := range map[string]int64{"s1": t0 + ttl, "g1": t0 + ttl, "s2": restart + ttl, "r1": restart + ttl, "local": restart + ttl} {
		l, err := s.GetLease(ctx, id)
		must(t, err)
		mustEqual(t, "expiry of "+id, l.ExpiresAt, want)
	}
	res, err := s.ResumeLeases(ctx, "w1", "b1", "c-new", []store.SessionEpoch{{SessionID: "s1", Epoch: 1}}, restart+1, restart+1+ttl)
	must(t, err)
	mustIs(t, res[0].Err, store.ErrFenced)
	n, err = s.CountProviderLeases(ctx, "p1", restart+1)
	must(t, err)
	mustEqual(t, "at the cap", n, 1)
}

// extendAfterRestart runs ExtendLeasesAfterRestart in pages of limit
// until its cursor ends, checking each page's size, and returns how many
// leases it extended.
func extendAfterRestart(t *testing.T, s store.Store, now, expiresAt int64, limit int) int {
	t.Helper()
	total := 0
	var cursor *store.RestartCursor
	for pages := 1; ; pages++ {
		n, next, err := s.ExtendLeasesAfterRestart(t.Context(), now, expiresAt, cursor, limit)
		must(t, err)
		if n > limit {
			t.Fatalf("page of %d past limit %d", n, limit)
		}
		total += n
		if next == nil {
			return total
		}
		if pages > 1000 {
			t.Fatalf("no end after %d pages", pages)
		}
		cursor = next
	}
}

// testExtendLeasesAfterRestartPaged: run in pages of any size, the
// extension after a restart extends exactly the leases one pass would:
// unexpired ones, and per provider the
// oldest expired ones (by acquisition, then session id) that fit under its
// cap next to its live leases. A page extends at most limit leases, and a
// second run extends nothing.
func testExtendLeasesAfterRestartPaged(t *testing.T, b Backend) {
	for _, limit := range []int{1, 2, 3, 4, store.MaxPageSize} {
		t.Run(fmt.Sprint(limit), func(t *testing.T) {
			s, _ := open(t, b)
			ctx := t.Context()
			f := seed(t, s)
			capped := newProvider("p1", "u1", "Capped")
			capped.MaxSessions = 3
			createProvider(t, s, capped)
			createProvider(t, s, newProvider("p2", "u1", "Open"))
			createProvider(t, s, newProvider("p3", "u1", "Gone"))
			for _, id := range []string{"e1", "e2", "e3", "live", "open1", "open2", "g1", "x1", "x2", "released"} {
				createSession(t, s, f, id)
			}
			// e1, then e2 and e3 at the same time, run out; live is
			// acquired after, so p1 has one live lease and room for two of
			// the three: e1 and, by session id, e2. x1, x2 and released
			// are under the uncapped p2 too.
			acquireWith(t, s, "e3", "w1", "b1", "p1", t0+1)
			acquireWith(t, s, "e1", "w1", "b1", "p1", t0)
			acquireWith(t, s, "e2", "w1", "b1", "p1", t0+1)
			acquireWith(t, s, "g1", "w1", "b1", "p3", t0)
			acquireWith(t, s, "open2", "w1", "b1", "p2", t0)
			acquireWith(t, s, "open1", "w1", "b1", "p2", t0)
			acquireWith(t, s, "x1", "w1", "b1", "p2", t0)
			released := acquireWith(t, s, "released", "w1", "b1", "p2", t0)
			_, err := s.ReleaseLease(ctx, released)
			must(t, err)
			acquireWith(t, s, "live", "w1", "b1", "p1", t0+ttl+5)
			acquireWith(t, s, "x2", "w1", "b1", "p2", t0+ttl+5)
			must(t, s.DeleteProvider(ctx, "u1", "p3", t0+ttl+6))
			restart := t0 + ttl + 10
			mustEqual(t, "extended", extendAfterRestart(t, s, restart, restart+ttl, limit), 7) // e1, e2, live, open1, open2, x1, x2
			for id, want := range map[string]int64{"e1": restart + ttl, "e2": restart + ttl, "e3": t0 + 1 + ttl, "live": restart + ttl,
				"open1": restart + ttl, "open2": restart + ttl, "g1": t0 + ttl, "x1": restart + ttl, "x2": restart + ttl, "released": 0} {
				l, err := s.GetLease(ctx, id)
				must(t, err)
				mustEqual(t, "expiry of "+id, l.ExpiresAt, want)
			}
			n, err := s.CountProviderLeases(ctx, "p1", restart+1)
			must(t, err)
			mustEqual(t, "at the cap", n, 3)
			mustEqual(t, "second run", extendAfterRestart(t, s, restart, restart+ttl, limit), 0)
		})
	}
	s, _ := open(t, b)
	for _, limit := range []int{0, store.MaxPageSize + 1} {
		_, _, err := s.ExtendLeasesAfterRestart(t.Context(), t0, t0+ttl, nil, limit)
		mustIs(t, err, store.ErrInvalid)
	}
}

// testProviderOwnLeaseAndExpired: the cap never counts the session's own
// lease (a fresh re-acquisition by the holder at the cap succeeds), and an
// expired lease does not block DeleteProvider.
func testProviderOwnLeaseAndExpired(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seed(t, s)
	p := newProvider("p1", "u1", "Capped")
	p.MaxSessions = 1
	createProvider(t, s, p)
	createSession(t, s, f, "s1")
	first := acquireWith(t, s, "s1", "w1", "b1", "p1", t0)
	req := leaseReq("s1", "w1", "b1", "b1-c2", t0+1)
	req.Fresh = true
	r, err := s.AcquireLease(ctx, req)
	must(t, err)
	if r.Lease.Epoch != first.Epoch+1 || r.Lease.ProviderID != "p1" {
		t.Fatalf("fresh re-acquisition at the cap: %+v", r.Lease)
	}
	useProvider(t, s, "w1", baseProvider)
	mustIs(t, s.DeleteProvider(ctx, "u1", "p1", t0+2), store.ErrProviderInUse)
	must(t, s.DeleteProvider(ctx, "u1", "p1", t0+1+ttl))
}

func testProviderQuotaLeaseGate(t *testing.T, b Backend) {
	s, _ := open(t, b)
	ctx := t.Context()
	f := seedBare(t, s)
	p := createProvider(t, s, newProvider("p1", "u1", "Prod"))
	useProvider(t, s, "w1", p.ID)
	reportModels(t, s, p, "w1", "model", "claude-fable")
	main := newSession("main", f)
	must(t, errOf(s.CreateSession(ctx, main, 10)))
	child := newSession("child", f)
	child.Name, child.ParentSessionID, child.ClientRequestID = "child", main.ID, ""
	child.Model, child.StartDirectory = "claude-fable", "/work"
	must(t, errOf(s.CreateSession(ctx, child, 10)))
	reset := t0 + 1_000
	stored, err := s.SetProviderUsage(ctx, p.ID, store.ProviderUsage{ObservedAt: t0, Windows: []store.UsageWindow{
		{Name: "model_fable", ModelScoped: true, ModelMatch: "fable", ResetsAt: reset, Status: store.UsageRejected},
	}})
	must(t, err)
	mustEqual(t, "usage stored", stored, true)
	mustIs(t, errOf(s.AcquireLease(ctx, leaseReq(child.ID, "w1", "b1", "c1", t0))), store.ErrProviderExhausted)
	l, err := s.GetLease(ctx, child.ID)
	must(t, err)
	mustEqual(t, "refusal left lease untouched", l, store.Lease{SessionID: child.ID})
	mainLease, err := s.AcquireLease(ctx, leaseReq(main.ID, "w1", "b1", "c1", t0))
	must(t, err)
	mustEqual(t, "unrelated model acquired", mainLease.Lease.ProviderID, p.ID)
	after, err := s.AcquireLease(ctx, leaseReq(child.ID, "w1", "b1", "c1", reset))
	must(t, err)
	mustEqual(t, "agent acquired at reset", after.Lease.ProviderID, p.ID)
}

func testSelectionReports(t *testing.T, b Backend) {
	s, _ := open(t, b)
	f := seed(t, s)
	ctx := t.Context()
	createSession(t, s, f, "main")
	reportModels(t, s, getProvider(t, s, f.user.ID, baseProvider, t0), "w1", "model", "previous")
	fence := acquire(t, s, "main", "w1", "boot", t0)
	before := getSession(t, s, "main")
	for _, tc := range []struct {
		setting, applied, effective string
		changed                     bool
	}{
		{"model", "model", "model", false},
		{"effort", "medium", "medium", false},
		{"model", "model", "previous", true},
		{"effort", "medium", "low", true},
		{"model", "model", "previous", false},
		{"effort", "medium", "high", false},
	} {
		changed, err := s.ApplySelectionReport(ctx, fence, tc.setting, tc.applied, tc.effective)
		must(t, err)
		mustEqual(t, tc.setting, changed, tc.changed)
	}
	for _, tc := range [][3]string{
		{"model", "previous", "bad model"}, {"model", "previous", "unoffered"},
		{"effort", "low", "ultra"}, {"effort", "invalid", "low"},
	} {
		mustIs(t, errOf(s.ApplySelectionReport(ctx, fence, tc[0], tc[1], tc[2])), store.ErrInvalid)
	}
	before.Model, before.Effort = "previous", "low"
	mustEqual(t, "only the current selection changed", getSession(t, s, "main"), before)
	child := newSession("child", f)
	child.ClientRequestID, child.ParentSessionID, child.Name, child.StartDirectory = "", "main", "child", "/work"
	must(t, errOf(s.CreateSession(ctx, child, 10)))
	agent := acquire(t, s, child.ID, "w1", "boot", t0)
	mustIs(t, errOf(s.ApplySelectionReport(ctx, agent, "effort", "medium", "high")), store.ErrInvalid)
}
