package sessions

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"strconv"
	"strings"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/questions"
	"github.com/EricWvi/circus/internal/identifier"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

// ReadFunc builds the reply of an operation that only reads. The link runs
// it in the operation's own goroutine under Service.Read. sent, when not
// nil, must be called once the reply has been handed to the link (not when
// the operation was unwatched or the send failed). An error means the
// outcome cannot be told to the worker (an acquired lease whose reply
// failed); the link must close, and the worker retries after reconnecting.
// Each read checks its fence when it starts, not when it was received.
type ReadFunc func(ctx context.Context) (reply *circusv1.SessionReply, sent func(), err error)

// plain adapts a read without a delivery hook.
func plain(fn func(ctx context.Context) *circusv1.SessionReply) ReadFunc {
	return func(ctx context.Context) (*circusv1.SessionReply, func(), error) { return fn(ctx), nil, nil }
}

const (
	maxUsageBytes = 4 << 10
	maxLoadBytes  = 8 << 20
)

// Handle serves one SessionRequest from the connection's receive loop.
// Writes (and the lease write of AcquireLease) run here, inline, in receive
// order, each in one store transaction bounded by StoreTimeout, and return
// the reply. Reads return a ReadFunc instead, which the link runs off the
// receive loop under Service.Read; AcquireLease returns one too, for its
// Lease reply.
//
// rid is the operation's request id; ctx ends with the operation.
func (c *Conn) Handle(ctx context.Context, rid uint64, req *circusv1.SessionRequest) (*circusv1.SessionReply, ReadFunc) {
	if c.bootID == "" {
		return invalidReply("session operations need a connection with a boot id"), nil
	}
	id := req.GetSessionId()
	if !identifier.Valid(id, false) {
		return invalidReply("invalid session id"), nil
	}
	_, acquire := req.Op.(*circusv1.SessionRequest_AcquireLease)
	if acquire != (req.GetEpoch() == 0) || req.GetEpoch() > math.MaxInt64 {
		return invalidReply("epoch must be 0 for AcquireLease and nonzero otherwise"), nil
	}
	epoch := int64(req.GetEpoch())
	f := c.fence(id, epoch)
	switch op := req.Op.(type) {
	case *circusv1.SessionRequest_AcquireLease:
		return c.acquire(ctx, rid, id, op.AcquireLease.GetFresh())
	case *circusv1.SessionRequest_ReleaseLease:
		return c.release(ctx, f, op.ReleaseLease.GetReason()), nil
	case *circusv1.SessionRequest_LoadTranscript:
		return nil, plain(func(ctx context.Context) *circusv1.SessionReply {
			return c.load(ctx, c.fence(id, epoch), op.LoadTranscript)
		})
	case *circusv1.SessionRequest_ListTranscriptKeys:
		return nil, plain(func(ctx context.Context) *circusv1.SessionReply { return c.keys(ctx, c.fence(id, epoch)) })
	case *circusv1.SessionRequest_AppendTranscript:
		return c.append(ctx, f, op.AppendTranscript), nil
	case *circusv1.SessionRequest_TakeInputs:
		return c.take(ctx, f), nil
	case *circusv1.SessionRequest_ReportTurn:
		return c.report(ctx, f, op.ReportTurn), nil
	case *circusv1.SessionRequest_PatchState:
		return c.patch(ctx, f, op.PatchState), nil
	case *circusv1.SessionRequest_GetState:
		return nil, plain(func(ctx context.Context) *circusv1.SessionReply {
			return c.getState(ctx, c.fence(id, epoch), op.GetState)
		})
	case *circusv1.SessionRequest_PublishEvents:
		return c.publish(ctx, f, op.PublishEvents), nil
	case *circusv1.SessionRequest_RequestApproval:
		return c.requestApproval(ctx, f, op.RequestApproval), nil
	case *circusv1.SessionRequest_ConsumeGrant:
		return c.consumeGrant(ctx, f, op.ConsumeGrant), nil
	case *circusv1.SessionRequest_TranscriptRepaired:
		return c.repaired(ctx, f), nil
	case *circusv1.SessionRequest_ReportSettings:
		return c.reportSettings(ctx, f, op.ReportSettings), nil
	case *circusv1.SessionRequest_ReportCache:
		return c.reportCache(ctx, f, op.ReportCache), nil
	case *circusv1.SessionRequest_ReportKeepalive:
		return c.reportKeepalive(ctx, f, op.ReportKeepalive), nil
	case *circusv1.SessionRequest_GetLaunchEnv:
		if op.GetLaunchEnv.GetProviderId() != "" {
			return invalidReply("leased launch requests must omit provider_id"), nil
		}
		return nil, plain(func(ctx context.Context) *circusv1.SessionReply { return c.launchEnv(ctx, c.fence(id, epoch)) })
	}
	return invalidReply("missing operation"), nil
}

func (c *Conn) fence(id string, epoch int64) store.Fence {
	return store.Fence{SessionID: id, Epoch: epoch, WorkerID: c.workerID, BootID: c.bootID, ConnID: c.id, Now: c.s.nowMs()}
}

// tx runs fn in one store transaction bounded by StoreTimeout.
func (c *Conn) tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	tctx, cancel := storeCtx(ctx)
	defer cancel()
	return c.s.cfg.Store.Tx(store.WithViewBudget(tctx, c.s.cfg.MaxViewBytes), fn)
}

// failed maps err and, for a fenced operation on the lease this process
// believes bound here, re-derives the session from the store.
func (c *Conn) failed(ctx context.Context, f store.Fence, op string, err error) *circusv1.SessionReply {
	if errors.Is(err, store.ErrFenced) {
		s := c.s
		s.mu.Lock()
		if e := s.entries[f.SessionID]; e != nil && e.holder.epoch == f.Epoch {
			s.queueWake(f.SessionID, 0)
		}
		s.unlock()
	}
	return c.s.failure(ctx, op, err)
}

