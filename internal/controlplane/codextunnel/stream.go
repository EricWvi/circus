package codextunnel

import (
	"context"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
)

func (r *Relay) Result(e *Endpoint, result *pb.CodexTunnelOpenResult) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.routes[result.GetTunnelId()]
	if t == nil || t.device != e.ID || t.orderGeneration != e.Generation {
		return
	}
	t.orderGeneration = 0
	if t.terminal != nil || t.retire {
		return
	}
	if t.orderDetached {
		// Only a new daemon order can attach the new worker to the
		// retained process. The drained result belongs to the old order.
		if result.GetOpened() != nil || result.GetRejected().GetCode() != pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST {
			r.sendOpen(t)
			return
		}
		if t.finish == nil {
			r.markEnvironmentLost(t)
			r.retire(t)
			return
		}
	}
	if t.daemonHop.endpoint != e || t.finish == nil {
		return
	}
	t.result = result
	r.invalidate(t)
}

func (r *Relay) finishResult(t *route, result *pb.CodexTunnelOpenResult) {
	if rejected := result.GetRejected(); rejected != nil {
		if rejected.Code == pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST && t.established && (t.loss == nil || !t.loss.recorded) {
			r.markEnvironmentLost(t)
			t.result = result
			return
		}
		switch rejected.Code {
		case pb.CodexTunnelOpenResult_Rejected_CODE_INVALID, pb.CodexTunnelOpenResult_Rejected_CODE_UNSUPPORTED_PLATFORM,
			pb.CodexTunnelOpenResult_Rejected_CODE_DOWNLOAD_FAILED, pb.CodexTunnelOpenResult_Rejected_CODE_INTEGRITY_MISMATCH,
			pb.CodexTunnelOpenResult_Rejected_CODE_SPAWN_FAILED, pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT,
			pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST, pb.CodexTunnelOpenResult_Rejected_CODE_TIMEOUT:
			if len(rejected.Message) <= 1024 {
				t.answer(r, result)
				r.unbind(t, false)
				if !t.reattach || rejected.Code == pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST {
					if rejected.Code == pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST {
						r.markEnvironmentLost(t)
					}
					r.retire(t)
				}
				return
			}
		}
	}
	opened := result.GetOpened()
	if opened == nil || opened.Attached != t.orderReattach || !validCursor(&t.toDaemon, opened.GetReceivedSeq()) {
		t.answer(r, rejection(t.id, pb.CodexTunnelOpenResult_Rejected_CODE_INVALID))
		r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_PROTOCOL_ERROR), nil)
		return
	}
	t.toDaemon.cursor = opened.ReceivedSeq
	t.toDaemon.acked = opened.ReceivedSeq
	t.toWorker.acked = t.toWorker.cursor
	if !t.answer(r, result) {
		if t.finish == nil || t.operation.Err() != nil || !t.workerHop.endpoint.live() {
			r.suspend(t, t.workerHop.endpoint)
		} else {
			t.result = result
		}
		return
	}
	t.opened, t.established = true, true
	t.workerHop.endpoint.Link.EnableTunnelData(t.id)
	t.daemonHop.endpoint.Link.EnableTunnelData(t.id)
	t.notifyDaemon = false
	t.closeWritten = nil
	t.workerNotice, t.workerWritten = nil, nil
	t.suspended, t.deadline = time.Time{}, time.Time{}
	r.waitForCredit(t, &t.toDaemon)
	r.waitForCredit(t, &t.toWorker)
}

func (r *Relay) dataRoute(e *Endpoint, id string) *route {
	t := r.routes[id]
	if t == nil || (t.workerHop.endpoint != e && t.daemonHop.endpoint != e) || !r.bindingLive(t) {
		return nil
	}
	return t
}

func (t *route) directionHops(d *direction) (source, dest hop) {
	if d == &t.toDaemon {
		return t.workerHop, t.daemonHop
	}
	return t.daemonHop, t.workerHop
}

