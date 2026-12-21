package sessions

import (
	"context"
	"slices"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// AgentModel identifies the kind, model and effort a new session needs.
type AgentModel struct {
	Kind   store.AgentKind
	Model  string
	Effort string
	Speed  string
}

func selectionOf(s store.Session) AgentModel {
	return AgentModel{Kind: s.Agent, Model: s.Model, Effort: s.Effort, Speed: s.Speed}
}

// SessionPlacement describes the chosen provider and worker, or the provider
// whose quota becomes available first if all usable providers are exhausted.
type SessionPlacement struct {
	ProviderID string
	WorkerID   string
	ResetsAt   int64
	Local      bool
}

// PreviewSessionPlacements chooses the initial mode of unpinned sessions
// without reserving capacity or changing offers. Agent usage uses it too.
func (s *Service) PreviewSessionPlacements(ctx context.Context, tx store.Ops, userID, deviceID string, ps []store.Provider, models []AgentModel, now int64) ([]SessionPlacement, error) {
	out := make([]SessionPlacement, len(models))
	if len(models) == 0 {
		return out, nil
	}
	device, err := localDevice(ctx, tx, deviceID)
	if err != nil {
		return nil, err
	}
	hosts := s.Hosts(userID)
	g := gate{providers: s.providerFacts(userID, ps)}
	s.mu.Lock()
	defer s.unlock()
	for i, model := range models {
		sess := store.Session{UserID: userID, DeviceID: deviceID,
			Agent: model.Kind, Model: model.Model, Effort: model.Effort, Speed: model.Speed}
		out[i] = s.previewPlacement(sess, g.forModel(model.Model, now), hosts, device)
	}
	return out, nil
}

// previewPlacement takes the worker local to the device (hosts.Local)
// when it is a healthy candidate, else ranks all candidates with quota.
// If all candidates are exhausted, it preserves locality when the local
// worker can run after the reset. s.mu held.
func (s *Service) previewPlacement(sess store.Session, g gate, hosts Hosts, device Device) SessionPlacement {
	remoteAvailable := s.deviceAvailable(sess)
	var best, healthyLocal *Conn
	var bestID, healthyID string
	var exhausted SessionPlacement
	for _, c := range s.conns {
		local := hosts.Local(c.workerID, device)
		if (!local && !remoteAvailable) || !s.canPlace(c, sess, g) {
			continue
		}
		reason, id := s.workerReason(c.workerID, sess, g, nil, true)
		p := g.providers[id]
		if !slices.Contains(p.provider.WorkerIDs, c.workerID) {
			continue
		}
		switch reason {
		case circusv1.QueueReason_QUEUE_REASON_UNSPECIFIED:
			if best == nil || prefersConnection(c, best, id, bestID, affinity{}, g) {
				best, bestID = c, id
			}
			if local && p.quota.HealthyForLocalPlacement() {
				healthyLocal, healthyID = c, id
			}
		case circusv1.QueueReason_QUEUE_REASON_QUOTA_EXHAUSTED:
			at := p.quota.ResetsAt
			if exhausted.ResetsAt == 0 || at < exhausted.ResetsAt || at == exhausted.ResetsAt && id < exhausted.ProviderID {
				exhausted.ProviderID, exhausted.ResetsAt = id, at
			}
			exhausted.Local = exhausted.Local || local
		}
	}
	if healthyLocal != nil {
		return SessionPlacement{ProviderID: healthyID, WorkerID: healthyLocal.workerID, Local: true}
	}
	if best != nil {
		return SessionPlacement{ProviderID: bestID, WorkerID: best.workerID, Local: hosts.Local(best.workerID, device)}
	}
	return exhausted
}
