package wire

import (
	"context"
	"errors"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const (
	CodexTunnelDataBytes    = 192 << 10
	CodexTunnelDataEnvelope = CodexTunnelDataBytes + 128
	CodexTunnelControlBytes = 8 << 10
	TunnelReceiveCredit     = 640 << 10
	TunnelSendCredit        = CodexTunnelDataEnvelope + tunnelQueueOverhead
	tunnelQueueOverhead     = 128
	TunnelControlCredit     = 16 << 10
	tunnelControlBytes      = 1 << 20
	tunnelDataBytes         = 32 << 20
	tunnelQueueFrames       = 16 * (1 + (64<<10)/CodexTunnelControlBytes)
	tunnelTerminalFrames    = 64 + 16 // One result per operation and one close per binding.
	codexReceiveReserve     = TunnelReceiveCredit + TunnelControlCredit
	codexSendReserve        = TunnelSendCredit + TunnelControlCredit
)

var errDiscardTunnelData = errors.New("wire: discarded obsolete tunnel data")

func isTunnel(name protoreflect.Name) bool {
	return name == "open_codex_tunnel" || strings.HasPrefix(string(name), "codex_tunnel_")
}

func tunnelKey(id string) string {
	if len(id) != 36 {
		return "codex_tunnel/"
	}
	return "codex_tunnel/" + id
}

func (l *Link) FitsCodexTunnel() bool {
	return l.opts.MaxFragmentBytes >= CodexTunnelDataEnvelope
}

// TunnelReservation charges one direction of a physical link outside its
// liveness reserve. A queued or writing frame keeps the reservation alive
// after the relay releases its interest.
type TunnelReservation struct {
	link              *Link
	pool              *pool
	bytes             int
	refs              int
	queued            int
	receive           bool
	released          bool
	announced         bool
	violation         bool
	suppressPremature bool
	allowance         bool
	control           bool
}

// ReserveTunnel never waits for capacity. Receive and send each protect
// their own minimum budget for ordinary traffic.
func (l *Link) ReserveTunnel(receive bool, bytes int) *TunnelReservation {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.reserveTunnelLocked(receive, bytes, bytes == TunnelControlCredit)
}

func (l *Link) reserveTunnelLocked(receive bool, bytes int, control bool) *TunnelReservation {
	p := (*pool)(nil)
	if l.opts.Budget != nil {
		p = &l.opts.Budget.send
		if receive {
			p = &l.opts.Budget.receive
		}
	}
	sendMin, receiveMin := minBudget(l.opts)
	minimum := sendMin
	if receive {
		minimum = receiveMin
	}
	used, limit := &l.tunnelDataBytes, tunnelDataBytes
	if control {
		used, limit = &l.tunnelControlBytes, tunnelControlBytes
	}
	if l.err != nil || l.closing || bytes <= 0 || bytes > limit-*used || p != nil && !p.reserveTunnel(bytes, minimum) {
		return nil
	}
	*used += bytes
	if p != nil {
		if receive {
			l.sharedReceive.Add(int64(bytes))
		} else {
			l.sharedSend.Add(int64(bytes))
		}
	}
	return &TunnelReservation{link: l, pool: p, bytes: bytes, refs: 1, receive: receive, control: control}
}

func (r *TunnelReservation) dropLocked() {
	r.refs--
	if r.refs != 0 {
		return
	}
	if r.allowance {
		*r.link.allowanceUsed(r.receive) -= r.bytes
	} else if r.control {
		r.link.tunnelControlBytes -= r.bytes
	} else {
		r.link.tunnelDataBytes -= r.bytes
	}
	if r.pool != nil {
		if r.receive {
			r.link.sharedReceive.Add(-int64(r.bytes))
		} else {
			r.link.sharedSend.Add(-int64(r.bytes))
		}
		if r.allowance {
			r.pool.releaseAllowance(r.bytes)
		} else {
			r.pool.releaseTunnel(r.bytes)
		}
	}
}

func (r *TunnelReservation) Release() {
	l := r.link
	l.mu.Lock()
	defer l.mu.Unlock()
	if !r.released {
		r.released = true
		r.dropLocked()
	}
}

// ArmTunnelReceive reserves one receive slot. The writer announces it as
// it starts writing the matching Credit.
func (l *Link) ArmTunnelReceive(id string, r *TunnelReservation) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.err != nil || r.link != l || !r.receive || r.released || l.tunnelIngress[id] != nil {
		return false
	}
	l.tunnelIngress[id] = r
	return true
}

