// Package fakeworker runs a scripted worker against a real control plane and
// generates Claude Agent SDK messages and Codex app-server events locally.
//
// The following inputs select a script. Other input, and every note the
// control plane pushes (KIND_NOTE, a user message whose view event names it
// in circus_note, synthetic unless it is a ledger note) or answer
// (KIND_ANSWER), gets a streamed Markdown reply quoting the input.
//
//	/fake bash <command>     Run Bash on the session's device and cwd.
//	/fake read <path>        Read a file on that device, relative to the session cwd.
//	/fake approve <command> Deny Bash and request a grant. Approval retries Bash.
//	/fake ask               Ask two questions (one multiSelect on Claude Code)
//	/fake ask-async         Ask two non-blocking questions (Codex only)
//	                        and end the turn; the answers start the next turn,
//	                        which quotes them.
//	/fake slow <seconds>    Stretch a streamed reply for testing interruption.
//	/fake context <percent> Set the context window usage (0 to 100).
//	/fake compact [auto]    Compact in a separate turn, or during a reply with auto.
//	/fake retry [n]         Retry an overloaded request 1 to 10 times (default 3).
//	/fake ratelimit [warning] Reject a request or continue with a usage warning.
//	/fake refusal [fallback|none] Retry a refusal, switch models, or end in error.
//	/fake think             Emit a thinking block before replying.
//	/fake crash             Drop the process mid-turn and return with a new boot.
//	/fake blip              Drop the link, resume the current boot and finish the turn.
//	/fake break             Report a transcript mirror failure. Recover in the Web UI.
//	/fake job <command>      Run Bash in the background as a background task (its output
//	                        published while it runs, StopBackgroundTask stops it) and
//	                        deliver the completion notice.
//	/fake error             End the turn with a scripted error.
//	/fake ledger-path       Answer "ledger path: <path>" (or "none") from the lease.
//	/fake ledger <json>     Change the lease's ledger snapshot: a JSON array of
//	                        operations on paths relative to it, one device call
//	                        each (see ledgerOp).
//	[fake fast off]         In a fast agent's first prompt, report OFF with
//	                        extra_usage_disabled on each turn (default ON).
//
// Codex sessions support /fake codex-error for a failed turn and
// /fake codex-thread-lost for a missing local rollout.
//
// Like the real worker, it reports what its scripted CLI learns about the
// lease's provider (provider.go): after each CLI start, what the aliases
// the provider offers as such resolve to (fable to claude-fable-5-2 "Fable
// 5.2", and so on), and with each reply five_hour and seven_day usage
// windows whose utilization moves a little from reply to reply.
package fakeworker

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/loopback"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

const (
	// DefaultMaxSessions is the worker's default Attach capacity.
	DefaultMaxSessions = 16
	// DefaultIdleRelease is how long an idle session keeps its lease.
	DefaultIdleRelease = time.Hour
)

const (
	retryDelay = 100 * time.Millisecond
	outageTime = 2 * time.Second
	opTimeout  = 30 * time.Second
)

var (
	errFenced          = errors.New("lease fenced")
	errReleaseRequired = errors.New("session lease release required")
	errDeleting        = fmt.Errorf("%w: session is deleting", errReleaseRequired)
	errStorageFull     = fmt.Errorf("%w: user storage quota is full", errReleaseRequired)
	errBroken          = errors.New("session transcript broken")
	errAbort           = errors.New("turn interrupted by user")
	errNow             = errors.New("turn preempted by NOW input")
	errShutdown        = errors.New("worker shutting down")
	errCrash           = errors.New("scripted process crash")
	errProvider        = errors.New("the worker's provider is unavailable")
)

func isAbort(err error) bool { return errors.Is(err, errAbort) || errors.Is(err, errNow) }

