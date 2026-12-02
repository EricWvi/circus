package sessions

import (
	"context"
	"errors"
	"hash/maphash"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
)

// reasonSet is a set of Nudge reasons, one bit per reason value.
type reasonSet uint8

const allReasons = reasonSet(1<<circusv1.WorkerEvent_Nudge_REASON_INPUT | 1<<circusv1.WorkerEvent_Nudge_REASON_JOB |
	1<<circusv1.WorkerEvent_Nudge_REASON_INTERRUPT | 1<<circusv1.WorkerEvent_Nudge_REASON_RELEASE |
	1<<circusv1.WorkerEvent_Nudge_REASON_APPROVAL | 1<<circusv1.WorkerEvent_Nudge_REASON_BGTASK_STOP)

func reasonsOf(rs ...circusv1.WorkerEvent_Nudge_Reason) reasonSet {
	var out reasonSet
	for _, r := range rs {
		if r > 0 && r < 8 {
			out |= 1 << r
		}
	}
	return out & allReasons
}

func (r reasonSet) list() []circusv1.WorkerEvent_Nudge_Reason {
	var out []circusv1.WorkerEvent_Nudge_Reason
	for v := circusv1.WorkerEvent_Nudge_REASON_INPUT; v <= circusv1.WorkerEvent_Nudge_REASON_BGTASK_STOP; v++ {
		if r&(1<<v) != 0 {
			out = append(out, v)
		}
	}
	return out
}

// turnReasons are the reasons that make a holder start a turn: taking
// inputs, and delivering job notices.
const turnReasons = reasonInput | reasonJob | reasonApproval

const (
	reasonInput     = reasonSet(1 << circusv1.WorkerEvent_Nudge_REASON_INPUT)
	reasonJob       = reasonSet(1 << circusv1.WorkerEvent_Nudge_REASON_JOB)
	reasonInterrupt = reasonSet(1 << circusv1.WorkerEvent_Nudge_REASON_INTERRUPT)
	reasonRelease   = reasonSet(1 << circusv1.WorkerEvent_Nudge_REASON_RELEASE)
	reasonApproval  = reasonSet(1 << circusv1.WorkerEvent_Nudge_REASON_APPROVAL)
	// reasonBgtaskStop: the user asked to stop background tasks; it stays
	// pending until the holder reads SECTION_BGTASK_STOPS.
	reasonBgtaskStop = reasonSet(1 << circusv1.WorkerEvent_Nudge_REASON_BGTASK_STOP)
)

// holder is a lease as this process last saw it in the store.
type holder struct {
	conn, worker, boot string
	epoch              int64
	// provider is the provider the lease was acquired under.
	provider string
}

// entry is the in-memory state of one tracked session: the lease binding
// this process knows of, an outstanding Offer, and the pending Nudge
// reasons (level-triggered: each stays pending until the holder has acted
// on it, and every pending reason is re-sent after Attach and ResumeLeases).
type entry struct {
	user string
	// local, pin and agent are the session's local mode, pinned worker
	// and agent, which never change; set when the session is offered
	// (Attach checks them before it moves an Offer) or gets a queue reason
	// (reclaim counts a waiter only where it may run).
	local   bool
	pin     string
	agent   store.AgentKind
	holder  holder // zero when no live lease is known
	bound   *Conn  // the live connection named by holder.conn, if any
	offered *Conn
	// offeredAt is when the Offer was made (Unix ms).
	offeredAt int64
	reasons   reasonSet
	// held: the session's turns are held (its workspace or ledger
	// snapshot is not ready, or the snapshot owes a merge's rebase or a
	// discard's reset), as the last read of it said. A Nudge then leaves
	// out the reasons that start turns; they stay pending and go out with
	// the Wake that ends the hold.
	held bool
	// gen is, per reason, the Wake generation that last set it. An
	// operation clears a reason only if it was set no later than the
	// generation the operation observed before reading the store, so a
	// reason raised by a commit the operation did not see stays pending.
	gen       [8]uint64
	interrupt int64
	// pending: the lease was acquired and its Lease reply has not reached
	// the link yet. It is extended while its AcquireLease operation is
	// open; abandoned: that operation ended without delivering the reply
	// (unwatched, send failed, link closed), so the worker never learned
	// the lease and it is no longer extended (it expires).
	pending, abandoned bool
	// known: this process has bound the lease itself (AcquireLease,
	// ResumeLeases, or a store lease found bound to one of its live
	// connections). A resumption of a lease not known is the first one
	// after a restart, whoever created the entry.
	known bool
	// token identifies the acquisition pending and abandoned belong to;
	// 0 after a resumption.
	token uint64
	// reserved counts AcquireLease and ResumeLeases operations that hold
	// the entry while their transaction runs; a reserved entry is never
	// forgotten.
	reserved int
	// deferred holds the reasons of an evaluation skipped while the entry
	// was reserved (bit 0 marks one without reasons); the end of the
	// reservation queues it again (unreserve).
	deferred reasonSet
	// queue is why the queued session could not be offered when it was
	// last evaluated (UNSPECIFIED: nothing known against it), and, with
	// PROVIDER_FULL, providers are the full providers of the workers that
	// could run it then (ordered, distinct). An entry that holds only a
	// reason is kept until the reason clears, and gives way to a lease
	// when the table is full (room).
	queue     circusv1.QueueReason
	providers []string
	// refused holds AcquireLease's PROVIDER_UNAVAILABLE refusals of the
	// session, one per worker with a live connection at most (refuse):
	// while what could change the outcome stands still, the session is not
	// offered to that worker again and the refusal's reason stands for it
	// (refusal), so a disagreement between this process and the store
	// costs one refusal, not a loop.
	refused []refusal
	// claim is the full provider whose idle lease was last asked back for
	// this waiting session (reclaim), at claimAt (Unix ms): while that
	// request is outstanding (ReleaseIdleTimeout) the session counts toward
	// no other provider's releases, so one waiting session gets at most one
	// lease asked back. The release of a lease of that provider ends it.
	claim   string
	claimAt int64
	// derivedAt is when an evaluation last derived queue (Unix ms).
	derivedAt int64
	// gone is when the last connection of the holder's boot closed while
	// this lease was bound to none of the holder's live connections (Unix
	// ms): the session's worker_disconnected_at. 0 while the holder is
	// connected, without a holder, and when unknown (a lease this process
	// has not seen a connection of its holder's boot close for). Only a
	// lease's binding (bind) and its end (unbind) clear it.
	gone int64
	// changedAt is s.leaseGen when the lease was last bound to a live
	// connection or forgotten (unbind), so an evaluation can tell that its
	// read predates either (a resumption moves a lease without a new
	// epoch; a release keeps it).
	changedAt uint64
	// askedAt is when a ReleaseIdle for the current lease was last queued
	// on its bound connection (Unix ms), 0 when never. Binding the lease to
	// another connection, its end and a turn's start clear it; past
	// ReleaseIdleTimeout it is no longer outstanding, and the lease is
	// asked again only after the leases never asked.
	askedAt int64
}

// bit returns the reason value of a one-reason set.
func bit(r reasonSet) int {
	for v := 1; v < 8; v++ {
		if r == 1<<v {
			return v
		}
	}
	return 0
}

// Wake implements Waker.
func (s *Service) Wake(sessionID string, reasons ...circusv1.WorkerEvent_Nudge_Reason) {
	rs := reasonsOf(reasons...)
	s.mu.Lock()
	defer s.unlock()
	e := s.entries[sessionID]
	if e != nil {
		s.addReasons(e, rs)
	}
	if !s.queueWake(sessionID, rs) && e != nil {
		// The Wake queue is full: nudge a bound holder at once with the
		// level it last saw, rather than hold its hint back.
		s.nudge(sessionID, e)
	}
}

