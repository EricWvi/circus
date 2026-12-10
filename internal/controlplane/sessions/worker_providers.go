package sessions

import (
	"context"
	"errors"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
)

func (c *Conn) wantsProvider(agents store.WorkerAgents, p store.Provider) bool {
	a, _ := agents.Get(store.AgentKind(p.Kind))
	if p.CodexWorkerID != "" {
		return p.CodexWorkerID == c.workerID && a.Status.State != ""
	}
	return a.Status.Runs() && a.ProviderID == p.ID
}

func (c *Conn) providersWanted(ctx context.Context) (*pb.WorkerEvent, error) {
	s := c.s
	ctx, cancel := storeCtx(ctx)
	defer cancel()
	ps, err := s.cfg.Store.ListProviders(ctx, c.userID, s.nowMs())
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.unlock()
	if !s.codexCurrent(c) {
		return nil, nil
	}
	out := &pb.WorkerEvent_ProvidersWanted{}
	agents := s.agents[c.workerID].agents
	for _, p := range ps {
		if !c.wantsProvider(agents, p) {
			continue
		}
		want := &pb.WorkerEvent_ProvidersWanted_Want{
			ProviderId: p.ID, Kind: providers.ProtoKind(p.Kind), ProviderUpdatedAtUnixMs: p.UpdatedAt,
		}
		for _, w := range p.WorkerModels {
			if w.WorkerID == c.workerID {
				want.ReportedAgentVersion = w.AgentVersion
				break
			}
		}
		out.Providers = append(out.Providers, want)
	}
	return &pb.WorkerEvent{Event: &pb.WorkerEvent_ProvidersWanted_{ProvidersWanted: out}}, nil
}

// rememberProvidersWanted records the exact list about to be sent. A worker
// can respond before send returns, even if the agents view has since changed.
func (c *Conn) rememberProvidersWanted(wanted *pb.WorkerEvent_ProvidersWanted) bool {
	advertised := make(map[string]store.ProviderKind, len(wanted.GetProviders()))
	for _, p := range wanted.GetProviders() {
		switch p.GetKind() {
		case pb.Provider_KIND_CLAUDE_CODE:
			advertised[p.GetProviderId()] = store.ProviderKindClaudeCode
		case pb.Provider_KIND_CODEX:
			advertised[p.GetProviderId()] = store.ProviderKindCodex
		}
	}
	s := c.s
	s.mu.Lock()
	defer s.unlock()
	if !s.codexCurrent(c) {
		return false
	}
	c.advertisedModelProviders = advertised
	return true
}

// workerProviderAccess checks permissions against the store snapshot.
// A Codex lease can still fetch its configuration after a change in assignment.
func (c *Conn) workerProviderAccess(ctx context.Context, tx store.Ops, id string, now int64, allowHeldCodex bool) (store.Provider, error) {
	s := c.s
	s.mu.Lock()
	current := s.codexCurrent(c)
	s.unlock()
	if !current {
		return store.Provider{}, store.ErrProviderUnavailable
	}
	p, err := tx.GetProvider(ctx, c.userID, id, now)
	if errors.Is(err, store.ErrNotFound) {
		return p, store.ErrProviderUnavailable
	}
	if err != nil {
		return p, err
	}
	agents, err := tx.ListWorkerAgents(ctx, c.workerID)
	if err != nil {
		return p, err
	}
	a, _ := agents.Get(store.AgentKind(p.Kind))
	if !a.Status.Runs() {
		return p, store.ErrProviderUnavailable
	}
	if c.wantsProvider(agents, p) {
		return p, nil
	}
	if allowHeldCodex && p.Kind == store.ProviderKindCodex && p.CodexWorkerID == "" {
		held, err := tx.WorkerUsesProvider(ctx, c.workerID, p.ID, now)
		if held || err != nil {
			return p, err
		}
	}
	return p, store.ErrProviderUnavailable
}
