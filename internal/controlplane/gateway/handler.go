package gateway

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/codextunnel"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

// handler retains at most MaxConnections peers, including raw handshakes and
// closing generations. Each peer has one reader and one credential-check loop.
type handler struct {
	mu              sync.Mutex
	config          Config
	peers           map[string]*peer
	budget          *wire.Budget
	closed          bool
	shutdownContext context.Context
	changed         chan struct{}
	registrations   uint64 // orders registry generations of local peers
	// metadataUpdates holds Hello metadata updates; peers start them while
	// registered, so none starts once Shutdown has joined every peer.
	metadataUpdates sync.WaitGroup
}
type peer struct {
	id        string
	conn      wire.Conn
	link      *wire.Link
	info      Connection
	cancel    context.CancelFunc
	closeOnce sync.Once
	closing   chan struct{}
	done      chan struct{} // closed once ServeHTTP released the peer
	// registered is this peer's registration order (0 until registered).
	registered uint64
	// Query state belongs to this connection and is guarded by handler.mu.
	features          map[string]struct{}
	queries           map[string]pendingQuery
	queriesClosed     bool
	rawFiles          map[string]pendingRawFile
	nativeMemoryScans map[string]pendingScanNativeMemory
	library           *libraryPeer
}

func newHandler(c Config) (Handler, error) {
	if c.InstanceID == "" || len(c.InstanceID) > 128 || c.Clock == nil || c.Auth == nil || c.Registry == nil || c.Hooks == nil {
		return nil, fmt.Errorf("gateway: missing dependency")
	}
	c.InstanceID = strings.Clone(c.InstanceID)
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	if c.MaxConnections == 0 {
		c.MaxConnections = 100
	}
	if c.MaxConnections < 1 || c.MaxConnections > 256 {
		return nil, fmt.Errorf("gateway: invalid connection limit")
	}
	var err error
	if c.Recheck, err = c.Recheck.Normalize(); err != nil {
		return nil, err
	}
	if c.LinkOptions.Budget != nil {
		return nil, fmt.Errorf("gateway: budget must be gateway-owned")
	}
	c.LinkOptions.Clock = c.Clock
	opts, err := wire.FillWelcome(&circusv1.Welcome{}, c.LinkOptions)
	if err != nil {
		return nil, err
	}
	c.LinkOptions = opts
	send, receive, err := wire.MinBudget(opts)
	if err != nil {
		return nil, err
	}
	if c.SendPoolBytes == 0 {
		c.SendPoolBytes = 2 * send
	}
	if c.ReceivePoolBytes == 0 {
		c.ReceivePoolBytes = 2 * receive
	}
	if c.SendPoolBytes < 2*send || c.ReceivePoolBytes < 2*receive {
		return nil, &PoolError{Send: c.SendPoolBytes, Receive: c.ReceivePoolBytes, MinSend: 2 * send, MinReceive: 2 * receive}
	}
	budget, err := wire.NewBudget(c.SendPoolBytes, c.ReceivePoolBytes)
	if err != nil {
		return nil, err
	}
	if c.CodexTunnels != nil {
		budget.EnableTunnelControl()
	}
	c.LinkOptions.Budget = budget
	h := &handler{config: c, peers: make(map[string]*peer), budget: budget, changed: make(chan struct{})}
	return h, nil
}
func (h *handler) signal() { close(h.changed); h.changed = make(chan struct{}) }
func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/v1/link/daemon" {
		http.NotFound(w, r)
		return
	}
	if r.Method != "GET" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	ctx, p, release := h.reserve(r.Context())
	if p == nil {
		http.Error(w, "gateway overloaded", http.StatusServiceUnavailable)
		return
	}
	defer release()
	// Authenticate under the peer's context, so Shutdown can cancel it.
	principal, ok := auth.Admit(w, r.WithContext(ctx), h.config.Auth, h.config.Logger, store.KindDevice)
	if !ok {
		return
	}
	if principal.Listen || !h.validPrincipal(p.id, principal) {
		auth.RejectLink(w, "invalid principal for incoming link", http.StatusUnauthorized)
		return
	}
	principal.UserID = strings.Clone(principal.UserID)
	principal.ID = strings.Clone(principal.ID)
	principal.Name = strings.Clone(principal.Name)
	principal.CredentialID = strings.Clone(principal.CredentialID)
	conn, err := wire.AcceptWebSocket(w, r, nil)
	if err != nil {
		return
	}
	h.serve(ctx, p, principal, conn, func(error) {})
}