// queueWake schedules session id for evaluation and reports whether it is
// queued; s.mu held. Past MaxWakeQueue it is not: the fallback scan finds
// queued sessions, and Wake nudges tracked ones directly.
func (s *Service) queueWake(id string, rs reasonSet) bool {
	if _, ok := s.wakes[id]; !ok && len(s.wakes) >= MaxWakeQueue {
		return false
	}
	s.wakes[id] |= rs
	s.signal()
	return true
}

func (s *Service) signal() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// addReasons raises reasons on e at a new generation; s.mu held.
func (s *Service) addReasons(e *entry, rs reasonSet) {
	if rs == 0 {
		return
	}
	s.gen++
	for v := 1; v < 8; v++ {
		if rs&(1<<v) != 0 {
			e.gen[v] = s.gen
		}
	}
	e.reasons |= rs
}

// generation returns the current Wake generation, for clearReasons.
func (s *Service) generation() uint64 {
	s.mu.Lock()
	defer s.unlock()
	return s.gen
}

// clearReasons clears rs on session id's entry where they were set no
// later than generation g and the entry's lease is still epoch.
func (s *Service) clearReasons(id string, epoch int64, rs reasonSet, g uint64) {
	s.mu.Lock()
	defer s.unlock()
	e := s.entries[id]
	if e == nil || e.holder.epoch != epoch {
		return
	}
	had := e.reasons
	for v := 1; v < 8; v++ {
		if rs&(1<<v) != 0 && e.gen[v] <= g {
			e.reasons &^= 1 << v
		}
	}
	// The holder acted on the last reason: the session may be idle now, and
	// sessions waiting for its lease's provider need not wait for the fallback (a
	// spurious reason raised again by a stale read is cleared here too).
	if had != 0 && e.reasons == 0 {
		s.wantReclaim(e.holder.provider)
	}
}

// track returns session id's entry, creating it unless the table is full
// (entries holding only a queue reason give way to it); s.mu held.
func (s *Service) track(id, user string) *entry {
	e := s.entries[id]
	if e == nil {
		if !s.room(1) {
			s.later(slog.LevelWarn, "session table full; session not tracked", slog.String("session_id", id))
			return nil
		}
		e = &entry{}
		s.entries[id] = e
	}
	if user != "" {
		e.user = user
	}
	return e
}

// room makes room for n new entries, dropping entries that hold only a
// queue reason or refusals (their sessions read UNSPECIFIED until
// evaluated again, and a dropped refusal costs at most one more), and
// reports whether there is room; s.mu held.
func (s *Service) room(n int) bool {
	for id, e := range s.entries {
		if len(s.entries)+n <= s.maxTracked {
			break
		}
		if (e.queue != 0 || len(e.refused) > 0) && e.holder == (holder{}) && e.offered == nil && e.bound == nil && e.reserved == 0 {
			// Dropped silently: the reason did not go away, the table only
			// forgets it, so no event says it cleared.
			delete(s.entries, id)
		}
	}
	return len(s.entries)+n <= s.maxTracked
}

// unreserve ends one reservation of session id's entry (AcquireLease,
// ResumeLeases) and queues an evaluation skipped meanwhile; s.mu held.
func (s *Service) unreserve(id string) {
	e := s.entries[id]
	if e == nil {
		return
	}
	e.reserved--
	if e.reserved == 0 && e.deferred != 0 {
		s.requeue(id, e.deferred&allReasons, 0)
		e.deferred = 0
	}
	s.forget(id, e)
}

// forget drops e when it holds nothing; s.mu held.
func (s *Service) forget(id string, e *entry) {
	if e.holder == (holder{}) && e.offered == nil && e.bound == nil && e.reserved == 0 && e.queue == 0 && len(e.refused) == 0 {
		delete(s.entries, id)
	}
}

// setQueue records session id's queue reason and, with PROVIDER_FULL, the
// full providers it waits for, and announces a change of reason with an
// ephemeral KIND_QUEUE event and a log record; s.mu held, so the events of
// one session go out in order.
func (s *Service) setQueue(id string, e *entry, r circusv1.QueueReason, providers []string) {
	e.providers = providers
	if e.queue == r {
		return
	}
	e.queue = r
	name := strings.ToLower(strings.TrimPrefix(r.String(), "QUEUE_REASON_"))
	s.cfg.Bus.Ephemeral(id, &circusv1.SessionEvent{TsUnixMs: s.nowMs(), Kind: circusv1.SessionEvent_KIND_QUEUE,
		PayloadJson: `{"queue_reason":"` + name + `"}`, Ephemeral: true})
	s.later(slog.LevelInfo, "queue reason changed", slog.String("session_id", id), slog.String("reason", name),
		slog.String("provider_ids", strings.Join(providers, ",")))
}

// clearQueue clears session id's queue reason, if it is tracked; s.mu
// held. The caller forgets the entry when it holds nothing else.
func (s *Service) clearQueue(id string, e *entry) {
	if e != nil {
		s.setQueue(id, e, 0, nil)
	}
}

// setGone records session id's worker_disconnected_at and announces a
// change with an ephemeral KIND_WORKER event; s.mu held, so the events of
// one session go out in order. Setting 0 on an entry never marked sends
// nothing.
func (s *Service) setGone(id string, e *entry, at int64) {
	if e.gone == at {
		return
	}
	e.gone = at
	s.cfg.Bus.Ephemeral(id, &circusv1.SessionEvent{TsUnixMs: s.nowMs(), Kind: circusv1.SessionEvent_KIND_WORKER,
		PayloadJson: `{"disconnected_at_unix_ms":"` + strconv.FormatInt(at, 10) + `"}`, Ephemeral: true})
	if at != 0 {
		s.later(slog.LevelInfo, "worker disconnect marked", slog.String("session_id", id), slog.String("worker_id", e.holder.worker),
			slog.String("boot_id", e.holder.boot), slog.Int64("disconnected_at_unix_ms", at))
	} else {
		s.later(slog.LevelInfo, "worker disconnect cleared", slog.String("session_id", id), slog.String("worker_id", e.holder.worker),
			slog.String("boot_id", e.holder.boot))
	}
}

// WorkerDisconnectedAt returns when the worker holding session id's lease
// lost its last connection (Unix ms), or 0 while it is connected, when no
// lease is held, or when that is unknown.
func (s *Service) WorkerDisconnectedAt(id string) int64 {
	s.mu.Lock()
	defer s.unlock()
	if e := s.entries[id]; e != nil {
		return e.gone
	}
	return 0
}

// Now is the scheduler's clock: the time it judges leases at.
func (s *Service) Now() time.Time { return s.clk.Now() }

// QueueReason returns why queued session id is not running yet, as of its
// last evaluation; UNSPECIFIED when nothing is known against it.
func (s *Service) QueueReason(id string) circusv1.QueueReason {
	s.mu.Lock()
	defer s.unlock()
	if e := s.entries[id]; e != nil {
		return e.queue
	}
	return circusv1.QueueReason_QUEUE_REASON_UNSPECIFIED
}

// waitsFor reports whether e waits as PROVIDER_FULL for provider p.
func (e *entry) waitsFor(p string) bool {
	return e.queue == circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL && slices.Contains(e.providers, p)
}

// providerFreed notes that a lease acquired under provider p ended:
// sessions queued because p was full are evaluated again; s.mu held.
func (s *Service) providerFreed(p string) {
	if p == "" {
		return
	}
	s.provEpoch++
	for id, e := range s.entries {
		if e.waitsFor(p) {
			s.queueWake(id, 0)
		}
		if e.claim == p {
			e.claim = ""
		}
	}
}

// claimedElsewhere reports whether a release asked for waiting session e
// under a provider other than p is outstanding at now.
func (e *entry) claimedElsewhere(p string, now int64) bool {
	return e.claim != "" && e.claim != p && now < e.claimAt+ReleaseIdleTimeout.Milliseconds()
}

