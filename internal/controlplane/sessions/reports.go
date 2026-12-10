package sessions

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"math"
	"slices"
	"sync"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/store"
)

// Provider reports (worker_link ProviderReport): one-way telemetry a
// holder sends about its lease's provider. The receive loop only checks
// and converts a report and hands it to the service's one background
// writer; nothing waits for the store on its account and no operation
// slot or read permit is taken.
//
// Usage reports are coalesced by provider and session. Each batch uses the
// latest valid account snapshot and merges model windows in receipt order.
// Model reports are coalesced by worker and provider.

type reportLease struct {
	session            string
	epoch              int64
	worker, boot, conn string
	user               string
}

type scopedObservation struct {
	window store.UsageWindow
	order  uint64
}

type usagePart struct {
	order   uint64
	lease   reportLease
	at      int64
	account []store.UsageWindow
	scoped  []scopedObservation
}

type pendingModelsReport struct {
	conn       *Conn
	config, at int64
	version    string
	models     []store.OfferedModel
}

type reportWriter struct {
	// Break ties between reports received within the same millisecond.
	order     uint64
	lastStamp int64
	mu        sync.Mutex
	usage     map[string]map[string]*usagePart
	models    map[string]map[string]pendingModelsReport
	wake      chan struct{}
}

func newReportWriter() reportWriter {
	return reportWriter{
		usage:  make(map[string]map[string]*usagePart),
		models: make(map[string]map[string]pendingModelsReport),
		wake:   make(chan struct{}, 1),
	}
}

func (w *reportWriter) ready() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *reportWriter) stamp(at int64) int64 {
	w.lastStamp = max(at, w.lastStamp)
	return w.lastStamp
}

func (w *reportWriter) take() (map[string]map[string]*usagePart, map[string]map[string]pendingModelsReport) {
	w.mu.Lock()
	defer w.mu.Unlock()
	usage, models := w.usage, w.models
	w.usage = make(map[string]map[string]*usagePart)
	w.models = make(map[string]map[string]pendingModelsReport)
	return usage, models
}

// Report takes a ProviderReport from the connection's receive loop: a
// report it cannot use (invalid content, an unknown session, a lease that
// is not this connection's current one at session_id/epoch) is dropped
// and logged at debug; the others go to the background writer. It never
// blocks on the store.
func (c *Conn) Report(r *circusv1.ProviderReport) {
	if reason := c.receiveReport(r); reason != "" {
		c.s.log.LogAttrs(context.Background(), slog.LevelDebug, "provider report dropped",
			slog.String("session_id", r.GetSessionId()), slog.String("reason", reason))
	}
}

func (c *Conn) receiveReport(r *circusv1.ProviderReport) string {
	s := c.s
	id := r.GetSessionId()
	// Stamp and enqueue in one receive order across all connections. The
	// writer never does I/O while holding this mutex.
	w := &s.reports
	w.mu.Lock()
	defer w.mu.Unlock()
	at := w.stamp(s.nowMs())
	w.order++
	switch {
	case c.bootID == "" || !identifier.Valid(id, false) || r.GetEpoch() == 0 || r.GetEpoch() > math.MaxInt64:
		return "invalid session id or epoch"
	case r.GetUsage() == nil:
		return "missing usage"
	}
	lease := reportLease{session: id, epoch: int64(r.GetEpoch()), worker: c.workerID, boot: c.bootID, conn: c.id, user: c.userID}
	usage, err := providers.StoreUsage(&circusv1.ProviderUsage{ObservedAtUnixMs: at, Windows: r.GetUsage().GetWindows()})
	if err != nil {
		return err.Error()
	}
	if err := store.CheckClaudeUsage(usage); err != nil {
		return err.Error()
	}
	s.mu.Lock()
	e := s.entries[id]
	current := e != nil && e.holder.epoch == lease.epoch && e.holder.conn == c.id && e.holder.provider != ""
	provider := ""
	if current {
		provider = e.holder.provider
	}
	s.unlock()
	if !current {
		return "not this connection's current lease"
	}
	if w.usage[provider] == nil {
		w.usage[provider] = make(map[string]*usagePart)
	}
	part := &usagePart{lease: lease, at: at, order: w.order}
	seen := make(map[string]bool, store.MaxUsageWindows)
	for _, window := range usage.Windows {
		seen[window.Name] = true
		if window.ModelScoped {
			part.scoped = append(part.scoped, scopedObservation{window: window, order: part.order})
		} else {
			part.account = append(part.account, window)
		}
	}
	if previous := w.usage[provider][id]; previous != nil && previous.lease == part.lease {
		for _, observation := range previous.scoped {
			if len(part.scoped) == store.MaxUsageWindows {
				break
			}
			if !seen[observation.window.Name] {
				part.scoped = append(part.scoped, observation)
			}
		}
	}
	w.usage[provider][id] = part
	w.ready()
	return ""
}

