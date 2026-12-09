// Package codextunnel authorizes and relays native Codex execution streams.
package codextunnel

import (
	"container/list"
	"context"
	"log/slog"
	"sync"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

const (
	maxBound    = 16
	maxRetained = 64
	suspendTime = 2 * time.Minute
	idleTime    = 10 * time.Minute
	openTime    = 30 * time.Minute
)

type Endpoint struct {
	Link                             *wire.Link
	User, ID, Boot, Conn, Credential string
	Generation                       uint64
	Worker                           bool
	Current                          func() bool
	Abort                            context.CancelFunc
	bound                            int
}

func (e *Endpoint) live() bool {
	if e == nil {
		return false
	}
	return e.Link.Err() == nil
}

type Relay struct {
	mu                sync.Mutex
	store             store.Store
	clock             clock.Clock
	logger            *slog.Logger
	workers           map[string]*Endpoint
	devices           map[string]*Endpoint
	routes            map[string]*route
	creditWait        list.List
	authWake          chan struct{}
	authorityRevision uint64
	workerBoots       map[string]uint64
	refusals          map[*Endpoint]map[uint64]refusal
}

func New(st store.Store, clk clock.Clock, logger *slog.Logger) *Relay {
	return &Relay{store: st, clock: clk, logger: logger, workers: make(map[string]*Endpoint),
		devices: make(map[string]*Endpoint), routes: make(map[string]*route), authWake: make(chan struct{}, 1), workerBoots: make(map[string]uint64), refusals: make(map[*Endpoint]map[uint64]refusal)}
}

type hop struct {
	endpoint      *Endpoint
	send, receive *wire.TunnelReservation
}

func bind(e *Endpoint) (hop, bool) {
	if e.bound >= maxBound {
		return hop{}, false
	}
	send := e.Link.ReserveTunnel(false, wire.TunnelControlCredit)
	if send == nil {
		return hop{}, false
	}
	receive := e.Link.ReserveTunnel(true, wire.TunnelControlCredit)
	if receive == nil {
		send.Release()
		return hop{}, false
	}
	e.bound++
	return hop{endpoint: e, send: send, receive: receive}, true
}

func (h *hop) drop() {
	if h.endpoint != nil {
		h.endpoint.bound--
		h.send.Release()
		h.receive.Release()
		*h = hop{}
	}
}

type direction struct {
	// sent is the highest sequence queued to the destination, including
	// a write that may have reached the peer before the link failed.
	sent, acked, cursor uint64
	in, out             *wire.TunnelReservation
	written             <-chan struct{}
	waiting             *list.Element
	pending             *pb.CodexTunnelData
	pendingAck          uint64
}

type route struct {
	operation                            context.Context
	id, user, device, worker, boot       string
	deviceBoot, credential               string
	manifest                             [32]byte
	workerHop, daemonHop                 hop
	toDaemon, toWorker                   direction
	request                              uint64
	finish                               func() bool
	reattach, opened, idle, notifyDaemon bool
	bindingDone                          chan struct{}
	deadline, suspended, installDeadline time.Time
	// The daemon link has no operation ID. Drain exactly one result from
	// this order's physical generation before issuing another order.
	orderGeneration                 uint64
	orderReattach, orderDetached    bool
	nextOpen                        *pb.CodexTunnelOpen
	result                          *pb.CodexTunnelOpenResult
	established, authorized, retire bool
	revision                        uint64
	leaseExpiry                     int64
	firstFailure                    time.Time
	loss                            *environmentLoss
	terminal                        *pb.CodexTunnelClose
	workerNotice                    *pb.CodexTunnelClose
	workerWritten, closeWritten     <-chan struct{}
}

func (r *Relay) endpoints(e *Endpoint) map[string]*Endpoint {
	if e.Worker {
		return r.workers
	}
	return r.devices
}

func (r *Relay) Connect(e *Endpoint) {
	r.mu.Lock()
	defer r.mu.Unlock()
	links := r.endpoints(e)
	if old := links[e.ID]; old != nil {
		if e.Generation <= old.Generation {
			return
		}
		r.disconnect(old)
	}
	links[e.ID] = e
	if e.Worker {
		for _, t := range r.routes {
			if t.worker == e.ID && t.boot != e.Boot {
				r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_WORKER_REPLACED), nil)
			}
		}
		return
	}
	for _, t := range r.routes {
		if e.ID != t.device {
			continue
		}
		if e.Boot != t.deviceBoot {
			if t.terminal == nil {
				r.markEnvironmentLost(t)
			}
			r.retire(t)
			continue
		}
		if t.terminal == nil && e.Credential != t.credential {
			r.invalidate(t)
		}
		r.notify(t)
	}
}

