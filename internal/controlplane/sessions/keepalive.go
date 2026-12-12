package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

const (
	keepaliveTick        = time.Second
	keepaliveBatch       = 64
	maxKeepaliveAttempts = 3
	keepaliveExitGrace   = 30 * time.Second
)

// KeepaliveTiming overrides the short tier in process tests.
type KeepaliveTiming struct {
	TTL, Window, Timeout, Limit time.Duration
}

type keepaliveTier struct {
	ttl, window, timeout, limit, backoff int64
}

func (t KeepaliveTiming) tier(ttl string) keepaliveTier {
	if ttl == store.Cache1h {
		return keepaliveTier{time.Hour.Milliseconds(), (10 * time.Minute).Milliseconds(), (3 * time.Minute).Milliseconds(), (20 * time.Hour).Milliseconds(), (30 * time.Second).Milliseconds()}
	}
	if t.TTL != 0 {
		return keepaliveTier{t.TTL.Milliseconds(), t.Window.Milliseconds(), t.Timeout.Milliseconds(), t.Limit.Milliseconds(), (10 * time.Second).Milliseconds()}
	}
	return keepaliveTier{(5 * time.Minute).Milliseconds(), (2 * time.Minute).Milliseconds(), (45 * time.Second).Milliseconds(), (2 * time.Hour).Milliseconds(), (10 * time.Second).Milliseconds()}
}

// latestStart leaves the worker its full timeout before the old cache expires
// and prevents a queued attempt from starting at or after the session limit.
func (t keepaliveTier) latestStart(c store.SessionCache) int64 {
	expires := c.ExpiresAt - t.timeout
	if c.Eager {
		// An explicit enable can try immediately even late in the
		// window. Subsequent retries must fit the full timeout.
		expires = c.ExpiresAt
	}
	return min(expires, c.Until) - 1
}

func (t keepaliveTier) reset(c *store.SessionCache, now int64) {
	c.Until = max(c.OnAt, c.TurnEndedAt) + t.limit
	c.StopReason, c.HadWorker, c.Eager = "", false, false
	if !c.PrefixStable || c.ExpiresAt <= now {
		c.State, c.NextAt, c.CheckAt = store.CacheWaiting, 0, c.Until
		return
	}
	t.schedule(c, now)
}

func (t keepaliveTier) schedule(c *store.SessionCache, now int64) {
	c.State, c.NextAt = store.CacheScheduled, max(now, c.ExpiresAt-t.window, c.RetryAt)
	c.CheckAt = min(c.NextAt, c.Until)
}

func stopKeepalive(c *store.SessionCache, reason string) {
	c.State, c.StopReason, c.NextAt, c.CheckAt = store.CacheStopped, reason, 0, 0
}

func stopMissed(c *store.SessionCache) {
	if c.HadWorker || c.Attempts > 0 {
		stopKeepalive(c, store.CacheMissed)
	} else {
		stopKeepalive(c, store.CacheProviderUnavailable)
	}
}

// SetKeepalive applies a switch change in the Web API's transaction.
func (t KeepaliveTiming) SetKeepalive(ctx context.Context, tx store.Ops, sess store.Session, enabled bool, now int64) (store.Session, error) {
	if enabled && sess.Agent == store.AgentCodex {
		return sess, store.ErrInvalid
	}
	if sess.Keepalive == enabled {
		return sess, nil
	}
	sess.Keepalive = enabled
	c := &sess.Cache
	c.Attempt.Obsolete = c.Attempt.ID != ""
	if enabled {
		c.OnAt = now
		c.Attempts, c.RetryAt = 0, 0
		tier := t.tier(c.TTL)
		tier.reset(c, now)
		c.Eager = c.State == store.CacheScheduled && now > tier.latestStart(*c)
	} else {
		c.Attempt.CancelPending = c.Attempt.ID != ""
		c.Eager = false
		c.State, c.StopReason, c.NextAt, c.Until, c.OnAt, c.HadWorker = "", "", 0, 0, 0, false
	}
	// Clean up offers and newly acquired keepalive-only leases even if
	// there is no attempt outstanding.
	c.CheckAt = now
	return sess, tx.SaveSessionCache(ctx, sess.ID, enabled, *c)
}