func (l *Link) DisarmTunnelReceive(id string) {
	l.mu.Lock()
	delete(l.tunnelIngress, id)
	l.mu.Unlock()
}

// BindTunnelControl charges decoded control frames for a bound route.
func (l *Link) BindTunnelControl(id string, reservation *TunnelReservation, reattach bool) {
	l.mu.Lock()
	reservation.suppressPremature = reattach
	l.tunnelControl[id] = reservation
	l.mu.Unlock()
}

// EnableTunnelData makes uncredited frames violations after the new
// Opened boundary. Stale data during reattach carries no reservation.
func (l *Link) EnableTunnelData(id string) {
	l.mu.Lock()
	if r := l.tunnelControl[id]; r != nil {
		r.suppressPremature = false
	}
	l.mu.Unlock()
}

func (l *Link) allowanceUsed(receive bool) *int {
	if receive {
		return &l.tunnelAllowanceReceive
	}
	return &l.tunnelAllowanceSend
}

func (l *Link) reserveTunnelAllowanceLocked(receive bool, cost int) *TunnelReservation {
	used := l.allowanceUsed(receive)
	const perLink = 64 << 10
	if cost > perLink-*used {
		return nil
	}
	var p *pool
	if b := l.opts.Budget; b != nil {
		p = &b.send
		if receive {
			p = &b.receive
		}
		if !p.reserveAllowance(cost) {
			return nil
		}
		if receive {
			l.sharedReceive.Add(int64(cost))
		} else {
			l.sharedSend.Add(int64(cost))
		}
	}
	*used += cost
	return &TunnelReservation{link: l, pool: p, bytes: cost, refs: 1, receive: receive, allowance: true}
}

func (l *Link) reserveTunnelFrame(assembly *reassembler, id string, name protoreflect.Name, cost int) (charge, error) {
	l.mu.Lock()
	reservation := l.codexEndpoints[id].receive
	if reservation == nil {
		c, err := l.reserveTunnelFrameLocked(id, name, cost)
		l.mu.Unlock()
		return c, err
	}
	l.mu.Unlock()
	if cost > reservation.bytes {
		return charge{}, &CodexReceiveLimit{TunnelID: id}
	}
	// The daemon's consumer hands off frames without waiting for stdin.
	// A subsequent relay credit can arrive before the preceding handoff.
	var c charge
	err := l.waitReceive(assembly, false, func() (bool, <-chan struct{}) {
		l.mu.Lock()
		defer l.mu.Unlock()
		if reservation.released {
			return true, nil
		}
		if cost > reservation.bytes-reservation.queued {
			return false, nil
		}
		reservation.queued += cost
		reservation.refs++
		c = charge{n: cost, tunnel: reservation}
		return true, nil
	})
	if c.tunnel == nil && err == nil {
		err = errDiscardTunnelData
	}
	return c, err
}

func (l *Link) reserveTunnelFrameLocked(id string, name protoreflect.Name, cost int) (charge, error) {
	r := l.tunnelControl[id]
	if r != nil {
		if cost > r.bytes-r.queued {
			return charge{}, ErrBusy
		}
		r.refs++
	} else {
		budget := l.opts.Budget
		switch {
		case name == "codex_tunnel_data" && l.opts.CodexEndpoint:
			return charge{}, errDiscardTunnelData
		case name == "codex_tunnel_data":
			r = l.reserveTunnelLocked(true, cost, false)
		case l.opts.CodexEndpoint || budget != nil && budget.receive.tunnelAllowanceEnabled():
			r = l.reserveTunnelAllowanceLocked(true, cost)
		default:
			r = l.reserveTunnelLocked(true, cost, true)
		}
		if r == nil {
			return charge{}, ErrBusy
		}
	}
	r.queued += cost
	return charge{n: cost, tunnel: r}, nil
}

// SendTunnel queues one unfragmented frame using an existing reservation.
// A nil reservation uses the shared allowance for unbound control traffic.
func (l *Link) SendTunnel(m proto.Message, r *TunnelReservation) (<-chan struct{}, error) {
	return l.SendTunnelAdmit(m, r, nil)
}