// wantReclaim asks the scheduler to look for idle leases of provider p to
// ask back for the sessions waiting as PROVIDER_FULL; s.mu held. Past
// MaxWakeQueue providers it is dropped: the fallback asks again.
func (s *Service) wantReclaim(p string) {
	if p == "" {
		return
	}
	if _, ok := s.reclaims[p]; !ok && len(s.reclaims) >= MaxWakeQueue {
		return
	}
	s.reclaims[p] = struct{}{}
	s.signal()
}

// releaseNeed returns how many more leases of provider p to ask back at
// now: the sessions waiting as PROVIDER_FULL for it that could take a
// freed lease, less the requests still outstanding for its leases; s.mu
// held. Without exact every waiter counts, an upper bound; with exact only
// a waiter that a live, attached connection of the worker's current boot
// may run with p (its pin and local mode honoured, the agent installed
// and the worker's provider for it p), so a waiter whose workers are all
// offline asks for nothing. A waiter for several full providers counts
// toward each of them until a release is asked for it under one; then it
// counts toward that one only while the request is outstanding (claim), so
// one waiting session gets at most one lease asked back, from whichever of
// its full providers has an idle lease first.
func (s *Service) releaseNeed(p string, now int64, exact bool) int {
	n := 0
	for _, e := range s.entries {
		if e.waitsFor(p) && !e.claimedElsewhere(p, now) && (!exact || s.runnable(e, p)) {
			n++
		}
		if e.holder.provider == p && s.asked(e, now) {
			n--
		}
	}
	return n
}

// runnable reports whether waiting session e could run with provider p on
// a connection now, the worker's agents and provider choice allowing; s.mu
// held.
func (s *Service) runnable(e *entry, p string) bool {
	for _, c := range s.conns {
		if !c.closed && !s.stale(c) && c.attached && c.userID == e.user && c.runs(e.local, e.pin) &&
			s.runsAgent(c.workerID, e.agent) && s.agentProvider(c.workerID, e.agent) == p {
			return true
		}
	}
	return false
}

// asked reports whether a ReleaseIdle for e's lease is outstanding at now;
// s.mu held.
func (s *Service) asked(e *entry, now int64) bool {
	return e.askedAt != 0 && now < e.askedAt+ReleaseIdleTimeout.Milliseconds()
}

// askable reports whether the lease l, which the store found idle under
// provider p, may get a ReleaseIdle now: the entry still names that lease
// (epoch, holder, provider), it is bound to l's connection, live,
// attached and of the worker's current boot, its Lease reply was
// delivered, no Nudge reason is pending for it, no acquisition or
// resumption holds it, and no request for it is outstanding; s.mu held.
func (s *Service) askable(e *entry, l store.IdleLease, p string, now int64) bool {
	if e == nil || e.holder.epoch != l.Epoch || e.holder.worker != l.WorkerID || e.holder.boot != l.BootID || e.holder.provider != p {
		return false
	}
	c := e.bound
	return c != nil && c.id == l.ConnID && !c.closed && c.attached && !s.stale(c) && e.reasons == 0 && !e.pending && !e.abandoned &&
		e.reserved == 0 && !s.asked(e, now)
}

// reclaim asks the holders of provider p's idle leases to release them
// (ReleaseIdle), one lease per waiting session that could take it (see
// releaseNeed) beyond the requests already outstanding, least recent
// activity first. Every page of the provider's idle leases is read
// without s.mu, so each lease is checked again against its entry before
// it is asked (askable). The holder decides: it releases an idle session
// as its idle timer would and keeps a busy one. A released lease wakes
// the waiting sessions (providerFreed).
//
// The count is a best effort, at worst one release too many or a waiter
// served 30 s late: a lease released while the store is read leaves its
// waiters counted until their evaluation, a request already sent is not
// taken back when the waiter no longer needs it (offered elsewhere,
// stopped, the cap raised), and a lease's note input after its release
// (a ledger collection's) queues it again behind the waiter.
func (s *Service) reclaim(ctx context.Context, p string) {
	s.mu.Lock()
	need := s.releaseNeed(p, s.nowMs(), false)
	s.unlock()
	if need <= 0 {
		return
	}
	var err error
	var leases []store.IdleLease
	var after *store.SessionCursor
	for err == nil {
		tctx, cancel := storeCtx(ctx)
		var page []store.IdleLease
		page, err = s.cfg.Store.ListIdleLeases(tctx, p, s.nowMs(), after, s.idlePage)
		cancel()
		leases = append(leases, page...)
		if err != nil || len(page) < s.idlePage {
			break
		}
		last := page[len(page)-1]
		after = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.SessionID}
	}
	if err != nil {
		if ctx.Err() == nil {
			s.log.Warn("idle lease read failed; the fallback retries", "provider_id", p, "error", err)
		}
		return
	}
	s.mu.Lock()
	defer s.unlock()
	now := s.nowMs()
	need = s.releaseNeed(p, now, true)
	// Leases never asked go first; one whose holder kept it after an
	// earlier request (it found the session busy) is asked again only
	// after them, so a holder that keeps declining never blocks the others.
	for _, again := range []bool{false, true} {
		for _, l := range leases {
			if need <= 0 {
				return
			}
			e := s.entries[l.SessionID]
			if e == nil || (e.askedAt != 0) != again || !s.askable(e, l, p, now) {
				continue
			}
			c := e.bound
			e.askedAt = now
			epoch := e.holder.epoch
			c.queue(l.SessionID, func(h *hint) { h.release = epoch })
			need--
			s.claimWaiter(p, now)
			s.later(slog.LevelInfo, "idle release requested", slog.String("session_id", l.SessionID), slog.String("provider_id", p),
				slog.String("worker_id", c.workerID), slog.String("conn_id", c.id), slog.Int64("epoch", epoch))
		}
	}
}

// claimWaiter attributes a release just asked under provider p to one
// waiting session that counts toward p (releaseNeed), preferring one no
// request was asked for yet; s.mu held.
func (s *Service) claimWaiter(p string, now int64) {
	var pick *entry
	for _, e := range s.entries {
		if !e.waitsFor(p) || e.claimedElsewhere(p, now) || !s.runnable(e, p) {
			continue
		}
		if pick == nil || (pick.claim == p && e.claim != p) {
			pick = e
		}
	}
	if pick != nil {
		pick.claim, pick.claimAt = p, now
	}
}

// mayIdle notes that session id's lease at epoch may have become idle (a
// turn ended, a background task ended): if sessions wait for its
// provider, the provider's idle leases are looked for. With started (a
// turn started) the session is busy instead, and a ReleaseIdle still
// outstanding is void: its holder keeps the session, so the end of the
// turn may ask again at once.
func (s *Service) mayIdle(id string, epoch int64, started bool) {
	s.mu.Lock()
	defer s.unlock()
	e := s.entries[id]
	if e == nil || e.holder.epoch != epoch {
		return
	}
	if started {
		e.askedAt = 0
		return
	}
	s.wantReclaim(e.holder.provider)
	s.nudge(id, e)
}

// ProvidersChanged tells the scheduler that user userID's providers or
// their use changed (a provider created, updated or deleted, a worker's
// agent given another provider): every queued session of the user is
// evaluated again (scanUser), a simple full rescan. Leases are never
// revoked for it.
func (s *Service) ProvidersChanged(userID string) {
	s.mu.Lock()
	defer s.unlock()
	s.provEpoch++
	s.scanUsers(userID)
}

// scanUsers queues a full evaluation of the queued sessions of the users;
// s.mu held. Their tracked queued sessions are evaluated at once too, so
// a scan dropped past MaxWakeQueue users still re-derives their reasons.
func (s *Service) scanUsers(users ...string) {
	for _, u := range users {
		for id, e := range s.entries {
			if e.queue != 0 && e.user == u {
				s.queueWake(id, 0)
			}
		}
		if _, ok := s.userScans[u]; ok || len(s.userScans) < MaxWakeQueue {
			s.userScans[u] = struct{}{}
		}
		s.rescan[u] = struct{}{}
	}
	s.signal()
}