// ProtoCache maps the cache snapshot exposed by the Session RPCs.
func ProtoCache(c store.SessionCache) *circusv1.SessionCache {
	if c.ExpiresAt == 0 {
		return nil
	}
	return &circusv1.SessionCache{
		ExpiresAtUnixMs: c.ExpiresAt, Ttl: wireTTL(c.TTL),
		KeepaliveState: wireKeepaliveState(c.State), StopReason: wireKeepaliveStop(c.StopReason),
		NextKeepaliveAtUnixMs: c.NextAt, KeepaliveUntilUnixMs: c.Until, PrefixStable: c.PrefixStable,
	}
}

func wireTTL(ttl string) circusv1.CacheTtl {
	switch ttl {
	case store.Cache5m:
		return circusv1.CacheTtl_CACHE_TTL_5M
	case store.Cache1h:
		return circusv1.CacheTtl_CACHE_TTL_1H
	}
	return circusv1.CacheTtl_CACHE_TTL_UNSPECIFIED
}

func wireKeepaliveState(state string) circusv1.KeepaliveState {
	switch state {
	case store.CacheWaiting:
		return circusv1.KeepaliveState_KEEPALIVE_STATE_WAITING
	case store.CacheScheduled:
		return circusv1.KeepaliveState_KEEPALIVE_STATE_SCHEDULED
	case store.CacheRunning:
		return circusv1.KeepaliveState_KEEPALIVE_STATE_RUNNING
	case store.CacheStopped:
		return circusv1.KeepaliveState_KEEPALIVE_STATE_STOPPED
	}
	return circusv1.KeepaliveState_KEEPALIVE_STATE_UNSPECIFIED
}

func wireKeepaliveStop(stop string) circusv1.KeepaliveStopReason {
	switch stop {
	case store.CacheLimit:
		return circusv1.KeepaliveStopReason_KEEPALIVE_STOP_REASON_LIMIT
	case store.CachePrefixChanged:
		return circusv1.KeepaliveStopReason_KEEPALIVE_STOP_REASON_PREFIX_CHANGED
	case store.CacheMissed:
		return circusv1.KeepaliveStopReason_KEEPALIVE_STOP_REASON_MISSED
	case store.CacheProviderUnavailable:
		return circusv1.KeepaliveStopReason_KEEPALIVE_STOP_REASON_PROVIDER_UNAVAILABLE
	}
	return circusv1.KeepaliveStopReason_KEEPALIVE_STOP_REASON_UNSPECIFIED
}

// PublishCache announces a committed change to the holder and browser
// watchers. The browser event carries a full snapshot.
func PublishCache(bus Events, waker Waker, before, after store.Session, now int64) {
	if before.KeepaliveHold() != after.KeepaliveHold() {
		waker.Wake(after.ID, circusv1.WorkerEvent_Nudge_REASON_KEEPALIVE)
	}
	a, b := before.Cache, after.Cache
	if before.Keepalive == after.Keepalive && a.ExpiresAt == b.ExpiresAt && a.TTL == b.TTL && a.State == b.State &&
		a.StopReason == b.StopReason && a.NextAt == b.NextAt && a.Until == b.Until &&
		a.PrefixStable == b.PrefixStable && a.ContextTokens == b.ContextTokens && a.ProviderID == b.ProviderID && a.Model == b.Model {
		return
	}
	enum := func(name string) string {
		if name == "" {
			return "unspecified"
		}
		return name
	}
	payload, _ := json.Marshal(map[string]any{
		"keepalive": after.Keepalive, "expires_at_unix_ms": strconv.FormatInt(b.ExpiresAt, 10), "ttl": enum(b.TTL),
		"keepalive_state": enum(b.State), "stop_reason": enum(b.StopReason), "prefix_stable": b.PrefixStable,
		"next_keepalive_at_unix_ms": strconv.FormatInt(b.NextAt, 10), "keepalive_until_unix_ms": strconv.FormatInt(b.Until, 10),
	})
	bus.Ephemeral(after.ID, &circusv1.SessionEvent{Kind: circusv1.SessionEvent_KIND_CACHE, Ephemeral: true, TsUnixMs: now, PayloadJson: string(payload)})
}

