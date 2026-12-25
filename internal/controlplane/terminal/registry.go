// Package terminal maintains the in-memory registry and routes page-specific
// subscriptions. A link's first report is authoritative for its device.
package terminal

import (
	"context"
	"errors"
	"sync"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

type Registry struct {
	pageOrder uint64
	admission sync.RWMutex
	mu        sync.Mutex
	st        store.Store
	clock     clock.Clock
	live      map[string]*entry
	devices   map[string]*device
	highest   map[string]uint64
	closing   map[string]string
	pages     map[*page]bool
	pending   map[string]*operation
}

type entry struct {
	user, device, boot, request string
	info                        *pb.Terminal
}

type operation struct {
	err             error
	device, closeID string
	opening         *entry
	done            chan struct{}
	result          *pb.TerminalResult
}

type device struct {
	user, id, boot string
	generation     uint64
	link           *wire.Link
	abort          func()
}

func New(st store.Store, clk clock.Clock) *Registry {
	return &Registry{st: st, clock: clk, live: map[string]*entry{}, devices: map[string]*device{}, highest: map[string]uint64{}, closing: map[string]string{}, pages: map[*page]bool{}, pending: map[string]*operation{}}
}

func (d *device) send(m *pb.DaemonDownlink) bool {
	if d == nil || d.boot == "" {
		return false
	}
	if err := d.link.Send(context.Background(), m); err != nil {
		if m.GetTerminalInput() == nil {
			d.abort()
		}
		return false
	}
	return true
}

func (d *device) stop(id, req string, force bool) bool {
	return d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalStop{TerminalStop: &pb.TerminalStop{RequestId: req, Close: &pb.CloseTerminalRequest{TerminalId: id, Force: force}}}})
}

func (d *device) forget(id string) {
	d.send(&pb.DaemonDownlink{Payload: &pb.DaemonDownlink_TerminalForgetExit{TerminalForgetExit: &pb.TerminalUnsubscribe{TerminalId: id}}})
}

func (r *Registry) Connect(user, id string, generation uint64, l *wire.Link, abort func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if generation <= r.highest[id] {
		return
	}
	r.highest[id] = generation
	if prev := r.devices[id]; prev != nil {
		r.detach(prev)
	}
	r.devices[id] = &device{user: user, id: id, generation: generation, link: l, abort: abort}
}

func (r *Registry) Disconnect(id string, l *wire.Link) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if d := r.devices[id]; d != nil && d.link == l {
		r.detach(d)
	}
}

// Revoke drops the identity even when there is no live link. A late
// recheck of a superseded generation must not revoke its replacement.
func (r *Registry) Revoke(id string, generation uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if generation != 0 && r.highest[id] != generation {
		return
	}
	if d := r.devices[id]; d != nil {
		d.abort()
		delete(r.devices, id)
	}
	for _, e := range r.live {
		if e.device == id {
			r.remove(e, pb.TerminalClosed_REASON_DAEMON_EXITED, 0)
		}
	}
	for key, p := range r.pending {
		if p.device == id {
			delete(r.pending, key)
			close(p.done)
		}
	}
	for tid, dev := range r.closing {
		if dev == id {
			delete(r.closing, tid)
		}
	}
}

func (r *Registry) detach(d *device) {
	delete(r.devices, d.id)
	for id, p := range r.pending {
		if p.device == d.id {
			if p.closeID != "" {
				if e := r.live[p.closeID]; e != nil {
					r.closing[p.closeID] = d.id
					r.remove(e, pb.TerminalClosed_REASON_CLOSED, 0)
				}
				p.result = &pb.TerminalResult{RequestId: id}
			}
			delete(r.pending, id)
			close(p.done)
		}
	}
	for _, e := range r.live {
		if e.device == d.id && e.info.Reachable {
			e.info = proto.CloneOf(e.info)
			e.info.Reachable = false
			r.publish(e, false)
		}
	}
}

func (r *Registry) publish(e *entry, opened bool) {
	msg := &pb.TerminalServerMessage{}
	if opened {
		msg.Message = &pb.TerminalServerMessage_Opened{Opened: &pb.TerminalOpened{Terminal: e.info}}
	} else {
		msg.Message = &pb.TerminalServerMessage_Updated{Updated: &pb.TerminalUpdated{Terminal: e.info}}
	}
	for p := range r.pages {
		if p.user == e.user {
			p.enqueue(msg)
		}
	}
}