func (r *Relay) Disconnect(e *Endpoint) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.disconnect(e)
}

func (r *Relay) disconnect(e *Endpoint) {
	links := r.endpoints(e)
	if links[e.ID] == e {
		delete(links, e.ID)
	}
	delete(r.refusals, e)
	for _, t := range r.routes {
		if e.Worker && t.worker == e.ID && !written(t.workerWritten) {
			t.workerWritten = nil
		}
		if !e.Worker && t.device == e.ID && !written(t.closeWritten) {
			t.closeWritten = nil
		}
		if !e.Worker && t.device == e.ID && t.orderGeneration == e.Generation {
			t.orderGeneration = 0
		}
		if t.workerHop.endpoint == e || t.daemonHop.endpoint == e {
			r.suspend(t, e)
		}
	}
}

func (r *Relay) WorkerBoot(worker, boot string, sequence uint64) {
	r.mu.Lock()
	if sequence <= r.workerBoots[worker] {
		r.mu.Unlock()
		return
	}
	r.workerBoots[worker] = sequence
	r.authorityRevision++
	for _, t := range r.routes {
		if t.worker == worker && t.boot != boot {
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_WORKER_REPLACED), nil)
		}
	}
	r.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), storeTimeout)
	defer cancel()
	r.writeLosses(ctx, worker)
}

func (r *Relay) LeaseChanged(s store.Session, worker, boot string) {
	if s.Agent != store.AgentCodex || s.Local || worker == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.authorityRevision++
	for _, t := range r.routes {
		if t.worker == worker && t.boot == boot && t.device == s.DefaultDeviceID {
			r.invalidate(t)
		}
	}
}

// IdentityRevoked invalidates active and retained routes after deletion commits.
func (r *Relay) IdentityRevoked(kind store.PrincipalKind, id string) {
	if kind == store.KindDevice {
		r.DeviceRevoked(id, "")
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.authorityRevision++
	for _, t := range r.routes {
		if t.worker == id {
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_WORKER_REPLACED), nil)
		}
	}
}

func (r *Relay) DeviceRevoked(device, credential string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.authorityRevision++
	for _, t := range r.routes {
		if t.device == device && (credential == "" || t.credential == credential) {
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_DEVICE_REVOKED), nil)
		}
	}
}