func (c *Conn) reportCache(ctx context.Context, f store.Fence, r *circusv1.ReportCache) *circusv1.SessionReply {
	if r.GetRequestStartedMsAgo() < 0 || !identifier.Valid(r.GetProviderId(), false) || !store.ValidModel(r.GetModel()) {
		return invalidReply("invalid cache age, provider or model")
	}
	var reportedTTL string
	switch r.GetTtl() {
	case circusv1.CacheTtl_CACHE_TTL_UNSPECIFIED:
	case circusv1.CacheTtl_CACHE_TTL_5M:
		reportedTTL = store.Cache5m
	case circusv1.CacheTtl_CACHE_TTL_1H:
		reportedTTL = store.Cache1h
	default:
		return invalidReply("invalid cache TTL")
	}
	var before, after store.Session
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		l, err := tx.CheckFence(ctx, f)
		if err != nil {
			return err
		}
		if l.ProviderID != r.GetProviderId() {
			return store.ErrInvalid
		}
		before, err = tx.GetSession(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if before.Agent == store.AgentCodex {
			return store.ErrInvalid
		}
		after = before
		cache := &after.Cache
		ttl := reportedTTL
		if ttl == "" {
			ttl = cache.TTL
		}
		tier := c.s.cfg.KeepaliveTiming.tier(ttl)
		reportedStart := max(1, f.Now-r.GetRequestStartedMsAgo())
		start := max(reportedStart, cache.StartedAt)
		expires := start + tier.ttl
		if reportedStart < cache.StartedAt {
			// A re-report can refine the metadata even if its estimated start is earlier.
			expires = max(expires, cache.ExpiresAt)
		}
		if cache.StartedAt == start && cache.ExpiresAt == expires && cache.TTL == ttl && cache.PrefixStable == r.GetPrefixStable() &&
			cache.ContextTokens == r.GetContextTokens() && cache.ProviderID == l.ProviderID && cache.Model == r.GetModel() {
			return nil
		}
		if start > cache.StartedAt {
			cache.Attempts, cache.RetryAt = 0, 0
		}
		cache.StartedAt, cache.ExpiresAt, cache.TTL, cache.PrefixStable = start, expires, ttl, r.GetPrefixStable()
		cache.ContextTokens, cache.ProviderID, cache.Model = r.GetContextTokens(), l.ProviderID, r.GetModel()
		cache.Attempt.Obsolete = cache.Attempt.ID != ""
		if after.Keepalive && (cache.State != store.CacheStopped || after.State == store.SessionRunning) {
			tier.reset(cache, f.Now)
			if cache.Attempt.ID != "" {
				cache.CheckAt = f.Now
			}
		}
		return tx.SaveSessionCache(ctx, after.ID, after.Keepalive, *cache)
	})
	if err != nil {
		return c.failed(ctx, f, "report cache", err)
	}
	PublishCache(c.s.cfg.Bus, c.s, before, after, f.Now)
	if after.Keepalive && before.Cache != after.Cache {
		c.s.WakeKeepalive()
	}
	return ok(false)
}

var keepaliveOutcomes = map[circusv1.ReportKeepalive_Outcome]string{
	circusv1.ReportKeepalive_OUTCOME_OK:             "ok",
	circusv1.ReportKeepalive_OUTCOME_PREFIX_CHANGED: "prefix_changed",
	circusv1.ReportKeepalive_OUTCOME_FAILED:         "failed",
	circusv1.ReportKeepalive_OUTCOME_MISSED:         "missed",
	circusv1.ReportKeepalive_OUTCOME_CANCELED:       "canceled",
}