// OnlineWorkers reports which of the user's workers have a worker process
// connected now (a link with a boot id), for ListWorkers.
func (s *Service) OnlineWorkers(_ context.Context, userID string) (map[string]bool, error) {
	s.mu.Lock()
	defer s.unlock()
	out := make(map[string]bool)
	for _, c := range s.conns {
		if !c.closed && c.bootID != "" && c.userID == userID {
			out[c.workerID] = true
		}
	}
	return out, nil
}

// updateConn is a connection of worker workerID that takes UpdateMachine:
// attached, of the worker's current boot and listing the feature, the
// latest one when there are several; s.mu held.
func (s *Service) updateConn(workerID string) *Conn {
	var out *Conn
	for _, c := range s.conns {
		if c.workerID == workerID && c.updatable && !c.closed && c.attached && !s.stale(c) && (out == nil || c.seq > out.seq) {
			out = c
		}
	}
	return out
}

// Updatable reports whether worker workerID has a live connection that
// takes UpdateMachine (see UpdateMachine).
func (s *Service) Updatable(workerID string) bool {
	s.mu.Lock()
	defer s.unlock()
	return s.updateConn(workerID) != nil
}

// UpdateMachine queues u on a live connection of worker workerID that
// takes it (attached, of the worker's current boot, its Hello listed
// wire.FeatureMachineUpdate) and reports whether there was one. It is sent
// once, on that connection's hint stream, and never resent: if the
// connection closes first it is lost.
func (s *Service) UpdateMachine(workerID string, u *circusv1.UpdateMachine) bool {
	s.mu.Lock()
	defer s.unlock()
	c := s.updateConn(workerID)
	if c == nil {
		return false
	}
	c.update = u
	select {
	case c.kick <- struct{}{}:
	default:
	}
	return true
}

func (s *Service) setBound(e *entry, c *Conn) {
	if e.bound == c {
		return
	}
	if e.bound != nil {
		e.bound.leases--
		s.freed(e.bound, 1)
	}
	e.bound = c
	if c != nil {
		c.leases++
	}
}

// setOffer moves session id's Offer to c (nil withdraws it) for cause, a
// short word for the debug log; s.mu held.
func (s *Service) setOffer(id string, e *entry, c *Conn, cause string) {
	if e.offered == c {
		return
	}
	dbg := s.dbg
	if o := e.offered; o != nil {
		o.offers--
		s.freed(o, 1)
		if dbg {
			s.offerLog("offer withdrawn", id, o, cause)
		}
	}
	e.offered = c
	if c != nil {
		c.offers++
		e.offeredAt = s.nowMs()
		if dbg {
			s.offerLog("offer queued", id, c, cause)
		}
	}
}

// offerLog collects a debug record of an Offer change on c; s.mu held.
func (s *Service) offerLog(msg, id string, c *Conn, cause string) {
	s.later(slog.LevelDebug, msg, slog.String("session_id", id), slog.String("worker_id", c.workerID),
		slog.String("conn_id", c.id), slog.Int("load", c.leases+c.offers), slog.String("cause", cause))
}

// freed notes that c's load fell by n: when that took it from full to not
// full, its user's queued sessions are offered again; s.mu held.
func (s *Service) freed(c *Conn, n int) {
	load := c.leases + c.offers
	if c.attached && !c.closed && load < c.max && load+n >= c.max {
		s.rescan[c.userID] = struct{}{}
		s.signal()
	}
}

// bind records that session id's lease l is held through connection c (nil
// when that connection is not live here); s.mu held. A different lease
// than the one recorded before means the old holder lost it (its binding
// dropped for cause, see unbind): the old connection gets LeaseRevoked
// unless revokeOld is false.
func (s *Service) bind(id string, e *entry, l store.Lease, c *Conn, revokeOld bool, cause string) {
	h := holder{conn: l.ConnID, worker: l.WorkerID, boot: l.BootID, epoch: l.Epoch, provider: l.ProviderID}
	old := e.holder
	if old != (holder{}) && (old.epoch != h.epoch || old.worker != h.worker || old.boot != h.boot) {
		s.unbind(id, e, revokeOld, cause)
	}
	e.holder = h
	if c != nil && e.bound != c {
		// A ReleaseIdle queued on another connection went with it.
		e.askedAt = 0
	}
	// pending and abandoned belong to an acquisition (its token): only
	// AcquireLease and ResumeLeases, the two ways a lease is bound to a
	// connection of this process, set or reset them.
	s.setBound(e, c)
	if c != nil {
		s.leaseGen++
		e.changedAt = s.leaseGen
		// Bound to a live connection: the holder is connected again.
		s.setGone(id, e, 0)
	}
	s.setOffer(id, e, nil, "bound")
	s.clearQueue(id, e)
	e.refused = nil
}

// unbind forgets e's lease; s.mu held. With revoke the connection it was
// bound to gets LeaseRevoked for its epoch. Forgetting a tracked lease is
// a debug "lease binding dropped" for cause, unless cause is "" (lost,
// which logs the committed loss itself).
func (s *Service) unbind(id string, e *entry, revoke bool, cause string) {
	if cause != "" && e.holder != (holder{}) {
		s.bindingDropped(id, e.holder, cause)
	}
	if revoke && e.holder.epoch > 0 {
		c := e.bound
		if c == nil {
			c = s.conns[e.holder.conn]
		}
		if c != nil {
			epoch := e.holder.epoch
			c.queue(id, func(h *hint) { h.revoke = epoch })
		}
	}
	s.setBound(e, nil)
	s.setGone(id, e, 0)
	s.leaseGen++
	e.changedAt = s.leaseGen
	s.providerFreed(e.holder.provider)
	e.holder = holder{}
	e.reasons, e.interrupt, e.askedAt = 0, 0, 0
	e.pending, e.abandoned, e.known, e.token = false, false, false, 0
}

// liveConn returns the registered connection with id, if it belongs to
// worker; s.mu held.
func (s *Service) liveConn(id, worker string) *Conn {
	if c := s.conns[id]; c != nil && c.workerID == worker && !c.closed {
		return c
	}
	return nil
}

// nudge queues a Nudge for e's pending reasons on its bound connection;
// s.mu held. Before Attach it waits in the connection's outbox.
func (s *Service) nudge(id string, e *entry) {
	if e.bound != nil && e.reasons != 0 {
		e.bound.queue(id, func(h *hint) { h.nudge = true })
	}
}

// lost applies a committed lease loss: the boundary event is announced,
// the binding forgotten, the holder's connection told (unless it caused the
// loss itself: initiator), and the session offered again when it has work
// (mayOffer; false where the same transaction gave the lease to someone).
// It returns the records to write once the caller's own follow-ups are
// done: those of its critical section, then the loss's "lease ended" for
// reason. A repeated release is not a loss: nothing is applied or logged.
func (s *Service) lost(l store.LeaseLoss, initiator *Conn, mayOffer bool, reason string) (recs []logRec) {
	if l.Repeated {
		return nil
	}
	id := l.Released.SessionID
	s.mu.Lock()
	// Deferred, so a panicking callback still releases s.mu.
	defer func() {
		recs = s.unlockKeep()
		if r, ok := leaseEnd(l, reason); ok {
			recs = append(recs, r)
		}
		if reason == endExpired && l.Session.DeletionDeadline != 0 && l.Released.ExpiresAt == l.Session.DeletionDeadline {
			recs = append(recs, logRec{level: slog.LevelWarn, msg: "revoking a deleting session lease after its grace period",
				attrs: []slog.Attr{slog.String("session_id", l.Session.ID), slog.String("worker_id", l.Released.WorkerID),
					slog.Int64("epoch", l.Released.Epoch)}})
		}
	}()
	s.losses++
	revoke := initiator == nil || initiator.id != l.Released.ConnID
	s.providerFreed(l.Released.ProviderID)
	e := s.entries[id]
	switch {
	case e != nil && e.holder.epoch == l.Released.Epoch && e.holder.worker == l.Released.WorkerID:
		s.unbind(id, e, revoke, "")
	case revoke:
		if c := s.liveConn(l.Released.ConnID, l.Released.WorkerID); c != nil {
			epoch := l.Released.Epoch
			c.queue(id, func(h *hint) { h.revoke = epoch })
		}
	}
	// Announced after unbind cleared a disconnect mark (KIND_WORKER): the
	// two are published in that order, which keeps the order a watcher
	// sees stable against its next writes (best effort: a catch-up in
	// between may still deliver the stored boundary first). Paths that end
	// a lease in a write of their own (RecoverSession) announce the boundary before the Wake that clears
	// the mark; clients must not rely on either order.
	if l.Interrupted && l.Session.LastEventSeq > 0 {
		s.cfg.Bus.Durable(id, uint64(l.Session.LastEventSeq))
	}
	if mayOffer && l.Session.State == store.SessionQueued {
		s.queueWake(id, 0)
	} else if e != nil {
		s.forget(id, e)
	}
	return nil
}

