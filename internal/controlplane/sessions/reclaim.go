package sessions

import (
	"context"
	"log/slog"
	"slices"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// maxIdlePages covers the leases of 16 worker links with up to 64
// sessions each, plus one page for overlap while activity changes.
const maxIdlePages = 5

// wantReclaim schedules a look at the user's idle leases. The fallback
// retries requests dropped past MaxWakeQueue; s.mu held.
func (s *Service) wantReclaim(user string) {
	if _, ok := s.reclaims[user]; !ok && len(s.reclaims) >= MaxWakeQueue {
		return
	}
	s.reclaims[user] = struct{}{}
	s.signal()
}

func (s *Service) attached(c *Conn) bool {
	return c != nil && !c.closed && c.attached && !s.stale(c)
}

// asked reports whether a ReleaseIdle for e's current lease is still
// outstanding and its connection can act on it; s.mu held.
func (s *Service) asked(e *entry, now int64) bool {
	return e.askedAt != 0 && now < e.askedAt+ReleaseIdleTimeout.Milliseconds() && s.attached(e.bound)
}

func (s *Service) cancelReleaseAsk(e *entry) {
	if e.askedAt != 0 {
		e.askedAt, e.askedFor = 0, ""
		s.wantReclaim(e.user)
	}
}

// askable checks that the idle lease read from the store still belongs
// to the same live holder and has no pending work or request; s.mu held.
func (s *Service) askable(e *entry, l store.IdleLease, now int64) bool {
	if e == nil || e.holder != (holder{conn: l.ConnID, worker: l.WorkerID, boot: l.BootID, epoch: l.Epoch, provider: l.ProviderID}) {
		return false
	}
	return s.attached(e.bound) && e.bound.id == l.ConnID && l.Live(now) &&
		e.reasons == 0 && !e.pending && !e.abandoned && e.reserved == 0 && !s.asked(e, now)
}

// idleWaiter holds the live connections or providers where an idle release
// can help a queued session. For providers that also lack worker slots,
// both identifies the connections where one release frees both slots.
type idleWaiter struct {
	id        string
	entry     *entry
	workers   []*Conn
	providers []string
	both      []*Conn
}

func (w idleWaiter) matches(e *entry) bool {
	return slices.Contains(w.providers, e.holder.provider) || slices.Contains(w.workers, e.bound)
}

// providerForWaiter returns the provider that could run a waiting session
// on c once there is capacity, or an empty string.
func (s *Service) providerForWaiter(e *entry, c *Conn) string {
	if c.userID != e.user || !s.attached(c) || !c.runs(e.pin) || !s.runsAgent(c.workerID, e.agent) ||
		e.agent == store.AgentCodex && !s.codexCurrent(c) {
		return ""
	}
	return s.agentProvider(c.workerID, e.agent)
}

// idleWaiters rechecks connection eligibility and actual held lease counts.
// The scheduler has already restricted each waiter's workers to its mode.
// An outstanding Offer reserves space, but it never justifies eviction;
// the lease binding will schedule reclaim if it fills the connection.
func (s *Service) idleWaiters(user string) []idleWaiter {
	var out []idleWaiter
	for id, e := range s.entries {
		if e.user != user {
			continue
		}
		w := idleWaiter{id: id, entry: e}
		for _, c := range e.workers {
			if !s.attached(c) || !s.runsAgent(c.workerID, e.agent) || e.agent == store.AgentCodex && !s.codexCurrent(c) {
				continue
			}
			if c.leases < c.max {
				w.workers = nil
				break
			}
			w.workers = append(w.workers, c)
		}
		if len(w.workers) != 0 {
			out = append(out, w)
			continue
		}
		if _, pending := s.wakes[id]; !pending && len(e.workers) != 0 {
			s.setQueue(id, e, 0, 0, nil)
		}
		if len(e.providers) == 0 {
			continue
		}
		for _, c := range e.fullWorkers {
			p := s.providerForWaiter(e, c)
			if !slices.Contains(e.providers, p) {
				continue
			}
			if c.leases >= c.max {
				w.both = append(w.both, c)
			} else if !slices.Contains(w.providers, p) {
				// Releasing any lease under p helps only if a connection
				// using it has room. Otherwise the lease must free both slots.
				w.providers = append(w.providers, p)
			}
		}
		w.both = slices.DeleteFunc(w.both, func(c *Conn) bool {
			return slices.Contains(w.providers, s.agentProvider(c.workerID, e.agent))
		})
		if len(w.providers) != 0 || len(w.both) != 0 {
			out = append(out, w)
		}
	}
	return out
}

// reclaim asks for one idle release per waiting session, taking account
// of requests already outstanding. Store pages are read without s.mu;
// connections and leases are rechecked under s.mu before use.
func (s *Service) reclaim(ctx context.Context, user string) {
	s.mu.Lock()
	needed := false
	for _, e := range s.entries {
		if e.user == user && (len(e.providers) != 0 || len(e.workers) != 0) {
			needed = true
			break
		}
	}
	s.unlock()
	if !needed {
		return
	}

	leases, err := s.readIdleLeases(ctx, user)
	if err != nil {
		if ctx.Err() == nil {
			s.log.Warn("idle lease read failed; the fallback retries", "user_id", user, "error", err)
		}
		return
	}

	s.mu.Lock()
	defer s.unlock()
	waiters := s.idleWaiters(user)
	now := s.nowMs()
	claimed := make(map[string]bool, len(waiters))
	for _, w := range waiters {
		claimed[w.id] = false
	}
	asking := make(map[*Conn]bool)
	var spare []*entry
	for _, e := range s.entries {
		if e.user != user || !s.asked(e, now) {
			continue
		}
		asking[e.bound] = true
		if _, waiting := claimed[e.askedFor]; waiting {
			claimed[e.askedFor] = true
		} else {
			spare = append(spare, e)
		}
	}
	// Reuse an outstanding request if its original waiter left the queue.
	for _, e := range spare {
		for _, w := range waiters {
			if !claimed[w.id] && (w.matches(e) || s.freesBoth(w, e)) {
				e.askedFor = w.id
				claimed[w.id] = true
				break
			}
		}
	}

	// Try every unasked lease before retrying an unanswered request.
	// Within each pair, prefer no keepalive hold and preserve store order.
	var choices [4][]store.IdleLease
	available := 0
	for _, l := range leases {
		e := s.entries[l.SessionID]
		if !s.askable(e, l, now) {
			continue
		}
		priority := 0
		if e.askedAt != 0 {
			priority += 2
		}
		if l.KeepaliveHold {
			priority++
		}
		choices[priority] = append(choices[priority], l)
		available++
	}
	for _, w := range waiters {
		if available == 0 {
			break
		}
		// A lease release or connection change may have queued a fresh
		// evaluation while the store was read. Let it run before asking.
		if _, pending := s.wakes[w.id]; pending || claimed[w.id] {
			continue
		}
		for _, group := range choices {
			if c := s.askIdle(w, group, now); c != nil {
				asking[c] = true
				claimed[w.id] = true
				available--
				break
			}
		}
	}
	for _, w := range waiters {
		if _, pending := s.wakes[w.id]; pending || len(w.workers) == 0 {
			continue
		}
		r := circusv1.QueueReason_QUEUE_REASON_WORKERS_FULL
		if claimed[w.id] || slices.ContainsFunc(w.workers, func(c *Conn) bool { return asking[c] }) {
			r = circusv1.QueueReason_QUEUE_REASON_UNSPECIFIED
		}
		s.setQueue(w.id, w.entry, r, 0, nil)
	}
}

// readIdleLeases reads up to maxIdlePages in ascending activity order.
// A lease can appear again if its activity moves past the cursor between
// queries. Keep its first occurrence and advance past every returned row.
func (s *Service) readIdleLeases(ctx context.Context, user string) ([]store.IdleLease, error) {
	var leases []store.IdleLease
	var after *store.SessionCursor
	seen := make(map[string]struct{})
	for range maxIdlePages {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		tctx, cancel := storeCtx(ctx)
		page, err := s.cfg.Store.ListUserIdleLeases(tctx, user, s.nowMs(), after, s.idlePage)
		cancel()
		if err != nil {
			return nil, err
		}
		for _, l := range page {
			if _, exists := seen[l.SessionID]; exists {
				continue
			}
			seen[l.SessionID] = struct{}{}
			leases = append(leases, l)
		}
		if len(page) < s.idlePage {
			break
		}
		last := page[len(page)-1]
		after = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.SessionID}
	}
	return leases, ctx.Err()
}