func (c *Conn) reportKeepalive(ctx context.Context, f store.Fence, r *circusv1.ReportKeepalive) *circusv1.SessionReply {
	if !identifier.Valid(r.GetAttemptId(), false) {
		return invalidReply("invalid keepalive attempt id")
	}
	var before, after store.Session
	var seq int64
	var repeated bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.CheckFence(ctx, f); err != nil {
			return err
		}
		var err error
		before, err = tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		after = before
		cache := &after.Cache
		a := cache.Attempt
		if a.ID != r.GetAttemptId() || a.Epoch != f.Epoch || a.ConnID != f.ConnID {
			repeated = true
			return nil
		}
		outcome := keepaliveOutcomes[r.GetOutcome()]
		if outcome == "" || r.GetStartedMsAgo() < 0 || r.GetDurationMs() < 0 || len(r.GetMessage()) > 1024 {
			return store.ErrInvalid
		}
		cache.Attempt = store.KeepaliveAttempt{}
		cache.ReportedEpoch = a.Epoch
		cache.CheckAt = 0
		tier := c.s.cfg.KeepaliveTiming.tier(cache.TTL)
		if a.Obsolete || before.Deleting || !before.Keepalive || before.ArchivedAt != 0 {
			if before.Keepalive && !before.Deleting {
				if cache.State == store.CacheRunning {
					tier.schedule(cache, f.Now)
				}
				cache.CheckAt = f.Now
			}
		} else {
			tier.finish(cache, a, r, f.Now)
		}
		ttl := a.TTL
		if ttl == "" {
			ttl = store.Cache5m
		}
		payload := map[string]any{
			"outcome": outcome, "ttl": ttl, "context_tokens": a.ContextTokens,
			"duration_ms": r.GetDurationMs(), "message": r.GetMessage(),
		}
		if r.GetInputTokens() != 0 || r.GetCacheReadTokens() != 0 || r.GetCacheCreationTokens() != 0 {
			payload["input_tokens"], payload["cache_read_tokens"], payload["cache_creation_tokens"] =
				r.GetInputTokens(), r.GetCacheReadTokens(), r.GetCacheCreationTokens()
		}
		data, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		res, err := tx.AppendEvents(ctx, after.ID, nil, []store.EventInput{{Kind: store.EventKindKeepalive, At: f.Now, Payload: data, Boundary: true}}, c.s.cfg.MaxViewBytes)
		if err != nil {
			return err
		}
		seq = res.Seqs[0]
		return tx.SaveSessionCache(ctx, after.ID, after.Keepalive, *cache)
	})
	if err != nil {
		return c.failed(ctx, f, "report keepalive", err)
	}
	if seq != 0 {
		c.s.cfg.Bus.Durable(f.SessionID, uint64(seq))
	}
	PublishCache(c.s.cfg.Bus, c.s, before, after, f.Now)
	return ok(repeated)
}

func (t keepaliveTier) finish(c *store.SessionCache, a store.KeepaliveAttempt, r *circusv1.ReportKeepalive, now int64) {
	start := max(a.At, now-r.GetStartedMsAgo())
	refreshed := r.GetOutcome() == circusv1.ReportKeepalive_OUTCOME_OK && start < c.Until &&
		start < c.ExpiresAt && r.GetDurationMs() < c.ExpiresAt-start
	if refreshed {
		c.StartedAt, c.ExpiresAt = start, start+t.ttl
		c.HadWorker = false
		c.Attempts, c.RetryAt = 0, 0
	} else if r.GetOutcome() == circusv1.ReportKeepalive_OUTCOME_FAILED {
		c.RetryAt = now + t.backoff
	}
	switch {
	case now >= c.Until:
		stopKeepalive(c, store.CacheLimit)
	case refreshed:
		t.schedule(c, now)
	case r.GetOutcome() == circusv1.ReportKeepalive_OUTCOME_PREFIX_CHANGED:
		stopKeepalive(c, store.CachePrefixChanged)
	case c.Attempts >= maxKeepaliveAttempts || max(now, c.RetryAt) > t.latestStart(*c):
		stopMissed(c)
	default:
		t.schedule(c, now)
	}
}