func (r *Relay) Open(ctx context.Context, e *Endpoint, request uint64, o *pb.CodexTunnelOpen, finish func() bool) {
	id := o.GetTunnelId()
	digest, ok := manifest(o)
	if !ok && !validID(id, 4) {
		id = ""
	}
	refuse := func(code pb.CodexTunnelOpenResult_Rejected_Code) {
		r.refuse(e, request, refusal{ctx, rejection(id, code), finish})
	}
	queryCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	r.mu.Lock()
	if !ok {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_INVALID)
		r.mu.Unlock()
		return
	}
	var a store.CodexTunnelAuthority
	var err error
	var dev *Endpoint
	for {
		if r.workers[e.ID] != e || !validID(e.Boot, 7) || !e.Current() {
			refuse(pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED)
			r.mu.Unlock()
			return
		}
		dev = r.devices[o.DeviceId]
		credential := ""
		if dev != nil {
			credential = dev.Credential
		}
		revision := r.authorityRevision
		r.mu.Unlock()
		a, err = r.store.CodexTunnelAuthority(queryCtx, e.User, o.DeviceId, e.ID, e.Boot, e.Conn, credential, r.clock.Now().UnixMilli())
		r.mu.Lock()
		if err != nil || queryCtx.Err() != nil || revision == r.authorityRevision && r.devices[o.DeviceId] == dev {
			break
		}
	}
	defer r.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	if r.workers[e.ID] != e || !e.Current() {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED)
		return
	}
	t := r.routes[id]
	switch {
	case err != nil:
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_UNAVAILABLE)
		return
	case o.ReceivedSeq != nil && t != nil && t.terminal != nil && t.worker == e.ID && t.boot == e.Boot && t.device == o.DeviceId:
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST)
		return
	case !a.DeviceValid || !a.BootCurrent || !a.LiveLease:
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED)
		return
	case !dev.live():
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE)
		return
	case !e.Link.FitsCodexTunnel() || !dev.Link.FitsCodexTunnel():
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT)
		return
	}
	if t != nil && t.retire {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST)
		return
	}
	if t != nil && (t.worker != e.ID || t.boot != e.Boot || t.device != o.DeviceId) {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_INVALID)
		return
	}
	if t != nil && t.workerHop.endpoint != nil {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT)
		return
	}
	if o.ReceivedSeq != nil {
		if t == nil || !r.clock.Now().Before(t.deadline) || t.deviceBoot != dev.Boot || t.credential != dev.Credential {
			refuse(pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST)
			if t != nil {
				r.markEnvironmentLost(t)
				r.retire(t)
			}
			return
		}
		if t.manifest != digest || !validCursor(&t.toWorker, *o.ReceivedSeq) {
			refuse(pb.CodexTunnelOpenResult_Rejected_CODE_INVALID)
			return
		}
		if t.notifyDaemon && t.closeWritten == nil {
			r.notify(t)
			if t.closeWritten == nil {
				refuse(pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE)
				return
			}
		}
	} else if t != nil || !r.room(e.ID, o.DeviceId) {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT)
		return
	}
	workerHop, ok := bind(e)
	if !ok {
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT)
		return
	}
	daemonHop, ok := bind(dev)
	if !ok {
		workerHop.drop()
		refuse(pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT)
		return
	}
	if t == nil {
		t = &route{id: id, user: e.User, worker: e.ID, boot: e.Boot, device: o.DeviceId,
			deviceBoot: dev.Boot, credential: dev.Credential, manifest: digest, deadline: r.clock.Now().Add(openTime)}
		t.installDeadline = t.deadline
		r.routes[id] = t
	}
	t.workerHop, t.daemonHop = workerHop, daemonHop
	e.Link.BindTunnelControl(t.id, workerHop.receive, o.ReceivedSeq != nil)
	dev.Link.BindTunnelControl(t.id, daemonHop.receive, o.ReceivedSeq != nil)
	t.request, t.finish, t.operation, t.reattach = request, finish, ctx, o.ReceivedSeq != nil
	t.bindingDone = make(chan struct{})
	t.revision++
	t.authorized, t.leaseExpiry = true, a.ExpiresAt
	t.firstFailure = time.Time{}
	t.idle = false
	t.toWorker.cursor = o.GetReceivedSeq()
	t.nextOpen = o
	r.sendOpen(t)
}

func (r *Relay) room(worker, device string) bool {
	var onWorker, onDevice int
	for _, t := range r.routes {
		if t.worker == worker {
			onWorker++
			if t.device == device && (t.terminal == nil || t.notifyDaemon && !written(t.closeWritten)) {
				return false
			}
		}
		if t.device == device {
			onDevice++
		}
	}
	return onWorker < maxRetained && onDevice < maxRetained
}

func validCursor(d *direction, seq uint64) bool { return seq >= d.acked && seq <= d.sent }

