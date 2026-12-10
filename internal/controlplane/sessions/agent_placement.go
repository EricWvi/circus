package sessions

import (
	"context"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// AgentModel identifies one model in a new agent's catalog.
type AgentModel struct {
	Kind   store.AgentKind
	Model  string
	Effort string
}

// AgentPlacement describes the chosen provider and worker, or the provider
// whose quota becomes available first if all usable providers are exhausted.
type AgentPlacement struct {
	ProviderID string
	WorkerID   string
	ResetsAt   int64
	Local      bool
}

// PreviewAgentPlacements evaluates new agents of parent without reserving
// capacity or changing offers. Both creation and usage use this placement.
func (s *Service) PreviewAgentPlacements(ctx context.Context, tx store.Ops, parent store.Session, ps []store.Provider, models []AgentModel, now int64) ([]AgentPlacement, error) {
	out := make([]AgentPlacement, len(models))
	if len(models) == 0 {
		return out, nil
	}
	workers, err := localWorkers(ctx, tx, parent.UserID, parent.DefaultDeviceID)
	if err != nil {
		return nil, err
	}
	g := gate{providers: s.providerFacts(parent.UserID, ps), localWorkers: workers}
	s.mu.Lock()
	defer s.unlock()
	for i, model := range models {
		child := store.Session{UserID: parent.UserID, DefaultDeviceID: parent.DefaultDeviceID,
			Agent: model.Kind, Model: model.Model, Effort: model.Effort}
		p := s.pick(child, g.forModel(model.Model, now), nil, now, true)
		if p.conn != nil {
			out[i] = AgentPlacement{ProviderID: p.provider, WorkerID: p.conn.workerID, Local: p.local}
		} else if p.reason == circusv1.QueueReason_QUEUE_REASON_QUOTA_EXHAUSTED {
			out[i] = AgentPlacement{ProviderID: p.provider, ResetsAt: p.resetsAt, Local: p.local}
		}
	}
	return out, nil
}