// WakeKeepalive asks the timer loop to check newly due work now.
func (s *Service) WakeKeepalive() {
	select {
	case s.keepaliveWake <- struct{}{}:
	default:
	}
}

func (s *Service) runKeepalives(ctx context.Context) {
	defer s.loops.Done()
	var cursor store.KeepaliveCursor
	for ctx.Err() == nil {
		alarm := clock.Until(s.clk, s.clk.Now().Add(keepaliveTick))
		cursor = s.checkKeepalives(ctx, cursor)
		// Keep one timer armed even when several updates wake the loop.
		for {
			select {
			case <-ctx.Done():
				return
			case <-alarm:
			case <-s.keepaliveWake:
				cursor = s.checkKeepalives(ctx, cursor)
				continue
			}
			break
		}
	}
}

func (s *Service) checkKeepalives(ctx context.Context, cursor store.KeepaliveCursor) store.KeepaliveCursor {
	ctx, cancel := storeCtx(ctx)
	defer cancel()
	now := s.nowMs()
	due, err := s.cfg.Store.ListDueKeepalives(ctx, now, cursor, keepaliveBatch)
	if err == nil && len(due) == 0 && cursor.CheckAt != 0 {
		cursor = store.KeepaliveCursor{}
		due, err = s.cfg.Store.ListDueKeepalives(ctx, now, cursor, keepaliveBatch)
	}
	if err != nil {
		if ctx.Err() == nil {
			s.log.WarnContext(ctx, "could not list due keepalives", "error", err)
		}
		return cursor
	}
	for _, item := range due {
		if ctx.Err() != nil {
			return cursor
		}
		if err := s.checkKeepalive(ctx, item.ID, false); err != nil && ctx.Err() == nil && !errors.Is(err, store.ErrNotFound) {
			s.log.WarnContext(ctx, "could not schedule keepalive", "session_id", item.ID, "error", err)
		}
		cursor = item
	}
	if len(due) < keepaliveBatch {
		return store.KeepaliveCursor{}
	}
	return cursor
}

type keepaliveDispatch struct {
	conn           *Conn
	lease          store.Lease
	event          *circusv1.WorkerEvent_Keepalive
	latestStart    int64
	cancel         store.KeepaliveAttempt
	offer, release bool
}

func (s *Service) checkKeepalive(ctx context.Context, id string, leaseDelivered bool) error {
	s.keepaliveMu.Lock()
	defer s.keepaliveMu.Unlock()
	now := s.nowMs()
	var before, after store.Session
	var action keepaliveDispatch
	tctx, cancel := storeCtx(ctx)
	err := s.cfg.Store.Tx(tctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		before, err = tx.GetSessionIncludingDeleting(ctx, id, now)
		if err != nil {
			return err
		}
		after = before
		if !leaseDelivered && (before.Cache.CheckAt == 0 || before.Cache.CheckAt > now) {
			return nil
		}
		action, err = s.planKeepalive(ctx, tx, &after, now)
		if err != nil || after.Cache == before.Cache {
			return err
		}
		return tx.SaveSessionCache(ctx, id, after.Keepalive, after.Cache)
	})
	cancel()
	if err != nil {
		return err
	}
	PublishCache(s.cfg.Bus, s, before, after, now)
	s.dispatchKeepalive(after, action, now)
	return nil
}