// schedule runs the scheduler until ctx ends: it evaluates queued Wakes
// and rescans users. It never runs the lease upkeep, so a long backlog of
// scheduling work cannot delay lease extension or expiry.
func (s *Service) schedule(ctx context.Context) {
	defer s.loops.Done()
	for {
		s.processWakes(ctx)
		select {
		case <-ctx.Done():
			return
		case <-s.kick:
		}
	}
}

// upkeep runs the lease upkeep on its own timer until ctx ends: expiry
// every SweepInterval, extension every ExtendInterval and, every
// ScheduleInterval, the session_schedule fallback (handed to the
// scheduler) and the approval expiry. It starts with alarm, armed by Start
// for SweepInterval after now.
func (s *Service) upkeep(ctx context.Context, now time.Time, alarm <-chan time.Time) {
	defer s.loops.Done()
	next := [3]time.Time{now.Add(SweepInterval), now.Add(ExtendInterval), now.Add(ScheduleInterval)}
	for {
		select {
		case <-ctx.Done():
			return
		case <-alarm:
		}
		now = s.clk.Now()
		s.mu.Lock()
		off := s.noUpkeep
		s.unlock()
		if off {
			next = [3]time.Time{now.Add(SweepInterval), now.Add(ExtendInterval), now.Add(ScheduleInterval)}
		}
		if !now.Before(next[0]) {
			at := now.UnixMilli()
			if s.expire(ctx, at) {
				s.sweepDeleting(ctx, at)
			}
			next[0] = now.Add(SweepInterval)
		}
		if !now.Before(next[1]) {
			s.extend(ctx)
			next[1] = now.Add(ExtendInterval)
		}
		if !now.Before(next[2]) {
			s.fallback(ctx)
			next[2] = now.Add(ScheduleInterval)
		}
		soonest := next[0]
		for _, t := range next[1:] {
			if t.Before(soonest) {
				soonest = t
			}
		}
		// Armed for the instant itself: the round's store work may have
		// taken time (or a fake clock moved) since now was read.
		alarm = clock.Until(s.clk, soonest)
		s.rounds.Add(1)
	}
}

// processWakes evaluates every queued Wake and rescans users whose
// connections attached or went from full to not full.
func (s *Service) processWakes(ctx context.Context) {
	for ctx.Err() == nil {
		s.mu.Lock()
		wakes, users, scans, reclaims := s.wakes, s.rescan, s.userScans, s.reclaims
		if len(wakes) == 0 && len(users) == 0 && len(scans) == 0 && len(reclaims) == 0 {
			s.unlock()
			return
		}
		s.wakes, s.rescan, s.userScans = make(map[string]reasonSet), make(map[string]struct{}), make(map[string]struct{})
		s.reclaims = make(map[string]struct{})
		s.busy++
		s.unlock()
		for id, rs := range wakes {
			s.evaluate(ctx, id, rs)
		}
		for u := range scans {
			s.scanUser(ctx, u)
		}
		for u := range users {
			s.rescanUser(ctx, u)
		}
		// Last: the evaluations above may have offered waiting sessions
		// (a lease ended) or found more of them waiting.
		for p := range reclaims {
			s.reclaim(ctx, p)
		}
		s.mu.Lock()
		s.busy--
		s.unlock()
	}
}

// evaluate re-derives what session id needs from the store: a Nudge to
// its holder, an Offer to a worker, a LeaseRevoked to a holder that lost it,
// or nothing.
func (s *Service) evaluate(ctx context.Context, id string, rs reasonSet) {
	s.mu.Lock()
	gen, losses, prev := s.leaseGen, s.losses, s.entries[id]
	s.unlock()
	now := s.nowMs()
	tctx, cancel := storeCtx(ctx)
	st, err := s.cfg.Store.SettleSession(tctx, id, now)
	cancel()
	if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrInvalid) {
		s.mu.Lock()
		delete(s.staleReads, id)
		if e := s.entries[id]; e != nil {
			s.unbind(id, e, true, "session_gone")
			s.setOffer(id, e, nil, "session_gone")
			e.queue, e.refused = 0, nil // the session is gone; nobody watches it
			s.forget(id, e)
		}
		s.unlock()
		return
	}
	if err != nil {
		if ctx.Err() == nil {
			s.log.Warn("session scheduling read failed; the fallback retries", "session_id", id, "error", err)
		}
		return
	}
	if st.Loss != nil {
		// Written when the evaluation is done, after s.mu is released.
		recs := s.lost(*st.Loss, nil, false, endExpired)
		defer func() { s.write(ctx, recs) }()
	}
	var g gate
	if !st.Lease.Live(now) && !st.Session.Deleting && st.Session.State == store.SessionQueued {
		if g, err = s.gateOf(ctx, st.Session, now); err != nil {
			if ctx.Err() == nil {
				s.log.Warn("provider read failed; the fallback retries", "session_id", id, "error", err)
			}
			return
		}
	}
	// Re-raising rs here gives it a newer generation than the Wake's, so
	// an operation that started between the Wake and now no longer clears
	// it: at worst a spurious reason, re-sent with every Nudge, resume or
	// lease reply until the holder's next TakeInputs (which finds nothing
	// and clears it), never a lost one.
	s.mu.Lock()
	defer s.unlock()
	// The reads above ran without s.mu: an AcquireLease or ResumeLeases may
	// have bound a newer lease since, or be binding one now, and the lease
	// read may have ended since. Acting on the stale read would revoke a
	// new lease and offer the session again, unbind a lease just resumed on
	// a new connection (the read names the closed one), or track a holder
	// for a lease that has ended (which a later close of its boot would
	// mark disconnected). So the session is evaluated again instead, at
	// once, when since the read began a newer epoch was bound, the entry
	// was bound to a live connection or unbound, the entry was forgotten,
	// replaced or created (an AcquireLease or ResumeLeases reserving it),
	// or, with no entry before or now, any lease loss was
	// applied (it may have been this session's); and when its reservation
	// ends while an acquisition is in flight.
	// Each session is read again at most MaxStaleRetries times in a row;
	// past that it waits for the next fallback pass, so churn elsewhere
	// cannot keep it re-reading, and a stale read is never acted on.
	cur := s.entries[id]
	if (cur != nil && (cur.holder.epoch > st.Lease.Epoch || cur.changedAt > gen)) || cur != prev ||
		(prev == nil && cur == nil && st.Lease.Live(now) && s.losses != losses) {
		s.retryStale(id, rs, st.Session.InterruptTurnNo)
		return
	}
	delete(s.staleReads, id)
	if e := cur; e != nil {
		if e.reserved > 0 && !st.Lease.Live(now) {
			e.deferred |= rs | reasonSet(1) // nonzero even without reasons
			return
		}
	}
	if st.Lease.Live(now) {
		e := s.track(id, st.Session.UserID)
		if e == nil {
			return
		}
		s.clearQueue(id, e)
		live := s.liveConn(st.Lease.ConnID, st.Lease.WorkerID)
		s.bind(id, e, st.Lease, live, true, "other_holder")
		if live != nil {
			e.known = true
		}
		e.interrupt = st.Session.InterruptTurnNo
		e.held = st.Session.WorkspaceBlocked
		if st.Session.State == store.SessionReadOnly || st.Session.Deleting {
			rs |= reasonRelease
		}
		s.addReasons(e, rs)
		s.nudge(id, e)
		if st.Session.State == store.SessionIdle && rs == 0 {
			// Something changed that may have left the session idle (a
			// ledger merge or discard applied, for one).
			s.wantReclaim(e.holder.provider)
		}
		return
	}
	e := s.entries[id]
	if e != nil && e.holder != (holder{}) {
		s.unbind(id, e, true, "no_live_lease")
	}
	if !st.Session.Deleting && st.Session.State == store.SessionQueued && (g.storageFull || !st.Session.WorkspaceBlocked) {
		s.offer(id, st.Session, g)
		return
	}
	if e != nil {
		s.setOffer(id, e, nil, "not_queued")
		s.clearQueue(id, e)
		e.refused = nil
		s.forget(id, e)
	}
}