// acquire is AcquireLease: the write runs inline; the Lease reply is read
// by the returned ReadFunc.
func (c *Conn) acquire(ctx context.Context, rid uint64, id string, fresh bool) (*circusv1.SessionReply, ReadFunc) {
	s := c.s
	// Whether this worker is local to the session's device, for the
	// store's gate of a local session; taken before s.mu.
	hosts := s.Hosts(c.userID)
	// Reserve the session's entry first, so an acquired lease is always
	// tracked (and extended); a full table refuses the acquisition.
	s.mu.Lock()
	e := s.entries[id]
	if e == nil {
		if !s.room(1) {
			s.unlock()
			s.log.Warn("session table full; acquisition refused", "session_id", id)
			return rejected(circusv1.SessionReply_Rejected_CODE_STORE_UNAVAILABLE, "session table full; retry"), nil
		}
		e = &entry{}
		s.entries[id] = e
	}
	e.reserved++
	offered := e.offered == c
	keepaliveOnly := offered && e.offerKeepalive
	fallback := e.fallbackSelection
	var noticeSeq int64
	// The provider epoch the acquisition starts from, for a refusal: a
	// provider event after it makes the refusal stale (refuse).
	epoch0 := s.provEpoch
	s.unlock()
	// out is written when the acquisition is done, its reservation ended
	// included (deferred before it, so it runs after it).
	var out []logRec
	defer func() { s.write(ctx, out) }()
	defer func() {
		s.mu.Lock()
		s.unreserve(id)
		s.unlock()
	}()
	now := s.nowMs()
	var res store.LeaseAcquired
	notOffered, unreadable, noAgent := false, false, false
	// agents is what the transaction read of the worker's agents, applied
	// when it refused for them: the view that offered may be behind.
	var agents store.WorkerAgents
	var priorConn string
	// model is the session's model as the transaction read it, for a
	// refusal (refuse).
	var model string
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		sess, err := tx.GetSessionIncludingDeleting(ctx, id, now)
		if err != nil {
			return err
		}
		model = sess.Model
		l, err := tx.GetLease(ctx, id)
		if err != nil {
			return err
		}
		priorConn = l.ConnID
		own := l.Live(now) && l.WorkerID == c.workerID && l.BootID == c.bootID
		req := store.LeaseRequest{SessionID: id, WorkerID: c.workerID, BootID: c.bootID, ConnID: c.id,
			Now: now, ExpiresAt: now + LeaseLifetime.Milliseconds(), Fresh: fresh, KeepaliveOnly: keepaliveOnly}
		if sess.Local {
			d, err := localDevice(ctx, tx, sess.DeviceID)
			if err != nil {
				return err
			}
			req.Local = hosts.Local(c.workerID, d)
		}
		ineligible := !own && (!offered ||
			(!keepaliveOnly && (!s.deviceAvailable(sess) || sess.ArchivedAt != 0 && sess.State == store.SessionIdle)) ||
			(keepaliveOnly && now > s.cfg.KeepaliveTiming.tier(sess.Cache.TTL).latestStart(sess.Cache)))
		if sess.Deleting || sess.State == store.SessionReadOnly {
			if ineligible {
				notOffered = true
				return nil
			}
			res, err = tx.AcquireLease(ctx, req)
			return err
		}
		if ineligible {
			notOffered = true
			return nil
		}
		// Read in this transaction, so a session is never leased to a
		// worker whose agent the user asked to uninstall meanwhile.
		agents, err = tx.ListWorkerAgents(ctx, c.workerID)
		if err != nil {
			return err
		}
		if a, ok := agents.Get(sess.Agent); !ok || !a.Runs() {
			noAgent = true
			return nil
		}
		// The store gates a new holder by the worker's provider for the
		// agent (chosen, offering the model, under its cap); whether its
		// secrets open is only known here, in the same transaction.
		// The store releases a broken session's lease on fresh acquisition.
		if a, _ := agents.Get(sess.Agent); a.ProviderID != "" && (fresh || !own) && !(own && l.KeepaliveOnly) && sess.Refusal() == nil {
			p, err := tx.GetProvider(ctx, sess.UserID, a.ProviderID, now)
			if err != nil && !errors.Is(err, store.ErrNotFound) {
				return err
			}
			if err == nil && sess.Agent == store.AgentCodex && !c.codexLeaseAvailable(p, sess.Model) {
				return store.ErrProviderUnavailable
			}
			if err == nil && !s.cfg.Secrets.Readable(p) {
				unreadable = true
				return nil
			}
			if err == nil && !keepaliveOnly {
				if row, ok := p.ModelOn(c.workerID, sess.Model); ok && (!row.SupportsSpeed(sess.Speed) || !row.SupportsEffort(sess.Effort)) {
					// An exact offer can become stale before acquisition. Re-evaluate
					// before downgrading, without recording a refusal for the model.
					if !own && fallback != selectionOf(sess) {
						notOffered = true
						return nil
					}
					if err := tx.ApplyModelFallback(ctx, sess, row); err != nil {
						return err
					}
				}
			}
		}
		if !keepaliveOnly && !own && sess.Refusal() == nil {
			usage, err := tx.GetStorageUsage(ctx, sess.UserID, now)
			if err != nil {
				return err
			}
			if usage.Total() >= s.maxUserBytes {
				return store.ErrStorageFull
			}
		}
		res, err = tx.AcquireLease(ctx, req)
		if err == nil && !res.Released && sess.ParentSessionID == "" {
			noticeSeq, err = c.recordModelFallback(ctx, tx, sess, res.Session, now)
		}
		return err
	})
	if err == nil && noticeSeq != 0 {
		s.cfg.Bus.Durable(id, uint64(noticeSeq))
		PublishSettings(s.cfg.Bus, id, now)
	}
	if err == nil && res.Loss != nil {
		// Released: a fresh acquisition by the holder of a read-only,
		// deleting or broken session gave its own lease up. Otherwise the loss is the
		// lease this acquisition replaced: an expired one (any worker with
		// an Offer may take it over), or the live holder's own (a fresh
		// acquisition takes a new epoch).
		var reason string
		switch {
		case res.Released && (errors.Is(res.Refusal, store.ErrReadOnly) || errors.Is(res.Refusal, store.ErrDeleting)):
			reason = endReleased
		case res.Released:
			reason = endBroken
		case res.Loss.Released.ExpiresAt <= now:
			reason = endExpired
		default:
			reason = endTakenOver
		}
		out = append(out, s.lost(*res.Loss, c, false, reason)...)
	}
	if err == nil && res.Reattached && res.Lease.ConnID != priorConn {
		s.CodexLeaseChanged(res.Session, c.workerID, c.bootID)
	}
	providerRefused := unreadable || errors.Is(err, store.ErrProviderUnavailable) || errors.Is(err, store.ErrProviderFull) || errors.Is(err, store.ErrProviderExhausted)
	if (err == nil && noAgent) || providerRefused {
		// Committed state, ordered by its revision: a stale view (of the
		// agent or of its provider choice) stops offering the session
		// here, and the session gets its reason.
		s.applyAgents(c.workerID, agents)
	}
	if err != nil || notOffered || unreadable || noAgent || res.Released {
		// Re-derive the session: an Offer to a session that is no longer
		// queued is withdrawn, one that still is stays. One the provider
		// refused, or made to a worker without the session's agent, is
		// withdrawn, so the evaluation records why it waits.
		s.mu.Lock()
		if e := s.entries[id]; e != nil {
			if (providerRefused || noAgent) && e.offered == c {
				s.setOffer(id, e, nil, "provider_refused")
			}
			if r := unavailableReason(unreadable, err); r != 0 {
				// Not offered to this worker again until something that
				// could change the outcome moves, whatever this process
				// derives meanwhile.
				s.refuse(e, c.workerID, model, epoch0, agents.Rev, r)
			}
			s.forget(id, e)
		}
		s.queueWake(id, 0)
		out = append(out, s.unlockKeep()...)
	}
	switch {
	case unreadable:
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "this worker's provider secrets cannot be decrypted"), nil
	case errors.Is(err, store.ErrProviderUnavailable):
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "this worker has no provider for the session's agent, or it does not offer the session's model"), nil
	case errors.Is(err, store.ErrNotLocal):
		// Not recorded as a refusal: the match is live (links, host
		// boots), and the next evaluation reads it again.
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "this worker is not local to the session's device"), nil
	case errors.Is(err, store.ErrProviderExhausted):
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_EXHAUSTED, "this worker's provider has exhausted quota for the session's model"), nil
	case errors.Is(err, store.ErrProviderFull):
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_FULL, "this worker's provider is at its session limit"), nil
	case notOffered:
		return rejected(circusv1.SessionReply_Rejected_CODE_NOT_OFFERED, "no current offer to this connection"), nil
	case noAgent:
		return rejected(circusv1.SessionReply_Rejected_CODE_NOT_OFFERED, "the session's agent is not installed on this worker, or no longer wanted"), nil
	case errors.Is(err, store.ErrBroken), errors.Is(err, store.ErrLeaseHeld):
		return rejected(circusv1.SessionReply_Rejected_CODE_NOT_OFFERED, "session not available"), nil
	case err != nil:
		return s.failure(ctx, "acquire", err), nil
	case res.Released && (errors.Is(res.Refusal, store.ErrReadOnly) || errors.Is(res.Refusal, store.ErrDeleting)):
		return s.failure(ctx, "acquire", res.Refusal), nil
	case res.Released:
		return rejected(circusv1.SessionReply_Rejected_CODE_NOT_OFFERED, "session not available; lease released"), nil
	}
	s.mu.Lock()
	e = s.track(id, res.Session.UserID) // reserved above, so present
	s.bind(id, e, res.Lease, c, true, "acquired")
	e.interrupt = res.Session.InterruptTurnNo
	e.held = res.Session.WorkspaceBlocked
	// Each acquisition has its own token, so the end of an earlier
	// operation never touches a later one's state.
	s.tokens++
	tok := s.tokens
	e.known, e.pending, e.abandoned, e.token = true, true, false, tok
	c.remember(rid, id, tok)
	out = append(out, s.unlockKeep()...)
	out = append(out, logRec{level: slog.LevelInfo, msg: "lease acquired", attrs: []slog.Attr{slog.String("session_id", id),
		slog.String("worker_id", c.workerID), slog.String("boot_id", c.bootID), slog.String("conn_id", c.id), slog.Int64("epoch", res.Lease.Epoch),
		slog.String("provider_id", res.Lease.ProviderID), slog.Bool("fresh", fresh), slog.Bool("reattached", res.Reattached)}})
	epoch, reattached := res.Lease.Epoch, res.Reattached
	// When the operation ends (reply sent, Unwatch, link closed), a reply
	// that was not delivered abandons the lease: it is no longer extended.
	// An Unwatch that comes after the slot was released is caught by
	// Unwatched.
	context.AfterFunc(ctx, func() { s.abandon(id, tok, false) })
	return nil, func(ctx context.Context) (*circusv1.SessionReply, func(), error) {
		g := s.generation()
		r, err := c.leaseReply(ctx, id, epoch, reattached)
		if err != nil || r.GetLease() == nil {
			return r, nil, err
		}
		return r, func() { s.delivered(id, tok, g) }, nil
	}
}