func (r *Relay) Data(e *Endpoint, frame *pb.CodexTunnelData, receipt *wire.TunnelReservation) {
	r.mu.Lock()
	defer r.mu.Unlock()
	defer e.Link.ReturnTunnelFrame(receipt)
	t := r.dataRoute(e, frame.GetTunnelId())
	if t == nil || !t.opened && t.reattach {
		return
	}
	d := &t.toWorker
	if e.Worker {
		d = &t.toDaemon
	}
	if receipt != nil && receipt != d.in {
		return
	}
	if !t.opened || receipt == nil || d.written != nil || d.pending != nil || len(frame.Data) > wire.CodexTunnelDataBytes {
		r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_BUFFER_LIMIT), nil)
		return
	}
	if len(frame.Data) == 0 || frame.Seq == 0 || frame.Seq > d.cursor && frame.Seq-d.cursor != 1 {
		r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_PROTOCOL_ERROR), nil)
		return
	}
	// The outstanding credit already owns this frame's memory. An
	// invalidation pauses it here until the lease snapshot is refreshed.
	d.pending = frame
	if t.canRelay(r.clock.Now().UnixMilli()) {
		r.flushDirection(t, d)
	}
}

func (r *Relay) flushDirection(t *route, d *direction) {
	if !t.opened {
		return
	}
	source, dest := t.directionHops(d)
	if ack := d.pendingAck; ack != 0 && r.send(source.endpoint,
		&pb.CodexTunnelAck{TunnelId: t.id, ReceivedSeq: ack}, 0, source.send) {
		d.pendingAck = 0
	}
	frame := d.pending
	if frame == nil {
		return
	}
	written, err := dest.endpoint.send(frame, 0, d.out)
	if err != nil {
		if err == wire.ErrBusy {
			return
		}
		if dest.endpoint.live() && err != wire.ErrClosing {
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_BUFFER_LIMIT), nil)
		} else {
			r.suspend(t, dest.endpoint)
		}
		return
	}
	d.pending = nil
	d.sent = max(d.sent, frame.Seq)
	d.cursor = max(d.cursor, frame.Seq)
	d.written = written
	go r.afterWrite(t, d, dest.endpoint, written, t.bindingDone)
}

func (r *Relay) afterWrite(t *route, d *direction, dest *Endpoint, written, stop <-chan struct{}) {
	select {
	case <-stop:
		return
	case <-dest.Link.Done():
		return
	case <-written:
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !t.opened || d.written != written {
		return
	}
	d.release()
	r.waitForCredit(t, d)
	r.pumpCredits()
}

func (r *Relay) Ack(e *Endpoint, frame *pb.CodexTunnelAck) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.dataRoute(e, frame.GetTunnelId())
	if t == nil || !t.opened {
		return
	}
	d := &t.toDaemon
	if e.Worker {
		d = &t.toWorker
	}
	if frame.ReceivedSeq <= d.acked {
		return
	}
	if frame.ReceivedSeq > d.cursor {
		r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_PROTOCOL_ERROR), nil)
		return
	}
	d.acked = frame.ReceivedSeq
	d.pendingAck = frame.ReceivedSeq
	if t.canRelay(r.clock.Now().UnixMilli()) {
		source, _ := t.directionHops(d)
		if r.send(source.endpoint, frame, 0, source.send) {
			d.pendingAck = 0
		}
	}
}

type creditRequest struct {
	route     *route
	direction *direction
}

func (r *Relay) waitForCredit(t *route, d *direction) {
	if t.opened && d.in == nil && d.waiting == nil {
		d.waiting = r.creditWait.PushBack(creditRequest{t, d})
	}
}

func (r *Relay) pumpCredits() {
	for i := r.creditWait.Len(); i > 0; i-- {
		head := r.creditWait.Front()
		req := head.Value.(creditRequest)
		t, d := req.route, req.direction
		if t.canRelay(r.clock.Now().UnixMilli()) && r.grantCredit(t, d) {
			r.creditWait.Remove(head)
			d.waiting = nil
		} else {
			r.creditWait.MoveToBack(head)
		}
	}
}

func (r *Relay) grantCredit(t *route, d *direction) bool {
	source, dest := t.directionHops(d)
	d.in = source.endpoint.Link.ReserveTunnel(true, wire.TunnelReceiveCredit)
	if d.in == nil {
		return false
	}
	d.out = dest.endpoint.Link.ReserveTunnel(false, wire.TunnelSendCredit)
	if d.out != nil && source.endpoint.Link.ArmTunnelReceive(t.id, d.in) {
		if r.send(source.endpoint, &pb.CodexTunnelCredit{TunnelId: t.id}, 0, source.send) {
			return true
		}
		source.endpoint.Link.DisarmTunnelReceive(t.id)
	}
	d.release()
	return false
}