// Options configures a fake worker. Zero durations select the defaults.
type Options struct {
	CacheTTL         pb.CacheTtl                // Defaults to the five-minute tier.
	KeepaliveOutcome pb.ReportKeepalive_Outcome // Defaults to OK.
	KeepaliveDelay   time.Duration              // Defaults to an immediate reply.
	// KeepaliveStarted, when set, observes attempts before their reply.
	// It must not block.
	KeepaliveStarted func(*pb.WorkerEvent_Keepalive)
	Name             string
	Credential       credfile.File
	// CredentialPath is required in listen mode. Listener can supply a
	// prebound socket for a listen-mode fixture.
	CredentialPath string
	Listener       net.Listener
	// URL overrides the server URL in Credential when nonempty.
	URL         string
	MaxSessions uint32
	IdleRelease time.Duration // Defaults to one hour.
	StreamDelay time.Duration // Defaults to 100 ms between chunks.
	Clock       clock.Clock
	NoticeClock clock.Clock // Compaction, retry and rate-limit simulation. Defaults to Clock.
	Logger      *slog.Logger
	// LaunchEnv, when set, receives the reply of the GetLaunchEnv the
	// worker sends after each acquisition, standing in for a CLI start:
	// a LaunchEnv or a rejection. The reply holds secrets; the worker
	// never logs it.
	LaunchEnv func(sessionID string, reply *pb.SessionReply)
	// ProviderUsage replaces the default Claude Code usage after a reply when non-nil.
	ProviderUsage func(providerID string) *pb.ProviderUsage
	// Offer, when set, is told of every Offer the worker receives, and
	// Acquired of every lease it acquires (its epoch). Both are called
	// synchronously and must not block.
	Offer    func(sessionID string)
	Acquired func(sessionID string, epoch uint64)
	// AgentOps exposes a held session's agent operations to tests. It must not block.
	AgentOps func(sessionID string, lease *pb.SessionReply_Lease, request AgentRequester, release func(context.Context) error)
	// TranscriptLoaded observes each entry read during resume. It must not block.
	TranscriptLoaded func(sessionID string, entry *pb.TranscriptEntry)
	// ClaudeCode is the state of Claude Code the worker reports at start:
	// INSTALLED at its target version by default (UNSPECIFIED); OUTDATED
	// and UNINSTALLING have version "old" installed. AgentTarget is its
	// target version, AgentVersion by default. The worker obeys
	// AgentsWanted at once: a wish for the target installs it, no wish
	// uninstalls it once no session is held.
	ClaudeCode  pb.AgentStatus_State
	AgentTarget string
	// EnableCodex advertises Codex as installed and enables its provider and
	// session scripts. CodexLoginSuccess takes the login ID of a device-code
	// attempt to complete, after the test has observed its challenge.
	EnableCodex       bool
	CodexLoginSuccess <-chan string
}