// SendTunnelAdmit runs admit when the frame can be enqueued, before it can
// be seen by the writer. The callback must not call back into this Link.
func (l *Link) SendTunnelAdmit(m proto.Message, r *TunnelReservation, admit func() bool) (<-chan struct{}, error) {
	receipt, err := l.sendTunnel(m, r, admit, false)
	return receipt.Written, err
}

type CodexWrite struct {
	Started, Written <-chan struct{}
}

// SendCodex gives the daemon separate receipts for taking and writing the frame.
func (l *Link) SendCodex(m proto.Message) (CodexWrite, error) {
	return l.sendTunnel(m, nil, nil, true)
}

func (l *Link) sendTunnel(m proto.Message, r *TunnelReservation, admit func() bool, trackStart bool) (CodexWrite, error) {
	class, key, err := classify(m)
	if err != nil {
		return CodexWrite{}, err
	}
	if class != Tunnel || m.ProtoReflect().Descriptor() != l.outgoing.newMessage().ProtoReflect().Descriptor() {
		return CodexWrite{}, protocol("expected an outgoing tunnel envelope")
	}
	written := make(chan struct{})
	var started chan struct{}
	if trackStart {
		started = make(chan struct{})
	}
	name := payload(m).Name()
	size := proto.Size(m)
	if size > payloadLimit(name, l.opts.MaxFragmentBytes, l.opts.MaxMessageBytes) || size > l.opts.MaxFragmentBytes {
		return CodexWrite{}, ErrTooLarge
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.err != nil || l.closing {
		return CodexWrite{}, ErrClosing
	}
	if r == nil {
		r = l.codexEndpoints[strings.TrimPrefix(key, "codex_tunnel/")].send
	}
	terminal := r == nil && (name == "codex_tunnel_close" || name == "codex_tunnel_open_result")
	if terminal && l.tunnelTerminals >= tunnelTerminalFrames ||
		!terminal && l.tunnelSendCount-l.tunnelTerminals >= tunnelQueueFrames {
		return CodexWrite{}, ErrBusy
	}
	if r != nil && (r.link != l || r.receive || r.released) {
		return CodexWrite{}, ErrBusy
	}
	ack, _ := body(m).(*pb.CodexTunnelAck)
	if ack != nil {
		for _, old := range l.queue {
			if old.key == key && old.tunnelName == name && !old.writing {
				if old.ackReceived >= ack.ReceivedSeq {
					return CodexWrite{Started: old.started, Written: old.written}, nil
				}
				l.removeTunnelLocked(old)
				break
			}
		}
	}
	charged := size + tunnelQueueOverhead
	ownsReservation := r == nil
	if r != nil {
		if charged > r.bytes-r.queued {
			return CodexWrite{}, ErrBusy
		}
	} else {
		if name == "terminal_frame" || name == "codex_tunnel_data" || l.opts.Budget != nil && !l.opts.Budget.send.tunnelAllowanceEnabled() {
			r = l.reserveTunnelLocked(false, charged, name != "codex_tunnel_data" && name != "terminal_frame")
		} else {
			r = l.reserveTunnelAllowanceLocked(false, charged)
		}
		if r == nil {
			return CodexWrite{}, ErrBusy
		}
	}
	data, err := proto.Marshal(m)
	if err == nil {
		_, err = scan(l.outgoing, data, l.opts.MaxMessageBytes, l.opts.MaxFragmentBytes)
	}
	if err == nil && admit != nil && !admit() {
		err = context.Canceled
	}
	if err != nil {
		if ownsReservation {
			r.dropLocked()
		}
		return CodexWrite{}, err
	}
	out := &outbound{data: data, size: size, class: Tunnel, key: key, written: written, started: started, reservation: r, tunnelName: name, terminal: terminal}
	if !ownsReservation {
		r.refs++
	}
	r.queued += charged
	out.ackReceived = ack.GetReceivedSeq()
	l.order++
	out.order = l.order
	l.queue = append(l.queue, out)
	l.stats.QueuedBytes += size
	l.tunnelSendCount++
	if terminal {
		l.tunnelTerminals++
	}
	l.tunnelQueuedBytes += size
	l.stats.QueuedMessages++
	signal(l.wake)
	return CodexWrite{Started: started, Written: written}, nil
}

// coalesceTunnelAckLocked retains the greatest pending acknowledgement
// in this binding. Return true when the newcomer is already covered.
func (l *Link) coalesceTunnelAckLocked(m proto.Message, c charge) bool {
	if c.tunnel == nil || c.borrow {
		return false
	}
	ack, ok := body(m).(*pb.CodexTunnelAck)
	if !ok {
		return false
	}
	for i := len(l.received) - 1; i >= 0; i-- {
		entry := l.received[i]
		if entry.charge.tunnel != c.tunnel {
			continue
		}
		switch prior := body(entry.message).(type) {
		case *pb.CodexTunnelAck:
			if prior.ReceivedSeq >= ack.ReceivedSeq {
				return true
			}
			l.removeTunnelInboundLocked(i, entry)
			return false
		case *pb.CodexTunnelClose, *pb.CodexTunnelOpenResult:
			return false
		}
	}
	return false
}

func (l *Link) removeTunnelInboundLocked(i int, entry inbound) {
	l.stats.ReceivedBytes -= entry.charge.n
	l.tunnelReceivedBytes -= entry.charge.n
	l.stats.ReceivedMessages--
	l.releaseLocked(entry.charge)
	copy(l.received[i:], l.received[i+1:])
	l.received[len(l.received)-1] = inbound{}
	l.received = l.received[:len(l.received)-1]
}

// DropTunnel prevents frames that have not started writing from reaching
// a superseded binding. Lifecycle messages can be retained across rebind.
func (l *Link) DropTunnel(id string, open bool) (droppedOpen bool) {
	key := tunnelKey(id)
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.tunnelControl, id)
	for i := len(l.received) - 1; i >= 0; i-- {
		entry := l.received[i]
		if entry.message == nil {
			continue
		}
		if data, ok := body(entry.message).(*pb.CodexTunnelData); ok && data.TunnelId == id {
			l.removeTunnelInboundLocked(i, entry)
		}
	}
	signal(l.space)
	for i := len(l.queue) - 1; i >= 0; i-- {
		m := l.queue[i]
		if m.class != Tunnel || m.key != key || m.writing {
			continue
		}
		switch m.tunnelName {
		case "open_codex_tunnel":
			if !open {
				continue
			}
			droppedOpen = true
		case "codex_tunnel_close", "codex_tunnel_suspended", "codex_tunnel_open_result":
			continue
		}
		l.removeTunnelLocked(m)
	}
	signal(l.changed)
	return droppedOpen
}