func (d *direction) release() {
	if d.in != nil {
		d.in.Release()
		d.in = nil
	}
	if d.out != nil {
		d.out.Release()
		d.out = nil
	}
	d.written = nil
	d.pending = nil
}

func closeFrame(t *route, reason pb.CodexTunnelClose_Reason) *pb.CodexTunnelClose {
	return &pb.CodexTunnelClose{TunnelId: t.id, Reason: reason}
}

func (r *Relay) Close(e *Endpoint, msg *pb.CodexTunnelClose) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.routes[msg.GetTunnelId()]
	if t == nil || t.terminal != nil {
		return
	}
	currentWorker := r.workers[t.worker] == e && e.Boot == t.boot && e.Current()
	currentDaemon := r.devices[t.device] == e && e.Boot == t.deviceBoot && e.Credential == t.credential
	if e != t.workerHop.endpoint && e != t.daemonHop.endpoint && !(t.workerHop.endpoint == nil && (currentWorker || currentDaemon)) {
		return
	}
	if !validClose(e.Worker, msg) {
		if t.opened || t.finish != nil {
			r.close(t, closeFrame(t, pb.CodexTunnelClose_REASON_PROTOCOL_ERROR), nil)
		}
		return
	}
	if msg.Reason == pb.CodexTunnelClose_REASON_NO_LEASES {
		r.invalidate(t)
		return
	}
	r.close(t, msg, e)
}

func (r *Relay) close(t *route, msg *pb.CodexTunnelClose, origin *Endpoint) {
	idle := msg.Reason == pb.CodexTunnelClose_REASON_LEASE_ENDED
	if t.terminal != nil || idle && !t.opened && t.finish == nil && !t.deadline.IsZero() && t.idle {
		return
	}
	if !idle {
		r.markEnvironmentLost(t)
	}
	if t.finish != nil {
		code := pb.CodexTunnelOpenResult_Rejected_CODE_STATE_LOST
		switch msg.Reason {
		case pb.CodexTunnelClose_REASON_LEASE_ENDED, pb.CodexTunnelClose_REASON_DEVICE_REVOKED, pb.CodexTunnelClose_REASON_WORKER_REPLACED:
			code = pb.CodexTunnelOpenResult_Rejected_CODE_NOT_AUTHORIZED
		case pb.CodexTunnelClose_REASON_AUTHORITY_UNAVAILABLE:
			code = pb.CodexTunnelOpenResult_Rejected_CODE_UNAVAILABLE
		}
		t.answer(r, rejection(t.id, code))
	}
	r.discard(t, true)
	t.workerNotice, t.workerWritten = msg, nil
	if origin != nil && origin.Worker {
		t.workerNotice = nil
	}
	t.closeWritten = nil
	t.notifyDaemon = origin == nil || origin.Worker
	if !idle {
		t.terminal = msg
	}
	r.notify(t)
	t.workerHop.drop()
	t.daemonHop.drop()
	if idle {
		t.idle = true
		t.deadline = r.clock.Now().Add(idleTime)
		if !t.suspended.IsZero() {
			t.deadline = minTime(t.deadline, t.suspended.Add(suspendTime))
		}
		// A disconnected daemon observes suspension itself. Send the idle
		// notification when that boot reconnects, before it can reattach.
	} else {
		t.deadline = r.clock.Now().Add(suspendTime)
	}
}