// maxRecentAcquires bounds the AcquireLease request ids a connection
// remembers for a late Unwatch.
const maxRecentAcquires = 16

// remember records that operation rid acquired session id under token tok;
// s.mu held. The oldest of maxRecentAcquires entries is overwritten.
func (c *Conn) remember(rid uint64, id string, tok uint64) {
	c.acquires[c.nextAcquire] = recentAcquire{rid: rid, id: id, tok: tok}
	c.nextAcquire = (c.nextAcquire + 1) % maxRecentAcquires
}

// Unwatched tells the service that the worker unwatched operation rid. If
// it was one of this connection's last maxRecentAcquires AcquireLeases,
// its lease is abandoned even if its reply was already handed to the link
// (the worker drops replies of unwatched operations, so it never learned
// the lease). This is best effort: a worker that unwatched an AcquireLease
// must assume it may hold the lease (docs/wire/leases.md).
func (c *Conn) Unwatched(rid uint64) {
	s := c.s
	s.mu.Lock()
	var id string
	var tok uint64
	for _, a := range c.acquires {
		if a.rid == rid && a.tok != 0 {
			id, tok = a.id, a.tok
		}
	}
	s.unlock()
	if tok != 0 {
		s.abandon(id, tok, true)
	}
}

// delivered runs once the Lease reply of epoch is with the link: the reasons
// the reply carried as of generation g (JOB in state.jobs, INTERRUPT in the
// interrupt level, RELEASE in read_only or deleting, KEEPALIVE in
// keepalive_hold, SETTINGS in config) are cleared, INPUT and APPROVAL stay
// until TakeInputs, whatever is still pending is nudged (after the reply),
// and the lease is extended from now on.
func (s *Service) delivered(id string, tok, g uint64) {
	s.mu.Lock()
	e := s.entries[id]
	if e == nil || e.token != tok || e.bound == nil {
		s.unlock()
		return
	}
	e.pending = false
	if e.abandoned {
		// Unwatched before the reply got out: the worker drops it.
		s.unlock()
		return
	}
	for _, v := range []reasonSet{reasonJob, reasonInterrupt, reasonRelease, reasonKeepalive, reasonSettings} {
		if e.reasons&v != 0 && e.gen[bit(v)] <= g {
			e.reasons &^= v
		}
	}
	if e.reasons == 0 {
		s.wantReclaim(e.user)
	}
	s.nudge(id, e)
	keepaliveOnly := e.holder.keepaliveOnly
	key := store.LeaseKey{SessionID: id, Epoch: e.holder.epoch, WorkerID: e.holder.worker, BootID: e.holder.boot, ConnID: e.holder.conn}
	s.unlock()
	// Extend now: the lease may have skipped an extension round while its
	// reply waited.
	now := s.nowMs()
	ctx, cancel := storeCtx(context.Background())
	lost, err := s.cfg.Store.ExtendLeases(ctx, []store.LeaseKey{key}, now, now+LeaseLifetime.Milliseconds())
	cancel()
	if err != nil || len(lost) > 0 {
		s.mu.Lock()
		s.queueWake(id, 0)
		s.unlock()
	} else if keepaliveOnly {
		ctx, cancel := storeCtx(context.Background())
		defer cancel()
		// The worker has the lease reply now. Check immediately rather
		// than waiting for the retry timer of the outstanding offer.
		if err := s.checkKeepalive(ctx, id, true); err != nil && !errors.Is(err, store.ErrNotFound) {
			s.WakeKeepalive()
		}
	}
}

// abandon runs when the AcquireLease that took token tok has ended without
// delivering its Lease reply (pending still set), or was unwatched
// (unwatched, delivered or not): the lease is no longer extended, so a lease
// the worker never learned of expires. A later acquisition or resumption of
// the session starts over.
func (s *Service) abandon(id string, tok uint64, unwatched bool) {
	s.mu.Lock()
	defer s.unlock()
	if e := s.entries[id]; e != nil && e.token == tok && (unwatched || e.pending) {
		e.abandoned = true
	}
}

// ReadyDirectory is the working directory for terminals and file browsing.
// A workspace must have been prepared before either operation can use it.
func ReadyDirectory(ctx context.Context, tx store.Ops, sess store.Session) (string, bool) {
	var cwd string
	var err error
	if sess.Workspace {
		var w store.Workspace
		w, err = tx.GetWorkspace(ctx, sess.ProjectID, sess.DeviceID)
		if w.State == store.WorkspaceReady {
			cwd = w.Path
		}
	} else {
		cwd, err = StartDirectory(ctx, tx, sess)
	}
	return cwd, err == nil && cwd != ""
}

// StartDirectory resolves the session's start path independently of shell changes.
func StartDirectory(ctx context.Context, tx store.Ops, sess store.Session) (string, error) {
	if sess.ParentSessionID != "" {
		return sess.AgentInfo.Path, nil
	}
	if sess.Workspace {
		w, err := tx.GetWorkspace(ctx, sess.ProjectID, sess.DeviceID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return "", err
		}
		if w.State == store.WorkspaceReady {
			return w.Path, nil
		}
		return store.DefaultWorkspacePath(sess.ProjectID), nil
	}
	if sess.StartDirectory != "" {
		return sess.StartDirectory, nil
	}
	// When no path was recorded, prefer the selected location on this device.
	project, err := tx.GetProject(ctx, sess.UserID, sess.ProjectID)
	if err != nil {
		return "", err
	}
	var selected *store.ProjectLocation
	for i := range project.Locations {
		location := &project.Locations[i]
		if location.DeviceID == sess.DeviceID && (selected == nil || uint32(i) == sess.LocationIndex) {
			selected = location
		}
	}
	if selected == nil {
		return "", nil
	}
	if selected.Path != "" {
		return selected.Path, nil
	}
	if w := selected.Workspace; w != nil && w.State == store.WorkspaceReady {
		return w.Path, nil
	}
	return store.DefaultWorkspacePath(sess.ProjectID), nil
}

// leaseReply reads the Lease reply of an acquired lease in one transaction.
func (c *Conn) leaseReply(ctx context.Context, id string, epoch int64, reattached bool) (*circusv1.SessionReply, error) {
	f := c.fence(id, epoch)
	lease := &circusv1.SessionReply_Lease{Epoch: uint64(epoch), Reattached: reattached}
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		rec, err := tx.GetRecovery(ctx, f)
		if err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, id, f.Now)
		if err != nil {
			return err
		}
		held, err := tx.GetLease(ctx, id)
		if err != nil {
			return err
		}
		if sess.ParentSessionID == "" {
			project, err := tx.GetProject(ctx, sess.UserID, sess.ProjectID)
			if err != nil {
				return err
			}
			lease.SetupScript = project.SetupScript
		}
		lease.Orchestrator, lease.Issues = sess.Orchestrator, sess.Issues
		lease.Identity = &circusv1.SessionReply_Identity{SessionName: sess.Name, UserName: held.UserDisplayName, Agent: ProtoAgentInfo(sess)}
		if sess.ParentSessionID != "" {
			parent, err := tx.GetSessionIncludingDeleting(ctx, sess.ParentSessionID, f.Now)
			if err != nil {
				return err
			}
			lease.Identity.ParentSessionName = parent.Name
		}
		d := newDevices(tx, sess.UserID)
		if lease.State, err = buildState(ctx, tx, d, f, sess, store.RecordCwds|store.RecordFiles|store.RecordJobs|store.RecordGrants); err != nil {
			return err
		}
		calls, err := recoveryCalls(ctx, tx, d, f, rec)
		if err != nil {
			return err
		}
		lease.Recovery = &circusv1.Recovery{Calls: calls, PreviousTurnInterrupted: rec.LastTurnInterrupted}
		for _, b := range rec.LostBgTasks {
			lease.Recovery.LostBgtasks = append(lease.Recovery.LostBgtasks, &circusv1.PatchSessionState_BackgroundTask{
				TaskId: b.TaskID, ToolUseId: b.ToolUseID, Kind: b.Kind, Description: b.Description})
		}
		if sess.Agent == store.AgentClaudeCode {
			lease.ClaudeSessionId = sess.ClaudeSessionID

			subpaths, err := tx.ListTranscriptSubpaths(ctx, f)
			if err != nil {
				return err
			}
			for _, sp := range subpaths {
				if sp.Subpath == "" && sp.LastSeq > 0 {
					lease.HasTranscript = true
				}
			}
		}
		device, err := d.name(ctx, sess.DeviceID)
		if err != nil {
			return err
		}
		lease.Config = &circusv1.SessionConfig{Device: device, Model: sess.Model, Effort: sess.Effort, PermissionMode: sess.PermissionMode,
			Local: sess.Local, Agent: AgentKindProto(sess.Agent), Speed: sess.Speed,
			EffectivePermissionMode: sess.EffectivePermissionMode, EffectiveSpeed: sess.EffectiveSpeed}
		if lease.Config.Cwd, err = StartDirectory(ctx, tx, sess); err != nil {
			return err
		}
		if sess.Agent == store.AgentCodex && !sess.Local {
			lease.DeviceId = sess.DeviceID
		}
		lease.TranscriptGapTurnNo = uint64(max(sess.TranscriptGapTurnNo, 0))
		lease.SnapshotPathsReadOnly = sess.ParentSessionID != ""
		if reattached {
			lease.LedgerPath, lease.MemoryPath = held.LedgerPath, held.MemoryPath
			return nil
		}
		if lease.LedgerPath, err = readySnapshotPath(ctx, tx, sess, store.LedgerKind); err != nil {
			return err
		}
		if lease.MemoryPath, err = effectiveMemoryPath(ctx, tx, sess); err != nil {
			return err
		}
		if lease.LedgerPath != held.LedgerPath || lease.MemoryPath != held.MemoryPath {
			return tx.BindLeaseSnapshotPaths(ctx, f, &lease.LedgerPath, lease.MemoryPath)
		}
		return nil
	})
	var fe *store.FencedError
	switch {
	case errors.As(err, &fe):
		return fencedReply(fe.Epoch), nil
	case err != nil:
		return nil, err
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_Lease_{Lease: lease}}, nil
}