func (l *Link) removeTunnelLocked(m *outbound) {
	for i, q := range l.queue {
		if q == m {
			copy(l.queue[i:], l.queue[i+1:])
			l.queue[len(l.queue)-1] = nil
			l.queue = l.queue[:len(l.queue)-1]
			break
		}
	}
	l.stats.QueuedBytes -= m.size
	l.stats.QueuedMessages--
	l.finishTunnelLocked(m)
}

func (l *Link) finishTunnelLocked(m *outbound) {
	l.tunnelSendCount--
	l.tunnelQueuedBytes -= m.size
	if m.terminal {
		l.tunnelTerminals--
	}
	if l.tunnelSendCount == 0 {
		l.tunnelBusinessFrames = 0
		l.tunnelLastKey = ""
		l.tunnelLastWasIdle = false
	}
	if r := m.reservation; r != nil {
		r.queued -= m.size + tunnelQueueOverhead
		r.dropLocked()
		m.reservation = nil
	}
}

func (l *Link) takeTunnelCredit(id string, cost int) *TunnelReservation {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.tunnelIngress[id]
	if r == nil || !r.announced || cost > r.bytes {
		return nil
	}
	delete(l.tunnelIngress, id)
	r.refs++
	return r
}

// decodeTunnelData uses the credit acquired before the peer could send.
// Refused data retains only its tunnel id for an in-band BUFFER_LIMIT.
func (l *Link) decodeTunnelData(b decodeBudget, data []byte) (proto.Message, charge, error) {
	r := l.takeTunnelCredit(b.tunnelID, b.cost(len(data))+len(data))
	if r == nil {
		l.mu.Lock()
		control := l.tunnelControl[b.tunnelID]
		if control == nil || control.suppressPremature || control.violation {
			l.mu.Unlock()
			return nil, charge{}, errDiscardTunnelData
		}
		const refusedFrameCost = 512
		if refusedFrameCost > control.bytes-control.queued {
			l.mu.Unlock()
			return nil, charge{}, errDiscardTunnelData
		}
		control.violation = true
		control.refs++
		control.queued += refusedFrameCost
		l.mu.Unlock()
		return wrap(l.incoming, "codex_tunnel_data", &pb.CodexTunnelData{TunnelId: b.tunnelID}),
			charge{n: refusedFrameCost, tunnel: control}, nil
	}
	m := l.incoming.newMessage()
	if err := (proto.UnmarshalOptions{RecursionLimit: 32}).Unmarshal(data, m); err != nil {
		l.releaseCharge(charge{tunnel: r, borrow: true})
		return nil, charge{}, protocol("malformed tunnel data: %v", err)
	}
	return m, charge{n: b.cost(len(data)), tunnel: r, borrow: true}, nil
}