// ServeConn handles an upgraded dialed connection through normal daemon admission.
func (h *handler) ServeConn(ctx context.Context, principal auth.Principal, conn wire.Conn, report func(error)) {
	defer conn.Close()
	once := sync.Once{}
	ready := func(err error) { once.Do(func() { report(err) }) }
	defer ready(errors.New("daemon link closed during setup"))
	ctx, p, release := h.reserve(ctx)
	if p == nil {
		ready(errors.New("gateway overloaded"))
		return
	}
	defer release()
	if !h.validPrincipal(p.id, principal) {
		ready(errors.New("invalid daemon principal"))
		return
	}
	h.serve(ctx, p, principal, conn, ready)
}

func (h *handler) validPrincipal(peerID string, principal auth.Principal) bool {
	return validConnection(Connection{Target: Target{InstanceID: h.config.InstanceID, ConnectionID: peerID, DeviceID: principal.ID, BootID: "pending"}, UserID: principal.UserID, DeviceName: principal.Name}) && principal.CredentialID != "" && len(principal.CredentialID) <= 128
}

func (h *handler) reserve(parent context.Context) (context.Context, *peer, func()) {
	ctx, cancel := context.WithCancel(parent)
	id := uuid.NewString()
	p := &peer{id: id, cancel: cancel, closing: make(chan struct{}), done: make(chan struct{})}
	h.mu.Lock()
	if h.closed || len(h.peers) >= h.config.MaxConnections {
		h.mu.Unlock()
		cancel()
		return nil, nil, nil
	}
	h.peers[id] = p
	h.signal()
	h.mu.Unlock()
	release := func() {
		cancel()
		h.mu.Lock()
		p.closeQueries()
		conn, link, info := p.conn, p.link, p.info
		h.mu.Unlock()
		if link != nil {
			_ = link.Close()
		} else if conn != nil {
			_ = conn.Close()
		}
		p.closeOnce.Do(func() { close(p.closing) })
		<-p.closing
		if info.Target.DeviceID != "" {
			// Router fences against a replacement that registered after this close.
			h.mu.Lock()
			hookContext := h.shutdownContext
			h.mu.Unlock()
			if hookContext == nil {
				hookContext = context.WithoutCancel(parent)
			}
			_ = h.config.Hooks.OnDisconnected(hookContext, info)
			_, _ = h.config.Registry.Unregister(context.WithoutCancel(parent), info)
		}
		h.mu.Lock()
		delete(h.peers, id)
		h.signal()
		h.mu.Unlock()
		close(p.done)
	}
	return ctx, p, release
}