func (s *Service) freesBoth(w idleWaiter, e *entry) bool {
	return slices.Contains(w.both, e.bound) && s.agentProvider(e.bound.workerID, w.entry.agent) == e.holder.provider
}

// askIdle prefers one lease that removes both constraints when available.
// A provider-only release requires a worker with room for the waiter.
func (s *Service) askIdle(w idleWaiter, choices []store.IdleLease, now int64) *Conn {
	if len(w.both) != 0 {
		for _, l := range choices {
			e := s.entries[l.SessionID]
			if s.freesBoth(w, e) && !s.asked(e, now) {
				return s.requestIdle(l, e, w.id, now)
			}
		}
	}
	for _, l := range choices {
		e := s.entries[l.SessionID]
		if w.matches(e) && !s.asked(e, now) {
			return s.requestIdle(l, e, w.id, now)
		}
	}
	return nil
}

func (s *Service) requestIdle(l store.IdleLease, e *entry, waiter string, now int64) *Conn {
	c := e.bound
	e.askedAt, e.askedFor = now, waiter
	c.queue(l.SessionID, func(h *hint) { h.release = l.Epoch })
	s.later(slog.LevelInfo, "idle release requested", slog.String("session_id", l.SessionID), slog.String("provider_id", l.ProviderID),
		slog.String("worker_id", c.workerID), slog.String("conn_id", c.id), slog.Int64("epoch", l.Epoch))
	return c
}