func (r *Registry) remove(e *entry, reason pb.TerminalClosed_Reason, code int32) {
	id := e.info.TerminalId
	delete(r.live, id)
	for p := range r.pages {
		if p.user == e.user {
			delete(p.subs, id)
			p.closed(id, reason, code)
		}
	}
}

// FilterAutoArchive prevents new opens or adoption between the check and
// the archive transaction. Existing page traffic continues during the write.
func (r *Registry) FilterAutoArchive(ids []string) ([]string, func()) {
	r.admission.Lock()
	kept := ids[:0]
	for _, id := range ids {
		if !r.Has(id) {
			kept = append(kept, id)
		}
	}
	return kept, r.admission.Unlock
}

func (r *Registry) Has(session string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, e := range r.live {
		if e.info.SessionId == session {
			return true
		}
	}
	for _, op := range r.pending {
		if op.opening != nil && op.opening.info.SessionId == session {
			return true
		}
	}
	return false
}

func (r *Registry) End(session string, archived bool) {
	r.admission.Lock()
	defer r.admission.Unlock()
	r.mu.Lock()
	defer r.mu.Unlock()
	reason := pb.TerminalClosed_REASON_SESSION_DELETED
	if archived {
		reason = pb.TerminalClosed_REASON_SESSION_ARCHIVED
	}
	for id, op := range r.pending {
		if op.opening != nil && op.opening.info.SessionId == session {
			r.closing[id] = op.device
			r.devices[op.device].stop(id, "", true)
			delete(r.pending, id)
			close(op.done)
		}
	}
	for id, e := range r.live {
		if e.info.SessionId == session {
			r.closing[id] = e.device
			r.devices[e.device].stop(id, "", true)
			r.remove(e, reason, 0)
		}
	}
}

func (r *Registry) Receive(ctx context.Context, id string, l *wire.Link, u *pb.DaemonUplink) bool {
	if u.GetTerminalReport() != nil {
		r.admission.RLock()
		defer r.admission.RUnlock()
	}
	r.mu.Lock()
	d := r.devices[id]
	if d == nil || d.link != l {
		r.mu.Unlock()
		return false
	}
	if report := u.GetTerminalReport(); report != nil {
		if d.boot != "" || report.ProcessId == "" {
			r.mu.Unlock()
			return false
		}
		r.mu.Unlock()
		return r.reconcile(ctx, d, report)
	}
	defer r.mu.Unlock()
	if d.boot == "" {
		return false
	}
	switch v := u.Payload.(type) {
	case *pb.DaemonUplink_TerminalFrame:
		f := v.TerminalFrame
		if f.Output == nil || len(f.Output.Data) > 32<<10 {
			return false
		}
		if e := r.live[f.Output.TerminalId]; e != nil && e.device == id {
			for p := range r.pages {
				if p.user == e.user {
					if s := p.subs[f.Output.TerminalId]; s != nil && s.id == f.SubscriptionId {
						s.replay = f.ReplayPending
						return p.output(s, f.Output)
					}
				}
			}
		}
	case *pb.DaemonUplink_TerminalResult:
		q := v.TerminalResult
		op := r.pending[q.RequestId]
		if op == nil || op.device != id {
			return true
		}
		if e := op.opening; e != nil && q.Error == "" {
			if q.Terminal.GetTerminalId() != q.RequestId || q.Terminal.SessionId != e.info.SessionId {
				return false
			}
			e.info = q.Terminal
			e.info.Reachable = true
			r.live[q.RequestId] = e
			r.publish(e, true)
		} else if op.closeID != "" && !q.Busy {
			if e := r.live[op.closeID]; e != nil && e.device == id {
				r.closing[op.closeID] = id
				r.remove(e, pb.TerminalClosed_REASON_CLOSED, 0)
			}
		}
		delete(r.pending, q.RequestId)
		op.result = q
		close(op.done)
	case *pb.DaemonUplink_TerminalState:
		t := v.TerminalState
		if e := r.live[t.TerminalId]; e != nil && e.device == id && validSize(t.Cols, t.Rows) {
			e.info = proto.CloneOf(e.info)
			e.info.Title = t.Title
			e.info.Cols = t.Cols
			e.info.Rows = t.Rows
			r.publish(e, false)
		}
	case *pb.DaemonUplink_TerminalExit:
		q := v.TerminalExit
		if e := r.live[q.TerminalId]; e != nil && e.device == id {
			r.remove(e, q.Reason, q.ExitCode)
		}
		if r.closing[q.TerminalId] == id {
			delete(r.closing, q.TerminalId)
		}
		d.forget(q.TerminalId)
	}
	return true
}

