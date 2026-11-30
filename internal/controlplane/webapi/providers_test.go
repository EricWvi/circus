package webapi_test

import (
	"bytes"
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// The fake secrets of these tests; no response may ever contain them.
const (
	fakeKey   = "sk-fake-key-0123456789"
	fakeValue = "fake-secret-value-XYZW"
	fakeKey2  = "sk-fake-other-key-9876"
)

func fakeProvider(name string) *circusv1.Provider {
	return &circusv1.Provider{
		Name: name, Kind: circusv1.Provider_KIND_CLAUDE_CODE,
		Credential: &circusv1.Provider_Api{Api: &circusv1.Provider_ApiEndpoint{BaseUrl: "https://gateway.example/v1", Scheme: circusv1.Provider_ApiEndpoint_SCHEME_BEARER,
			Key: fakeKey, FableModel: "fable-fake", OpusModel: "opus-fake", SonnetModel: "sonnet-fake"}},
		Env:         []*circusv1.Provider_EnvVar{{Name: "FAKE_TOKEN", Value: proto.String(fakeValue)}, {Name: "EMPTY", Value: proto.String("")}},
		MaxSessions: 2,
	}
}

// The fake OAuth tokens of these tests.
const (
	fakeToken  = "sk-ant-oat01-fake-token-QRST"
	fakeToken2 = "sk-ant-oat01-fake-other-LMNO"
)

func oauthToken(token string) *circusv1.Provider_Oauth {
	return &circusv1.Provider_Oauth{Oauth: &circusv1.Provider_OAuthToken{Token: token}}
}

// fakeModels are the models fakeProvider offers.
var fakeModels = []string{"fable-fake", "opus-fake", "sonnet-fake", "haiku"}

// choose chooses provider id for the Claude Code of worker.
func (c *client) choose(t *testing.T, worker, id string) (*circusv1.Worker, error) {
	t.Helper()
	resp, err := c.machines.SetWorkerAgentProvider(t.Context(), connect.NewRequest(&circusv1.SetWorkerAgentProviderRequest{
		WorkerId: worker, Agent: circusv1.AgentKind_AGENT_KIND_CLAUDE_CODE, ProviderId: id}))
	if err != nil {
		return nil, err
	}
	return resp.Msg.GetWorker(), nil
}

func (c *client) mustChoose(t *testing.T, worker, id string) *circusv1.Worker {
	t.Helper()
	w, err := c.choose(t, worker, id)
	if err != nil {
		t.Fatal(err)
	}
	return w
}

func (c *client) deleteProvider(t *testing.T, id string) error {
	t.Helper()
	_, err := c.provs.DeleteProvider(t.Context(), connect.NewRequest(&circusv1.DeleteProviderRequest{ProviderId: id}))
	return err
}

func (c *client) createProvider(t *testing.T, p *circusv1.Provider) (*circusv1.Provider, error) {
	t.Helper()
	resp, err := c.provs.CreateProvider(t.Context(), connect.NewRequest(&circusv1.CreateProviderRequest{Provider: p}))
	if err != nil {
		return nil, err
	}
	noSecrets(t, resp.Msg)
	return resp.Msg.GetProvider(), nil
}

func (c *client) mustProvider(t *testing.T, p *circusv1.Provider) *circusv1.Provider {
	t.Helper()
	got, err := c.createProvider(t, p)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func (c *client) updateProvider(t *testing.T, p *circusv1.Provider, expected *int64) (*circusv1.Provider, error) {
	t.Helper()
	resp, err := c.provs.UpdateProvider(t.Context(), connect.NewRequest(&circusv1.UpdateProviderRequest{Provider: p, ExpectedUpdatedAtUnixMs: expected}))
	if err != nil {
		return nil, err
	}
	noSecrets(t, resp.Msg)
	return resp.Msg.GetProvider(), nil
}

func (c *client) getProvider(t *testing.T, id string) (*circusv1.Provider, error) {
	t.Helper()
	resp, err := c.provs.GetProvider(t.Context(), connect.NewRequest(&circusv1.GetProviderRequest{ProviderId: id}))
	if err != nil {
		return nil, err
	}
	noSecrets(t, resp.Msg)
	return resp.Msg.GetProvider(), nil
}

// noSecrets fails when a response holds any fake secret, in binary or JSON.
func noSecrets(t *testing.T, m proto.Message) {
	t.Helper()
	bin, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	js, err := protojson.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{fakeKey, fakeValue, fakeKey2, fakeToken, fakeToken2} {
		if bytes.Contains(bin, []byte(secret)) || bytes.Contains(js, []byte(secret)) {
			t.Fatalf("response holds a secret: %s", js)
		}
	}
}

func TestProviderCRUD(t *testing.T) {
	h, super := newHarness(t)
	h.addWorker(t, localWorker{id: "w1", machine: "m1"})
	h.addWorker(t, localWorker{id: "w2", machine: "m2"})

	// worker_ids is output only: a request's are ignored.
	in := fakeProvider("  Gateway  ")
	in.WorkerIds = []string{"nope"}
	created := super.mustProvider(t, in)
	want := &circusv1.Provider{
		ProviderId: created.GetProviderId(), Name: "Gateway", Kind: circusv1.Provider_KIND_CLAUDE_CODE,
		Credential: &circusv1.Provider_Api{Api: &circusv1.Provider_ApiEndpoint{BaseUrl: "https://gateway.example/v1", Scheme: circusv1.Provider_ApiEndpoint_SCHEME_BEARER,
			KeyLast4: "6789", FableModel: "fable-fake", OpusModel: "opus-fake", SonnetModel: "sonnet-fake"}},
		Env:         []*circusv1.Provider_EnvVar{{Name: "FAKE_TOKEN", ValueLast4: "XYZW"}, {Name: "EMPTY"}},
		MaxSessions: 2, Models: fakeModels,
		CreatedAtUnixMs: h.clock.Load(), UpdatedAtUnixMs: h.clock.Load(),
	}
	if !proto.Equal(created, want) {
		t.Fatalf("created %v\nwant %v", created, want)
	}
	wantCalls(t, "create", h.sched.take(), h.owner.ID)
	got, err := super.getProvider(t, created.GetProviderId())
	if err != nil || !proto.Equal(got, want) {
		t.Fatalf("get %v, %v", got, err)
	}
	// The stored blob holds no plaintext.
	stored, err := h.st.GetProvider(t.Context(), h.owner.ID, created.GetProviderId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(stored.Secrets, []byte(fakeKey)) || bytes.Contains(stored.Secrets, []byte(fakeValue)) {
		t.Fatal("secrets stored in the clear")
	}

	// List by name ignoring case, then id.
	second := super.mustProvider(t, fakeProvider("alpha"))
	resp, err := super.provs.ListProviders(t.Context(), connect.NewRequest(&circusv1.ListProvidersRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	noSecrets(t, resp.Msg)
	if ps := resp.Msg.GetProviders(); len(ps) != 2 || ps[0].GetName() != "alpha" || ps[1].GetName() != "Gateway" {
		t.Fatalf("list %v", ps)
	}

	// The workers whose Claude Code uses it, ordered by id; choosing does
	// not move the provider's version.
	super.mustChoose(t, "w2", created.GetProviderId())
	super.mustChoose(t, "w1", created.GetProviderId())
	h.sched.take()
	if got, _ := super.getProvider(t, created.GetProviderId()); !slices.Equal(got.GetWorkerIds(), []string{"w1", "w2"}) ||
		got.GetUpdatedAtUnixMs() != created.GetUpdatedAtUnixMs() {
		t.Fatalf("workers %v", got)
	}

	// Update: an empty key keeps the stored key, a variable without a value
	// keeps its value, and a new value replaces it; models follow the
	// alias models.
	h.clock.Add(10)
	up := fakeProvider("Gateway")
	up.ProviderId, up.GetApi().Key, up.GetApi().HaikuModel = created.GetProviderId(), "", "haiku-fake"
	up.Env = []*circusv1.Provider_EnvVar{{Name: "EMPTY", Value: proto.String("now-set")}, {Name: "FAKE_TOKEN"}}
	updated, err := super.updateProvider(t, up, proto.Int64(created.GetUpdatedAtUnixMs()))
	if err != nil {
		t.Fatal(err)
	}
	if updated.GetApi().GetKeyLast4() != "6789" || updated.GetUpdatedAtUnixMs() != h.clock.Load() ||
		len(updated.GetEnv()) != 2 || updated.GetEnv()[0].GetValueLast4() != "-set" || updated.GetEnv()[1].GetValueLast4() != "XYZW" ||
		!slices.Equal(updated.GetModels(), []string{"fable-fake", "opus-fake", "sonnet-fake", "haiku-fake"}) ||
		!slices.Equal(updated.GetWorkerIds(), []string{"w1", "w2"}) {
		t.Fatalf("updated %v", updated)
	}
	wantCalls(t, "provider changes", h.sched.take(), h.owner.ID)
	stored, err = h.st.GetProvider(t.Context(), h.owner.ID, created.GetProviderId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	secrets, err := h.box.OpenProvider(stored)
	if err != nil {
		t.Fatal(err)
	}
	if v, _ := secrets.Value("FAKE_TOKEN"); secrets.Key != fakeKey || v != fakeValue {
		t.Fatal("kept secrets changed")
	}

	// The same request again changes nothing, not even the version, and
	// tells the scheduler nothing.
	h.clock.Add(10)
	again, err := super.updateProvider(t, up, nil)
	if err != nil || again.GetUpdatedAtUnixMs() != updated.GetUpdatedAtUnixMs() {
		t.Fatalf("repeat moved the version: %v, %v", again, err)
	}
	wantCalls(t, "no change", h.sched.take())
	// A stale version is ABORTED.
	_, err = super.updateProvider(t, up, proto.Int64(created.GetUpdatedAtUnixMs()))
	wantCode(t, err, connect.CodeAborted)
	// A new variable needs a value.
	up.Env = append(up.Env, &circusv1.Provider_EnvVar{Name: "NEW_ONE"})
	_, err = super.updateProvider(t, up, nil)
	wantField(t, err, connect.CodeInvalidArgument, "env[2].value")

	// Deletion is refused while a worker uses it, until the user chose
	// another provider for those workers; the scheduler re-evaluates.
	wantCode(t, super.deleteProvider(t, created.GetProviderId()), connect.CodeFailedPrecondition)
	super.mustChoose(t, "w1", second.GetProviderId())
	wantCode(t, super.deleteProvider(t, created.GetProviderId()), connect.CodeFailedPrecondition)
	super.mustChoose(t, "w2", second.GetProviderId())
	h.sched.take()
	if err := super.deleteProvider(t, created.GetProviderId()); err != nil {
		t.Fatal(err)
	}
	wantCalls(t, "delete", h.sched.take(), h.owner.ID)
	_, err = super.getProvider(t, created.GetProviderId())
	wantCode(t, err, connect.CodeNotFound)
	wantCode(t, super.deleteProvider(t, created.GetProviderId()), connect.CodeNotFound)
}

func TestProviderValidation(t *testing.T) {
	_, super := newHarness(t)
	manyEnv := make([]*circusv1.Provider_EnvVar, store.MaxProviderEnv+1)
	for i := range manyEnv {
		manyEnv[i] = &circusv1.Provider_EnvVar{Name: fmt.Sprintf("V%d", i), Value: proto.String("")}
	}
	bigEnv := []*circusv1.Provider_EnvVar{
		{Name: "A", Value: proto.String(strings.Repeat("a", 40<<10))}, {Name: "B", Value: proto.String(strings.Repeat("b", 24<<10))},
	}
	for _, tc := range []struct {
		field  string
		mutate func(*circusv1.Provider)
	}{
		{"name", func(p *circusv1.Provider) { p.Name = "  " }},
		{"name", func(p *circusv1.Provider) { p.Name = strings.Repeat("n", 65) }},
		{"name", func(p *circusv1.Provider) { p.Name = "a\tb" }},
		{"kind", func(p *circusv1.Provider) { p.Kind = circusv1.Provider_KIND_UNSPECIFIED }},
		{"credential", func(p *circusv1.Provider) { p.Credential = nil }},
		{"oauth.token", func(p *circusv1.Provider) { p.Credential = &circusv1.Provider_Oauth{} }},
		{"oauth.token", func(p *circusv1.Provider) { p.Credential = oauthToken("") }},
		{"oauth.token", func(p *circusv1.Provider) { p.Credential = oauthToken(strings.Repeat("t", 4097)) }},
		{"oauth.token", func(p *circusv1.Provider) { p.Credential = oauthToken("sk-ant-oat01 fake") }},
		{"env[0].name", func(p *circusv1.Provider) {
			p.Credential, p.Env[0].Name = oauthToken(fakeToken), "CLAUDE_CODE_OAUTH_TOKEN"
		}},
		{"env[1].name", func(p *circusv1.Provider) { p.Credential, p.Env[1].Name = oauthToken(fakeToken), "ANTHROPIC_MODEL" }},
		{"env[0].name", func(p *circusv1.Provider) {
			p.Credential, p.Env[0].Name = oauthToken(fakeToken), "ANTHROPIC_SMALL_FAST_MODEL"
		}},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "ftp://host/" }},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "/relative" }},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "https://user:pw@host/" }},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "https://host/?q=1" }},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "https://host/#frag" }},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "https://host/" + strings.Repeat("p", 2048) }},
		{"api.scheme", func(p *circusv1.Provider) { p.GetApi().Scheme = circusv1.Provider_ApiEndpoint_SCHEME_UNSPECIFIED }},
		{"api.key", func(p *circusv1.Provider) { p.GetApi().Key = "" }},
		{"api.key", func(p *circusv1.Provider) { p.GetApi().Key = strings.Repeat("k", 4097) }},
		{"api.key", func(p *circusv1.Provider) { p.GetApi().Key = "sk-fake\n" }},
		{"api.base_url", func(p *circusv1.Provider) { p.GetApi().BaseUrl = "https://host:99999" }},
		{"env[0].name", func(p *circusv1.Provider) { p.Env[0].Name = "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST" }},
		{"api.fable_model", func(p *circusv1.Provider) { p.GetApi().FableModel = "tab\tsep" }},
		{"api.opus_model", func(p *circusv1.Provider) { p.GetApi().OpusModel = "has space" }},
		{"api.sonnet_model", func(p *circusv1.Provider) { p.GetApi().SonnetModel = strings.Repeat("m", 257) }},
		{"api.haiku_model", func(p *circusv1.Provider) { p.GetApi().HaikuModel = "ctl\x01" }},
		{"env", func(p *circusv1.Provider) { p.Env = manyEnv }},
		{"env", func(p *circusv1.Provider) { p.Env = bigEnv }},
		{"env[1].name", func(p *circusv1.Provider) { p.Env[1].Name = "lower" }},
		{"env[0].name", func(p *circusv1.Provider) { p.Env[0].Name = "ANTHROPIC_API_KEY" }},
		{"env[0].name", func(p *circusv1.Provider) { p.Env[0].Name = "CIRCUS_X" }},
		{"env[0].name", func(p *circusv1.Provider) { p.Env[0].Name = "HOME" }},
		{"env[1].name", func(p *circusv1.Provider) { p.Env[1].Name = p.Env[0].Name }},
		{"env[0].value", func(p *circusv1.Provider) { p.Env[0].Value = nil }},
		{"env[0].value", func(p *circusv1.Provider) { p.Env[0].Value = proto.String("nul\x00") }},
		{"max_sessions", func(p *circusv1.Provider) { p.MaxSessions = 1025 }},
	} {
		p := fakeProvider("Valid")
		tc.mutate(p)
		_, err := super.createProvider(t, p)
		wantField(t, err, connect.CodeInvalidArgument, tc.field)
	}
	// The largest valid provider passes.
	big := fakeProvider("Big")
	big.GetApi().Key, big.MaxSessions = strings.Repeat("k", 4096), 1024
	big.Env = []*circusv1.Provider_EnvVar{{Name: "A", Value: proto.String(strings.Repeat("a", 64<<10-2))}, {Name: "B", Value: proto.String("")}}
	super.mustProvider(t, big)
	bigToken := fakeProvider("Big token")
	bigToken.Credential = oauthToken(strings.Repeat("t", 4096))
	super.mustProvider(t, bigToken)

	// provider_id.
	_, err := super.getProvider(t, strings.Repeat("p", 129))
	wantField(t, err, connect.CodeInvalidArgument, "provider_id")
	_, err = super.getProvider(t, "")
	wantCode(t, err, connect.CodeNotFound)
	up := fakeProvider("Valid")
	up.ProviderId = strings.Repeat("p", 129)
	_, err = super.updateProvider(t, up, nil)
	wantField(t, err, connect.CodeInvalidArgument, "provider_id")
	wantField(t, super.deleteProvider(t, strings.Repeat("p", 129)), connect.CodeInvalidArgument, "provider_id")

	// Names are unique ignoring case; at most 32 providers.
	super.mustProvider(t, fakeProvider("Dup"))
	_, err = super.createProvider(t, fakeProvider("DUP"))
	wantField(t, err, connect.CodeAlreadyExists, "name")
	for i := 3; i < store.MaxProvidersPerUser; i++ { // Big, Big token and Dup exist
		super.mustProvider(t, fakeProvider(fmt.Sprintf("P%d", i)))
	}
	_, err = super.createProvider(t, fakeProvider("One too many"))
	wantCode(t, err, connect.CodeResourceExhausted)
}