func preferTunnel(candidate, selected *outbound) bool {
	return selected == nil || candidate.key < selected.key ||
		candidate.key == selected.key && selected.tunnelName == "codex_tunnel_data" &&
			(candidate.tunnelName == "codex_tunnel_ack" || candidate.tunnelName == "codex_tunnel_credit")
}

type codexEndpoint struct {
	send, receive *TunnelReservation
}

// ReserveCodex keeps one frame and its decoder scratch available at a daemon
// endpoint, where the relay owns the hop credit on behalf of the producer.
func (l *Link) ReserveCodex(id string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, exists := l.codexEndpoints[id]; exists {
		return false
	}
	receive := l.reserveTunnelLocked(true, codexReceiveReserve, false)
	if receive == nil {
		return false
	}
	send := l.reserveTunnelLocked(false, codexSendReserve, false)
	if send == nil {
		receive.dropLocked()
		return false
	}
	if l.codexEndpoints == nil {
		l.codexEndpoints = make(map[string]codexEndpoint)
	}
	l.codexEndpoints[id] = codexEndpoint{send: send, receive: receive}
	return true
}

// ReleaseCodex retires a binding while outstanding frames retain their charges.
func (l *Link) ReleaseCodex(id string) {
	l.mu.Lock()
	if endpoint, exists := l.codexEndpoints[id]; exists {
		delete(l.codexEndpoints, id)
		endpoint.send.released = true
		endpoint.receive.released = true
		endpoint.send.dropLocked()
		endpoint.receive.dropLocked()
	}
	l.mu.Unlock()
	signal(l.space)
}

// FenceCodex discards writes queued for this daemon endpoint's old binding.
func (l *Link) FenceCodex(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	key := tunnelKey(id)
	for i := len(l.queue) - 1; i >= 0; i-- {
		m := l.queue[i]
		if m.class == Tunnel && m.key == key && !m.writing {
			l.removeTunnelLocked(m)
		}
	}
	signal(l.changed)
}

// TunnelReceiveLimit carries only the metadata needed to refuse an Open
// skipped before decoding. Daemon orders have no worker request ID.
type TunnelReceiveLimit struct {
	RequestID uint64
	TunnelID  string
}

func (*TunnelReceiveLimit) Error() string { return "wire: Codex tunnel open receive limit" }

func (e *TunnelReceiveLimit) Rejection() *pb.CodexTunnelOpenResult {
	id := e.TunnelID
	code := pb.CodexTunnelOpenResult_Rejected_CODE_LIMIT
	if u, err := uuid.Parse(id); err != nil || u.Version() != 4 || u.Variant() != uuid.RFC4122 || u.String() != id {
		id = ""
		code = pb.CodexTunnelOpenResult_Rejected_CODE_INVALID
	}
	return &pb.CodexTunnelOpenResult{
		TunnelId: id, Result: &pb.CodexTunnelOpenResult_Rejected_{Rejected: &pb.CodexTunnelOpenResult_Rejected{Code: code}},
	}
}

// CodexReceiveLimit reports a daemon endpoint frame exceeding its reservation.
type CodexReceiveLimit struct{ TunnelID string }

func (*CodexReceiveLimit) Error() string { return "wire: Codex binding receive limit" }