// notify retries lifecycle traffic when its physical writer regains room.
func (r *Relay) notify(t *route) {
	if t.workerNotice != nil && t.workerWritten == nil {
		worker := r.workers[t.worker]
		if worker.live() && worker.Boot == t.boot {
			t.workerWritten = r.queue(worker, t.workerNotice, 0, t.workerHop.send)
		}
	}
	if t.notifyDaemon && t.closeWritten == nil {
		daemon := r.devices[t.device]
		if daemon.live() && daemon.Boot == t.deviceBoot {
			message := t.terminal
			if message == nil {
				message = closeFrame(t, pb.CodexTunnelClose_REASON_LEASE_ENDED)
			}
			t.closeWritten = r.queue(daemon, message, 0, t.daemonHop.send)
		}
	}
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func (r *Relay) discard(t *route, dropOpen bool) {
	t.opened = false
	t.revision++
	t.result, t.nextOpen = nil, nil
	t.clearOperation()
	if t.bindingDone != nil {
		close(t.bindingDone)
		t.bindingDone = nil
	}
	if e := t.workerHop.endpoint; e != nil {
		e.Link.DisarmTunnelReceive(t.id)
		e.Link.DropTunnel(t.id, false)
	}
	if e := t.daemonHop.endpoint; e != nil {
		e.Link.DisarmTunnelReceive(t.id)
		if e.Link.DropTunnel(t.id, dropOpen) && t.orderGeneration == e.Generation {
			t.orderGeneration = 0
		}
	}
	for _, d := range []*direction{&t.toDaemon, &t.toWorker} {
		if d.waiting != nil {
			r.creditWait.Remove(d.waiting)
			d.waiting = nil
		}
		d.release()
		d.pendingAck = 0
	}
	if t.orderGeneration != 0 {
		t.orderDetached = true
	}
}

func (r *Relay) unbind(t *route, dropOpen bool) {
	r.discard(t, dropOpen)
	t.workerHop.drop()
	t.daemonHop.drop()
}

func (r *Relay) suspend(t *route, lost *Endpoint) {
	now := r.clock.Now()
	if t.suspended.IsZero() {
		t.suspended = now
	}
	deadline := t.suspended.Add(suspendTime)
	if t.reattach && !t.deadline.IsZero() {
		deadline = minTime(deadline, t.deadline)
	}
	if !t.established && lost == t.workerHop.endpoint && t.orderGeneration != 0 {
		deadline = t.installDeadline
	}
	t.deadline = deadline
	if t.finish != nil && lost != t.workerHop.endpoint {
		t.answer(r, rejection(t.id, pb.CodexTunnelOpenResult_Rejected_CODE_DEVICE_OFFLINE))
	}
	r.discard(t, true)
	for _, survivor := range []hop{t.workerHop, t.daemonHop} {
		if survivor.endpoint != lost && survivor.endpoint.live() {
			r.send(survivor.endpoint, &pb.CodexTunnelSuspended{TunnelId: t.id}, 0, survivor.send)
		}
	}
	t.workerHop.drop()
	t.daemonHop.drop()
}

func (r *Relay) bindingLive(t *route) bool {
	if t.terminal != nil || t.retire {
		return false
	}
	if e := t.workerHop.endpoint; e != nil && (r.workers[e.ID] != e || !e.live()) {
		r.suspend(t, e)
		return false
	}
	if e := t.daemonHop.endpoint; e != nil && (r.devices[e.ID] != e || !e.live()) {
		r.suspend(t, e)
		return false
	}
	return true
}

// Run separates store I/O from credit and physical link upkeep.
func (r *Relay) Run(ctx context.Context) {
	authDone := make(chan struct{})
	go func() {
		defer close(authDone)
		for ctx.Err() == nil {
			select {
			case <-ctx.Done():
				return
			case <-r.authWake:
			case <-r.clock.After(pollInterval):
			}
			r.writeLosses(ctx, "")
			r.readAuthority(ctx)
		}
	}()
	defer func() {
		<-authDone
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, t := range r.routes {
			r.unbind(t, true)
		}
		clear(r.routes)
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case <-r.clock.After(pollInterval):
			r.sweep()
		}
	}
}

func (r *Relay) sweep() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.clock.Now()
	for e, requests := range r.refusals {
		for id, f := range requests {
			if f.ctx.Err() != nil || !e.live() {
				f.finish()
				delete(requests, id)
			} else if _, err := r.queueAdmitted(e, f.result, id, nil, f.finish); err != wire.ErrBusy {
				delete(requests, id)
			}
		}
		if len(requests) == 0 {
			delete(r.refusals, e)
		}
	}
	for _, t := range r.routes {
		if t.retire {
			continue
		}
		r.notify(t)
		if !t.deadline.IsZero() && !now.Before(t.deadline) {
			if t.finish != nil {
				t.answer(r, rejection(t.id, pb.CodexTunnelOpenResult_Rejected_CODE_TIMEOUT))
			}
			if t.terminal == nil && !t.idle && !t.suspended.IsZero() {
				r.markEnvironmentLost(t)
			}
			r.unbind(t, true)
			r.retire(t)
			continue
		}
		if r.bindingLive(t) && t.workerHop.endpoint != nil && t.canRelay(now.UnixMilli()) {
			r.sendOpen(t)
			r.flushDirection(t, &t.toDaemon)
			r.flushDirection(t, &t.toWorker)
		}
	}
	r.pumpCredits()
}