// retryStale evaluates session id again after a stale read: at once up to
// MaxStaleRetries times in a row, then at the next fallback pass (parked;
// both maps hold at most MaxWakeQueue ids, past that the session goes
// straight to the Wake queue, or past that to requeue's direct Nudge,
// with interrupt, the interrupt level the stale read saw); s.mu held.
func (s *Service) retryStale(id string, rs reasonSet, interrupt int64) {
	n := s.staleReads[id] + 1
	if n <= MaxStaleRetries && (s.staleReads[id] > 0 || len(s.staleReads) < MaxWakeQueue) {
		s.staleReads[id] = n
		s.staleLog("stale read retried", id, n)
		s.requeue(id, rs, interrupt)
		return
	}
	delete(s.staleReads, id)
	if _, ok := s.parked[id]; ok || len(s.parked) < MaxWakeQueue {
		s.parked[id] |= rs | reasonSet(1) // nonzero even without reasons
		s.staleLog("stale read parked", id, n)
		return
	}
	s.staleLog("stale read retried", id, n)
	s.requeue(id, rs, interrupt)
}

// staleLog collects a debug record of a stale read of session id, the
// retries-th in a row; s.mu held.
func (s *Service) staleLog(msg, id string, retries int) {
	if s.dbg {
		s.later(slog.LevelDebug, msg, slog.String("session_id", id), slog.Int("retries", retries))
	}
}

// requeue queues session id for evaluation again with Nudge reasons rs;
// s.mu held. Past MaxWakeQueue, as in Wake, rs go to the session's current
// entry at once and its bound holder is nudged, so no reason is dropped
// (the fallback scan finds a session that still needs an Offer). The Nudge
// carries the interrupt level an evaluation would send: the entry's, or
// interrupt (the level a read of the store saw, 0 when none) if higher,
// since a session's level only grows.
func (s *Service) requeue(id string, rs reasonSet, interrupt int64) {
	if s.queueWake(id, rs) {
		return
	}
	if e := s.entries[id]; e != nil {
		if e.holder != (holder{}) && interrupt > e.interrupt {
			e.interrupt = interrupt
		}
		s.addReasons(e, rs&allReasons)
		s.nudge(id, e)
	}
}

// gate is what the user's providers allow a queued session, read from the
// store for one evaluation; the worker's choice of provider for each
// agent comes from its agent view (agentProvider).
type gate struct {
	storageFull bool
	// providers are the user's providers by id.
	providers map[string]provFacts
	// epoch is provEpoch before the read: a provider lease that ended or a
	// provider change since then may have made the read stale.
	epoch uint64
}

// provFacts is what a gate knows of one provider.
type provFacts struct {
	models           []string
	unreadable, full bool
}

// provRead is a provider's readability and models, as computed for its
// version (providerFacts).
type provRead struct {
	user       string
	updatedAt  int64
	unreadable bool
	models     []string
}

// gateOf reads the gate of queued session sess at now: the providers of
// its user.
func (s *Service) gateOf(ctx context.Context, sess store.Session, now int64) (gate, error) {
	s.mu.Lock()
	g := gate{epoch: s.provEpoch}
	s.unlock()
	tctx, cancel := storeCtx(ctx)
	defer cancel()
	total, err := s.cfg.Store.UserTranscriptBytes(tctx, sess.UserID)
	if err != nil {
		return g, err
	}
	if total >= s.maxUserBytes {
		g.storageFull = true
		return g, nil
	}
	ps, err := s.cfg.Store.ListProviders(tctx, sess.UserID, now)
	if err != nil {
		return g, err
	}
	g.providers = s.providerFacts(sess.UserID, ps)
	return g, nil
}

// providerFacts returns what user's providers ps allow. Whether a
// provider's secrets open (a decryption) and its models are computed once
// per provider version (UpdatedAt moves with every change of the secrets
// and the models) and cached, so a full rescan of the user's sessions
// decrypts each provider at most once; the cache keeps only the providers
// the user's last read listed.
func (s *Service) providerFacts(user string, ps []store.Provider) map[string]provFacts {
	s.provMu.Lock()
	defer s.provMu.Unlock()
	out := make(map[string]provFacts, len(ps))
	listed := make(map[string]bool, len(ps))
	for _, p := range ps {
		listed[p.ID] = true
		r, ok := s.provCache[p.ID]
		if !ok || r.updatedAt != p.UpdatedAt || r.user != user {
			r = provRead{user: user, updatedAt: p.UpdatedAt, unreadable: !s.readable(p), models: p.Models()}
			s.provCache[p.ID] = r
		}
		out[p.ID] = provFacts{models: r.models, unreadable: r.unreadable, full: p.MaxSessions > 0 && p.LeasedSessions >= p.MaxSessions}
	}
	for id, r := range s.provCache {
		if r.user == user && !listed[id] {
			delete(s.provCache, id)
		}
	}
	return out
}

// readable reports whether p's secrets open (a decryption).
func (s *Service) readable(p store.Provider) bool {
	if s.readableHook != nil {
		return s.readableHook(p)
	}
	return s.cfg.Secrets.Readable(p)
}

// refusal is an AcquireLease refusal for the worker's provider
// (PROVIDER_UNAVAILABLE), with what could change its outcome as it stood
// then: the provider epoch (provider changes and lease ends), the
// worker's agents revision (its provider choice) and the session's model
// (the only field of the session the provider gate reads; its UpdatedAt
// may repeat within a millisecond), kept as a hash.
type refusal struct {
	worker   string
	epoch    uint64
	agentRev int64
	model    uint64
	reason   circusv1.QueueReason
}

// modelSeed seeds the model hashes of refusals.
var modelSeed = maphash.MakeSeed()

func modelHash(model string) uint64 { return maphash.String(modelSeed, model) }

// refuse records that worker refused the acquisition of e's session,
// whose model was model, for reason, as of provider epoch epoch (taken
// when the acquisition began) and the worker's agents revision rev (as its
// transaction read them): a provider change or a new choice committed
// after the refusing transaction, before this runs, is newer than both, so
// it lets the session be offered again; s.mu held. Refusals of workers
// without a live connection are dropped: such a worker gets no Offer, and
// its next Attach reports its agents, which moves the revision.
func (s *Service) refuse(e *entry, worker, model string, epoch uint64, rev int64, reason circusv1.QueueReason) {
	kept := e.refused[:0]
	for _, r := range e.refused {
		if r.worker != worker && s.connected(r.worker) {
			kept = append(kept, r)
		}
	}
	e.refused = append(kept, refusal{worker: worker, epoch: epoch, agentRev: rev, model: modelHash(model), reason: reason})
}