func TestProviderOwnership(t *testing.T) {
	h, super := newHarness(t)
	h.addWorker(t, localWorker{id: "w1", machine: "m1"})
	bob := h.signIn(t, "bob", "bob@example.com")
	mine := super.mustProvider(t, fakeProvider("Mine"))

	// Another user's provider does not exist for bob.
	_, err := bob.getProvider(t, mine.GetProviderId())
	wantCode(t, err, connect.CodeNotFound)
	up := fakeProvider("Mine")
	up.ProviderId = mine.GetProviderId()
	_, err = bob.updateProvider(t, up, nil)
	wantCode(t, err, connect.CodeNotFound)
	wantCode(t, bob.deleteProvider(t, mine.GetProviderId()), connect.CodeNotFound)
	resp, err := bob.provs.ListProviders(t.Context(), connect.NewRequest(&circusv1.ListProvidersRequest{}))
	if err != nil || len(resp.Msg.GetProviders()) != 0 {
		t.Fatalf("bob lists %v, %v", resp, err)
	}
	// Nor may bob choose a provider for the owner's worker, or the owner's
	// provider for a worker.
	bobs := bob.mustProvider(t, fakeProvider("Bob's"))
	_, err = bob.choose(t, "w1", bobs.GetProviderId())
	wantCode(t, err, connect.CodeNotFound)
	_, err = super.choose(t, "w1", bobs.GetProviderId())
	wantField(t, err, connect.CodeNotFound, "provider_id")
}

