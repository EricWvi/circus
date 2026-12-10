package webapi

import (
	"context"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

type codexPlacementOps struct {
	store.Ops
	workers map[string]store.Identity
	agents  map[string]store.WorkerAgents
}

func (o codexPlacementOps) GetIdentity(_ context.Context, _ store.PrincipalKind, id string) (store.Identity, error) {
	identity, ok := o.workers[id]
	if !ok {
		return store.Identity{}, store.ErrNotFound
	}
	return identity, nil
}

func (o codexPlacementOps) ListMachineWorkers(_ context.Context, user, machine string) ([]store.Identity, error) {
	var workers []store.Identity
	for _, w := range o.workers {
		if w.UserID == user && w.MachineID == machine && w.DeletedAt == 0 {
			workers = append(workers, w)
		}
	}
	return workers, nil
}

func (o codexPlacementOps) ListWorkerAgents(_ context.Context, id string) (store.WorkerAgents, error) {
	return o.agents[id], nil
}

func TestCodexAgentPlacement(t *testing.T) {
	device := store.Identity{ID: "device", UserID: "owner", MachineID: "desk"}
	installed := func(provider string) store.WorkerAgents {
		return store.WorkerAgents{Agents: []store.WorkerAgent{{
			Agent: store.AgentCodex, Wanted: true, ProviderID: provider,
			Status: store.AgentStatus{Agent: store.AgentCodex, State: store.AgentInstalled, InstalledVersion: "1", TargetVersion: "1"},
		}}}
	}
	ops := codexPlacementOps{workers: map[string]store.Identity{
		"near":    {ID: "near", UserID: "owner", MachineID: "desk"},
		"far":     {ID: "far", UserID: "owner", MachineID: "elsewhere"},
		"foreign": {ID: "foreign", UserID: "someone-else", MachineID: "desk"},
	}, agents: map[string]store.WorkerAgents{
		"near": installed("local-api"), "far": installed("remote-api"), "foreign": installed("remote-api"),
	}}

	for _, tc := range []struct {
		provider, bound, effort string
		local                   bool
	}{
		{"local-api", "", "low", true},
		{"local-api", "", "high", false},
		{"remote-api", "", "low", false},
		{"chatgpt-near", "near", "low", true},
		{"chatgpt-far", "far", "low", false},
		{"chatgpt-foreign", "foreign", "low", false},
	} {
		t.Run(tc.provider+"/"+tc.effort, func(t *testing.T) {
			p := store.Provider{ID: tc.provider, Kind: store.ProviderKindCodex, Credential: store.ProviderCredentialCodexAPIKey}
			if tc.bound != "" {
				p.Credential, p.CodexWorkerID = store.ProviderCredentialCodexChatGPT, tc.bound
			}
			for _, worker := range []string{"near", "far", "foreign"} {
				p.WorkerModels = append(p.WorkerModels, store.WorkerModels{
					WorkerID: worker, Models: []store.OfferedModel{{ModelID: "model", SupportedEfforts: []string{"low"}}},
				})
			}
			if local, err := placeCodexAgent(t.Context(), ops, device, p, "model", tc.effort); err != nil || local != tc.local {
				t.Fatalf("local = %t, error = %v, want local = %t", local, err, tc.local)
			}
		})
	}
}
