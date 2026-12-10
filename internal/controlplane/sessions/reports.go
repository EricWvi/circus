package sessions

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"maps"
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
// Usage reports are coalesced by provider and session. The writer tries the
// newest observation first, falling back only when its lease is no longer
// current. Model reports are coalesced by worker and provider and checked
// against the current assignment and configuration before being stored.

type reportLease struct {
	session            string
	epoch              int64
	worker, boot, conn string
}

type usagePart struct {
	order uint64
	lease reportLease
	usage store.ProviderUsage // ObservedAt is the report's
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
	lease := reportLease{session: id, epoch: int64(r.GetEpoch()), worker: c.workerID, boot: c.bootID, conn: c.id}
	usage, err := providers.StoreUsage(&circusv1.ProviderUsage{ObservedAtUnixMs: at, Windows: r.GetUsage().GetWindows()})
	if err != nil {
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
	w.usage[provider][id] = &usagePart{lease: lease, usage: usage, order: w.order}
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
		for _, parts := range usages {
			usage := slices.SortedFunc(maps.Values(parts), func(a, b *usagePart) int {
				return cmp.Or(cmp.Compare(b.usage.ObservedAt, a.usage.ObservedAt), cmp.Compare(b.order, a.order))
			})
			for _, u := range usage {
				if !s.applyUsageReport(ctx, u) {
					break
				}
			}
		}
		for _, pending := range models {
			for provider, report := range pending {
				report.conn.applyModelsReport(ctx, provider, report)
			}
		}
	}
}

// applyUsageReport writes usage in one transaction that
// first checks that lease is still current, and reports whether the next
// older candidate of the same kind should be tried: only when this one's
// lease is not current any more (fenced, or its session or provider is
// gone). Written, or failed for the store (an error, a timeout), it is
// the last tried this pass: a failed part is dropped, so one pass never
// spends a store timeout per candidate. A part not written is logged at
// debug.
func (s *Service) applyUsageReport(ctx context.Context, u *usagePart) (next bool) {
	lease := u.lease
	if hook := s.reportHook.Load(); hook != nil {
		(*hook)(false)
		defer (*hook)(true)
	}
	tctx, cancel := storeCtx(ctx)
	defer cancel()
	err := s.cfg.Store.Tx(tctx, func(ctx context.Context, tx store.Ops) error {
		l, err := tx.CheckFence(ctx, store.Fence{SessionID: lease.session, Epoch: lease.epoch, WorkerID: lease.worker,
			BootID: lease.boot, ConnID: lease.conn, Now: s.nowMs()})
		if err != nil {
			return err
		}
		_, err = tx.SetProviderUsage(ctx, l.ProviderID, u.usage)
		return err
	})
	if err == nil {
		return false
	}
	if ctx.Err() == nil {
		s.log.LogAttrs(ctx, slog.LevelDebug, "provider report dropped", slog.String("session_id", lease.session), slog.Any("error", err))
	}
	var fenced *store.FencedError
	return ctx.Err() == nil && (errors.As(err, &fenced) || errors.Is(err, store.ErrNotFound))
}