// unavailableReason is the queue reason of an acquisition refused as
// PROVIDER_UNAVAILABLE (unreadable secrets, or the store's
// ErrProviderUnavailable), else UNSPECIFIED.
func unavailableReason(unreadable bool, err error) circusv1.QueueReason {
	switch {
	case unreadable:
		return circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE
	case errors.Is(err, store.ErrModelNotOffered):
		return circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE
	case errors.Is(err, store.ErrProviderUnavailable):
		return circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER
	}
	return 0
}

// launchEnv is GetLaunchEnv: fenced, refused while read-only or deleting; otherwise the
// variables of the lease's provider, decrypted, when it still offers the
// session's model and its secrets open. The reply holds secrets: nothing
// of it is logged.
func (c *Conn) launchEnv(ctx context.Context, f store.Fence) *circusv1.SessionReply {
	var p store.Provider
	var reply *circusv1.SessionReply
	unavailable := ""
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		l, err := tx.CheckFence(ctx, f)
		if err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if sess.Deleting {
			return store.ErrDeleting
		}
		if sess.State == store.SessionReadOnly {
			return store.ErrReadOnly
		}
		if l.ProviderID == "" {
			// Not reachable: every lease records its provider.
			unavailable = "the lease has no provider"
			return nil
		}
		p, err = tx.GetProvider(ctx, sess.UserID, l.ProviderID, f.Now)
		attempt := sess.Cache.Attempt
		fork := attempt.ID != "" && attempt.ConnID == f.ConnID && attempt.Epoch == f.Epoch
		switch {
		case errors.Is(err, store.ErrNotFound):
			// Not reachable either: a provider with a live lease is not
			// deleted.
			unavailable = "the lease's provider was deleted"
			return nil
		case err != nil:
			return err
		case p.Kind != store.ProviderKind(sess.Agent):
			unavailable = "the lease's provider does not match the session's agent"
		case sess.Agent == store.AgentCodex && !c.codexLeaseAvailable(p, sess.Model):
			unavailable = "the Codex provider, model or effort is unavailable"
		case !fork && !p.OffersSelectionOn(f.WorkerID, sess.Model, sess.Effort, sess.Speed):
			unavailable = "the lease's provider does not offer the session's model"
		}
		if unavailable != "" {
			return nil
		}
		reply = c.providerLaunchEnv(p)
		if sess.Agent != store.AgentClaudeCode {
			// Codex keeps the snapshot path bound at lease acquisition.
			return nil
		}
		memoryPath, err := effectiveMemoryPath(ctx, tx, sess)
		if err != nil {
			return err
		}
		if env := reply.GetLaunchEnv(); env != nil {
			env.MemoryPath = memoryPath
			if l.MemoryPath != memoryPath {
				return tx.BindLeaseSnapshotPaths(ctx, f, nil, memoryPath)
			}
		}
		return nil
	})
	switch {
	case err != nil:
		return c.failed(ctx, f, "launch env", err)
	case unavailable != "":
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, unavailable)
	}
	return reply
}

func (c *Conn) release(ctx context.Context, f store.Fence, reason circusv1.ReleaseLease_Reason) *circusv1.SessionReply {
	var loss store.LeaseLoss
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		if reason == circusv1.ReleaseLease_REASON_CODEX_THREAD_LOST {
			loss, err = tx.ReleaseCodexThreadLost(ctx, f)
		} else {
			loss, err = tx.ReleaseLease(ctx, f)
			if err == nil && reason == circusv1.ReleaseLease_REASON_ERROR && !loss.Repeated && !loss.Interrupted &&
				!loss.Released.KeepaliveOnly && loss.Session.ParentSessionID != "" {
				loss.AgentNoteInserted, err = tx.RecordAgentStartFailure(ctx, loss.Session, f.Epoch, f.Now)
			}
		}
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "release", err)
	}
	c.s.write(ctx, c.s.lost(loss, c, true, endReleased))
	return ok(loss.Repeated)
}

func (c *Conn) load(ctx context.Context, f store.Fence, r *circusv1.LoadTranscript) *circusv1.SessionReply {
	if r.GetMaxBytes() < 1 || r.GetMaxBytes() > maxLoadBytes || r.GetAfterSeq() > math.MaxInt64 {
		return invalidReply("max_bytes must be 1..8 MiB")
	}
	var page store.TranscriptPage
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		page, err = tx.LoadTranscript(ctx, f, store.TranscriptPageRequest{Subpath: r.GetSubpath(), AfterSeq: int64(r.GetAfterSeq()),
			Limit: store.MaxTranscriptPageEntries, MaxBytes: int64(r.GetMaxBytes())})
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "load", err)
	}
	out := &circusv1.SessionReply_TranscriptPage{NextSeq: r.GetAfterSeq(), Done: page.Done}
	for _, e := range page.Entries {
		out.Entries = append(out.Entries, &circusv1.TranscriptEntry{Uuid: e.UUID, Json: string(e.JSON)})
		out.NextSeq = uint64(e.Seq)
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_TranscriptPage_{TranscriptPage: out}}
}

func (c *Conn) keys(ctx context.Context, f store.Fence) *circusv1.SessionReply {
	var subpaths []store.TranscriptSubpath
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		subpaths, err = tx.ListTranscriptSubpaths(ctx, f)
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "keys", err)
	}
	out := &circusv1.SessionReply_TranscriptKeys{}
	for _, sp := range subpaths {
		out.Subpaths = append(out.Subpaths, sp.Subpath)
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_TranscriptKeys_{TranscriptKeys: out}}
}