// connected reports whether worker has a live, attached connection of its
// current boot; s.mu held.
func (s *Service) connected(worker string) bool {
	for _, c := range s.conns {
		if c.workerID == worker && !c.closed && c.attached && !s.stale(c) {
			return true
		}
	}
	return false
}

// refusal returns the reason of worker's refusal of sess on e while it
// stands (nothing it depends on moved), else UNSPECIFIED, dropping it;
// s.mu held.
func (s *Service) refusal(e *entry, worker string, sess store.Session) circusv1.QueueReason {
	if e == nil {
		return 0
	}
	for i, r := range e.refused {
		if r.worker != worker {
			continue
		}
		if r.epoch == s.provEpoch && r.agentRev == s.agents[worker].agents.Rev && r.model == modelHash(sess.Model) {
			return r.reason
		}
		e.refused = slices.Delete(e.refused, i, i+1)
		return 0
	}
	return 0
}

// agentProvider returns the provider worker chose for agent, as its agent
// view has it ("" when none); s.mu held.
func (s *Service) agentProvider(worker string, agent store.AgentKind) string {
	a, _ := s.agents[worker].agents.Get(agent)
	return a.ProviderID
}

// Why a worker cannot run a queued session, from the first check that
// fails to none, in the order the checks run; the session's queue reason
// is that of the worker that passed the most checks (queueReason).
var reasonRank = map[circusv1.QueueReason]int{
	circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE:              0,
	circusv1.QueueReason_QUEUE_REASON_AGENT_NOT_INSTALLED:         1,
	circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER:                 2,
	circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE:           3,
	circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE: 4,
	circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL:               5,
	circusv1.QueueReason_QUEUE_REASON_UNSPECIFIED:                 6,
}

// workerReason returns why the worker of a live connection that may run
// sess (its pin and local mode) cannot run it behind g: its agent is not
// installed, it chose no provider for the agent (or one g does not know),
// its provider does not offer the session's model, cannot be decrypted or
// is full, or it refused the session for its provider and nothing that
// could change that moved since (refusal); UNSPECIFIED when it can
// (capacity aside), with the provider it would use. e is the session's
// entry, if tracked; s.mu held.
func (s *Service) workerReason(worker string, sess store.Session, g gate, e *entry) (circusv1.QueueReason, string) {
	if !s.runsAgent(worker, sess.Agent) {
		return circusv1.QueueReason_QUEUE_REASON_AGENT_NOT_INSTALLED, ""
	}
	id := s.agentProvider(worker, sess.Agent)
	p, ok := g.providers[id]
	switch {
	case !ok:
		return circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER, ""
	case sess.Model == "" || !slices.Contains(p.models, sess.Model):
		return circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE, id
	case p.unreadable:
		return circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE, id
	case p.full:
		return circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL, id
	}
	return s.refusal(e, worker, sess), id
}

// queueReason returns why no connection can take sess behind g, by a fixed
// precedence: WORKER_OFFLINE when no live connection may run it (its pin
// and local mode), else the reason of the worker that got furthest
// through workerReason's checks (AGENT_NOT_INSTALLED, NO_PROVIDER,
// MODEL_UNAVAILABLE, PROVIDER_SECRETS_UNREADABLE, PROVIDER_FULL), so a
// reason says what every worker online lacks at least; UNSPECIFIED when
// one could run it but is busy. With PROVIDER_FULL it also returns the
// full providers of the workers that stopped there, ordered. e is the
// session's entry, if tracked; s.mu held.
func (s *Service) queueReason(sess store.Session, g gate, e *entry) (circusv1.QueueReason, []string) {
	best, rank := circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE, 0
	var full []string
	for _, c := range s.conns {
		if c.closed || s.stale(c) || !c.attached || c.userID != sess.UserID || !c.runs(sess.Local, sess.PinnedWorkerID) {
			continue
		}
		r, p := s.workerReason(c.workerID, sess, g, e)
		if r == circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL && !slices.Contains(full, p) {
			full = append(full, p)
		}
		if reasonRank[r] > rank {
			best, rank = r, reasonRank[r]
		}
	}
	if best != circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL {
		return best, nil
	}
	slices.Sort(full)
	return best, full
}

// queued records reason r (with the full providers it waits for) for
// queued session id (entry e, if tracked), read behind g; s.mu held. A
// cleared reason may let the entry go. When a provider event raced the
// gate's read of a reason that depends on it, the session is evaluated
// again.
func (s *Service) queued(id string, e *entry, sess store.Session, r circusv1.QueueReason, full []string, g gate) {
	if r == 0 {
		if e != nil {
			s.clearQueue(id, e)
			s.forget(id, e)
		}
		return
	}
	if e == nil {
		if len(s.entries) >= s.maxTracked {
			return // the reason is not kept; the session reads UNSPECIFIED
		}
		e = &entry{user: sess.UserID}
		s.entries[id] = e
	}
	// For reclaim, which counts only waiters some connection may run.
	e.local, e.pin, e.agent = sess.Local, sess.PinnedWorkerID, sess.Agent
	s.setQueue(id, e, r, full)
	e.derivedAt = s.nowMs()
	// Only a reason derived from the providers read can be stale for a
	// provider event (WORKER_OFFLINE and AGENT_NOT_INSTALLED come from
	// state under s.mu).
	if g.epoch != s.provEpoch && reasonRank[r] >= reasonRank[circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER] {
		s.queueWake(id, 0)
	}
	for _, p := range full {
		s.wantReclaim(p)
	}
}

// scanUser evaluates every queued session of user, read in pages (at
// most the store's per-user session cap).
func (s *Service) scanUser(ctx context.Context, user string) {
	var after *store.SessionCursor
	for ctx.Err() == nil {
		tctx, cancel := storeCtx(ctx)
		page, err := s.cfg.Store.ListSessions(tctx, store.SessionFilter{UserID: user,
			States: []store.SessionState{store.SessionQueued}, Now: s.nowMs(), Limit: store.MaxPageSize, After: after})
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("queued session scan failed; the fallback retries", "error", err)
			}
			return
		}
		for _, sess := range page {
			s.evaluate(ctx, sess.ID, 0)
		}
		if len(page) < store.MaxPageSize {
			return
		}
		last := page[len(page)-1]
		after = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
	}
}

// offer offers a queued session without a live lease to its pinned worker,
// else to the user's attached, non-full connection with the fewest leases
// whose worker may run it (a local-only connection takes only local
// sessions pinned to its worker; the worker needs the session's agent and
// a provider for it that offers the session's model, can be decrypted
// and is not full); with none it stays queued, with its queue reason,
// until a connection attaches, frees capacity or the providers change. An
// Offer stays with its connection for ScheduleInterval. s.mu held.
func (s *Service) offer(id string, sess store.Session, g gate) {
	e := s.entries[id]
	if g.storageFull {
		if e != nil {
			s.setOffer(id, e, nil, "storage_full")
		}
		s.queued(id, e, sess, circusv1.QueueReason_QUEUE_REASON_STORAGE_FULL, nil, g)
		return
	}
	now := s.nowMs()
	runs := func(c *Conn) bool { r, _ := s.workerReason(c.workerID, sess, g, e); return r == 0 }
	if e != nil && e.offered != nil && !e.offered.closed && !s.stale(e.offered) && e.offered.attached && now < e.offeredAt+ScheduleInterval.Milliseconds() &&
		runs(e.offered) {
		s.clearQueue(id, e)
		return
	}
	var best *Conn
	for _, c := range s.conns {
		if !s.candidate(c, sess, e) || !runs(c) {
			continue
		}
		if best == nil || c.leases+c.offers < best.leases+best.offers ||
			(c.leases+c.offers == best.leases+best.offers && c.seq > best.seq) {
			best = c
		}
	}
	if best == nil {
		if e != nil {
			s.setOffer(id, e, nil, "no_worker")
		}
		r, full := s.queueReason(sess, g, e)
		s.queued(id, e, sess, r, full, g)
		return
	}
	if e == nil {
		if e = s.track(id, sess.UserID); e == nil {
			return
		}
	}
	e.local, e.pin, e.agent = sess.Local, sess.PinnedWorkerID, sess.Agent
	s.clearQueue(id, e)
	s.setOffer(id, e, best, "offered")
	e.offeredAt = now
	best.queue(id, func(h *hint) { h.offer = true })
}