// writeReports is the background writer: it applies the pending reports
// whenever some arrive, until ctx ends (what is pending then is dropped).
func (s *Service) writeReports(ctx context.Context) {
	defer s.loops.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.reports.wake:
		}
		usages, models := s.reports.take()
		for provider, parts := range usages {
			batch := make([]*usagePart, 0, len(parts))
			for _, part := range parts {
				batch = append(batch, part)
			}
			slices.SortFunc(batch, func(a, b *usagePart) int { return cmp.Compare(b.order, a.order) })
			s.applyUsageReports(ctx, provider, batch)
		}
		for _, pending := range models {
			for provider, report := range pending {
				report.conn.applyModelsReport(ctx, provider, report)
			}
		}
	}
}

// applyUsageReports fences each contribution and writes one snapshot. A
// store failure drops the batch, so it spends at most one store timeout.
func (s *Service) applyUsageReports(ctx context.Context, provider string, batch []*usagePart) {
	if hook := s.reportHook.Load(); hook != nil {
		(*hook)(false)
		defer (*hook)(true)
	}
	tctx, cancel := storeCtx(ctx)
	defer cancel()
	user := batch[0].lease.user
	var wake bool
	err := s.cfg.Store.Tx(tctx, func(ctx context.Context, tx store.Ops) error {
		now := s.nowMs()
		p, err := tx.GetProvider(ctx, user, provider, now)
		if err != nil {
			return err
		}
		var usage store.ProviderUsage
		var scoped []scopedObservation
		for _, part := range batch {
			if usage.ObservedAt != 0 && len(part.scoped) == 0 {
				continue
			}
			lease := part.lease
			l, err := tx.CheckFence(ctx, store.Fence{SessionID: lease.session, Epoch: lease.epoch, WorkerID: lease.worker,
				BootID: lease.boot, ConnID: lease.conn, Now: now})
			if err != nil && !errors.Is(err, store.ErrFenced) && !errors.Is(err, store.ErrNotFound) {
				return err
			}
			if err != nil || l.ProviderID != provider || l.ProviderCredentialVersion != p.CredentialVersion {
				continue
			}
			if usage.ObservedAt == 0 {
				usage.ObservedAt = part.at
				usage.Windows = append(usage.Windows, part.account...)
			}
			scoped = append(scoped, part.scoped...)
		}
		if usage.ObservedAt == 0 {
			return nil
		}
		slices.SortStableFunc(scoped, func(a, b scopedObservation) int { return cmp.Compare(b.order, a.order) })
		seen := make(map[string]bool, store.MaxUsageWindows)
		for _, w := range usage.Windows {
			seen[w.Name] = true
		}
		for _, o := range scoped {
			if len(usage.Windows) == store.MaxUsageWindows {
				break
			}
			if !seen[o.window.Name] {
				usage.Windows = append(usage.Windows, o.window)
				seen[o.window.Name] = true
			}
		}
		var previous []store.UsageWindow
		if p.Usage != nil {
			previous = p.Usage.Windows
		}
		stored, err := tx.SetProviderUsage(ctx, provider, usage)
		if err == nil && stored {
			wake = store.QuotaSchedulingChanged(previous, store.MergeClaudeUsage(previous, usage.Windows), now)
		}
		return err
	})
	if err == nil && wake {
		s.providerStateChanged(user)
	}
	if err != nil && ctx.Err() == nil {
		s.log.LogAttrs(ctx, slog.LevelDebug, "provider report dropped", slog.String("provider_id", provider), slog.Any("error", err))
	}
}