func (c *Conn) append(ctx context.Context, f store.Fence, r *circusv1.AppendTranscript) *circusv1.SessionReply {
	if r.GetBatchSeq() > math.MaxInt64 {
		return invalidReply("batch_seq out of range")
	}
	b := store.TranscriptBatch{Subpath: r.GetSubpath(), BatchSeq: int64(r.GetBatchSeq()), Entries: make([]store.TranscriptEntry, len(r.GetEntries()))}
	for i, e := range r.GetEntries() {
		b.Entries[i] = store.TranscriptEntry{UUID: e.GetUuid(), JSON: []byte(e.GetJson())}
	}
	var res store.TranscriptAppended
	var readOnly store.Session
	var seq int64
	var storageFilled bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		res, err = tx.AppendTranscript(ctx, f, b, c.s.quota)
		switch {
		case err != nil:
			return err
		case res.BecameReadOnly:
			readOnly, err = tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
			if err != nil {
				return err
			}
			seq, err = appendReadOnly(ctx, tx, f.SessionID, f.Now, c.s.cfg.MaxViewBytes)
		case res.AddedBytes > 0:
			var usage store.StorageUsage
			usage, err = tx.GetStorageUsage(ctx, c.userID, f.Now)
			storageFilled = usage.Total() >= c.s.maxUserBytes && usage.Total()-res.AddedBytes < c.s.maxUserBytes
		}
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "append", err)
	}
	if res.BecameReadOnly {
		c.s.CodexLeaseChanged(readOnly, c.workerID, c.bootID)
	}
	if storageFilled {
		c.s.mu.Lock()
		c.s.scanUsers(c.userID)
		c.s.unlock()
	}
	if res.Full {
		if res.BecameReadOnly {
			if seq > 0 {
				c.s.cfg.Bus.Durable(f.SessionID, uint64(seq))
			}
			c.s.Wake(f.SessionID, circusv1.WorkerEvent_Nudge_REASON_RELEASE)
			c.s.stopReadOnlyJobs(c.userID, f.SessionID)
			c.s.log.LogAttrs(ctx, slog.LevelInfo, "session became read-only", slog.String("session_id", f.SessionID),
				slog.String("reason", "transcript_full"))
		}
		return rejected(circusv1.SessionReply_Rejected_CODE_TRANSCRIPT_FULL, "transcript full; the session is read-only")
	}
	if c.s.debug(ctx) {
		n := 0
		for _, e := range b.Entries {
			n += len(e.JSON)
		}
		c.s.log.LogAttrs(ctx, slog.LevelDebug, "transcript appended", slog.String("session_id", f.SessionID), slog.Int64("epoch", f.Epoch),
			slog.Int64("batch_seq", b.BatchSeq), slog.Int("entries", len(b.Entries)), slog.Int("bytes", n),
			slog.Bool("deduplicated", res.Deduplicated))
	}
	return ok(res.Deduplicated)
}

func (c *Conn) take(ctx context.Context, f store.Fence) *circusv1.SessionReply {
	g := c.s.generation()
	var inputs []store.Input
	var promoted, held bool
	var marked []store.SessionLedger
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		lease, err := tx.CheckFence(ctx, f)
		if err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if sess.Refusal() == nil {
			full, err := c.s.StorageFull(ctx, tx, sess.UserID, f.Now)
			if err != nil {
				return err
			}
			if full {
				return store.ErrStorageFull
			}
		}
		if sess.Refusal() == nil && sess.State != store.SessionRunning && !sess.WorkspaceBlocked && c.s.cfg.HoldSnapshotTurn != nil {
			marked, held, err = c.s.cfg.HoldSnapshotTurn(ctx, tx, f.SessionID)
			if err != nil || held {
				return err
			}
		}
		inputs, err = tx.TakeInputs(ctx, f)
		// A catalog can change while the CLI is idle. Roll back the take
		// and release the lease so the scheduler can prefer an exact match or
		// repair the selection before the next turn. Never interrupt a steer.
		if err == nil && len(inputs) > 0 && sess.State != store.SessionRunning && lease.ProviderID != "" {
			p, err := tx.GetProvider(ctx, sess.UserID, lease.ProviderID, f.Now)
			if err != nil {
				return err
			}
			if row, ok := p.ModelOn(f.WorkerID, sess.Model); ok && (!row.SupportsSpeed(sess.Speed) || !row.SupportsEffort(sess.Effort)) {
				return store.ErrModelNotOffered
			}
		}
		promoted = err == nil && len(inputs) != 0 && lease.KeepaliveOnly
		return err
	})
	if errors.Is(err, store.ErrModelNotOffered) {
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE, "the model settings changed; release the lease")
	}
	if errors.Is(err, store.ErrProviderFull) {
		return rejected(circusv1.SessionReply_Rejected_CODE_PROVIDER_FULL, "the lease's provider is at its session limit")
	}
	if err != nil {
		return c.failed(ctx, f, "take", err)
	}
	if promoted {
		c.s.countPromotedLease(f)
	}
	c.s.clearReasons(f.SessionID, f.Epoch, reasonInput|reasonApproval, g)
	if held && c.s.cfg.SnapshotTurnHeld != nil {
		c.s.cfg.SnapshotTurnHeld(f.SessionID, marked)
	}
	if c.s.debug(ctx) {
		c.s.log.LogAttrs(ctx, slog.LevelDebug, "inputs taken", slog.String("session_id", f.SessionID), slog.Int64("epoch", f.Epoch),
			slog.Int("count", len(inputs)), slog.String("kinds", inputKinds(inputs)))
	}
	out := &circusv1.SessionReply_Inputs{}
	for _, in := range inputs {
		kind := circusv1.SessionReply_Inputs_Input_KIND_USER
		switch in.Kind {
		case store.InputApproval:
			kind = circusv1.SessionReply_Inputs_Input_KIND_APPROVAL
		case store.InputNote:
			kind = circusv1.SessionReply_Inputs_Input_KIND_NOTE
		case store.InputAnswer:
			kind = circusv1.SessionReply_Inputs_Input_KIND_ANSWER
		}
		prio := circusv1.InputPriority_INPUT_PRIORITY_NORMAL
		if in.Priority == store.InputNow {
			prio = circusv1.InputPriority_INPUT_PRIORITY_NOW
		}
		var attachments []*circusv1.LibraryItem
		for _, item := range in.Attachments {
			kind := circusv1.LibraryItem_KIND_FILE
			if item.Kind == store.LibraryFolder {
				kind = circusv1.LibraryItem_KIND_FOLDER
			}
			attachments = append(attachments, &circusv1.LibraryItem{ItemId: item.ID, Name: item.Name, Kind: kind, SizeBytes: item.Size, FileCount: uint32(item.FileCount), Source: item.Source, Version: item.Version})
		}
		out.Inputs = append(out.Inputs, &circusv1.SessionReply_Inputs_Input{
			Attachments: attachments, InputId: in.InputID, Kind: kind, Text: in.Text, Priority: prio, Note: in.Note, Deferred: in.Deferred,
			Model: in.Model, Effort: in.Effort,
		})
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_Inputs_{Inputs: out}}
}

func (c *Conn) report(ctx context.Context, f store.Fence, r *circusv1.ReportTurn) *circusv1.SessionReply {
	if len(r.GetUsageJson()) > maxUsageBytes || r.GetLocalSeq() > math.MaxInt64 {
		return invalidReply("usage_json over 4 KiB or local_seq out of range")
	}
	tr := store.TurnReport{LocalSeq: int64(r.GetLocalSeq()), Origin: turnOrigin(r.GetOrigin()), At: f.Now,
		CodexEnvironmentDisconnected: r.GetCodexEnvironmentDisconnected(), DeferredInputIDs: r.GetDeferredInputIds(), ApprovalInputIDs: r.GetApprovalInputIds()}
	switch r.GetPhase() {
	case circusv1.ReportTurn_PHASE_STARTED:
		tr.Phase = store.TurnStarted
	case circusv1.ReportTurn_PHASE_ENDED:
		tr.Phase, tr.Outcome, tr.Usage, tr.TranscriptIncomplete = store.TurnEnded, turnOutcome(r.GetOutcome()), usage(r.GetUsageJson()), r.GetTranscriptIncomplete()
		if fast := r.GetSpeed(); fast != nil {
			tr.Speed = &store.FastState{State: fast.GetState(), Reason: fast.GetReason()}
		}
	default:
		return invalidReply("phase must be STARTED or ENDED")
	}
	g := c.s.generation()
	var before store.Session
	var rep store.TurnReported
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		if tr.Persisted, err = persisted(ctx, tx, f, r.GetPersisted()); err != nil {
			return err
		}
		if before, err = tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now); err != nil {
			return err
		}
		rep, err = tx.ReportTurn(ctx, f, tr)
		if err != nil || rep.Duplicate {
			return err
		}
		cache := &rep.Session.Cache
		stored := *cache
		if tr.Phase == store.TurnStarted {
			cache.Attempt.Obsolete = cache.Attempt.ID != ""
		} else if rep.Session.Keepalive && rep.Turn.TurnNo == rep.Session.TurnCount {
			c.s.cfg.KeepaliveTiming.tier(cache.TTL).reset(cache, f.Now)
			if cache.Attempt.ID != "" {
				cache.CheckAt = f.Now
			}
		}
		if *cache == stored {
			return nil
		}
		return tx.SaveSessionCache(ctx, f.SessionID, rep.Session.Keepalive, *cache)
	})
	if err != nil {
		return c.failed(ctx, f, "report", err)
	}
	if rep.Session.LastEventSeq > before.LastEventSeq {
		c.s.cfg.Bus.Durable(f.SessionID, uint64(rep.Session.LastEventSeq))
	}
	if rep.PendingInputs {
		c.s.Wake(f.SessionID, circusv1.WorkerEvent_Nudge_REASON_INPUT)
	}
	if rep.AgentNoteInserted {
		c.s.Wake(rep.Session.ParentSessionID, circusv1.WorkerEvent_Nudge_REASON_INPUT)
	}
	PublishCache(c.s.cfg.Bus, c.s, before, rep.Session, f.Now)
	if rep.Session.Keepalive {
		c.s.WakeKeepalive()
	}
	c.s.updateInterrupt(f.SessionID, f.Epoch, rep.Session.InterruptTurnNo)
	if tr.Phase == store.TurnEnded {
		c.s.clearReasons(f.SessionID, f.Epoch, reasonInterrupt, g)
	}
	c.s.mayIdle(f.SessionID, f.Epoch, tr.Phase == store.TurnStarted)
	if rep.LedgerDue && c.s.cfg.LedgerDue != nil {
		c.s.cfg.LedgerDue(ctx, f.SessionID)
	}
	c.s.turnLog(ctx, f, tr, rep, before.State)
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_Turn_{Turn: &circusv1.SessionReply_Turn{TurnNo: uint64(rep.Turn.TurnNo)}}}
}