func rejection(id string, code pb.CodexTunnelOpenResult_Rejected_Code) *pb.CodexTunnelOpenResult {
	return &pb.CodexTunnelOpenResult{TunnelId: id, Result: &pb.CodexTunnelOpenResult_Rejected_{
		Rejected: &pb.CodexTunnelOpenResult_Rejected{Code: code},
	}}
}

func (t *route) answer(r *Relay, result *pb.CodexTunnelOpenResult) bool {
	finish, operation, e := t.finish, t.operation, t.workerHop.endpoint
	if finish == nil || operation.Err() != nil {
		t.clearOperation()
		return false
	}
	_, err := r.queueAdmitted(e, result, t.request, t.workerHop.send, finish)
	if err == nil || err == context.Canceled {
		t.clearOperation()
		return err == nil
	}
	if result.GetRejected() != nil {
		t.clearOperation()
		r.refuse(e, t.request, refusal{operation, result, finish})
	}
	return false
}

func (t *route) clearOperation() {
	t.finish, t.operation = nil, nil
}

func (r *Relay) send(e *Endpoint, m proto.Message, request uint64, res *wire.TunnelReservation) bool {
	return r.queue(e, m, request, res) != nil
}

func (r *Relay) queue(e *Endpoint, m proto.Message, request uint64, res *wire.TunnelReservation) <-chan struct{} {
	written, _ := r.queueAdmitted(e, m, request, res, nil)
	return written
}

func (r *Relay) queueAdmitted(e *Endpoint, m proto.Message, request uint64, res *wire.TunnelReservation, admit func() bool) (<-chan struct{}, error) {
	if !e.live() {
		return nil, wire.ErrClosing
	}
	frame := e.envelope(m, request)
	written, err := e.Link.SendTunnelAdmit(frame, res, admit)
	if _, close := m.(*pb.CodexTunnelClose); close && err == wire.ErrBusy && res != nil {
		written, err = e.Link.SendTunnelAdmit(frame, nil, admit)
	}
	if err != nil && err != wire.ErrBusy && err != wire.ErrClosing && err != context.Canceled {
		e.Abort()
	}
	return written, err
}

type refusal struct {
	ctx    context.Context
	result *pb.CodexTunnelOpenResult
	finish func() bool
}

func (r *Relay) RefuseLimit(ctx context.Context, e *Endpoint, request uint64, id string, finish func() bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	notice := wire.TunnelReceiveLimit{TunnelID: id}
	r.refuse(e, request, refusal{ctx, notice.Rejection(), finish})
}

func (r *Relay) refuse(e *Endpoint, id uint64, f refusal) {
	if f.ctx.Err() != nil || !e.live() {
		f.finish()
		return
	}
	if _, err := r.queueAdmitted(e, f.result, id, nil, f.finish); err != wire.ErrBusy {
		return
	}
	if r.refusals[e] == nil {
		r.refusals[e] = make(map[uint64]refusal)
	}
	r.refusals[e][id] = f
}

func (r *Relay) sendOpen(t *route) {
	if t.orderGeneration != 0 || t.nextOpen == nil || !t.canRelay(r.clock.Now().UnixMilli()) {
		return
	}
	e := t.daemonHop.endpoint
	if r.send(e, &pb.OpenCodexTunnel{Open: t.nextOpen, WorkerId: t.worker, WorkerBootId: t.boot}, 0, t.daemonHop.send) {
		t.orderGeneration, t.orderReattach, t.orderDetached = e.Generation, t.nextOpen.ReceivedSeq != nil, false
		t.nextOpen = nil
	}
}

func written(receipt <-chan struct{}) bool {
	select {
	case <-receipt:
		return true
	default:
		return false
	}
}

func (r *Relay) Unwatch(e *Endpoint, request uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.refusals[e], request)
	for _, t := range r.routes {
		if t.workerHop.endpoint == e && t.finish != nil && t.request == request {
			t.clearOperation()
			r.suspend(t, e)
			return
		}
	}
}