func (s *Service) planKeepalive(ctx context.Context, tx store.Ops, sess *store.Session, now int64) (keepaliveDispatch, error) {
	var action keepaliveDispatch
	l, err := tx.GetLease(ctx, sess.ID)
	if err != nil {
		return action, err
	}
	c := &sess.Cache
	t := s.cfg.KeepaliveTiming.tier(c.TTL)
	previousCheck := c.CheckAt
	c.CheckAt = 0
	if c.Attempt.ID != "" && now >= c.Attempt.Deadline {
		c.ReportedEpoch = c.Attempt.Epoch
		c.Attempt = store.KeepaliveAttempt{}
		if c.State == store.CacheRunning {
			t.schedule(c, now)
		}
	}
	if sess.Keepalive && sess.ArchivedAt == 0 && !sess.Deleting {
		// A lease loss can end a real turn without an ENDED report.
		if c.Until != max(c.OnAt, c.TurnEndedAt)+t.limit {
			t.reset(c, now)
		}
		if c.State != store.CacheStopped && now >= c.Until {
			stopKeepalive(c, store.CacheLimit)
		}
	}
	if c.Attempt.ID != "" {
		if c.State == store.CacheRunning && now >= c.ExpiresAt {
			stopMissed(c)
		}
		c.CheckAt = c.Attempt.Deadline
		if sess.Keepalive && c.State != store.CacheStopped {
			c.CheckAt = min(c.CheckAt, c.Until)
			if c.State == store.CacheRunning {
				c.CheckAt = min(c.CheckAt, c.ExpiresAt)
			}
		}
		if c.Attempt.CancelPending {
			action.cancel = c.Attempt
			c.Attempt.CancelPending = false
		}
		return action, nil
	}
	if sess.Keepalive && sess.ArchivedAt == 0 && !sess.Deleting {
		switch c.State {
		case store.CacheWaiting:
			c.CheckAt = c.Until
		case store.CacheScheduled:
			if c.Attempts >= maxKeepaliveAttempts || (now >= c.NextAt && now > t.latestStart(*c)) {
				if l.Live(now) && l.ProviderID == c.ProviderID {
					s.mu.Lock()
					c.HadWorker = c.HadWorker || s.liveConn(l.ConnID, l.WorkerID) != nil
					s.unlock()
				}
				stopMissed(c)
				break
			}
			c.CheckAt = min(c.NextAt, c.Until)
			if now >= c.NextAt {
				return s.planDueKeepalive(ctx, tx, *sess, l, now, t, c)
			}
		}
	}
	if l.KeepaliveOnly && l.Live(now) && !sess.Deleting {
		// An offer was acquired just before its switch or scheduling state
		// changed. Return it through the same idle path the worker uses.
		c.CheckAt = min(now, previousCheck)
		if c.CheckAt == 0 {
			c.CheckAt = now
		}
		action = keepaliveDispatch{lease: l, release: true}
	}
	return action, nil
}

func (s *Service) planDueKeepalive(ctx context.Context, tx store.Ops, sess store.Session, l store.Lease, now int64, t keepaliveTier, cache *store.SessionCache) (keepaliveDispatch, error) {
	var action keepaliveDispatch
	if cache.Model == "" || sess.Refusal() != nil || sess.WorkspaceBlocked ||
		(sess.State != store.SessionIdle && (sess.State != store.SessionRunning || sess.PendingApprovalCount == 0)) {
		return action, nil
	}
	pending, err := tx.KeepaliveHasInputs(ctx, sess.ID)
	if err != nil || pending {
		return action, err
	}
	if l.Live(now) {
		if l.KeepaliveOnly && cache.ReportedEpoch == l.Epoch {
			return keepaliveDispatch{lease: l, release: true}, nil
		}
		if l.ProviderID != cache.ProviderID {
			return action, nil
		}
		s.mu.Lock()
		e := s.entries[sess.ID]
		if e != nil && e.bound != nil && e.holder.epoch == l.Epoch && e.holder.conn == l.ConnID &&
			!e.pending && !e.abandoned && e.reserved == 0 && s.attached(e.bound) {
			action.conn = e.bound
		}
		s.unlock()
		if action.conn == nil {
			return action, nil
		}
		latestStart := t.latestStart(*cache)
		a := store.KeepaliveAttempt{
			ID: uuid.NewString(), Epoch: l.Epoch, ConnID: l.ConnID, At: now,
			Deadline: latestStart + t.timeout + keepaliveExitGrace.Milliseconds(),
			TTL:      cache.TTL, ContextTokens: cache.ContextTokens,
		}
		cache.Attempt, cache.HadWorker, cache.Eager = a, true, false
		cache.Attempts++
		cache.State, cache.NextAt = store.CacheRunning, now
		cache.CheckAt = min(a.Deadline, cache.ExpiresAt, cache.Until)
		action.lease, action.latestStart = l, latestStart
		action.event = &circusv1.WorkerEvent_Keepalive{
			SessionId: sess.ID, Epoch: uint64(a.Epoch), AttemptId: a.ID,
			TimeoutMs: t.timeout, ContextTokens: a.ContextTokens, Model: cache.Model,
		}
		return action, nil
	}
	p, err := tx.GetProvider(ctx, sess.UserID, cache.ProviderID, now)
	if errors.Is(err, store.ErrNotFound) {
		return action, nil
	}
	if err != nil {
		return action, err
	}
	if !s.readable(p) || store.QuotaOf(p.Usage, cache.Model, now).Excluded {
		return action, nil
	}
	g, err := s.localGate(ctx, tx, gate{}, sess)
	if err != nil {
		return action, err
	}
	s.mu.Lock()
	action.conn = s.keepaliveWorker(sess, g, p, cache.Model)
	s.unlock()
	action.offer = action.conn != nil
	cache.HadWorker = cache.HadWorker || action.offer
	return action, nil
}

