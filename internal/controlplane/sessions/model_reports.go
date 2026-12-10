package sessions

import (
	"context"
	"slices"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
)

// ReportModels validates and queues a one-way report without waiting for the store.
func (c *Conn) ReportModels(ctx context.Context, rid uint64, r *pb.ModelsReport) {
	if reason := c.receiveModelsReport(rid, r); reason != "" {
		c.s.log.DebugContext(ctx, "models report dropped", "provider_id", r.GetProviderId(), "reason", reason)
	}
}

func (c *Conn) receiveModelsReport(rid uint64, r *pb.ModelsReport) string {
	w := &c.s.reports
	w.mu.Lock()
	defer w.mu.Unlock()
	at := w.stamp(c.s.nowMs())
	id, config, version := r.GetProviderId(), r.GetProviderUpdatedAtUnixMs(), r.GetAgentVersion()
	if rid != 0 || store.CheckID("provider id", id) != nil || config <= 0 ||
		len(version) > store.MaxAgentVersionBytes || !utf8.ValidString(version) || len(r.GetModels()) > store.MaxOfferedModels {
		return "invalid model report"
	}
	c.s.mu.Lock()
	if !c.s.codexCurrent(c) {
		c.s.unlock()
		return "not the worker's current attachment"
	}
	kind := c.modelReportProviderKind(id)
	if kind == "" {
		c.s.unlock()
		return "the worker cannot use this provider"
	}
	pending := w.models[c.workerID]
	for id := range pending {
		if c.modelReportProviderKind(id) == "" {
			delete(pending, id)
		}
	}
	c.s.unlock()
	if previous := pending[id]; previous.config > config {
		return "older provider configuration"
	}
	models := providers.StoreModels(r.GetModels())
	if err := store.CheckOfferedModels(kind, models); err != nil {
		return err.Error()
	}
	if pending == nil {
		pending = make(map[string]pendingModelsReport)
		w.models[c.workerID] = pending
	}
	pending[id] = pendingModelsReport{conn: c, config: config, at: at, version: version, models: models}
	w.ready()
	return ""
}

// modelReportProviderKind checks the latest advertisement and the current
// choices of the worker's installed agents. The caller holds s.mu.
func (c *Conn) modelReportProviderKind(id string) store.ProviderKind {
	if kind := c.advertisedModelProviders[id]; kind != "" {
		return kind
	}
	agents := c.s.agents[c.workerID].agents
	for _, a := range agents.Agents {
		if a.ProviderID == id && a.Status.Runs() {
			return store.ProviderKind(a.Agent)
		}
	}
	return ""
}

func equalOfferedModel(a, b store.OfferedModel) bool {
	return a.ModelID == b.ModelID && a.DisplayName == b.DisplayName && a.DefaultEffort == b.DefaultEffort &&
		a.IsDefault == b.IsDefault && slices.Equal(a.SupportedEfforts, b.SupportedEfforts) && slices.Equal(a.ServiceTiers, b.ServiceTiers)
}

func (c *Conn) applyModelsReport(ctx context.Context, providerID string, r pendingModelsReport) {
	s := c.s
	var stored, modelsChanged, notify bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		p, err := c.workerProviderAccess(ctx, tx, providerID, r.at, false)
		if err != nil {
			return err
		}
		if p.UpdatedAt != r.config {
			return store.ErrProviderStale
		}
		var previous store.WorkerModels
		for _, row := range p.WorkerModels {
			if row.WorkerID == c.workerID {
				previous = row
				break
			}
		}
		modelsChanged = !slices.EqualFunc(previous.Models, r.models, equalOfferedModel)
		notify = modelsChanged || previous.AgentVersion != r.version || previous.WorkerID == ""
		s.mu.Lock()
		defer s.unlock()
		if !s.codexCurrent(c) {
			return store.ErrProviderUnavailable
		}
		stored, err = tx.SetWorkerProviderModels(ctx, c.workerID, providerID, r.config, r.version, r.models, r.at)
		return err
	})
	if err != nil {
		s.log.DebugContext(ctx, "models report dropped", "provider_id", providerID, "worker_id", c.workerID, "error", err)
		return
	}
	if !stored {
		s.log.DebugContext(ctx, "older models report dropped", "provider_id", providerID, "worker_id", c.workerID)
		return
	}
	s.mu.Lock()
	defer s.unlock()
	if modelsChanged {
		s.provEpoch++
		s.scanUsers(c.userID)
	}
	if notify {
		if current := s.codexWorker(c.workerID); current != nil {
			current.providersWantedDue = true
			current.kickSender()
		}
	}
}
