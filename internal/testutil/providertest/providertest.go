// Package providertest gives a test user's workers a Claude Code provider
// through the Web API, so their sessions can run: a worker runs no session
// without a provider for its agent, and a session runs only with a model
// that provider offers.
package providertest

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
)

// Model is the model the provider of Use offers (as its sonnet model), the
// one test sessions choose.
const Model = "claude-sonnet-4-6"

// Providers creates providers: a ProviderService client or handler.
type Providers interface {
	CreateProvider(context.Context, *connect.Request[pb.CreateProviderRequest]) (*connect.Response[pb.CreateProviderResponse], error)
}

// Machines sets a worker's agent provider: a MachineService client or
// handler.
type Machines interface {
	SetWorkerAgentProvider(context.Context, *connect.Request[pb.SetWorkerAgentProviderRequest]) (*connect.Response[pb.SetWorkerAgentProviderResponse], error)
}

// Spec is a provider that offers Model, with key as its API key.
func Spec(name, key string) *pb.Provider {
	return &pb.Provider{Name: name, Kind: pb.Provider_KIND_CLAUDE_CODE,
		Credential: &pb.Provider_Api{Api: &pb.Provider_ApiEndpoint{Scheme: pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, Key: key, SonnetModel: Model}}}
}

// Use creates a provider named name that offers Model and chooses it for
// the Claude Code of each worker, and returns its id. ctx carries the
// caller's authentication where providers and machines need it.
func Use(ctx context.Context, t testing.TB, providers Providers, machines Machines, name string, workerIDs ...string) string {
	t.Helper()
	created, err := providers.CreateProvider(ctx, connect.NewRequest(&pb.CreateProviderRequest{Provider: Spec(name, "sk-test-key")}))
	if err != nil {
		t.Fatalf("create provider %s: %v", name, err)
	}
	id := created.Msg.GetProvider().GetProviderId()
	for _, w := range workerIDs {
		Choose(ctx, t, machines, w, id)
	}
	return id
}

// Choose chooses provider id for the Claude Code of worker.
func Choose(ctx context.Context, t testing.TB, machines Machines, worker, id string) {
	t.Helper()
	if _, err := machines.SetWorkerAgentProvider(ctx, connect.NewRequest(&pb.SetWorkerAgentProviderRequest{
		WorkerId: worker, Agent: pb.AgentKind_AGENT_KIND_CLAUDE_CODE, ProviderId: id,
	})); err != nil {
		t.Fatalf("choose provider %s for worker %s: %v", id, worker, err)
	}
}

// Config is a session config choosing Model.
func Config() *pb.SessionConfig { return &pb.SessionConfig{Model: Model} }

// Stored writes a provider of user that offers Model, sealed with box
// (NewBox's when nil), straight to st and chooses it for the Claude Code
// of each worker, for tests that run without the Web API; it returns the
// provider's id.
func Stored(ctx context.Context, t testing.TB, st store.Ops, box *providers.Box, user string, workerIDs ...string) string {
	t.Helper()
	if box == nil {
		box = NewBox(t)
	}
	id := "test-provider-" + user
	now := time.Now().UnixMilli()
	p, err := st.GetProvider(ctx, user, id, now)
	if err != nil {
		sealed, err := box.Seal(id, providers.Secrets{Key: "sk-test-key"})
		if err != nil {
			t.Fatal(err)
		}
		p, err = st.CreateProvider(ctx, store.Provider{ID: id, UserID: user, Name: "Test provider", Kind: store.ProviderKindClaudeCode,
			Credential: store.ProviderCredentialAPI, Scheme: store.ProviderSchemeXAPIKey, SonnetModel: Model, Secrets: sealed, CreatedAt: now, UpdatedAt: now})
		if err != nil {
			t.Fatalf("store provider: %v", err)
		}
	}
	for _, w := range workerIDs {
		if _, err := st.SetWorkerAgentProvider(ctx, user, w, store.AgentClaudeCode, id); err != nil {
			t.Fatalf("choose provider for worker %s: %v", w, err)
		}
		if ok, err := st.SetWorkerProviderModels(ctx, w, id, p.UpdatedAt, "test", []store.OfferedModel{{ModelID: Model, SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts}}, now); err != nil || !ok {
			t.Fatalf("report models for worker %s: stored %v, error %v", w, ok, err)
		}
	}
	return id
}

// NewBox is a provider box with an all-zero test key.
func NewBox(t testing.TB) *providers.Box {
	t.Helper()
	box, err := providers.NewBox(make([]byte, providers.KeyBytes))
	if err != nil {
		t.Fatal(err)
	}
	return box
}

// Report records a model observation for a scripted worker.
func Report(ctx context.Context, t testing.TB, st store.Ops, user, worker, provider, model string) {
	t.Helper()
	now := time.Now().UnixMilli()
	p, err := st.GetProvider(ctx, user, provider, now)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := st.SetWorkerProviderModels(ctx, worker, provider, p.UpdatedAt, "test", []store.OfferedModel{{ModelID: model, SupportedSpeeds: []string{"fast"}, SupportedEfforts: store.Efforts}}, now); err != nil || !ok {
		t.Fatalf("report models for worker %s: stored %v, error %v", worker, ok, err)
	}
}