// keepaliveWorker ignores slot counts: the offer is for a fork only. The
// worker's provider must be p and offer model, the cache's model (the
// fork keeps the cache warm for it, whatever the session's model is now).
// The store checks the chosen provider again at acquisition.
func (s *Service) keepaliveWorker(sess store.Session, g gate, p store.Provider, model string) *Conn {
	var best *Conn
	for _, c := range s.conns {
		if s.canPlace(c, sess, g) &&
			s.runsAgent(c.workerID, sess.Agent) && s.agentProvider(c.workerID, sess.Agent) == p.ID &&
			p.OffersOn(c.workerID, model, sess.Effort) &&
			(best == nil || c.seq > best.seq) {
			best = c
		}
	}
	return best
}

func (s *Service) dispatchKeepalive(sess store.Session, action keepaliveDispatch, now int64) {
	s.mu.Lock()
	defer s.unlock()
	id, c := sess.ID, action.conn
	e := s.entries[id]
	switch {
	case action.cancel.ID != "":
		a := action.cancel
		if target := s.conns[a.ConnID]; target != nil && s.attached(target) {
			target.queue(id, func(h *hint) {
				h.keepaliveCancel = &circusv1.WorkerEvent_KeepaliveCancel{
					SessionId: id, Epoch: uint64(a.Epoch), AttemptId: a.ID,
				}
			})
		}
	case action.event != nil:
		if e != nil && e.bound == c && e.holder.epoch == action.lease.Epoch && e.holder.conn == action.lease.ConnID {
			c.queue(id, func(h *hint) {
				h.keepalive, h.keepaliveLatestStart = action.event, action.latestStart
			})
		}
	case action.offer && s.attached(c) && s.agentProvider(c.workerID, sess.Agent) == sess.Cache.ProviderID:
		if e == nil {
			e = s.track(id, sess.UserID)
		}
		if e == nil || e.holder != (holder{}) || e.reserved != 0 || (e.offered != nil && !e.offerKeepalive) {
			return
		}
		if e.offered == c && now < e.offeredAt+ScheduleInterval.Milliseconds() {
			return
		}
		e.pin, e.agent = sess.PinnedWorkerID, sess.Agent
		s.moveOffer(id, e, c, true, "keepalive")
		e.offeredAt = now
		c.queue(id, func(h *hint) { h.offer = true })
	case action.release:
		l := action.lease
		if e != nil && e.bound != nil && e.holder.epoch == l.Epoch && e.holder.conn == l.ConnID && e.holder.keepaliveOnly &&
			!e.pending && !e.abandoned && e.reasons == 0 && !s.asked(e, now) {
			s.requestIdle(store.IdleLease{Lease: l}, e, "", now)
		}
	case e != nil && e.offerKeepalive && sess.Cache.State != store.CacheScheduled:
		s.setOffer(id, e, nil, "keepalive_stopped")
		s.forget(id, e)
	}
}