// TestSetWorkerAgentProvider: a worker's Claude Code chooses one of the
// user's providers, stored whether or not the agent is installed and
// returned with the worker; a change tells the scheduler (the worker's
// agents and the user's queued sessions), the same choice again does
// not; deleting the worker drops its choice.
func TestSetWorkerAgentProvider(t *testing.T) {
	h, super := newHarness(t)
	h.addWorker(t, localWorker{id: "w1", machine: "m1"})
	h.addWorker(t, localWorker{id: "wx", machine: "mx", other: true})
	h.addWorker(t, localWorker{id: "wd", machine: "md", deleted: true})
	p := super.mustProvider(t, fakeProvider("Gateway"))
	q := super.mustProvider(t, fakeProvider("Other"))
	h.sched.take()
	set := func(worker string, agent circusv1.AgentKind, provider string) error {
		_, err := super.machines.SetWorkerAgentProvider(t.Context(), connect.NewRequest(&circusv1.SetWorkerAgentProviderRequest{
			WorkerId: worker, Agent: agent, ProviderId: provider}))
		return err
	}
	const cc = circusv1.AgentKind_AGENT_KIND_CLAUDE_CODE
	for _, w := range []string{"nope", "wx", "wd"} {
		wantCode(t, set(w, cc, p.GetProviderId()), connect.CodeNotFound)
	}
	wantField(t, set(strings.Repeat("w", 129), cc, p.GetProviderId()), connect.CodeInvalidArgument, "worker_id")
	wantField(t, set("w1", circusv1.AgentKind_AGENT_KIND_UNSPECIFIED, p.GetProviderId()), connect.CodeInvalidArgument, "agent")
	wantField(t, set("w1", circusv1.AgentKind(99), p.GetProviderId()), connect.CodeInvalidArgument, "agent")
	for _, id := range []string{"", "nope", strings.Repeat("p", 129)} {
		wantField(t, set("w1", cc, id), connect.CodeNotFound, "provider_id")
	}
	wantCalls(t, "refusals refresh nothing", h.sched.takeRefreshed())
	wantCalls(t, "refusals change nothing", h.sched.take())

	// Chosen before the worker ever reported its agents.
	w := super.mustChoose(t, "w1", p.GetProviderId())
	if len(w.GetAgents()) != 1 || w.GetAgents()[0].GetProviderId() != p.GetProviderId() {
		t.Fatalf("worker %v", w)
	}
	wantCalls(t, "refreshed", h.sched.takeRefreshed(), "w1")
	wantCalls(t, "changed", h.sched.take(), h.owner.ID)
	super.mustChoose(t, "w1", p.GetProviderId())
	wantCalls(t, "same again", h.sched.takeRefreshed())
	wantCalls(t, "same again changes nothing", h.sched.take())
	super.mustChoose(t, "w1", q.GetProviderId())
	resp, err := super.machines.ListWorkers(t.Context(), connect.NewRequest(&circusv1.ListWorkersRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if ws := resp.Msg.GetWorkers(); len(ws) != 1 || len(ws[0].GetAgents()) != 1 || ws[0].GetAgents()[0].GetProviderId() != q.GetProviderId() {
		t.Fatalf("listed %v", ws)
	}

	// Deleting the worker drops its choice.
	if _, err := super.machines.DeleteWorker(t.Context(), connect.NewRequest(&circusv1.DeleteWorkerRequest{WorkerId: "w1"})); err != nil {
		t.Fatal(err)
	}
	if got, _ := super.getProvider(t, q.GetProviderId()); len(got.GetWorkerIds()) != 0 {
		t.Fatalf("deleted worker still listed: %v", got)
	}
	if err := super.deleteProvider(t, q.GetProviderId()); err != nil {
		t.Fatal(err)
	}
}

// openSecrets returns provider id's stored secrets, opened.
func openSecrets(t *testing.T, h *harness, id string) providers.Secrets {
	t.Helper()
	stored, err := h.st.GetProvider(t.Context(), h.owner.ID, id, h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	secrets, err := h.box.OpenProvider(stored)
	if err != nil {
		t.Fatal(err)
	}
	return secrets
}

// TestProviderOAuth: a provider's credential is an OAuth token, write-only
// like a key, offering the four aliases; an update keeps the token when
// it is left empty, and switching credentials needs the other's secret.
func TestProviderOAuth(t *testing.T) {
	h, super := newHarness(t)
	in := fakeProvider("Subscription")
	in.Credential = oauthToken(fakeToken)
	created := super.mustProvider(t, in)
	want := &circusv1.Provider{
		ProviderId: created.GetProviderId(), Name: "Subscription", Kind: circusv1.Provider_KIND_CLAUDE_CODE,
		Credential:  &circusv1.Provider_Oauth{Oauth: &circusv1.Provider_OAuthToken{TokenLast4: "QRST"}},
		Env:         []*circusv1.Provider_EnvVar{{Name: "FAKE_TOKEN", ValueLast4: "XYZW"}, {Name: "EMPTY"}},
		MaxSessions: 2, Models: []string{"fable", "opus", "sonnet", "haiku"},
		CreatedAtUnixMs: h.clock.Load(), UpdatedAtUnixMs: h.clock.Load(),
	}
	if !proto.Equal(created, want) {
		t.Fatalf("created %v\nwant %v", created, want)
	}
	if got := openSecrets(t, h, created.GetProviderId()); got.Key != fakeToken {
		t.Fatal("token not stored")
	}

	// An empty token keeps the stored one.
	h.clock.Add(10)
	up := proto.CloneOf(in)
	up.ProviderId, up.Credential, up.MaxSessions = created.GetProviderId(), oauthToken(""), 3
	got, err := super.updateProvider(t, up, nil)
	if err != nil || got.GetOauth().GetTokenLast4() != "QRST" || got.GetMaxSessions() != 3 {
		t.Fatalf("kept %v, %v", got, err)
	}
	if openSecrets(t, h, created.GetProviderId()).Key != fakeToken {
		t.Fatal("kept token changed")
	}

	// To an endpoint: its key is required, the token is not kept.
	toAPI := fakeProvider("Subscription")
	toAPI.ProviderId, toAPI.GetApi().Key = created.GetProviderId(), ""
	_, err = super.updateProvider(t, toAPI, nil)
	wantField(t, err, connect.CodeInvalidArgument, "api.key")
	toAPI.GetApi().Key = fakeKey
	got, err = super.updateProvider(t, toAPI, nil)
	if err != nil || got.GetApi().GetKeyLast4() != "6789" || !slices.Equal(got.GetModels(), fakeModels) {
		t.Fatalf("to api %v, %v", got, err)
	}
	// An endpoint's ANTHROPIC_* variable does not come along to a token.
	toAPI.GetApi().Key = ""
	toAPI.Env = append(toAPI.Env, &circusv1.Provider_EnvVar{Name: "ANTHROPIC_MODEL", Value: proto.String("gateway-model")})
	if _, err := super.updateProvider(t, toAPI, nil); err != nil {
		t.Fatal(err)
	}
	withModel := proto.CloneOf(up)
	withModel.Credential = oauthToken(fakeToken2)
	withModel.Env = []*circusv1.Provider_EnvVar{{Name: "FAKE_TOKEN"}, {Name: "EMPTY"}, {Name: "ANTHROPIC_MODEL"}}
	_, err = super.updateProvider(t, withModel, nil)
	wantField(t, err, connect.CodeInvalidArgument, "env[2].name")
	// And back: the key is not kept as a token.
	_, err = super.updateProvider(t, up, nil)
	wantField(t, err, connect.CodeInvalidArgument, "oauth.token")
	up.Credential = oauthToken(fakeToken2)
	got, err = super.updateProvider(t, up, nil)
	if err != nil || got.GetOauth().GetTokenLast4() != "LMNO" || got.GetApi() != nil {
		t.Fatalf("to oauth %v, %v", got, err)
	}
	if openSecrets(t, h, created.GetProviderId()).Key != fakeToken2 {
		t.Fatal("new token not stored")
	}

	// Unreadable secrets need the token again.
	stored, err := h.st.GetProvider(t.Context(), h.owner.ID, created.GetProviderId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	other, err := providers.NewBox(bytes.Repeat([]byte{9}, providers.KeyBytes))
	if err != nil {
		t.Fatal(err)
	}
	if stored.Secrets, err = other.Seal(stored.ID, providers.Secrets{Key: "x"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.UpdateProvider(t.Context(), h.owner.ID, stored, nil); err != nil {
		t.Fatal(err)
	}
	up.Credential = oauthToken("")
	_, err = super.updateProvider(t, up, nil)
	wantField(t, err, connect.CodeInvalidArgument, "oauth.token")
}

// TestProviderReportsShown: the usage and resolved models CLIs reported
// are shown, the resolved models only for values the provider still
// offers, in the order of its models; neither moves updated_at.
func TestProviderReportsShown(t *testing.T) {
	h, super := newHarness(t)
	p := super.mustProvider(t, fakeProvider("Gateway"))
	if p.GetUsage() != nil || p.GetResolvedModels() != nil || p.GetResolvedAtUnixMs() != 0 {
		t.Fatalf("reports before any: %v", p)
	}
	ctx := t.Context()
	usage := store.ProviderUsage{ObservedAt: 1000, Windows: []store.UsageWindow{
		{Name: "five_hour", Utilization: 0.5, ResetsAt: 2000, Status: store.UsageAllowedWarning},
		{Name: "seven_day", Utilization: 0.25},
	}}
	if _, err := h.st.SetProviderUsage(ctx, p.GetProviderId(), usage); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.SetProviderResolvedModels(ctx, p.GetProviderId(), []store.ResolvedModel{
		{Value: "haiku", ModelID: "claude-haiku-5-5", DisplayName: "Haiku 5.5"},
		{Value: "opus-fake", ModelID: "opus-fake", DisplayName: "opus-fake"},
	}, 3000); err != nil {
		t.Fatal(err)
	}
	got, err := super.getProvider(t, p.GetProviderId())
	if err != nil {
		t.Fatal(err)
	}
	wantUsage := &circusv1.ProviderUsage{ObservedAtUnixMs: 1000, Windows: []*circusv1.ProviderUsage_Window{
		{Name: "five_hour", Utilization: 0.5, ResetsAtUnixMs: 2000, Status: circusv1.ProviderUsage_Window_STATUS_ALLOWED_WARNING},
		{Name: "seven_day", Utilization: 0.25},
	}}
	wantResolved := []*circusv1.ResolvedModel{
		{Value: "opus-fake", ModelId: "opus-fake", DisplayName: "opus-fake"},
		{Value: "haiku", ModelId: "claude-haiku-5-5", DisplayName: "Haiku 5.5"},
	}
	if !proto.Equal(got.GetUsage(), wantUsage) || got.GetResolvedAtUnixMs() != 3000 || got.GetUpdatedAtUnixMs() != p.GetUpdatedAtUnixMs() ||
		!slices.EqualFunc(got.GetResolvedModels(), wantResolved, func(a, b *circusv1.ResolvedModel) bool { return proto.Equal(a, b) }) {
		t.Fatalf("reports %v", got)
	}
	// The haiku alias becomes a model id: its resolution is not shown.
	up := fakeProvider("Gateway")
	up.ProviderId, up.GetApi().Key, up.GetApi().HaikuModel = p.GetProviderId(), "", "haiku-fake"
	got, err = super.updateProvider(t, up, nil)
	if err != nil || len(got.GetResolvedModels()) != 1 || got.GetResolvedModels()[0].GetValue() != "opus-fake" ||
		!proto.Equal(got.GetUsage(), wantUsage) {
		t.Fatalf("after update %v, %v", got, err)
	}
}

func TestProviderUnreadableSecrets(t *testing.T) {
	h, super := newHarness(t)
	p := super.mustProvider(t, fakeProvider("Gateway"))
	// Reseal the stored secrets with another key, as after the key file
	// was replaced.
	other, err := providers.NewBox(bytes.Repeat([]byte{9}, providers.KeyBytes))
	if err != nil {
		t.Fatal(err)
	}
	stored, err := h.st.GetProvider(t.Context(), h.owner.ID, p.GetProviderId(), h.clock.Load())
	if err != nil {
		t.Fatal(err)
	}
	stored.Secrets, err = other.Seal(stored.ID, providers.Secrets{Key: "x", Env: []providers.EnvValue{{Name: "FAKE_TOKEN"}, {Name: "EMPTY"}}})
	if err != nil {
		t.Fatal(err)
	}
	stored.UpdatedAt = h.clock.Load()
	if _, err := h.st.UpdateProvider(t.Context(), h.owner.ID, stored, nil); err != nil {
		t.Fatal(err)
	}
	got, err := super.getProvider(t, p.GetProviderId())
	if err != nil || !got.GetSecretsUnreadable() {
		t.Fatalf("unreadable not reported: %v, %v", got, err)
	}
	// An update must enter the key and every value again.
	up := fakeProvider("Gateway")
	up.ProviderId, up.GetApi().Key = p.GetProviderId(), ""
	_, err = super.updateProvider(t, up, nil)
	wantField(t, err, connect.CodeInvalidArgument, "api.key")
	up.GetApi().Key = fakeKey2
	up.Env[1].Value = nil
	_, err = super.updateProvider(t, up, nil)
	wantField(t, err, connect.CodeInvalidArgument, "env[1].value")
	up.Env[1].Value = proto.String("")
	got, err = super.updateProvider(t, up, nil)
	if err != nil || got.GetSecretsUnreadable() || got.GetApi().GetKeyLast4() != "9876" {
		t.Fatalf("recovered %v, %v", got, err)
	}
}

// TestProviderDeleteWhileLeased: a provider a lease was acquired under
// cannot be deleted until the lease ends, even once no worker uses it.
func TestProviderDeleteWhileLeased(t *testing.T) {
	h, super := newHarness(t)
	h.device(t, "d1", "box", "linux")
	h.addWorker(t, localWorker{id: "w1", machine: "m1"})
	p := super.mustProvider(t, fakeProvider("Gateway"))
	q := super.mustProvider(t, fakeProvider("Other"))
	super.mustChoose(t, "w1", p.GetProviderId())
	project := super.mustCreate(t, "Project", loc("box", "/work"))
	sess, err := super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "c1", ProjectId: project.ProjectId,
		Config: &circusv1.SessionConfig{Model: "sonnet-fake"}})
	if err != nil {
		t.Fatal(err)
	}
	now := h.clock.Load()
	r, err := h.st.AcquireLease(t.Context(), store.LeaseRequest{SessionID: sess.GetSessionId(), WorkerID: "w1", BootID: "b", ConnID: "c", Now: now, ExpiresAt: now + 60_000})
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := super.getProvider(t, p.GetProviderId()); got.GetLeasedSessions() != 1 {
		t.Fatalf("leased sessions %d", got.GetLeasedSessions())
	}
	super.mustChoose(t, "w1", q.GetProviderId())
	wantCode(t, super.deleteProvider(t, p.GetProviderId()), connect.CodeFailedPrecondition)
	if _, err := h.st.ReleaseLease(t.Context(), store.Fence{SessionID: sess.GetSessionId(), Epoch: r.Lease.Epoch, WorkerID: "w1", BootID: "b", ConnID: "c", Now: now}); err != nil {
		t.Fatal(err)
	}
	if err := super.deleteProvider(t, p.GetProviderId()); err != nil {
		t.Fatal(err)
	}
}

// TestCreateSessionModelAndEffort: a session requires a model and takes
// an optional effort, both returned in its config and part of the
// idempotent repeat.
func TestCreateSessionModelAndEffort(t *testing.T) {
	h, super := newHarness(t)
	h.device(t, "d1", "box", "linux")
	project := super.mustCreate(t, "Project", loc("box", "/a")).ProjectId
	create := func(cfg *circusv1.SessionConfig) (*circusv1.Session, error) {
		resp, err := super.sessions.CreateSession(t.Context(), connect.NewRequest(&circusv1.CreateSessionRequest{
			ClientRequestId: uuid.NewString(), ProjectId: project, Config: cfg}))
		if err != nil {
			return nil, err
		}
		return resp.Msg.GetSession(), nil
	}
	for _, cfg := range []*circusv1.SessionConfig{nil, {}, {Model: "has space"}, {Model: "ctl\x01"}, {Model: strings.Repeat("m", 257)}} {
		_, err := create(cfg)
		wantField(t, err, connect.CodeInvalidArgument, "config.model")
	}
	// Every model a provider can offer is a model a session may choose:
	// both are at most 256 bytes without whitespace or control
	// characters.
	long := fakeProvider("Long ids")
	long.GetApi().OpusModel = strings.Repeat("o", 256)
	offered := super.mustProvider(t, long).GetModels()
	for _, m := range offered {
		if s, err := create(&circusv1.SessionConfig{Model: m}); err != nil || s.GetConfig().GetModel() != m {
			t.Fatalf("model %q offered but refused: %v", m, err)
		}
	}
	for _, effort := range []string{"extreme", "LOW", " low"} {
		_, err := create(&circusv1.SessionConfig{Model: "opus", Effort: effort})
		wantField(t, err, connect.CodeInvalidArgument, "config.effort")
	}
	for _, effort := range append([]string{""}, store.Efforts...) {
		s, err := create(&circusv1.SessionConfig{Model: "claude-opus-x", Effort: effort})
		if err != nil || s.GetConfig().GetModel() != "claude-opus-x" || s.GetConfig().GetEffort() != effort {
			t.Fatalf("effort %q: %v, %v", effort, s, err)
		}
	}

	// The idempotent repeat compares the model and the effort.
	req := &circusv1.CreateSessionRequest{ClientRequestId: "repeat", ProjectId: project, Config: &circusv1.SessionConfig{Model: "opus", Effort: "high"}}
	first, err := super.createSession(t, req)
	if err != nil {
		t.Fatal(err)
	}
	again, err := super.createSession(t, req)
	if err != nil || again.GetSessionId() != first.GetSessionId() {
		t.Fatalf("repeat %v, %v", again, err)
	}
	req.Config.Effort = "low"
	_, err = super.createSession(t, req)
	wantField(t, err, connect.CodeAlreadyExists, "client_request_id")
	req.Config.Effort, req.Config.Model = "high", "sonnet"
	_, err = super.createSession(t, req)
	wantField(t, err, connect.CodeAlreadyExists, "client_request_id")
}

// TestUpdateSessionModel: UpdateSession changes the model and the effort,
// refused while a turn runs or after a stop; a change with an idle lease
// releases it and wakes the scheduler, the current values again change
// nothing in any state.
func TestUpdateSessionModel(t *testing.T) {
	h, super := newHarness(t)
	_, sess := sessionSetup(t, h, super)
	id := sess.GetSessionId()
	bob := h.signIn(t, "bob", "bob@example.com")
	update := func(req *circusv1.UpdateSessionRequest) (*circusv1.Session, error) {
		req.SessionId = id
		resp, err := super.sessions.UpdateSession(t.Context(), connect.NewRequest(req))
		if err != nil {
			return nil, err
		}
		return resp.Msg, nil
	}

	_, err := update(&circusv1.UpdateSessionRequest{})
	wantCode(t, err, connect.CodeInvalidArgument)
	for _, bad := range []string{"", "has space", "tab\tsep", strings.Repeat("m", 257)} {
		_, err = update(&circusv1.UpdateSessionRequest{Model: proto.String(bad)})
		wantField(t, err, connect.CodeInvalidArgument, "model")
	}
	_, err = update(&circusv1.UpdateSessionRequest{Effort: proto.String("extreme")})
	wantField(t, err, connect.CodeInvalidArgument, "effort")
	// The model, with an idle lease: the lease is released and the
	// scheduler woken.
	f := h.lease(t, id)
	h.waker.take()
	got, err := update(&circusv1.UpdateSessionRequest{Model: proto.String("opus")})
	if err != nil || got.GetConfig().GetModel() != "opus" || got.GetConfig().GetEffort() != "" || got.GetTitle() != "" {
		t.Fatalf("update model %v, %v", got, err)
	}
	if l, err := h.st.GetLease(t.Context(), id); err != nil || l.WorkerID != "" {
		t.Fatalf("lease kept: %+v, %v", l, err)
	}
	wantCalls(t, "wakes", h.waker.take(), id+":")
	if _, err := h.st.TakeInputs(t.Context(), f); err == nil {
		t.Fatal("the revoked lease still passes its fence")
	}
	// The effort alone, without a lease: stored, the scheduler woken.
	if got, err := update(&circusv1.UpdateSessionRequest{Effort: proto.String("max")}); err != nil || got.GetConfig().GetEffort() != "max" ||
		got.GetConfig().GetModel() != "opus" {
		t.Fatalf("update effort %v, %v", got, err)
	}
	wantCalls(t, "effort wakes", h.waker.take(), id+":")
	// The same values again change nothing and wake nobody; a title alone
	// still works.
	if _, err := update(&circusv1.UpdateSessionRequest{Model: proto.String("opus"), Effort: proto.String("max"), Title: proto.String("Named")}); err != nil {
		t.Fatal(err)
	}
	wantCalls(t, "no wakes", h.waker.take())
	// A running turn refuses.
	h.setModel(t, id, testModel) // the lease provider's model
	h.waker.take()
	f = h.lease(t, id)
	h.startTurn(t, f, 1)
	_, err = update(&circusv1.UpdateSessionRequest{Effort: proto.String("low")})
	wantCode(t, err, connect.CodeFailedPrecondition)
	if got := super.getSession(t, id); got.GetConfig().GetEffort() != "max" || got.GetTitle() != "Named" {
		t.Fatalf("refused update changed %v", got)
	}
	// The current values again are no change: allowed while running, the
	// title applies, the lease stays.
	if got, err := update(&circusv1.UpdateSessionRequest{Model: proto.String(testModel), Title: proto.String("Running")}); err != nil || got.GetTitle() != "Running" {
		t.Fatalf("same model while running: %v, %v", got, err)
	}
	if l, err := h.st.GetLease(t.Context(), id); err != nil || l.Epoch != f.Epoch || l.WorkerID == "" {
		t.Fatalf("same model touched the lease: %+v, %v", l, err)
	}
	wantCalls(t, "no wake for no change", h.waker.take())
	// A stopped session refuses.
	if _, err := super.sessions.StopSession(t.Context(), connect.NewRequest(&circusv1.StopSessionRequest{SessionId: id})); err != nil {
		t.Fatal(err)
	}
	_, err = update(&circusv1.UpdateSessionRequest{Model: proto.String("haiku")})
	wantCode(t, err, connect.CodeFailedPrecondition)
	if got, err := update(&circusv1.UpdateSessionRequest{Effort: proto.String("max"), Title: proto.String("Stopped")}); err != nil || got.GetTitle() != "Stopped" {
		t.Fatalf("same effort while stopped: %v, %v", got, err)
	}
	// Another user's session does not exist.
	_, err = bob.sessions.UpdateSession(t.Context(), connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Model: proto.String("opus")}))
	wantCode(t, err, connect.CodeNotFound)
}

// setModel stores session id's model directly.
func (h *harness) setModel(t *testing.T, id, model string) {
	t.Helper()
	if _, err := h.st.SetSessionModel(t.Context(), id, &model, nil, h.clock.Load()); err != nil {
		t.Fatal(err)
	}
}

func TestSessionQueueReason(t *testing.T) {
	h, super := newHarness(t)
	p, sess := sessionSetup(t, h, super)
	queued, err := super.createSession(t, &circusv1.CreateSessionRequest{ClientRequestId: "q", ProjectId: p.ProjectId})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := super.send(t, queued.GetSessionId(), "m1", "hello"); err != nil {
		t.Fatal(err)
	}
	h.sched.mu.Lock()
	h.sched.reasons[queued.GetSessionId()] = circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE
	h.sched.reasons[sess.GetSessionId()] = circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL // not queued: not shown
	h.sched.mu.Unlock()
	got := super.getSession(t, queued.GetSessionId())
	if got.GetState() != circusv1.Session_STATE_QUEUED || got.GetQueueReason() != circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE {
		t.Fatalf("queued session %v", got)
	}
	if got := super.getSession(t, sess.GetSessionId()); got.GetQueueReason() != 0 {
		t.Fatalf("idle session %v", got)
	}
	resp, err := super.sessions.ListSessions(t.Context(), connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range resp.Msg.GetSessions() {
		if s.GetSessionId() == queued.GetSessionId() && s.GetQueueReason() != circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE {
			t.Fatalf("listed %v", s)
		}
	}
}

// TestSessionLeaseProvider: GetSession and ListSessions tell the
// provider of the session's lease live at the time of the read, as stored
// (so right after a control-plane restart too), and none once it expired.
func TestSessionLeaseProvider(t *testing.T) {
	h, super := newHarness(t)
	_, sess := sessionSetup(t, h, super)
	id := sess.GetSessionId()
	if got := super.getSession(t, id); got.GetLeaseProviderId() != "" {
		t.Fatalf("without a lease %v", got)
	}
	h.lease(t, id) // expires in an hour
	if got := super.getSession(t, id); got.GetLeaseProviderId() != "lease-provider" {
		t.Fatalf("get %v", got)
	}
	resp, err := super.sessions.ListSessions(t.Context(), connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if got := resp.Msg.GetSessions(); len(got) != 1 || got[0].GetLeaseProviderId() != "lease-provider" {
		t.Fatalf("listed %v", got)
	}
	h.clock.Add(3_600_000)
	if got := super.getSession(t, id); got.GetLeaseProviderId() != "" {
		t.Fatalf("after the lease expired %v", got)
	}
}

func TestListWorkers(t *testing.T) {
	h, super := newHarness(t)
	h.device(t, "d1", "box", "linux") // machine m-d1
	h.device(t, "d2", "attic", "linux")
	h.addWorker(t, localWorker{id: "w-b", machine: "m-d1"})
	h.addWorker(t, localWorker{id: "w-a", machine: "m-none", connectedAt: h.clock.Load() - 100})
	h.addWorker(t, localWorker{id: "w-gone", machine: "m-d1", deleted: true})
	h.addWorker(t, localWorker{id: "w-other", machine: "m-d1", other: true})
	h.mu.Lock()
	h.workers["w-b"] = true
	h.mu.Unlock()
	resp, err := super.machines.ListWorkers(t.Context(), connect.NewRequest(&circusv1.ListWorkersRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	want := []*circusv1.Worker{
		{WorkerId: "w-a", Name: "w-a", LastSeenUnixMs: h.clock.Load() - 100, MachineKey: "m-none"},
		{WorkerId: "w-b", Name: "w-b", Online: true, LastSeenUnixMs: h.clock.Load(), LocalDevices: []string{"box"}, MachineKey: "m-d1"},
	}
	if got := resp.Msg.GetWorkers(); len(got) != len(want) || !proto.Equal(got[0], want[0]) || !proto.Equal(got[1], want[1]) {
		t.Fatalf("workers %v\nwant %v", got, want)
	}
	anon := h.browser(t)
	_, err = anon.machines.ListWorkers(t.Context(), connect.NewRequest(&circusv1.ListWorkersRequest{}))
	wantCode(t, err, connect.CodeUnauthenticated)
}

func TestProviderServiceAuth(t *testing.T) {
	h, super := newHarness(t)
	anon := h.browser(t)
	ctx := t.Context()
	_, err := anon.provs.ListProviders(ctx, connect.NewRequest(&circusv1.ListProvidersRequest{}))
	wantCode(t, err, connect.CodeUnauthenticated)
	_, err = anon.provs.CreateProvider(ctx, connect.NewRequest(&circusv1.CreateProviderRequest{Provider: fakeProvider("x")}))
	wantCode(t, err, connect.CodeUnauthenticated)
	req := connect.NewRequest(&circusv1.CreateProviderRequest{Provider: fakeProvider("x")})
	req.Header().Set("Origin", "https://evil.example")
	_, err = super.provs.CreateProvider(ctx, req)
	wantCode(t, err, connect.CodePermissionDenied)
	list, err := super.provs.ListProviders(context.Background(), connect.NewRequest(&circusv1.ListProvidersRequest{}))
	if err != nil || len(list.Msg.GetProviders()) != 0 {
		t.Fatalf("a refused create wrote: %v, %v", list, err)
	}
}

// TestUpdateSessionModelAnnouncesInterruptedTurn: a broken session can
// have a turn open (the holder started one to repair it); changing its
// model releases the lease, which closes that turn with a
// TURN_INTERRUPTED boundary, and live watchers see it at once.
func TestUpdateSessionModelAnnouncesInterruptedTurn(t *testing.T) {
	h, super := newHarness(t)
	_, sess := sessionSetup(t, h, super)
	id := sess.GetSessionId()
	f := h.lease(t, id)
	ctx := t.Context()
	report := func(r store.TurnReport) {
		t.Helper()
		r.At = h.clock.Load()
		if r.Origin == "" {
			r.Origin = store.TurnFromInput
		}
		if _, err := h.st.ReportTurn(ctx, f, r); err != nil {
			t.Fatal(err)
		}
	}
	report(store.TurnReport{LocalSeq: 1, Phase: store.TurnStarted})
	report(store.TurnReport{LocalSeq: 1, Phase: store.TurnEnded, Outcome: store.TurnCompleted, TranscriptIncomplete: true})
	report(store.TurnReport{LocalSeq: 2, Phase: store.TurnStarted})
	before, err := h.st.GetSession(ctx, id, h.clock.Load())
	if err != nil || before.State != store.SessionBroken {
		t.Fatalf("session %+v, %v", before, err)
	}
	stream, _ := super.watch(t, id, uint64(before.LastEventSeq))
	if _, err := super.sessions.UpdateSession(ctx, connect.NewRequest(&circusv1.UpdateSessionRequest{SessionId: id, Model: proto.String("opus")})); err != nil {
		t.Fatal(err)
	}
	after, err := h.st.GetSession(ctx, id, h.clock.Load())
	if err != nil || after.LastEventSeq <= before.LastEventSeq {
		t.Fatalf("no boundary recorded: %+v, %v", after, err)
	}
	collect(t, stream, after.LastEventSeq)
}

// TestSessionWorkerDisconnected: GetSession and ListSessions carry the
// scheduler's disconnect time of the session's lease holder, whatever the
// session's state, and zero for a session it does not mark.
func TestSessionWorkerDisconnected(t *testing.T) {
	h, super := newHarness(t)
	_, sess := sessionSetup(t, h, super)
	h.sched.mu.Lock()
	h.sched.gone[sess.GetSessionId()] = 1234
	h.sched.mu.Unlock()
	if got := super.getSession(t, sess.GetSessionId()); got.GetWorkerDisconnectedAtUnixMs() != 1234 {
		t.Fatalf("session %v, want disconnected at 1234", got)
	}
	resp, err := super.sessions.ListSessions(t.Context(), connect.NewRequest(&circusv1.ListSessionsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, s := range resp.Msg.GetSessions() {
		found = found || s.GetSessionId() == sess.GetSessionId()
		if want := h.sched.gone[s.GetSessionId()]; s.GetWorkerDisconnectedAtUnixMs() != want {
			t.Fatalf("listed %v, want disconnected at %d", s, want)
		}
	}
	if !found {
		t.Fatal("session not listed")
	}
	h.sched.mu.Lock()
	delete(h.sched.gone, sess.GetSessionId())
	h.sched.mu.Unlock()
	if got := super.getSession(t, sess.GetSessionId()); got.GetWorkerDisconnectedAtUnixMs() != 0 {
		t.Fatalf("cleared session %v", got)
	}
}