func (r *Registry) reconcile(ctx context.Context, d *device, rep *pb.TerminalReport) bool {
	live := make(map[string]*pb.TerminalRecord)
	exits := make(map[string]*pb.TerminalClosed)
	sessions := make(map[string]store.Session)
	for _, rec := range rep.Live {
		if rec.Terminal == nil {
			return false
		}
		live[rec.Terminal.TerminalId] = rec
	}
	for _, q := range rep.Exited {
		exits[q.TerminalId] = q
	}
	r.mu.Lock()
	if r.devices[d.id] != d {
		r.mu.Unlock()
		return false
	}
	needName := false
	for id, e := range r.live {
		if e.device == d.id && live[id] == nil && e.boot != rep.ProcessId {
			needName = true
		}
	}
	r.mu.Unlock()
	var name string
	if needName {
		dev, err := r.st.GetIdentity(ctx, store.KindDevice, d.id)
		if err != nil {
			return false
		}
		name = dev.Name
	}
	for _, rec := range rep.Live {
		sid := rec.Terminal.SessionId
		if _, ok := sessions[sid]; ok {
			continue
		}
		sess, err := r.st.GetSession(ctx, sid, r.clock.Now().UnixMilli())
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return false
		}
		sessions[sid] = sess
	}
	r.mu.Lock()
	if r.devices[d.id] != d || d.boot != "" {
		r.mu.Unlock()
		return false
	}
	// Consume the missing records once under the lock. A superseding
	// connection cannot report the same losses while the store writes.
	var lost uint32
	for id, e := range r.live {
		if e.device != d.id || live[id] != nil {
			continue
		}
		if e.boot != rep.ProcessId {
			lost++
			r.remove(e, pb.TerminalClosed_REASON_DAEMON_EXITED, 0)
		} else {
			r.remove(e, pb.TerminalClosed_REASON_EXITED, exits[id].GetExitCode())
		}
	}
	if lost > 0 {
		r.mu.Unlock()
		data, err := proto.Marshal(&pb.Notification{Content: &pb.Notification_TerminalsEnded{TerminalsEnded: &pb.TerminalsEnded{DeviceName: name, Count: lost}}})
		writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err != nil || r.st.AppendNotification(writeCtx, d.user, r.clock.Now().UnixMilli(), data) != nil {
			return false
		}
		r.mu.Lock()
		if r.devices[d.id] != d {
			r.mu.Unlock()
			return false
		}
	}
	defer r.mu.Unlock()
	d.boot = rep.ProcessId
	for _, q := range rep.Exited {
		d.forget(q.TerminalId)
	}
	for id, device := range r.closing {
		if device == d.id && live[id] == nil {
			delete(r.closing, id)
		}
	}
	for _, rec := range rep.Live {
		t := rec.Terminal
		id := t.TerminalId
		old := r.live[id]
		if old != nil && (old.device != d.id || old.info.SessionId != t.SessionId || old.user != d.user) {
			return false
		}
		sess := sessions[t.SessionId]
		reason := pb.TerminalClosed_REASON_SESSION_DELETED
		if sess.ArchivedAt != 0 {
			reason = pb.TerminalClosed_REASON_SESSION_ARCHIVED
		}
		if r.closing[id] != "" || sess.ID == "" || sess.Deleting || sess.UserID != d.user || sess.DeviceID != d.id || sess.ParentSessionID != "" || sess.ArchivedAt != 0 || !validSize(t.Cols, t.Rows) {
			if old != nil {
				r.remove(old, reason, 0)
			} else if sess.UserID == d.user && sess.DeviceID == d.id && sess.ArchivedAt != 0 && r.closing[id] == "" {
				// The daily job may have archived this session before the first
				// report following a server restart.
				r.remove(&entry{user: d.user, info: t}, reason, 0)
			}
			if r.closing[id] == "" {
				r.closing[id] = d.id
			}
			d.stop(id, "", true)
			continue
		}
		t.Reachable = true
		e := &entry{user: d.user, device: d.id, boot: d.boot, request: rec.ClientRequestId, info: t}
		r.live[id] = e
		r.publish(e, old == nil)
		for p := range r.pages {
			if s := p.subs[id]; s != nil && p.user == e.user {
				s.watch(d, id)
			}
		}
	}
	return true
}