func (s *Service) countPromotedLease(f store.Fence) {
	s.mu.Lock()
	defer s.unlock()
	e := s.entries[f.SessionID]
	if e != nil && e.holder.conn == f.ConnID && e.holder.epoch == f.Epoch && e.holder.keepaliveOnly {
		e.holder.keepaliveOnly = false
		s.setBound(e, e.bound)
		s.leaseGen++
		e.changedAt = s.leaseGen
	}
}

// ArchiveWithCacheEvents publishes switch changes from manual or automatic
// archiving. Authorization and archive eligibility remain in the write.
func ArchiveWithCacheEvents(ctx context.Context, st store.Store, bus Events, waker Waker, ids []string, now int64, archive func(context.Context, store.Ops) error) error {
	var changes [][2]store.Session
	var reschedule, resumeInputs, interrupt []string
	err := st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		beforeRows, err := tx.GetSessions(ctx, ids, now)
		if err != nil {
			return err
		}
		beforeByID := make(map[string]store.Session, len(beforeRows))
		var afterIDs []string
		for _, sess := range beforeRows {
			if sess.Keepalive || (waker != nil && sess.ParentSessionID == "") {
				beforeByID[sess.ID] = sess
				afterIDs = append(afterIDs, sess.ID)
			}
		}
		if err := archive(ctx, tx); err != nil {
			return err
		}
		if len(afterIDs) == 0 {
			return nil
		}
		afterRows, err := tx.GetSessions(ctx, afterIDs, now)
		if err != nil {
			return err
		}
		afterByID := make(map[string]store.Session, len(afterRows))
		for _, sess := range afterRows {
			afterByID[sess.ID] = sess
		}
		var parentIDs []string
		for _, id := range ids {
			before, ok := beforeByID[id]
			if !ok {
				continue
			}
			after, ok := afterByID[id]
			if !ok {
				return store.ErrNotFound
			}
			if before.Keepalive {
				changes = append(changes, [2]store.Session{before, after})
			}
			if waker == nil || before.ParentSessionID != "" {
				continue
			}
			switch {
			case before.ArchivedAt != 0 && after.ArchivedAt == 0:
				pending, err := tx.PendingSessionInputs(ctx, id)
				if err != nil {
					return err
				}
				if pending {
					resumeInputs = append(resumeInputs, id)
				}
			case before.ArchivedAt == 0 && after.ArchivedAt != 0:
				if after.State != before.State {
					reschedule = append(reschedule, id)
				}
				parentIDs = append(parentIDs, id)
			}
		}
		if len(parentIDs) == 0 {
			return nil
		}
		filter := store.SessionFilter{ParentSessionIDs: parentIDs, States: []store.SessionState{store.SessionRunning},
			Now: now, Limit: store.MaxPageSize}
		agentsByParent := make(map[string][]string)
		for {
			agents, err := tx.ListSessions(ctx, filter)
			if err != nil {
				return err
			}
			for _, agent := range agents {
				agentsByParent[agent.ParentSessionID] = append(agentsByParent[agent.ParentSessionID], agent.ID)
			}
			if len(agents) < filter.Limit {
				break
			}
			last := agents[len(agents)-1]
			filter.After = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
		}
		// Preserve request order across parents and listing order within each parent.
		for _, id := range parentIDs {
			interrupt = append(interrupt, agentsByParent[id]...)
		}
		return nil
	})
	if err == nil {
		for _, id := range reschedule {
			waker.Wake(id)
		}
		for _, id := range resumeInputs {
			waker.Wake(id, circusv1.WorkerEvent_Nudge_REASON_INPUT)
		}
		for _, id := range interrupt {
			waker.Wake(id, circusv1.WorkerEvent_Nudge_REASON_INTERRUPT)
		}
		for _, change := range changes {
			PublishCache(bus, waker, change[0], change[1], now)
		}
	}
	return err
}