func (s *Service) updateInterrupt(id string, epoch, level int64) {
	s.mu.Lock()
	if e := s.entries[id]; e != nil && e.holder.epoch == epoch {
		e.interrupt = level
	}
	s.unlock()
}

func (c *Conn) patch(ctx context.Context, f store.Fence, r *circusv1.PatchSessionState) *circusv1.SessionReply {
	p := store.RecordsPatch{ResetFileVisibilityForAgent: r.ResetFileVisibilityForAgent, ReturnedCallIDs: r.GetReturnedCallIds(), AwaitingCallIDs: r.GetAwaitingCallIds(), BgTasksEnded: r.GetBgtasksEnded(), CodexThreadID: r.CodexThreadId}
	for _, b := range r.GetBgtasksStarted() {
		p.BgTasksStarted = append(p.BgTasksStarted, store.BgTask{TaskID: b.GetTaskId(), ToolUseID: b.GetToolUseId(), Kind: b.GetKind(), Description: b.GetDescription()})
	}
	files := make([][]byte, len(r.GetFiles()))
	for i, fr := range r.GetFiles() {
		h, valid := sha256Bytes(fr.GetSha256())
		if !valid {
			return invalidReply("sha256 must be empty or 64 hexadecimal digits")
		}
		files[i] = h
	}
	var pending bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.CheckFence(ctx, f); err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		d := newDevices(tx, sess.UserID)
		for _, cw := range r.GetCwds() {
			p.Cwds = append(p.Cwds, store.SessionCwd{AgentID: cw.GetAgentId(), Cwd: cw.GetCwd()})
		}
		for i, fr := range r.GetFiles() {
			dev, err := d.id(ctx, fr.GetDevice())
			if err != nil {
				return err
			}
			p.Files = append(p.Files, store.SessionFile{DeviceID: dev, AgentID: fr.GetAgentId(), Visibility: int32(fr.GetVisibility()), Path: fr.GetPath(), SHA256: files[i], MtimeMs: fr.GetMtimeUnixMs()})
		}
		if p.HandedJobCalls, err = jobCalls(ctx, tx, f, r.GetHandedJobs()); err != nil {
			return err
		}
		if p.Persisted, err = persisted(ctx, tx, f, r.GetPersisted()); err != nil {
			return err
		}
		if err := tx.PatchSessionRecords(ctx, f, p); err != nil {
			return err
		}
		if len(p.Persisted.InputIDs) > 0 && sess.Refusal() == nil {
			pending, err = tx.PendingSessionInputs(ctx, f.SessionID)
		}
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "patch", err)
	}
	if pending {
		c.s.Wake(f.SessionID, circusv1.WorkerEvent_Nudge_REASON_INPUT)
	}
	if len(p.BgTasksEnded) > 0 {
		c.s.mayIdle(f.SessionID, f.Epoch, false)
	}
	return ok(false)
}

func (c *Conn) getState(ctx context.Context, f store.Fence, r *circusv1.GetSessionState) *circusv1.SessionReply {
	settings := len(r.GetSections()) == 0 || slices.Contains(r.GetSections(), circusv1.GetSessionState_SECTION_SETTINGS)
	recs, withCalls, valid := sections(r.GetSections())
	if !valid {
		return invalidReply("sections: at most seven distinct, or SECTION_NONE alone")
	}
	g := c.s.generation()
	var st *circusv1.SessionState
	var level int64
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var rec store.Recovery
		var err error
		if withCalls {
			rec, err = tx.GetRecovery(ctx, f)
		} else {
			_, err = tx.CheckFence(ctx, f)
		}
		if err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		level = sess.InterruptTurnNo
		d := newDevices(tx, sess.UserID)
		if st, err = buildState(ctx, tx, d, f, sess, recs); err != nil {
			return err
		}
		if settings && sess.ParentSessionID == "" {
			st.Settings = &circusv1.SessionConfig{PermissionMode: sess.PermissionMode, Speed: sess.Speed, EffectivePermissionMode: sess.EffectivePermissionMode, EffectiveSpeed: sess.EffectiveSpeed}
		}
		if withCalls {
			st.Calls, err = recoveryCalls(ctx, tx, d, f, rec)
		}
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "state", err)
	}
	c.s.updateInterrupt(f.SessionID, f.Epoch, level)
	if settings {
		c.s.clearReasons(f.SessionID, f.Epoch, reasonSettings, g)
	}
	c.s.clearReasons(f.SessionID, f.Epoch, reasonKeepalive, g)
	if recs&store.RecordJobs != 0 {
		c.s.clearReasons(f.SessionID, f.Epoch, reasonJob, g)
	}
	if recs&store.RecordBgTasks != 0 {
		c.s.clearReasons(f.SessionID, f.Epoch, reasonBgtaskStop, g)
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_State{State: &circusv1.SessionReply_SessionStateReply{State: st}}}
}

func (c *Conn) publish(ctx context.Context, f store.Fence, r *circusv1.PublishEvents) *circusv1.SessionReply {
	if r.GetBatchSeq() > math.MaxInt64 {
		return invalidReply("batch_seq out of range")
	}
	var durable []store.EventInput
	var res store.EventsAppended
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var codex bool
		for _, ev := range r.GetEvents() {
			if store.IsCodexEvent(eventKind(ev.GetKind())) || ev.GetKind() == circusv1.SessionEvent_KIND_RESULT || ev.GetKind() == circusv1.SessionEvent_KIND_CONTEXT {
				if _, err := tx.CheckFence(ctx, f); err != nil {
					return err
				}
				sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
				if err != nil {
					return err
				}
				codex = sess.Agent == store.AgentCodex
				break
			}
		}
		for _, ev := range r.GetEvents() {
			kind, format := eventKind(ev.GetKind()), "claude-sdk"
			if codex {
				format = "codex"
			}
			if store.IsCodexEvent(kind) {
				if !codex || ev.GetEphemeral() != (kind == store.EventKindCodexDelta) {
					kind = "" // Consume the invalid batch through AppendEvents.
				}
			}
			if ev.GetEphemeral() && kind != "" && !controlPlaneOnly(kind) {
				continue
			}
			durable = append(durable, store.EventInput{Kind: kind, Format: format, Payload: []byte(ev.GetJson()), At: f.Now,
				Boundary: kind == "TURN_STARTED" || kind == "RESULT"})
		}
		var err error
		res, err = tx.AppendEvents(ctx, f.SessionID, &store.EventPublish{Fence: f, BatchSeq: int64(r.GetBatchSeq())}, durable, c.s.cfg.MaxViewBytes)
		return err
	})
	switch {
	case err != nil:
		return c.failed(ctx, f, "publish", err)
	case res.Deduplicated:
		return ok(true)
	case res.Dropped:
		return invalidReply("batch dropped: " + res.DropReason.Error())
	}
	i := 0
	for _, ev := range r.GetEvents() {
		if !ev.GetEphemeral() {
			if seq := res.Seqs[i]; seq > 0 {
				c.s.cfg.Bus.Durable(f.SessionID, uint64(seq))
			}
			i++
			continue
		}
		payload, truncated := ev.GetJson(), false
		if len(payload) > store.MaxEventPayloadBytes {
			payload, truncated = "", true
		}
		// The payload (at most 256 KiB, its own string of the decoded
		// request) outlives the link's receive charge; the Bus charges it to
		// every watcher's queue, which bounds what it retains (bus.go).
		c.s.cfg.Bus.Ephemeral(f.SessionID, &circusv1.SessionEvent{TsUnixMs: f.Now, Kind: ev.GetKind(), PayloadJson: payload, Ephemeral: true, Truncated: truncated})
	}
	if c.s.debug(ctx) {
		c.s.log.LogAttrs(ctx, slog.LevelDebug, "events published", slog.String("session_id", f.SessionID), slog.Int64("epoch", f.Epoch),
			slog.Int("count", len(r.GetEvents())), slog.Int("durable", len(durable)))
	}
	return ok(false)
}

