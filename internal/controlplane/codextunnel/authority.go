package codextunnel

import (
	"context"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

const (
	storeTimeout   = sessions.StoreTimeout
	authorityGrace = sessions.StoreTimeout
	pollInterval   = 100 * time.Millisecond
)

func (r *Relay) wakeAuthority() {
	select {
	case r.authWake <- struct{}{}:
	default:
	}
}

func (r *Relay) invalidate(t *route) {
	t.revision++
	t.authorized = false
	r.wakeAuthority()
}

func (t *route) scope() store.CodexTunnelScope {
	s := store.CodexTunnelScope{User: t.user, Device: t.device, Worker: t.worker, Boot: t.boot, Credential: t.credential}
	if t.workerHop.endpoint != nil {
		s.Conn = t.workerHop.endpoint.Conn
	}
	return s
}

func (t *route) canRelay(now int64) bool {
	return t.authorized && (t.leaseExpiry == 0 || now < t.leaseExpiry)
}

type authorityRead struct {
	route    *route
	revision uint64
	index    int
}

// readAuthority snapshots generations first. Neither SQLite nor a slow
// transaction holds up either physical reader.
func (r *Relay) readAuthority(ctx context.Context) {
	r.mu.Lock()
	var reads []authorityRead
	var scopes []store.CodexTunnelScope
	indices := make(map[store.CodexTunnelScope]int)
	for _, t := range r.routes {
		if t.terminal != nil || t.retire {
			continue
		}
		scope := t.scope()
		i, ok := indices[scope]
		if !ok {
			i = len(scopes)
			indices[scope] = i
			scopes = append(scopes, scope)
		}
		reads = append(reads, authorityRead{t, t.revision, i})
	}
	r.mu.Unlock()
	if len(scopes) == 0 {
		return
	}

	checkedAt := r.clock.Now()
	query, cancel := context.WithTimeout(ctx, storeTimeout)
	results, err := r.store.CodexTunnelAuthorities(query, scopes, checkedAt.UnixMilli())
	cancel()
	if ctx.Err() != nil {
		return
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	for _, read := range reads {
		t := read.route
		if r.routes[t.id] != t || t.terminal != nil || t.revision != read.revision || !r.bindingLive(t) {
			continue
		}
		if err != nil {
			if t.firstFailure.IsZero() {
				t.firstFailure = now
			} else if now.Sub(t.firstFailure) >= authorityGrace {
				r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_AUTHORITY_UNAVAILABLE), nil)
			}
			continue
		}
		t.firstFailure = time.Time{}
		a := results[read.index]
		switch {
		case !a.DeviceValid:
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_DEVICE_REVOKED), nil)
		case !a.BootCurrent:
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_WORKER_REPLACED), nil)
		case !a.LiveLease || a.ExpiresAt != 0 && a.ExpiresAt <= now.UnixMilli():
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_LEASE_ENDED), nil)
		default:
			t.authorized, t.leaseExpiry = true, a.ExpiresAt
			r.sendOpen(t)
			if t.result != nil {
				result := t.result
				t.result = nil
				r.finishResult(t, result)
			}
			if t.opened && t.canRelay(now.UnixMilli()) {
				r.flushDirection(t, &t.toDaemon)
				r.flushDirection(t, &t.toWorker)
				r.waitForCredit(t, &t.toDaemon)
				r.waitForCredit(t, &t.toWorker)
			}
		}
	}
	r.pumpCredits()
}

// markEnvironmentLost schedules a write before retiring an established
// stream. Keep its route until the write succeeds, including STATE_LOST.
func (r *Relay) markEnvironmentLost(t *route) {
	if t.established && t.loss == nil {
		t.loss = &environmentLoss{done: make(chan struct{})}
		r.wakeAuthority()
	}
}

type environmentLoss struct {
	done              chan struct{}
	writing, recorded bool
}

func (r *Relay) writeLosses(ctx context.Context, worker string) {
	type record struct {
		route *route
		loss  *environmentLoss
	}
	r.mu.Lock()
	var writes []record
	var pending []<-chan struct{}
	for _, t := range r.routes {
		if worker != "" && worker != t.worker || t.loss == nil || t.loss.recorded {
			continue
		}
		if t.loss.writing {
			pending = append(pending, t.loss.done)
			continue
		}
		t.loss.writing = true
		writes = append(writes, record{t, t.loss})
	}
	r.mu.Unlock()

	for _, w := range writes {
		t := w.route
		write, cancel := context.WithTimeout(ctx, storeTimeout)
		err := r.store.MarkCodexEnvironmentLost(write, t.device, t.worker, t.boot)
		cancel()
		r.mu.Lock()
		close(w.loss.done)
		w.loss.writing = false
		w.loss.recorded = err == nil
		if err != nil {
			w.loss.done = make(chan struct{})
		}
		if t.retire && w.loss.recorded && r.routes[t.id] == t {
			delete(r.routes, t.id)
		}
		r.mu.Unlock()
		if err == nil {
			r.wakeAuthority()
		}
		if err != nil && ctx.Err() == nil {
			r.logger.Warn("recording Codex environment loss failed", "tunnel_id", t.id, "error", err)
		}
	}
	// Worker boot replacement fences the old leases after this hook returns.
	if worker != "" {
		for _, done := range pending {
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
		}
	}
}

func (r *Relay) retire(t *route) {
	if t.loss == nil || t.loss.recorded {
		delete(r.routes, t.id)
	} else {
		t.retire = true
	}
}
