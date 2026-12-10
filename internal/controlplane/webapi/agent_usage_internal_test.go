package webapi

import (
	"context"
	"testing"

	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

type usageStore struct {
	store.Store
	providers   []store.Provider
	deviceReads int
}

func (s *usageStore) ListProviders(context.Context, string, int64) ([]store.Provider, error) {
	return s.providers, nil
}

func (s *usageStore) GetIdentity(context.Context, store.PrincipalKind, string) (store.Identity, error) {
	s.deviceReads++
	return store.Identity{}, store.ErrNotFound
}

func TestAgentUsageWithoutDeviceLookup(t *testing.T) {
	st := &usageStore{providers: []store.Provider{{ID: "claude", Kind: store.ProviderKindClaudeCode}}}
	scheduler, err := sessions.New(sessions.Config{Store: st, Bus: sessions.NewBus(sessions.BusOptions{}), InstanceID: "usage-test"})
	if err != nil {
		t.Fatal(err)
	}
	a := NewAgentService(AgentConfig{Sessions: scheduler})
	parent := store.Session{DefaultDeviceID: "missing"}
	reply, err := a.agentUsage(t.Context(), st, parent, nil, 1, 1, 1<<20)
	if entries := reply.GetUsage().GetEntries(); err != nil || len(entries) != 0 || st.deviceReads != 0 {
		t.Fatalf("Claude usage = %v, %v, with %d device lookups", reply, err, st.deviceReads)
	}
	// Providers without live model reports add no entries.
	st.providers = append(st.providers, store.Provider{ID: "codex", Kind: store.ProviderKindCodex})
	reply, err = a.agentUsage(t.Context(), st, parent, nil, 1, 1, 1<<20)
	if entries := reply.GetUsage().GetEntries(); err != nil || len(entries) != 0 || st.deviceReads != 0 {
		t.Fatalf("mixed usage = %v, %v, with %d device lookups", reply, err, st.deviceReads)
	}
}