func (h *handler) serve(ctx context.Context, p *peer, principal auth.Principal, conn wire.Conn, ready func(error)) {
	h.mu.Lock()
	p.conn = conn
	closed := h.closed
	h.mu.Unlock()
	if closed {
		return
	}
	handshake, finish := clock.WithTimeout(ctx, h.config.Clock, wire.HelloTimeout)
	hello, opts, err := wire.AcceptHello(handshake, conn, wire.DaemonUplink, h.config.LinkOptions, func(hello *circusv1.Hello) *circusv1.Welcome {
		if hello.BootId == "" || len(hello.BootId) > 128 {
			return nil
		}
		return &circusv1.Welcome{PrincipalId: principal.ID, InstanceId: h.config.InstanceID, ServerTimeUnixMs: h.config.Clock.Now().UnixMilli()}
	})
	finish()
	if err != nil {
		ready(err)
		return
	}
	opts.ReceiveTunnelCredit = h.config.CodexTunnels != nil
	link, err := wire.New(conn, wire.DaemonControlSide, opts)
	if err != nil {
		ready(err)
		return
	}
	info := Connection{Target: Target{InstanceID: h.config.InstanceID, ConnectionID: p.id, DeviceID: principal.ID, BootID: hello.BootId}, UserID: principal.UserID, DeviceName: principal.Name,
		MachineID: auth.HelloMachineID(principal, hello), HostBootID: auth.HostBootID(hello.GetHostBootId())}
	// One locked section: shutdown check, then registration under h.mu, so
	// registration order and the set of older local peers of this device are
	// consistent with the registry.
	h.mu.Lock()
	p.link = link
	p.library = newLibraryPeer(ctx, link, p.cancel, opts.MaxFragmentBytes)
	p.info = info
	p.features = wire.HelloFeatures(hello.Features)
	if !wire.SessionGitFits(opts) {
		delete(p.features, wire.FeatureSessionGit)
	}
	p.queries = make(map[string]pendingQuery)
	if h.closed {
		h.mu.Unlock()
		return
	}
	previous, err := h.config.Registry.Register(ctx, info)
	if err != nil {
		h.mu.Unlock()
		ready(err)
		return
	}
	h.registrations++
	p.registered = h.registrations
	// Every older, not yet released peer of this device: the sync waits for
	// all of them, not only the direct predecessor, because a predecessor
	// that is itself superseded stops waiting for its own.
	var older []*peer // at most MaxConnections
	for _, q := range h.peers {
		if q != p && q.registered != 0 && q.registered < p.registered && q.info.Target.DeviceID == info.Target.DeviceID {
			older = append(older, q)
		}
	}
	// Wait in registration order (deterministic; any order is correct).
	slices.SortFunc(older, func(a, b *peer) int { return cmp.Compare(a.registered, b.registered) })
	var predecessor *peer
	if previous != nil {
		predecessor = h.peers[previous.Target.ConnectionID]
		if predecessor != nil {
			predecessor.closeQueries()
			predecessor.library.detach()
		}
	}
	h.mu.Unlock()
	if t := h.config.Terminals; t != nil {
		t.Connect(principal.UserID, principal.ID, p.registered, link, p.cancel)
		defer t.Disconnect(principal.ID, link)
	}
	var tunnelEnd *codextunnel.Endpoint
	if h.config.CodexTunnels != nil {
		tunnelEnd = &codextunnel.Endpoint{Link: link, User: principal.UserID, ID: principal.ID, Boot: hello.GetBootId(),
			Credential: principal.CredentialID, Generation: p.registered, Abort: p.cancel}
		h.config.CodexTunnels.Connect(tunnelEnd)
		defer h.config.CodexTunnels.Disconnect(tunnelEnd)
	}
	auth.RefreshHelloMetadata(ctx, &h.metadataUpdates, h.config.MetadataStore, h.config.Logger, principal, hello)
	if previous != nil {
		h.config.Logger.WarnContext(ctx, "daemon connection superseded", "device_id", principal.ID, "boot_changed", previous.Target.BootID != hello.BootId)
		if predecessor != nil {
			h.requestClose(predecessor, circusv1.GoAway_REASON_SUPERSEDED)
		}
	}
	checksDone := make(chan struct{})
	go func() { defer close(checksDone); h.recheck(ctx, p, principal) }()
	defer func() { p.cancel(); <-checksDone }()
	syncDone := make(chan struct{})
	go func() {
		defer close(syncDone)
		// Superseded links drain their final results before
		// this generation's sync may lose them to a boot change. Each drain
		// is bounded by its shutdown deadline and MaxConsumerStall, and the
		// chain by MaxConnections.
		for _, q := range older {
			select {
			case <-q.done:
			case <-ctx.Done():
				return
			}
		}
		if err := h.config.Hooks.OnConnected(ctx, info); err != nil {
			ready(err)
			_ = link.Close()
			return
		}
		if ctx.Err() == nil {
			ready(nil)
		}
	}()
	defer func() { p.cancel(); _ = link.Close(); <-syncDone }()
	defer func() {
		h.mu.Lock()
		p.closeQueries()
		h.mu.Unlock()
	}()
	defer p.library.close()
	for {
		m, credit, err := link.ReceiveBorrowed(ctx)
		if refusal, ok := err.(*wire.LibraryReceiveLimit); ok {
			if err := p.library.request(refusal.RequestID, refusal.TransferID, nil); err != nil {
				return
			}
			continue
		}
		if err != nil {
			return
		}
		u := m.(*circusv1.DaemonUplink)
		switch v := u.Payload.(type) {
		case *circusv1.DaemonUplink_TerminalReport, *circusv1.DaemonUplink_TerminalResult, *circusv1.DaemonUplink_TerminalState, *circusv1.DaemonUplink_TerminalFrame, *circusv1.DaemonUplink_TerminalExit:
			if h.config.Terminals == nil || !h.config.Terminals.Receive(ctx, principal.ID, link, u) {
				return
			}
		case *circusv1.DaemonUplink_CallAck:
			err = h.config.Hooks.OnCallAck(ctx, info, v.CallAck)
		case *circusv1.DaemonUplink_CallOutput:
			h.config.Hooks.OnCallOutput(info, v.CallOutput)
		case *circusv1.DaemonUplink_Result:
			err = h.config.Hooks.OnDeviceResult(ctx, info, v.Result)
		case *circusv1.DaemonUplink_CallStatus:
			err = h.config.Hooks.OnCallStatus(ctx, info, v.CallStatus)
		case *circusv1.DaemonUplink_JobEvent:
			err = h.config.Hooks.OnJobEvent(ctx, info, v.JobEvent)
		case *circusv1.DaemonUplink_JobSnapshot:
			err = h.config.Hooks.OnJobSnapshot(ctx, info, v.JobSnapshot)
		case *circusv1.DaemonUplink_ScanNativeMemoryResult:
			h.resolveScanNativeMemory(p, v.ScanNativeMemoryResult)
		case *circusv1.DaemonUplink_RawFileResult:
			h.resolveRawFile(p, v.RawFileResult)
		case *circusv1.DaemonUplink_DeviceQueryResult:
			h.resolveQuery(p, v.DeviceQueryResult)
		case *circusv1.DaemonUplink_UpdateFailed:
			// The daemon link has no reply: an error is the hook's to log.
			if h.config.UpdateFailed != nil {
				_ = h.config.UpdateFailed(ctx, principal.ID, v.UpdateFailed)
			}
		case *circusv1.DaemonUplink_AttachmentTransferRequest:
			req := v.AttachmentTransferRequest
			if err := p.library.request(req.GetRequestId(), req.GetTransferId(), req); err != nil {
				return
			}
		case *circusv1.DaemonUplink_AttachmentTransferResult:
			p.library.result(v.AttachmentTransferResult)
		case *circusv1.DaemonUplink_CodexTunnelOpenResult:
			if tunnelEnd == nil {
				return
			}
			h.config.CodexTunnels.Result(tunnelEnd, v.CodexTunnelOpenResult)
		case *circusv1.DaemonUplink_CodexTunnelData:
			if tunnelEnd == nil {
				link.ReturnTunnelFrame(credit)
				return
			}
			h.config.CodexTunnels.Data(tunnelEnd, v.CodexTunnelData, credit)
		case *circusv1.DaemonUplink_CodexTunnelAck:
			if tunnelEnd == nil {
				return
			}
			h.config.CodexTunnels.Ack(tunnelEnd, v.CodexTunnelAck)
		case *circusv1.DaemonUplink_CodexTunnelClose:
			if tunnelEnd == nil {
				return
			}
			h.config.CodexTunnels.Close(tunnelEnd, v.CodexTunnelClose)
		case *circusv1.DaemonUplink_Heartbeat:
		default:
			err = fmt.Errorf("gateway: unexpected business message")
		}
		// Persistence failures preserve the reader so results can still be delivered.
		var protocol *wire.ProtocolError
		if errors.As(err, &protocol) {
			return
		}
	}
}
func (h *handler) recheck(ctx context.Context, p *peer, principal auth.Principal) {
	h.config.Recheck.Watch(ctx, h.config.Clock, func(ctx context.Context) (bool, error) {
		return h.config.Auth.Valid(ctx, principal.CredentialID)
	}, func(definitive bool, lastValid time.Time, err error) {
		if definitive && h.config.Terminals != nil {
			h.config.Terminals.Revoke(principal.ID, p.registered)
		}
		if definitive && h.config.CodexTunnels != nil {
			h.config.CodexTunnels.DeviceRevoked(principal.ID, principal.CredentialID)
		}
		h.config.Logger.WarnContext(ctx, "daemon credential revalidation closed link", "device_id", principal.ID, "definitive_revoke", definitive, "last_valid", lastValid, "error", err)
		h.mu.Lock()
		link := p.link
		h.mu.Unlock()
		if link != nil {
			_ = link.Close()
		}
	})
}
func (h *handler) requestClose(p *peer, reason circusv1.GoAway_Reason) {
	h.mu.Lock()
	p.closeQueries()
	h.mu.Unlock()
	p.closeOnce.Do(func() {
		go func() {
			defer close(p.closing)
			ctx, finish := clock.WithTimeout(context.Background(), h.config.Clock, h.config.LinkOptions.HeartbeatTimeout)
			defer finish()
			h.mu.Lock()
			link, conn := p.link, p.conn
			h.mu.Unlock()
			if link != nil {
				m := &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_GoAway{GoAway: &circusv1.GoAway{Reason: reason}}}
				_ = link.Send(ctx, m)
				_ = link.Shutdown(ctx)
			} else {
				p.cancel()
				if conn != nil {
					_ = conn.Close()
				}
			}
		}()
	})
}
func (h *handler) Deliver(ctx context.Context, t Target, m *circusv1.DaemonDownlink) error {
	route, ok, err := h.config.Registry.Lookup(ctx, t.DeviceID)
	if err != nil {
		return err
	}
	if !ok || route.Target != t {
		return ErrNoRoute
	}
	h.mu.Lock()
	p := h.peers[t.ConnectionID]
	var link *wire.Link
	if p != nil {
		var feature string
		switch m.GetDispatchCall().GetCall().GetTool().(type) {
		case *circusv1.DeviceCall_PrepareWorkspace:
			feature = wire.FeaturePrepareWorkspace
		case *circusv1.DeviceCall_RemoveWorkspace:
			feature = wire.FeatureRemoveWorkspace
		case *circusv1.DeviceCall_ProjectContext:
			// Project context uses ordinary session call dispatch.
		}
		if _, ok := p.features[feature]; feature != "" && !ok {
			h.mu.Unlock()
			return ErrFeatureUnsupported
		}
		link = p.link
	}
	h.mu.Unlock()
	if link == nil {
		return ErrNoRoute
	}
	return link.Send(ctx, m)
}
func (h *handler) Shutdown(ctx context.Context) error {
	h.mu.Lock()
	h.closed = true
	h.shutdownContext = ctx
	peers := make([]*peer, 0, len(h.peers))
	for _, p := range h.peers {
		peers = append(peers, p)
	}
	h.mu.Unlock()
	for _, p := range peers {
		h.requestClose(p, circusv1.GoAway_REASON_SHUTTING_DOWN)
	}
	var failure error
	for {
		h.mu.Lock()
		n, changed := len(h.peers), h.changed
		h.mu.Unlock()
		if n == 0 {
			break
		}
		if failure != nil {
			<-changed
			continue
		}
		select {
		case <-changed:
		case <-ctx.Done():
			failure = ctx.Err()
			for _, p := range peers {
				p.cancel()
				h.mu.Lock()
				conn := p.conn
				h.mu.Unlock()
				if conn != nil {
					_ = conn.Close()
				}
			}
		}
	}
	for _, p := range peers {
		<-p.closing
	}
	if failure != nil {
		return failure
	}
	if err := auth.WaitUpdates(ctx, &h.metadataUpdates); err != nil {
		return err
	}
	return ctx.Err()
}
func (h *handler) Stats() Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := Stats{Connections: len(h.peers), Registered: h.config.Registry.Stats().Connections, Budget: h.budget.Stats()}
	for _, p := range h.peers {
		if p.link == nil {
			s.Handshakes++
			continue
		}
		v := p.link.Stats()
		s.Wire.QueuedBytes += v.QueuedBytes
		s.Wire.QueuedMessages += v.QueuedMessages
		s.Wire.ReceivedBytes += v.ReceivedBytes
		s.Wire.ReceivedMessages += v.ReceivedMessages
		s.Wire.ReassemblyBytes += v.ReassemblyBytes
		s.Wire.ReassemblyAllocatedBytes += v.ReassemblyAllocatedBytes
		s.Wire.ReassemblyMessages += v.ReassemblyMessages
		s.Wire.ReassemblyBlocks += v.ReassemblyBlocks
		s.Wire.ActiveMessages += v.ActiveMessages
		s.Wire.SharedSendBytes += v.SharedSendBytes
		s.Wire.SharedReceiveBytes += v.SharedReceiveBytes
		s.Wire.LinkReserveBytes += v.LinkReserveBytes
		s.Wire.FramesRead += v.FramesRead
		s.Wire.FramesWritten += v.FramesWritten
		s.Wire.HeartbeatsRead += v.HeartbeatsRead
		s.Wire.HeartbeatsWritten += v.HeartbeatsWritten
		s.Wire.ReadBlocked = s.Wire.ReadBlocked || v.ReadBlocked
	}
	return s
}