// candidate reports whether connection c may get an Offer of sess (whose
// entry, if tracked, is e): among others, its worker runs the session's
// agent; s.mu held.
func (s *Service) candidate(c *Conn, sess store.Session, e *entry) bool {
	if c.closed || s.stale(c) || !c.attached || c.userID != sess.UserID || !c.runs(sess.Local, sess.PinnedWorkerID) ||
		!s.runsAgent(c.workerID, sess.Agent) {
		return false
	}
	load := c.leases + c.offers
	if e != nil && e.offered == c {
		load--
	}
	return load < c.max
}

// offerable reports whether session sess, listed as queued, needs and can
// get an Offer now: it has none still reserved, and some connection may
// take it; s.mu held.
func (s *Service) offerable(sess store.Session) bool {
	e := s.entries[sess.ID]
	if e != nil && e.offered != nil && !e.offered.closed && !s.stale(e.offered) && e.offered.attached &&
		s.nowMs() < e.offeredAt+ScheduleInterval.Milliseconds() {
		return false
	}
	for _, c := range s.conns {
		if s.candidate(c, sess, e) {
			return true
		}
	}
	return false
}

// capacity reports whether any connection of user can take an Offer;
// s.mu held.
func (s *Service) capacity(user string) bool {
	for _, c := range s.conns {
		if !c.closed && !s.stale(c) && c.attached && c.userID == user && c.leases+c.offers < c.max {
			return true
		}
	}
	return false
}

// rescanUser offers the user's queued sessions, read in pages (at most the
// store's per-user session cap). It is incremental: it stops as soon as no
// connection of the user has capacity, and it evaluates (a store
// transaction) only sessions that need and can get an Offer.
func (s *Service) rescanUser(ctx context.Context, user string) {
	var after *store.SessionCursor
	for ctx.Err() == nil {
		tctx, cancel := storeCtx(ctx)
		page, err := s.cfg.Store.ListSessions(tctx, store.SessionFilter{UserID: user, Runnable: true, States: []store.SessionState{store.SessionQueued},
			Now: s.nowMs(), Limit: store.MaxPageSize, After: after})
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("queued session scan failed; the fallback retries", "error", err)
			}
			return
		}
		for _, sess := range page {
			s.mu.Lock()
			more, offerable := s.capacity(user), s.offerable(sess)
			s.unlock()
			if !more {
				return
			}
			if offerable {
				s.evaluate(ctx, sess.ID, 0)
			}
		}
		if len(page) < store.MaxPageSize {
			return
		}
		last := page[len(page)-1]
		after = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
	}
}

// fallback is the session_schedule timer: it asks the scheduler to
// re-offer the queued sessions of every user with an attached connection,
// including Offers not taken within ScheduleInterval, and expires
// approvals and grants.
func (s *Service) fallback(ctx context.Context) {
	s.mu.Lock()
	if !s.noFallback {
		// Offers not taken within ScheduleInterval are withdrawn, so the
		// rescan sees their capacity and offers the sessions again.
		now := s.nowMs()
		rechecks, goneChecks := 0, 0
		for id, e := range s.entries {
			if e.offered != nil && now >= e.offeredAt+ScheduleInterval.Milliseconds() {
				s.setOffer(id, e, nil, "expired")
				s.forget(id, e)
			}
			// Events re-derive reasons; one no event touched for
			// ReasonRecheck is derived again, a bounded number per pass,
			// so one whose session left the queue unseen (a Wake dropped
			// past MaxWakeQueue) clears.
			if e.queue != 0 && e.offered == nil && e.holder == (holder{}) && now >= e.derivedAt+ReasonRecheck.Milliseconds() &&
				rechecks < MaxReasonRechecks {
				rechecks++
				s.queueWake(id, 0)
			}
			// A lease marked disconnected is not extended, so the sweep
			// ends it within about LeaseLifetime; one still marked well
			// after that ended unseen (its Wake dropped past
			// MaxWakeQueue) and is derived again, so the mark clears.
			if e.gone != 0 && now >= e.gone+goneRecheck.Milliseconds() && goneChecks < MaxReasonRechecks {
				goneChecks++
				s.queueWake(id, 0)
			}
			// While sessions wait for a full provider, its idle leases
			// are asked back again (a holder that kept a busy session,
			// a session idle since without an event that said so).
			if e.queue == circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL {
				for _, p := range e.providers {
					s.wantReclaim(p)
				}
			}
		}
		for id, rs := range s.parked {
			s.requeue(id, rs&allReasons, 0)
		}
		clear(s.parked)
		for _, c := range s.conns {
			if c.attached {
				s.rescan[c.userID] = struct{}{}
			}
		}
		s.signal()
	}
	s.unlock()
	for ctx.Err() == nil {
		tctx, cancel := storeCtx(ctx)
		expired, err := s.cfg.Store.ExpireApprovals(tctx, s.nowMs(), store.MaxPageSize)
		cancel()
		if err != nil || len(expired) < store.MaxPageSize {
			return
		}
	}
}

// expire releases leases that expired at or before at. It reports whether
// the pass finished, so physical removal cannot overtake lease revocation.
func (s *Service) expire(ctx context.Context, at int64) bool {
	for ctx.Err() == nil {
		tctx, cancel := storeCtx(ctx)
		losses, err := s.cfg.Store.ExpireLeases(tctx, at, store.MaxPageSize)
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("lease expiry sweep failed", "error", err)
			}
			return false
		}
		// Every loss of the committed page is applied before any of its
		// records is written.
		var recs []logRec
		for _, l := range losses {
			recs = append(recs, s.lost(l, nil, true, endExpired)...)
		}
		s.write(ctx, recs)
		if len(losses) < store.MaxPageSize {
			return true
		}
	}
	return false
}

// extend moves the expiry of every lease bound to a live connection to now
// + LeaseLifetime. A lease the store no longer has as recorded (lost,
// rebound or expired) is revoked on its connection.
func (s *Service) extend(ctx context.Context) {
	s.mu.Lock()
	var keys []store.LeaseKey
	for id, e := range s.entries {
		if e.bound != nil && !e.abandoned && !s.stale(e.bound) {
			keys = append(keys, store.LeaseKey{SessionID: id, Epoch: e.holder.epoch, WorkerID: e.holder.worker, BootID: e.holder.boot, ConnID: e.holder.conn})
		}
	}
	s.unlock()
	round := len(keys) > 0
	extended, lostKeys := 0, 0
	for len(keys) > 0 && ctx.Err() == nil {
		n := min(len(keys), store.MaxPageSize)
		chunk := keys[:n]
		keys = keys[n:]
		now := s.nowMs()
		tctx, cancel := storeCtx(ctx)
		lost, err := s.cfg.Store.ExtendLeases(tctx, chunk, now, now+LeaseLifetime.Milliseconds())
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("lease extension failed", "error", err)
			}
			continue
		}
		extended, lostKeys = extended+n-len(lost), lostKeys+len(lost)
		for _, k := range lost {
			// Re-derive from the store: the lease was released, taken over,
			// rebound or expired, and the session may need an Offer.
			s.mu.Lock()
			s.queueWake(k.SessionID, 0)
			s.unlock()
		}
	}
	if round && s.debug(ctx) {
		s.log.LogAttrs(ctx, slog.LevelDebug, "lease extension round", slog.Int("extended", extended), slog.Int("lost", lostKeys))
	}
}
