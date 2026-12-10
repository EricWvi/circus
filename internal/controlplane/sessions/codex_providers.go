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

func (c *Conn) WorkerLaunchEnv(r *pb.GetLaunchEnv) ReadFunc {
	return plain(func(ctx context.Context) *pb.SessionReply {
		id := r.GetProviderId()
		if store.CheckID("provider id", id) != nil {
			return invalidReply("invalid provider id")
		}
		var p store.Provider
		err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
			var err error
			p, err = c.workerProviderAccess(ctx, tx, id, c.s.nowMs(), true)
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
	env := &pb.SessionReply_LaunchEnv{ProviderId: p.ID, ProviderUpdatedAtUnixMs: p.UpdatedAt}
	if p.Kind == store.ProviderKindCodex {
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
	report := store.CodexProviderReport{ConnID: c.id}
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
		p, err := c.workerProviderAccess(ctx, tx, id, now, true)
		if err != nil || p.Kind != store.ProviderKindCodex || p.UpdatedAt != r.GetProviderUpdatedAtUnixMs() || !c.s.readable(p) {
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
	if err == nil && changed && report.Account != nil {
		c.s.codexProviderChanged(c.userID)
	}
}

// ProviderOnline checks attached workers without considering lease capacity.
func (s *Service) ProviderOnline(p store.Provider) bool {
	if !s.readable(p) {
		return false
	}
	s.mu.Lock()
	defer s.unlock()
	for _, c := range s.conns {
		if s.attached(c) && slices.Contains(p.WorkerIDs, c.workerID) && s.runsAgent(c.workerID, store.AgentKind(p.Kind)) &&
			(p.Kind != store.ProviderKindCodex || s.codexAccountAvailable(c, p)) {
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
	return p.Kind == store.ProviderKindCodex && p.OffersOn(c.workerID, sess.Model, sess.Effort) &&
		c.s.codexAccountAvailable(c, p)
}