// Run starts a new UUIDv7 boot and reconnects until ctx is canceled. It
// returns after joining the link reader and all active sessions.
func Run(ctx context.Context, o Options) error {
	if o.URL == "" {
		o.URL = o.Credential.ControlPlaneURL
	}
	if o.Credential.Role != credfile.RoleWorker {
		return errors.New("fakeworker: worker credential required")
	}
	if o.Credential.Listen == "" {
		if o.Credential.PrincipalID == "" || o.Credential.Token == "" {
			return errors.New("fakeworker: paired worker credential required")
		}
		_, httpClient, err := loopback.Link(o.URL, o.Credential.CAFile, "/v1/link/worker")
		if err != nil {
			return err
		}
		httpClient.CloseIdleConnections()
	} else if o.CredentialPath == "" || o.URL != "" {
		return errors.New("fakeworker: listen mode requires a credential path and takes no URL override")
	}
	if o.Name == "" {
		o.Name = "fakeworker"
	}
	if o.MaxSessions == 0 {
		o.MaxSessions = DefaultMaxSessions
	}
	if o.MaxSessions > 64 || o.IdleRelease < 0 || o.StreamDelay < 0 {
		return errors.New("fakeworker: max sessions must be 1..64 and delays must be nonnegative")
	}
	if o.IdleRelease == 0 {
		o.IdleRelease = DefaultIdleRelease
	}
	if o.StreamDelay == 0 {
		o.StreamDelay = 100 * time.Millisecond
	}
	if o.Clock == nil {
		o.Clock = clock.Real{}
	}
	if o.NoticeClock == nil {
		o.NoticeClock = o.Clock
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	ctx, cancel := context.WithCancel(ctx)
	w := &worker{
		ctx: ctx, opts: o, log: o.Logger.With("worker", o.Name),
		changed: make(chan struct{}), sessions: make(map[string]*session), offers: make(map[string]bool),
		agent: agentState{status: initialAgent(o)},
	}
	if o.EnableCodex {
		w.codexAccounts = make(map[string]bool)
		w.codexRollouts = make(map[codexRolloutKey][]string)
		w.tunnels = make(map[string]*fakeTunnel)
	}
	defer w.agents.Wait()
	defer w.discardSessions(context.Canceled)
	defer cancel()
	if o.Credential.Listen != "" {
		return w.listen()
	}
	return w.run()
}

type worker struct {
	ctx  context.Context
	opts Options
	log  *slog.Logger

	mu       sync.Mutex
	link     *connection
	changed  chan struct{}
	sessions map[string]*session
	offers   map[string]bool
	agent    agentState
	// reports are agent statuses waiting to be sent, in order.
	reports []*pb.AgentStatus
	wg      sync.WaitGroup
	// replies counts the replies of every session, for the usage reported.
	replies atomic.Int64
	// agents joins the agent goroutines (uninstall, reports), which wait
	// for connections: never joined with the sessions.
	agents sync.WaitGroup
	// Accounts survive reconnect; only the current Codex loop accesses them.
	codexAccounts map[string]bool
	// codexRollouts holds local rollout lines by provider and thread; mu held.
	codexRollouts map[codexRolloutKey][]string
	tunnels       map[string]*fakeTunnel
}

type outage int

const (
	unplanned outage = iota
	blip
	crash
)

type connection struct {
	c     *wc.Client
	ops   chan struct{}
	calls chan struct{}
	codex *codexLink
	// outage is guarded by the worker mutex.
	outage outage
}

func (w *worker) run() error {
	newBoot := true
	var boot uuid.UUID
	backoff := retryDelay
	for w.ctx.Err() == nil {
		if newBoot {
			var err error
			if boot, err = uuid.NewV7(); err != nil {
				return err
			}
			newBoot = false
		}
		l, events, err := w.dial(boot.String())
		if err != nil {
			w.log.Warn("worker connection failed", "error", err, "retry_in", backoff)
			if !w.sleep(w.ctx, backoff) {
				break
			}
			backoff = min(2*backoff, 10*time.Second)
			continue
		}
		connectedAt := w.opts.Clock.Now()
		mode := w.serve(w.ctx, l, events, boot.String())

		if mode == crash {
			w.discardSessions(errCrash)
			w.mu.Lock()
			clear(w.tunnels)
			w.mu.Unlock()
			newBoot = true
		}
		if mode != unplanned || w.opts.Clock.Now().Sub(connectedAt) >= 10*time.Second {
			backoff = retryDelay
		}
		pause := backoff
		if mode != unplanned {
			pause = outageTime
		}
		if !w.sleep(w.ctx, pause) {
			break
		}
		if mode == unplanned {
			backoff = min(2*backoff, 10*time.Second)
		}
	}
	return w.ctx.Err()
}

func (w *worker) dial(boot string) (*connection, wc.Events, error) {
	opts := wc.Options{
		URL: w.opts.URL, Token: w.opts.Credential.Token, PrincipalID: w.opts.Credential.PrincipalID,
		CAFile: w.opts.Credential.CAFile, BootID: boot,
	}
	if w.opts.EnableCodex {
		return w.dialCodex(opts)
	}
	c, err := wc.Dial(w.ctx, opts)
	if err != nil {
		return nil, wc.Events{}, err
	}
	return w.attach(w.ctx, c, nil)
}

func (w *worker) serve(ctx context.Context, l *connection, events wc.Events, boot string) outage {
	w.log.Info("worker attached", "boot_id", boot)
	providerCtx, stopProviders := context.WithCancel(ctx)
	var discovery sync.WaitGroup
	wants := make(chan []*pb.WorkerEvent_ProvidersWanted_Want, 1)
	discovery.Go(func() { w.runProviders(providerCtx, l, wants) })
	for {
		event, err := events.NextEvent(ctx)
		if err != nil {
			break
		}
		if providers := event.GetProvidersWanted(); providers != nil {
			select {
			case <-wants:
			default:
			}
			select {
			case wants <- providers.GetProviders():
			case <-ctx.Done():
			}
		} else {
			w.hint(l, event)
		}
	}
	stopProviders()
	discovery.Wait()
	if ctx.Err() != nil {
		w.discardSessions(errShutdown)
	}
	w.mu.Lock()
	if w.link == l {
		w.setLink(nil)
	}
	mode := l.outage
	w.mu.Unlock()
	_ = l.c.Close()

	return mode
}

func (w *worker) attach(ctx context.Context, c *wc.Client, codex *codexLink) (*connection, wc.Events, error) {
	w.mu.Lock()
	agents := w.attachAgents()
	w.mu.Unlock()
	events, err := c.Attach(ctx, &pb.Attach{MaxSessions: w.opts.MaxSessions, SdkVersion: "fake", Agents: agents})
	if err != nil {
		_ = c.Close()
		return nil, wc.Events{}, err
	}
	if err := w.resume(ctx, c); err != nil {
		_ = c.Close()
		return nil, wc.Events{}, err
	}
	// Reserve call slots independently so long calls never stall session ops.
	l := &connection{c: c, calls: make(chan struct{}, 48), ops: make(chan struct{}, 15), codex: codex}
	w.mu.Lock()
	w.setLink(l)
	w.mu.Unlock()
	return l, events, nil
}

func (w *worker) resume(ctx context.Context, c *wc.Client) error {
	w.mu.Lock()
	var held []*pb.ResumeLeases_Held
	for id, s := range w.sessions {
		if s.epoch != 0 && s.ctx.Err() == nil {
			held = append(held, &pb.ResumeLeases_Held{SessionId: id, Epoch: s.epoch})
		}
	}
	w.mu.Unlock()
	for chunk := range slices.Chunk(held, 64) {
		if err := w.resumeChunk(ctx, c, chunk); err != nil {
			return err
		}
	}
	return nil
}

func (w *worker) resumeChunk(ctx context.Context, c *wc.Client, held []*pb.ResumeLeases_Held) error {
	var reply *pb.SessionReply
	for {
		attempt, cancel := context.WithTimeout(ctx, opTimeout)
		r, err := c.Resume(attempt, held...)
		cancel()
		if err == nil {
			if r.GetResumed() != nil {
				reply = r
				break
			}
			err = replyError(r)
			if !rejected(err, pb.SessionReply_Rejected_CODE_STORE_UNAVAILABLE) {
				return fmt.Errorf("resume: %v", r)
			}
		} else if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, wire.ErrBusy) {
			return err
		}
		if !w.sleep(ctx, retryDelay) {
			return context.Cause(ctx)
		}
	}
	outcomes := make(map[string]*pb.SessionReply_Resumed_Outcome)
	for _, o := range reply.GetResumed().GetLeases() {
		outcomes[o.GetSessionId()] = o
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, lease := range held {
		s := w.sessions[lease.GetSessionId()]
		if s == nil || s.epoch != lease.GetEpoch() {
			continue
		}
		o := outcomes[s.id]
		if !o.GetOk() || o.GetEpoch() != s.epoch {
			s.cancel(errFenced)
		} else if o.GetReadOnly() || o.GetDeleting() {
			s.pending.releaseRequired = true
			s.pending.deleting = o.GetDeleting()
			s.signal()
		}
	}
	return nil
}

// setLink is called with w.mu held. Leases can use the new connection
// only after Attach and ResumeLeases have been sent and resume has succeeded.
func (w *worker) setLink(l *connection) {
	w.link = l
	if l == nil {
		clear(w.offers)
		now := w.opts.Clock.Now()
		for _, s := range w.sessions {
			if s.pending.disconnectedAt.IsZero() {
				s.pending.disconnectedAt = now
			}
			s.pending.release = false
			s.signal()
		}
	} else {
		for _, s := range w.sessions {
			if s.epoch != 0 && s.ctx.Err() == nil {
				s.pending.keepaliveChanged = true
				s.signal()
			}
		}
	}
	close(w.changed)
	w.changed = make(chan struct{})
}

func (w *worker) connection(ctx context.Context) (*connection, error) {
	for ctx.Err() == nil {
		w.mu.Lock()
		l, changed := w.link, w.changed
		w.mu.Unlock()
		if l != nil {
			select {
			case <-l.c.Done():
			default:
				return l, nil
			}
		}
		select {
		case <-changed:
		case <-ctx.Done():
		}
	}
	return nil, context.Cause(ctx)
}

func (w *worker) disrupt(l *connection, mode outage) bool {
	w.mu.Lock()
	if w.link != l {
		w.mu.Unlock()
		return false
	}
	l.outage = mode
	w.setLink(nil)
	w.mu.Unlock()
	_ = l.c.Close()
	return true
}

func (w *worker) sleep(ctx context.Context, d time.Duration) bool {
	select {
	case <-w.opts.Clock.After(d):
		return true
	case <-ctx.Done():
		return false
	}
}

func (w *worker) discardSessions(cause error) {
	w.mu.Lock()
	for _, s := range w.sessions {
		s.cancel(cause)
	}
	w.mu.Unlock()
	w.wg.Wait()
}

func (w *worker) hint(l *connection, event *pb.WorkerEvent) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.link != l || w.ctx.Err() != nil {
		return
	}
	if wanted := event.GetAgentsWanted(); wanted != nil {
		w.wanted(wanted)
		return
	}
	if revoked := event.GetLeaseRevoked(); revoked != nil {
		if s := w.sessions[revoked.GetSessionId()]; s != nil && s.epoch == revoked.GetEpoch() {
			s.cancel(errFenced)
		}
		return
	}
	if r := event.GetReleaseIdle(); r != nil {
		// Only the lease held at that epoch; the session decides whether it
		// is idle (serve).
		if s := w.sessions[r.GetSessionId()]; s != nil && s.epoch != 0 && s.epoch == r.GetEpoch() {
			s.pending.release = true
			s.signal()
		}
		return
	}
	if cancel := event.GetKeepaliveCancel(); cancel != nil {
		if s := w.sessions[cancel.GetSessionId()]; s != nil && (s.epoch == 0 || s.epoch == cancel.GetEpoch()) {
			s.pending.keepaliveCancel = cancel
			s.signal()
		}
		return
	}
	if a := event.GetKeepalive(); a != nil {
		if s := w.sessions[a.GetSessionId()]; s != nil && (s.epoch == 0 || s.epoch == a.GetEpoch()) {
			s.pending.keepalive = a
			s.signal()
		}
		return
	}
	n := event.GetNudge()
	id := n.GetSessionId()
	offer := event.GetOffer()
	if offer != nil {
		id = offer.GetSessionId()
		if w.opts.Offer != nil {
			w.opts.Offer(id)
		}
	}
	if id == "" {
		return
	}
	s := w.sessions[id]
	if s == nil {
		if offer.GetKeepalive() || w.hasSessionSlot() {
			w.startSession(id, offer.GetKeepalive())
		} else if offer != nil {
			// An Offer waits for capacity. Only ReleaseIdle requests
			// the eviction of another idle session.
			w.offers[id] = true
		}
		return
	}
	// A new offer can arrive before Release or Fenced reaches the actor.
	if offer != nil && (s.epoch != 0 || s.ctx.Err() != nil) {
		s.offered, s.offeredKeepalive = true, offer.GetKeepalive()
	}
	if s.epoch == 0 || n == nil {
		return
	}
	s.pending.interrupt = max(s.pending.interrupt, n.GetInterruptTurnNo())
	for _, reason := range n.GetReasons() {
		switch reason {
		case pb.WorkerEvent_Nudge_REASON_INPUT, pb.WorkerEvent_Nudge_REASON_APPROVAL:
			s.pending.inputs = true
		case pb.WorkerEvent_Nudge_REASON_JOB:
			s.pending.jobs = true
		case pb.WorkerEvent_Nudge_REASON_RELEASE:
			s.pending.releaseRequired = true
		case pb.WorkerEvent_Nudge_REASON_BGTASK_STOP:
			s.pending.bgtaskStop = true
		case pb.WorkerEvent_Nudge_REASON_SETTINGS:
			s.pending.settings = true
		case pb.WorkerEvent_Nudge_REASON_KEEPALIVE:
			s.pending.keepaliveChanged = true
		}
	}
	s.signal()
}

