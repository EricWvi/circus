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
	"time"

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
// The writer keeps, per provider, its pending usage and its pending models
// separately, and of each the newest observation of every session that
// reported one under a lease of that provider (a session's newer part
// replaces its older one, whatever lease it came under: a session holds
// one lease at a time), so what waits is bounded by the sessions the
// service tracks (MaxTracked). It applies a
// provider's parts of a kind newest first, each after checking its lease
// again in the transaction that writes it, and stops at the first one
// written: a newer part whose lease ended meanwhile is dropped without
// costing an older one of a lease still current. A part the store fails
// to write (an error, a timeout) is dropped and ends that kind for the
// provider in this pass, so a pass never spends a store timeout per
// candidate. The store never moves
// usage or resolved models back in time, so a part applied late can only
// be ignored, never overwrite a newer one. A report observed later than
// MaxReportSkew past the control plane's clock is dropped on receipt: a
// worker clock running fast must not freeze what the providers show.

// MaxReportSkew is how far past the control plane's clock a report's
// observation time may be.
const MaxReportSkew = time.Minute

// reportLease names the lease a report part came under, on the connection
// that sent it.
type reportLease struct {
	session            string
	epoch              int64
	worker, boot, conn string
}

type usagePart struct {
	lease reportLease
	usage store.ProviderUsage // ObservedAt is the report's
}

type modelsPart struct {
	lease  reportLease
	models []store.ResolvedModel
	at     int64
}

// pendingReport is what waits to be written for one provider: the newest
// usage and models of each session that reported them, by session id.
type pendingReport struct {
	usage  map[string]*usagePart
	models map[string]*modelsPart
}

// reportWriter holds the pending reports by provider; wake has room for
// one signal, sent without blocking.
type reportWriter struct {
	mu      sync.Mutex
	pending map[string]*pendingReport
	wake    chan struct{}
}

func newReportWriter() reportWriter {
	return reportWriter{pending: map[string]*pendingReport{}, wake: make(chan struct{}, 1)}
}

// add merges u and m (either may be nil) into provider's pending report,
// each kept unless its session's pending one was observed later, and wakes
// the writer. It never blocks.
func (w *reportWriter) add(provider string, u *usagePart, m *modelsPart) {
	w.mu.Lock()
	p := w.pending[provider]
	if p == nil {
		p = &pendingReport{usage: map[string]*usagePart{}, models: map[string]*modelsPart{}}
		w.pending[provider] = p
	}
	if u != nil {
		if old := p.usage[u.lease.session]; old == nil || u.usage.ObservedAt >= old.usage.ObservedAt {
			p.usage[u.lease.session] = u
		}
	}
	if m != nil {
		if old := p.models[m.lease.session]; old == nil || m.at >= old.at {
			p.models[m.lease.session] = m
		}
	}
	w.mu.Unlock()
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// take returns the pending reports and leaves none.
func (w *reportWriter) take() map[string]*pendingReport {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := w.pending
	w.pending = map[string]*pendingReport{}
	return out
}

// Report takes a ProviderReport from the connection's receive loop: a
// report it cannot use (invalid content, an unknown session, a lease that
// is not this connection's current one at session_id/epoch) is dropped
// and logged at debug; the others go to the background writer. It never
// blocks on the store.
func (c *Conn) Report(r *circusv1.ProviderReport) {
	s := c.s
	id := r.GetSessionId()
	drop := func(reason string) {
		s.log.LogAttrs(context.Background(), slog.LevelDebug, "provider report dropped",
			slog.String("session_id", id), slog.String("reason", reason))
	}
	at := r.GetObservedAtUnixMs()
	switch {
	case c.bootID == "" || !identifier.Valid(id, false) || r.GetEpoch() == 0 || r.GetEpoch() > math.MaxInt64:
		drop("invalid session id or epoch")
		return
	case at <= 0:
		drop("no observation time")
		return
	case at > s.nowMs()+MaxReportSkew.Milliseconds():
		drop("observed later than the control plane's clock allows")
		return
	case r.GetUsage() == nil && len(r.GetModels()) == 0:
		drop("neither usage nor models")
		return
	}
	lease := reportLease{session: id, epoch: int64(r.GetEpoch()), worker: c.workerID, boot: c.bootID, conn: c.id}
	var u *usagePart
	if r.GetUsage() != nil {
		usage, err := providers.StoreUsage(&circusv1.ProviderUsage{ObservedAtUnixMs: at, Windows: r.GetUsage().GetWindows()})
		if err != nil {
			drop(err.Error())
			return
		}
		u = &usagePart{lease: lease, usage: usage}
	}
	var m *modelsPart
	if len(r.GetModels()) > 0 {
		models, err := providers.StoreResolved(r.GetModels())
		if err != nil {
			drop(err.Error())
			return
		}
		m = &modelsPart{lease: lease, models: models, at: at}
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
		drop("not this connection's current lease")
		return
	}
	s.reports.add(provider, u, m)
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
		for _, p := range s.reports.take() {
			usage := slices.SortedFunc(maps.Values(p.usage), func(a, b *usagePart) int { return cmp.Compare(b.usage.ObservedAt, a.usage.ObservedAt) })
			for _, u := range usage {
				if !s.applyReport(ctx, u.lease, func(ctx context.Context, tx store.Ops, provider string) error {
					_, err := tx.SetProviderUsage(ctx, provider, u.usage)
					return err
				}) {
					break
				}
			}
			models := slices.SortedFunc(maps.Values(p.models), func(a, b *modelsPart) int { return cmp.Compare(b.at, a.at) })
			for _, m := range models {
				if !s.applyReport(ctx, m.lease, func(ctx context.Context, tx store.Ops, provider string) error {
					_, err := tx.SetProviderResolvedModels(ctx, provider, m.models, m.at)
					return err
				}) {
					break
				}
			}
		}
	}
}

// applyReport runs write on the provider of lease, in one transaction that
// first checks that lease is still current, and reports whether the next
// older candidate of the same kind should be tried: only when this one's
// lease is not current any more (fenced, or its session or provider is
// gone). Written, or failed for the store (an error, a timeout), it is
// the last tried this pass: a failed part is dropped, so one pass never
// spends a store timeout per candidate. A part not written is logged at
// debug.
func (s *Service) applyReport(ctx context.Context, lease reportLease, write func(ctx context.Context, tx store.Ops, provider string) error) (next bool) {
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
		return write(ctx, tx, l.ProviderID)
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