func (c *Conn) requestApproval(ctx context.Context, f store.Fence, r *circusv1.RequestApproval) *circusv1.SessionReply {
	if err := store.CheckID("tool use id", r.GetToolUseId()); err != nil {
		return invalidReply("tool_use_id is required, at most 128 bytes")
	}
	if err := store.CheckOptionalID("codex item id", r.GetCodexItemId()); err != nil {
		return invalidReply(err.Error())
	}
	a := store.Approval{SessionID: f.SessionID, ToolUseID: r.GetToolUseId(), AgentID: r.GetAgentId(), Tool: r.GetTool(),
		MatchKey: r.GetMatchKey(), Display: r.GetDisplay(), Reason: r.GetReason(), CreatedAt: f.Now}
	switch r.GetKind() {
	case circusv1.ApprovalKind_APPROVAL_KIND_UNSPECIFIED, circusv1.ApprovalKind_APPROVAL_KIND_TOOL:
		if r.GetInputJson() != "" {
			return invalidReply("input_json is for question approvals only")
		}
		a.Kind = store.ApprovalTool
	case circusv1.ApprovalKind_APPROVAL_KIND_QUESTION:
		switch {
		case r.GetDevice() != "" || r.GetMatchKey() != "" || r.GetReason() != "":
			return invalidReply("a question approval has no device, match_key or reason")
		case r.GetAgentId() != "":
			return invalidReply("only the main conversation asks questions: agent_id must be empty")
		case r.GetInputJson() == "" || len(r.GetInputJson()) > store.MaxQuestionInputBytes:
			return invalidReply("input_json is required, at most " + strconv.Itoa(store.MaxQuestionInputBytes) + " bytes")
		}
		a.Kind, a.InputJSON = store.ApprovalQuestion, r.GetInputJson()
	default:
		return invalidReply("kind must be TOOL or QUESTION")
	}
	approvalID, err := uuid.NewV7()
	if err != nil {
		return c.s.failure(ctx, "approval", err)
	}
	a.ApprovalID = approvalID.String()
	var res store.ApprovalRequested
	var seq int64
	err = c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.CheckFence(ctx, f); err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if a.Kind == store.ApprovalTool {
			if r.GetDevice() != "" {
				if a.DeviceID, err = newDevices(tx, sess.UserID).id(ctx, r.GetDevice()); err != nil {
					return err
				}
			}
		} else {
			if _, err := questions.ParseApproval(sess.Agent, a); err != nil {
				return fmt.Errorf("%w: input_json: %v", store.ErrInvalid, err)
			}
		}
		if res, err = tx.RequestApproval(ctx, f, a); err != nil {
			return err
		}
		if !res.Created && (a.Kind == store.ApprovalQuestion || a.ToolUseID == res.Approval.ToolUseID) {
			return nil // The original call already has its event.
		}
		for _, old := range res.Superseded {
			n, err := AppendApprovalResolvedEvent(ctx, tx, f.SessionID, ApprovalResolvedPayload{
				ApprovalID: old.ApprovalID, Kind: string(old.Kind), State: string(store.ApprovalSuperseded),
			}, f.Now, c.s.cfg.MaxViewBytes)
			if err != nil {
				return err
			}
			seq = max(seq, n)
		}
		pending := ApprovalPendingPayload{ApprovalID: res.Approval.ApprovalID, Kind: string(res.Approval.Kind), Tool: res.Approval.Tool,
			ToolUseID: a.ToolUseID, Display: res.Approval.Display, Reason: res.Approval.Reason, Merged: !res.Created, CodexItemID: r.GetCodexItemId()}
		if a.Kind == store.ApprovalQuestion {
			pending.InputJSON = &res.Approval.InputJSON
		} else {
			pending.Device = r.GetDevice()
		}
		n, err := appendJSONEvent(ctx, tx, f.SessionID, store.EventKindApprovalPending, pending, f.Now, c.s.cfg.MaxViewBytes)
		seq = max(seq, n)
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "approval", err)
	}
	if seq > 0 {
		c.s.cfg.Bus.Durable(f.SessionID, uint64(seq))
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_Approval_{Approval: &circusv1.SessionReply_Approval{
		ApprovalId: res.Approval.ApprovalID, Deduplicated: !res.Created}}}
}

func (c *Conn) consumeGrant(ctx context.Context, f store.Fence, r *circusv1.ConsumeGrant) *circusv1.SessionReply {
	if err := store.CheckID("tool use id", r.GetToolUseId()); err != nil {
		return invalidReply("tool_use_id is required, at most 128 bytes")
	}
	allowed := false
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		if _, err := tx.CheckFence(ctx, f); err != nil {
			return err
		}
		sess, err := tx.GetSessionIncludingDeleting(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		var dev string
		if r.GetDevice() != "" {
			dev, err = newDevices(tx, sess.UserID).id(ctx, r.GetDevice())
			if errors.Is(err, store.ErrNotFound) {
				// No device of that name: no grant can match. The store's
				// read-only, deletion and broken refusals still apply.
				dev = "unknown-device"
			} else if err != nil {
				return err
			}
		}
		allowed, err = tx.ConsumeGrant(ctx, f, store.GrantKey{Tool: r.GetTool(), DeviceID: dev, MatchKey: r.GetMatchKey()}, r.GetToolUseId(), int64(r.GetTurnNo()))
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "grant", err)
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_Grant_{Grant: &circusv1.SessionReply_Grant{Allowed: allowed}}}
}

func (c *Conn) repaired(ctx context.Context, f store.Fence) *circusv1.SessionReply {
	var repaired bool
	err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		_, repaired, err = tx.TranscriptRepaired(ctx, f)
		return err
	})
	if err != nil {
		return c.failed(ctx, f, "repaired", err)
	}
	// Inputs and job notices that arrived while broken were not delivered.
	s := c.s
	s.mu.Lock()
	if e := s.entries[f.SessionID]; e != nil && e.holder.epoch == f.Epoch {
		s.addReasons(e, reasonInput|reasonJob)
		s.nudge(f.SessionID, e)
	}
	s.unlock()
	if repaired {
		c.s.log.LogAttrs(ctx, slog.LevelInfo, "transcript repaired", slog.String("session_id", f.SessionID), slog.Int64("epoch", f.Epoch))
	}
	return ok(false)
}

// Resume serves ResumeLeases inline: each held (session, epoch) of this
// worker and boot that has not expired is rebound to this connection and
// extended; each resumed session's pending Nudge reasons are sent again.
func (c *Conn) Resume(ctx context.Context, r *circusv1.ResumeLeases) *circusv1.SessionReply {
	sum := resumeSummary{result: "ok"}
	reply := c.resume(ctx, r, &sum)
	// After resume returned: its bindings, Nudges and the end of its
	// reservations are done.
	c.s.write(ctx, sum.recs)
	c.s.log.LogAttrs(ctx, slog.LevelInfo, "leases resumed", slog.String("worker_id", c.workerID), slog.String("boot_id", c.bootID),
		slog.String("conn_id", c.id), slog.String("result", sum.result), slog.Int("requested", len(r.GetLeases())),
		slog.Int("resumed", sum.resumed), slog.Int("releasing", sum.releasing), slog.Int("fenced", sum.fenced),
		slog.Int("not_found", sum.notFound), slog.Int("invalid", sum.invalid))
	return reply
}

// resumeSummary is what one ResumeLeases call did, for its log record:
// result is ok, rejected (refused as a whole) or failed (the store
// transaction failed); the counts are per outcome.
type resumeSummary struct {
	result                                        string
	resumed, releasing, fenced, notFound, invalid int
	// recs are the records of the critical section that binds the
	// resumed leases.
	recs []logRec
}

