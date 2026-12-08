package sessions

import (
	"context"
	"errors"
	"slices"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
)

func (c *Conn) kickSender() {
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

func (c *Conn) codexDiscovery(ctx context.Context) (*pb.WorkerEvent, error) {
	s := c.s
	s.mu.Lock()
	a, _ := s.agents[c.workerID].agents.Get(store.AgentCodex)
	capable := s.codexCurrent(c) && a.Status.State != ""
	s.unlock()
	if !capable {
		return nil, nil
	}
	ctx, cancel := storeCtx(ctx)
	defer cancel()
	ps, err := s.cfg.Store.ListProviders(ctx, c.userID, s.nowMs())
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.unlock()
	a, _ = s.agents[c.workerID].agents.Get(store.AgentCodex)
	if !s.codexCurrent(c) || a.Status.State == "" {
		return nil, nil
	}
	out := &pb.WorkerEvent_CodexProviders{}
	for _, p := range ps {
		if p.Kind == store.ProviderKindCodex && (p.CodexWorkerID == c.workerID || p.ID == a.ProviderID && p.CodexWorkerID == "") {
			out.ProviderIds = append(out.ProviderIds, p.ID)
		}
	}
	return &pb.WorkerEvent{Event: &pb.WorkerEvent_CodexProviders_{CodexProviders: out}}, nil
}

// codexProviderAccess checks the worker-level contract in its store snapshot.
// The connection's attachment is checked independently of its cached wishes.
func (c *Conn) codexProviderAccess(ctx context.Context, tx store.Ops, id string, now int64) (store.Provider, error) {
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
	if p.Kind != store.ProviderKindCodex || p.CodexWorkerID != "" && p.CodexWorkerID != c.workerID {
		return p, store.ErrProviderUnavailable
	}
	agents, err := tx.ListWorkerAgents(ctx, c.workerID)
	if err != nil {
		return p, err
	}
	a, _ := agents.Get(store.AgentCodex)
	if !a.Status.Runs() {
		return p, store.ErrProviderUnavailable
	}
	if p.CodexWorkerID != "" || a.ProviderID == p.ID {
		return p, nil
	}
	held, err := tx.WorkerUsesProvider(ctx, c.workerID, p.ID, now)
	if err == nil && !held {
		err = store.ErrProviderUnavailable
	}
	return p, err
}

func (c *Conn) CodexLaunchEnv(r *pb.GetLaunchEnv) ReadFunc {
	return plain(func(ctx context.Context) *pb.SessionReply {
		id := r.GetProviderId()
		if store.CheckID("provider id", id) != nil {
			return invalidReply("invalid provider id")
		}
		var p store.Provider
		err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
			var err error
			p, err = c.codexProviderAccess(ctx, tx, id, c.s.nowMs())
			return err
		})
		switch {
		case errors.Is(err, store.ErrProviderUnavailable):
			return rejected(pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "the worker cannot use this provider")
		case err != nil:
			return rejected(pb.SessionReply_Rejected_CODE_STORE_UNAVAILABLE, "store unavailable; retry")
		}
		return c.providerLaunchEnv(p)
	})
}

func (c *Conn) providerLaunchEnv(p store.Provider) *pb.SessionReply {
	secrets, err := c.s.cfg.Secrets.OpenProvider(p)
	if err != nil {
		return rejected(pb.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "the provider's secrets cannot be decrypted")
	}
	env := &pb.SessionReply_LaunchEnv{ProviderId: p.ID}
	if p.Kind == store.ProviderKindCodex {
		env.ProviderUpdatedAtUnixMs = p.UpdatedAt
		if p.Credential == store.ProviderCredentialCodexAPIKey {
			env.CodexApiKey = &secrets.Key
		}
	} else {
		for _, v := range providers.LaunchEnv(p, secrets) {
			env.Env = append(env.Env, &pb.SessionReply_LaunchEnv_Var{Name: v.Name, Value: v.Value})
		}
	}
	return &pb.SessionReply{Result: &pb.SessionReply_LaunchEnv_{LaunchEnv: env}}
}

// ReportCodexProvider applies observations on the connection's receive path
// so neither a report nor an account update can overtake the other.
func (c *Conn) ReportCodexProvider(ctx context.Context, r *pb.CodexProviderReport) {
	id, now := r.GetProviderId(), c.s.nowMs()
	if store.CheckID("provider id", id) != nil || r.GetProviderUpdatedAtUnixMs() <= 0 {
		return
	}
	report := store.CodexProviderReport{ConnID: c.id, CatalogAt: now}
	if r.GetCatalog() != nil {
		report.Catalog = providers.StoreCodexCatalog(r.GetCatalog())
	}
	if r.GetAccount() != nil {
		report.Account = providers.StoreCodexAccount(r.GetAccount())
	}
	if r.GetUsage() != nil {
		usage, err := providers.StoreUsage(&pb.ProviderUsage{ObservedAtUnixMs: now, Windows: r.GetUsage().GetWindows()})
		if err != nil {
			return
		}
		report.Usage = &usage
	}
	var changed bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		p, err := c.codexProviderAccess(ctx, tx, id, now)
		if err != nil || p.UpdatedAt != r.GetProviderUpdatedAtUnixMs() || !c.s.readable(p) {
			return err
		}
		c.s.mu.Lock()
		defer c.s.unlock()
		if !c.s.codexCurrent(c) {
			return nil
		}
		if c.s.codexLogouts[p.ID] != nil {
			report.ConnID = ""
		}
		changed, err = tx.SetCodexProviderReport(ctx, p, report)
		return err
	})
	if err == nil && changed && (report.Catalog != nil || report.Account != nil) {
		c.s.codexProviderChanged(c.userID)
	}
}

// ProviderOnline checks attached workers without considering lease capacity.
// Codex candidates are on the default device's machine.
func (s *Service) ProviderOnline(p store.Provider, workers []store.Identity) bool {
	if !s.readable(p) {
		return false
	}
	s.mu.Lock()
	defer s.unlock()
	if p.Kind != store.ProviderKindCodex {
		for _, c := range s.conns {
			if s.attached(c) && slices.Contains(p.WorkerIDs, c.workerID) && s.runsAgent(c.workerID, store.AgentKind(p.Kind)) {
				return true
			}
		}
		return false
	}
	for _, w := range workers {
		c := s.codexWorker(w.ID)
		if c != nil && slices.Contains(p.WorkerIDs, w.ID) && s.runsAgent(w.ID, store.AgentCodex) &&
			s.codexAccountAvailable(c, p) {
			return true
		}
	}
	return false
}

func (s *Service) codexAccountAvailable(c *Conn, p store.Provider) bool {
	return s.codexCurrent(c) && (p.Credential != store.ProviderCredentialCodexChatGPT ||
		p.CodexWorkerID == c.workerID && p.CodexAccount.State == store.CodexLoggedIn && p.CodexAccountConnID == c.id && s.codexLogouts[p.ID] == nil)
}

func (c *Conn) codexLeaseAvailable(p store.Provider, sess store.Session) bool {
	c.s.mu.Lock()
	defer c.s.unlock()
	return p.Kind == store.ProviderKindCodex && p.Offers(sess.Model) && p.OffersEffort(sess.Model, sess.Effort) &&
		c.s.codexAccountAvailable(c, p)
}