// hasSessionSlot is called with the worker mutex held.
func (w *worker) hasSessionSlot() bool {
	count := 0
	for _, s := range w.sessions {
		if !s.keepaliveOnly || s.promoting {
			count++
		}
	}
	return count < int(w.opts.MaxSessions)
}

func (w *worker) startSession(id string, keepalive bool) {
	delete(w.offers, id)
	ctx, cancel := context.WithCancelCause(context.WithoutCancel(w.ctx))
	s := &session{
		w: w, id: id, ctx: ctx, cancel: cancel, wake: make(chan struct{}, 1),
		seen: make(map[string]bool), silent: make(map[string]string), keepaliveOnly: keepalive,
	}
	w.sessions[id] = s
	w.wg.Go(func() {
		defer cancel(context.Canceled)
		err := s.run()
		if err != nil && s.ctx.Err() == nil && !errors.Is(err, errCrash) && !errors.Is(err, errFenced) {
			w.log.Warn("session ended", "session_id", id, "error", err)
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		delete(w.sessions, id)
		if w.link == nil || w.ctx.Err() != nil {
			return
		}
		if s.offered && (s.offeredKeepalive || w.hasSessionSlot()) {
			w.startSession(id, s.offeredKeepalive)
			return
		}
		if s.offered {
			w.offers[id] = true
		}
		if w.hasSessionSlot() {
			for id := range w.offers {
				w.startSession(id, false)
				break
			}
		}
	})
}

type rejection struct{ reply *pb.SessionReply_Rejected }

func (r rejection) Error() string {
	return fmt.Sprintf("%s: %s", r.reply.GetCode(), r.reply.GetMessage())
}

func replyError(r *pb.SessionReply) error {
	if r.GetFenced() != nil {
		return errFenced
	}
	if r := r.GetRejected(); r != nil {
		switch r.GetCode() {
		case pb.SessionReply_Rejected_CODE_READ_ONLY, pb.SessionReply_Rejected_CODE_TRANSCRIPT_FULL:
			return errReleaseRequired
		case pb.SessionReply_Rejected_CODE_DELETING:
			return errDeleting
		case pb.SessionReply_Rejected_CODE_STORAGE_FULL:
			return errStorageFull
		case pb.SessionReply_Rejected_CODE_BROKEN:
			return errBroken
		default:
			return rejection{r}
		}
	}
	return nil
}

func rejected(err error, code pb.SessionReply_Rejected_Code) bool {
	var r rejection
	return errors.As(err, &r) && r.reply.GetCode() == code
}

func (s *session) request(req *pb.SessionRequest) (*pb.SessionReply, error) {
	return s.requestWith(s.ctx, req)
}

func (s *session) requestWith(ctx context.Context, req *pb.SessionRequest) (*pb.SessionReply, error) {
	return s.requestOn(ctx, req, nil)
}

// requestOn with a binding keeps the operation on that connection.
func (s *session) requestOn(ctx context.Context, req *pb.SessionRequest, binding *connection) (*pb.SessionReply, error) {
	for {
		l := binding
		if l == nil {
			var err error
			l, err = s.w.connection(ctx)
			if err != nil {
				return nil, err
			}
		} else {
			if !s.isCurrent(l) {
				return nil, errLink
			}
			select {
			case <-l.c.Done():
				return nil, errLink
			default:
			}
		}
		attempt, cancel := context.WithTimeout(ctx, opTimeout)
		r, err := sessionOp(attempt, l, req)
		cancel()
		if errors.Is(err, wire.ErrTooLarge) {
			return nil, err
		}
		if errors.Is(err, wire.ErrBusy) || errors.Is(err, context.DeadlineExceeded) {
			if !s.w.sleep(ctx, retryDelay) {
				return nil, context.Cause(ctx)
			}
			continue
		}
		if err != nil {
			// The operation timed out only after queuing Unwatch. Other
			// transport failures require reconnecting.
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			_ = l.c.Close()
			continue
		}

		s.w.mu.Lock()
		current := s.w.link == l && ctx.Err() == nil
		if current && req.GetAcquireLease() != nil && r.GetLease() != nil {
			s.epoch = r.GetLease().GetEpoch()
		}
		s.w.mu.Unlock()
		if !current {
			continue
		}
		if err := replyError(r); !rejected(err, pb.SessionReply_Rejected_CODE_STORE_UNAVAILABLE) {
			if state := r.GetState().GetState(); state != nil {
				s.observeKeepaliveHold(state)
			}
			return r, err
		}
		if !s.w.sleep(ctx, retryDelay) {
			return nil, context.Cause(ctx)
		}
	}
}

func sessionOp(ctx context.Context, l *connection, req *pb.SessionRequest) (*pb.SessionReply, error) {
	select {
	case l.ops <- struct{}{}:
		defer func() { <-l.ops }()
	case <-l.c.Done():
		return nil, l.c.Err()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	r, err := l.c.Send(ctx, req)
	if err != nil {
		return nil, err
	}
	return r.Wait(ctx)
}