// resume is Resume without its log record, which sum describes.
func (c *Conn) resume(ctx context.Context, r *circusv1.ResumeLeases, sum *resumeSummary) *circusv1.SessionReply {
	if c.bootID == "" {
		sum.result = "rejected"
		return invalidReply("session operations need a connection with a boot id")
	}
	s := c.s
	out := &circusv1.SessionReply_Resumed{Leases: make([]*circusv1.SessionReply_Resumed_Outcome, len(r.GetLeases()))}
	var keys []store.SessionEpoch
	var at []int
	for i, l := range r.GetLeases() {
		out.Leases[i] = &circusv1.SessionReply_Resumed_Outcome{SessionId: l.GetSessionId()}
		if identifier.Valid(l.GetSessionId(), false) && l.GetEpoch() >= 1 && l.GetEpoch() <= math.MaxInt64 {
			keys = append(keys, store.SessionEpoch{SessionID: l.GetSessionId(), Epoch: int64(l.GetEpoch())})
			at = append(at, i)
		}
	}
	sum.invalid = len(r.GetLeases()) - len(keys)
	if len(keys) > store.MaxResumeLeases {
		sum.result = "rejected"
		return invalidReply("at most 64 leases")
	}
	// Reserve an entry for every session that may resume, so a resumed
	// lease is always tracked; a full table refuses the whole request.
	s.mu.Lock()
	missing := 0
	for _, k := range keys {
		if s.entries[k.SessionID] == nil {
			missing++
		}
	}
	if !s.room(missing) {
		s.unlock()
		s.log.Warn("session table full; resume refused")
		sum.result = "rejected"
		return rejected(circusv1.SessionReply_Rejected_CODE_STORE_UNAVAILABLE, "session table full; retry")
	}
	for _, k := range keys {
		e := s.entries[k.SessionID]
		if e == nil {
			e = &entry{}
			s.entries[k.SessionID] = e
		}
		e.reserved++
	}
	s.unlock()
	defer func() {
		s.mu.Lock()
		for _, k := range keys {
			s.unreserve(k.SessionID)
		}
		s.unlock()
	}()
	now := s.nowMs()
	var res []store.LeaseResumed
	sessions := make([]store.Session, len(keys))
	if len(keys) > 0 {
		err := c.tx(ctx, func(ctx context.Context, tx store.Ops) error {
			var err error
			res, err = tx.ResumeLeases(ctx, c.workerID, c.bootID, c.id, keys, now, now+LeaseLifetime.Milliseconds())
			if err != nil {
				return err
			}
			for i, lr := range res {
				if lr.Err == nil {
					if sessions[i], err = tx.GetSessionIncludingDeleting(ctx, lr.SessionID, now); err != nil {
						return err
					}
				}
			}
			return nil
		})
		if err != nil {
			sum.result = "failed"
			return s.failure(ctx, "resume", err)
		}
		for i, lr := range res {
			if lr.Err == nil && lr.ConnectionChanged {
				s.CodexLeaseChanged(sessions[i], c.workerID, c.bootID)
			}
		}
	}
	s.mu.Lock()
	defer func() { sum.recs = s.unlockKeep() }()
	for j, lr := range res {
		o := out.Leases[at[j]]
		var fe *store.FencedError
		e := s.track(lr.SessionID, c.userID) // reserved, so present
		switch {
		case lr.Err == nil && e != nil:
			o.Ok, o.Epoch, o.ReadOnly, o.Deleting = true, uint64(lr.Lease.Epoch), lr.ReadOnly, lr.Deleting
			sess := sessions[j]
			fresh := !e.known
			sum.resumed++
			if lr.ReadOnly || lr.Deleting {
				sum.releasing++
			}
			s.bind(lr.SessionID, e, lr.Lease, c, true, "resumed")
			e.known, e.pending, e.abandoned, e.token = true, false, false, 0
			e.interrupt = sess.InterruptTurnNo
			e.held = sess.WorkspaceBlocked
			if fresh {
				// Nothing is known of this lease in this process (it was
				// acquired before a restart): hints sent before may be
				// lost, so ask the holder to look, and to interrupt an
				// open turn at or below the interrupt level.
				s.addReasons(e, reasonInput|reasonJob|reasonKeepalive)
				if sess.ParentSessionID == "" && (sess.EffectivePermissionMode == nil || sess.EffectiveSpeed == nil) {
					s.addReasons(e, reasonSettings)
				}
				if sess.State == store.SessionRunning && sess.InterruptTurnNo > 0 && sess.InterruptTurnNo >= sess.TurnCount {
					s.addReasons(e, reasonInterrupt)
				}
			}
			if lr.ReadOnly || lr.Deleting {
				s.addReasons(e, reasonRelease)
			}
			// Stop requests the holder may not have acted on (one read
			// before a restart of this process, a hint lost with it): it
			// looks again, and ignores tasks it already stopped.
			if lr.BgTaskStops {
				s.addReasons(e, reasonBgtaskStop)
			}
			s.nudge(lr.SessionID, e)
		case errors.As(lr.Err, &fe):
			sum.fenced++
			o.Epoch = uint64(max(fe.Epoch, 0))
			if e != nil && e.holder.worker == c.workerID && e.holder.epoch == keys[j].Epoch {
				s.queueWake(lr.SessionID, 0)
			}
		case lr.Err != nil:
			sum.notFound++
		}
		if e != nil && !o.Ok {
			s.forget(lr.SessionID, e)
		}
	}
	return &circusv1.SessionReply{Result: &circusv1.SessionReply_Resumed_{Resumed: out}}
}

// ListDevices returns the read that answers ListDevices: the user's live
// devices by name, at most 256.
func (c *Conn) ListDevices() ReadFunc {
	return plain(func(ctx context.Context) *circusv1.SessionReply {
		tctx, cancel := storeCtx(ctx)
		defer cancel()
		ids, err := c.s.cfg.Store.ListIdentities(tctx, store.KindDevice, c.userID)
		if err != nil {
			return c.s.failure(ctx, "devices", err)
		}
		var online map[string]bool
		if c.s.cfg.Online != nil {
			if online, err = c.s.cfg.Online(tctx, c.userID); err != nil {
				return c.s.failure(ctx, "devices", err)
			}
		}
		out := &circusv1.SessionReply_Devices{}
		for _, d := range ids[:min(len(ids), 256)] {
			out.Devices = append(out.Devices, &circusv1.SessionReply_Devices_Device{Name: d.Name, Online: online[d.ID], Os: clip(d.OS),
				Arch: clip(d.Arch), Hostname: clip(d.Hostname), LastSeenUnixMs: max(d.LastConnectedAt, d.LastDisconnectedAt)})
		}
		return &circusv1.SessionReply{Result: &circusv1.SessionReply_Devices_{Devices: out}}
	})
}

func clip(s string) string {
	if len(s) > maxAttachString {
		return strings.ToValidUTF8(s[:maxAttachString], "")
	}
	return s
}

// turnLog logs a recorded turn boundary, and a session the report moved to
// broken (from before, its state before the report). A duplicate report
// logs nothing.
func (s *Service) turnLog(ctx context.Context, f store.Fence, tr store.TurnReport, rep store.TurnReported, before store.SessionState) {
	if rep.Duplicate {
		return
	}
	attrs := []slog.Attr{slog.String("session_id", f.SessionID), slog.Int64("epoch", f.Epoch), slog.Int64("turn_no", rep.Turn.TurnNo),
		slog.String("origin", string(rep.Turn.Origin))}
	if tr.Phase != store.TurnEnded {
		s.log.LogAttrs(ctx, slog.LevelInfo, "turn started", attrs...)
		return
	}
	s.log.LogAttrs(ctx, slog.LevelInfo, "turn ended", append(attrs, slog.String("outcome", string(rep.Turn.Outcome)),
		slog.Bool("transcript_incomplete", tr.TranscriptIncomplete))...)
	if tr.TranscriptIncomplete && before != store.SessionBroken && rep.Session.State == store.SessionBroken {
		s.log.LogAttrs(ctx, slog.LevelWarn, "session broken", slog.String("session_id", f.SessionID), slog.Int64("epoch", f.Epoch),
			slog.Int64("turn_no", rep.Turn.TurnNo))
	}
}

// inputKinds counts inputs per kind, as "user=2,approval=1", with
// ",note=1" when there are notes and ",answer=1" when there are answers.
func inputKinds(inputs []store.Input) string {
	var user, approval, note, answer int
	for _, in := range inputs {
		switch in.Kind {
		case store.InputApproval:
			approval++
		case store.InputNote:
			note++
		case store.InputAnswer:
			answer++
		default:
			user++
		}
	}
	out := "user=" + strconv.Itoa(user) + ",approval=" + strconv.Itoa(approval)
	if note > 0 {
		out += ",note=" + strconv.Itoa(note)
	}
	if answer > 0 {
		out += ",answer=" + strconv.Itoa(answer)
	}
	return out
}
