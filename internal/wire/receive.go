package wire

import (
	"context"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

// LibraryReceiveLimit reports a Library request skipped before decoding
// because there was no receive space. The worker link answers LIMIT for
// RequestID and continues receiving. This is a nonterminal error.
type LibraryReceiveLimit struct {
	RequestID  uint64
	TransferID string
}

func (e *LibraryReceiveLimit) Error() string { return "wire: Library receive limit" }

// Receive can return a nonterminal *LibraryReceiveLimit on a control-plane reader.
// Otherwise it drains complete messages before terminal errors, including after Done.
// With a Budget, a link that failed (or ended gracefully and was not drained
// within MaxConsumerStall) has dropped messages holding shared receive budget, so
// Receive returns the remaining in-order prefix and then the error.
func (l *Link) Receive(ctx context.Context) (proto.Message, error) {
	m, r, err := l.ReceiveBorrowed(ctx)
	l.ReturnTunnelFrame(r)
	return m, err
}

// ReceiveBorrowed transfers the reservation of a credited tunnel frame to
// the caller. ReturnTunnelFrame must be called when the handler is done.
func (l *Link) ReceiveBorrowed(ctx context.Context) (proto.Message, *TunnelReservation, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		l.mu.Lock()
		if len(l.received) > 0 {
			entry := l.received[0]
			l.received[0] = inbound{}
			l.received = l.received[1:]
			l.stats.ReceivedBytes -= entry.charge.n
			if entry.charge.tunnel != nil {
				l.tunnelReceivedBytes -= entry.charge.n
			}
			var reservation *TunnelReservation
			if entry.charge.borrow {
				reservation = entry.charge.tunnel
			} else {
				l.releaseLocked(entry.charge)
			}
			l.stats.ReceivedMessages--
			l.consumeRefusalLocked(entry.refusal)
			if len(l.received) > 0 {
				signal(l.notify)
			}
			l.mu.Unlock()
			signal(l.space)
			if entry.refusal != nil {
				return nil, nil, entry.refusal
			}
			return entry.message, reservation, nil
		}
		if l.err != nil {
			err := l.err
			l.mu.Unlock()
			return nil, nil, err
		}
		l.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		case <-l.ctx.Done():
		case <-l.notify:
		}
	}
}

func (l *Link) ReturnTunnelFrame(r *TunnelReservation) {
	if r != nil {
		l.releaseCharge(charge{tunnel: r, borrow: true})
	}
}

// dropReceivedLocked discards accepted messages from index i onward, decrementing
// every gauge from the owned entries. l.mu must be held.
func (l *Link) dropReceivedLocked(i int) {
	for j := i; j < len(l.received); j++ {
		entry := l.received[j]
		l.stats.ReceivedBytes -= entry.charge.n
		if entry.charge.tunnel != nil {
			l.tunnelReceivedBytes -= entry.charge.n
		}
		l.releaseLocked(entry.charge)
		l.stats.ReceivedMessages--
		l.consumeRefusalLocked(entry.refusal)
		l.received[j] = inbound{}
	}
	l.received = l.received[:i]
}

func (l *Link) read() {
	r := newReassembler(l.opts)
	r.reserve = func(n int) error {
		return l.waitReceive(r, true, func() (bool, <-chan struct{}) { return l.reserveShared(n) })
	}
	r.releaseBytes = l.releaseShared
	publish := func() {
		l.stats.ReassemblyBytes = r.bytes
		l.stats.ReassemblyAllocatedBytes = r.allocated
		l.stats.ReassemblyBlocks = r.blocks()
		l.stats.ReassemblyMessages = len(r.messages)
		l.reassemblyDeadline = r.deadline()
	}
	defer func() { r.clear(); l.mu.Lock(); publish(); l.stats.ReadBlocked = false; l.mu.Unlock() }()
	for {
		data, err := l.conn.ReadMessage(l.ctx)
		if err != nil {
			if len(r.messages) > 0 {
				l.fail(protocol("missing fragment at EOF: %v", err))
				return
			}
			// A clean end of stream after a complete frame keeps every
			// delivered message; anything else is an error.
			l.terminate(err, gracefulEnd(err))
			return
		}
		now := l.opts.Clock.Now()
		if deadline := r.deadline(); !deadline.IsZero() && !now.Before(deadline) {
			l.fail(protocol("missing fragment timeout"))
			return
		}
		l.mu.Lock()
		l.lastRead = now
		l.stats.FramesRead++
		l.mu.Unlock()
		m, c, err := l.decodeReceived(r, data, l.opts.MaxFragmentBytes+FrameOverhead, false)
		if err == errDiscardTunnelData {
			continue
		}
		switch err.(type) {
		case *LibraryReceiveLimit, *TunnelReceiveLimit, *CodexReceiveLimit:
			err = l.enqueueReceiveRefusal(err)
			if err == nil {
				continue
			}
		}
		if err != nil {
			l.fail(err)
			return
		}
		if f, ok := body(m).(*circusv1.Fragment); ok {
			data, err = r.add(f, l.opts.Clock.Now())
			l.releaseCharge(c)
			l.mu.Lock()
			publish()
			l.mu.Unlock()
			if err != nil {
				l.fail(err)
				return
			}
			if data == nil {
				continue
			}
			m, c, err = l.decodeReceived(r, data, l.opts.MaxMessageBytes, true)
			l.releaseShared(len(data)) // completed assembly buffer, held through decoding
			data = nil
			if err != nil {
				l.fail(err)
				return
			}
			if name := payload(m).Name(); name == "fragment" || isLibrary(name) {
				l.releaseCharge(c)
				l.fail(protocol("payload may not be fragmented"))
				return
			}
		} else if len(data) > l.opts.MaxFragmentBytes || len(data) > l.opts.MaxMessageBytes {
			l.releaseCharge(c)
			l.fail(protocol("unfragmented message too large"))
			return
		}
		if _, ok := body(m).(*circusv1.Heartbeat); ok {
			l.releaseCharge(c)
			l.mu.Lock()
			l.stats.HeartbeatsRead++
			l.mu.Unlock()
			continue
		}
		if c.tunnel == nil {
			err = l.waitReceive(r, false, func() (bool, <-chan struct{}) {
				l.mu.Lock()
				defer l.mu.Unlock()
				return c.n <= l.opts.MaxReceiveBytes-(l.stats.ReceivedBytes-l.tunnelReceivedBytes), nil
			})
		}
		if err != nil {
			l.releaseCharge(c)
			l.fail(err)
			return
		}
		if l.testAdmitted != nil {
			l.testAdmitted()
		}
		l.mu.Lock()
		if l.err != nil { // failed meanwhile: never accept after the drop in fail
			l.releaseLocked(c)
			l.mu.Unlock()
			return
		}
		if l.coalesceTunnelAckLocked(m, c) {
			l.releaseLocked(c)
			l.mu.Unlock()
			signal(l.space)
			continue
		}
		l.received = append(l.received, inbound{message: m, charge: c})
		l.stats.ReceivedBytes += c.n
		if c.tunnel != nil {
			l.tunnelReceivedBytes += c.n
		}
		l.stats.ReceivedMessages++
		l.mu.Unlock()
		signal(l.notify)
	}
}

// Refusal notices have their own small count bound. They do not consume
// the per-link reserve used by ordinary frames and heartbeats.
func (l *Link) enqueueReceiveRefusal(refusal error) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.err != nil {
		return l.err
	}
	switch refusal.(type) {
	case *TunnelReceiveLimit, *CodexReceiveLimit:
		if l.tunnelRefusals >= 64 {
			return nil
		}
		l.tunnelRefusals++
	default:
		if l.libraryReceiveRefusals >= LibraryRefusals {
			return protocol("too many unconsumed Library requests")
		}
		l.libraryReceiveRefusals++
	}
	l.received = append(l.received, inbound{refusal: refusal})
	l.stats.ReceivedMessages++
	signal(l.notify)
	return nil
}

// waitReceive pauses only this reader. shared reports whether acquire waits for
// the shared receive pool (expiry: ErrBudgetExhausted) or for this link's own
// consumer to free local space (expiry: ErrConsumerStalled). A single reader
// owns r; receivers may only release admission in parallel.
func (l *Link) consumeRefusalLocked(refusal error) {
	switch refusal.(type) {
	case *TunnelReceiveLimit, *CodexReceiveLimit:
		l.tunnelRefusals--
	case *LibraryReceiveLimit:
		l.libraryReceiveRefusals--
	}
}

func (l *Link) waitReceive(r *reassembler, shared bool, acquire func() (bool, <-chan struct{})) error {
	stalled := ErrConsumerStalled
	if shared {
		stalled = ErrBudgetExhausted
	}
	blockedAt := time.Time{}
	var stall <-chan time.Time
	for {
		if err := l.ctx.Err(); err != nil {
			return err
		}
		if !blockedAt.IsZero() && l.opts.Clock.Now().Sub(blockedAt) >= l.opts.MaxConsumerStall {
			return stalled
		}
		ok, changed := acquire()
		if ok {
			if !blockedAt.IsZero() {
				r.pause(l.opts.Clock.Now().Sub(blockedAt))
				l.mu.Lock()
				l.lastRead = l.opts.Clock.Now()
				l.stats.ReadBlocked = false
				l.reassemblyDeadline = r.deadline()
				l.mu.Unlock()
			}
			return nil
		}
		if blockedAt.IsZero() {
			blockedAt = l.opts.Clock.Now()
			stall = l.opts.Clock.After(l.opts.MaxConsumerStall)
			l.mu.Lock()
			l.stats.ReadBlocked = true
			l.mu.Unlock()
		}
		select {
		case <-l.ctx.Done():
			return l.ctx.Err()
		case <-stall:
			return stalled
		case <-l.space:
		case <-changed:
		}
	}
}

// decodeReceived admits decoded cost plus one encoded length of transient
// decoder credit before Unmarshal, then returns that credit. With a Budget, a
// frame whose admission fits LinkReserveBytes uses the link's own reserve;
// larger frames and every reassembled message use the shared receive pool.
func (l *Link) decodeReceived(r *reassembler, data []byte, limit int, assembled bool) (proto.Message, charge, error) {
	b, err := scan(l.incoming, data, limit, l.opts.MaxFragmentBytes)
	if err != nil {
		return nil, charge{}, err
	}
	if assembled && isTunnel(b.payload) {
		return nil, charge{}, protocol("tunnel envelopes may not be fragmented")
	}
	if l.opts.ReceiveTunnelCredit && b.payload == "codex_tunnel_data" {
		return l.decodeTunnelData(b, data)
	}
	cost := b.cost(len(data))
	c := charge{n: cost + len(data)}
	if isTunnel(b.payload) {
		id := b.tunnelID
		if b.payload == "codex_tunnel_open" || b.payload == "open_codex_tunnel" {
			id = ""
		}
		reserved, err := l.reserveTunnelFrame(r, id, b.payload, c.n)
		if err != nil {
			if err != ErrBusy {
				return nil, charge{}, err
			}
			if b.payload == "codex_tunnel_open" || b.payload == "open_codex_tunnel" {
				return nil, charge{}, &TunnelReceiveLimit{RequestID: b.requestID, TunnelID: b.tunnelID}
			}
			return nil, charge{}, errDiscardTunnelData
		}
		c = reserved
	}
	switch {
	case c.tunnel != nil:
	case b.payload == "attachment_transfer_request" || b.payload == "attachment":
		if assembled {
			return nil, charge{}, protocol("Library requests may not be fragmented")
		}
		l.mu.Lock()
		hasSpace := cost <= l.opts.MaxReceiveBytes-(l.stats.ReceivedBytes-l.tunnelReceivedBytes)
		l.mu.Unlock()
		if !hasSpace {
			return nil, charge{}, &LibraryReceiveLimit{RequestID: b.requestID, TransferID: b.transferID}
		}
		if l.opts.Budget != nil {
			if ok, _ := l.reserveShared(c.n); !ok {
				return nil, charge{}, &LibraryReceiveLimit{RequestID: b.requestID, TransferID: b.transferID}
			}
			c.from = sharedPool
		}
	case l.opts.Budget == nil:
	case !assembled && !isTunnel(b.payload) && c.n <= LinkReserveBytes:
		c.from = linkReserve
		err = l.waitReceive(r, false, func() (bool, <-chan struct{}) {
			l.mu.Lock()
			defer l.mu.Unlock()
			if c.n > LinkReserveBytes-l.stats.LinkReserveBytes {
				return false, nil
			}
			l.stats.LinkReserveBytes += c.n
			return true, nil
		})
	default:
		c.from = sharedPool
		err = l.waitReceive(r, true, func() (bool, <-chan struct{}) { return l.reserveShared(c.n) })
	}
	if err != nil {
		return nil, charge{}, err
	}
	m := l.incoming.newMessage()
	if err = (proto.UnmarshalOptions{RecursionLimit: 32}).Unmarshal(data, m); err != nil {
		l.releaseCharge(c)
		return nil, charge{}, protocol("malformed protobuf: %v", err)
	}
	// Transient decoder storage is returned while the decoded frame stays charged.
	if c.tunnel != nil {
		l.mu.Lock()
		c.tunnel.queued -= len(data)
		l.mu.Unlock()
	} else {
		l.releaseCharge(charge{n: len(data), from: c.from})
	}
	c.n = cost
	c.borrow = c.tunnel != nil && b.payload == "codex_tunnel_open"
	return m, c, nil
}

func (l *Link) reserveShared(n int) (bool, <-chan struct{}) {
	if l.opts.Budget == nil {
		return true, nil
	}
	ok, ch := l.opts.Budget.receive.reserve(n)
	if ok {
		l.sharedReceive.Add(int64(n))
	}
	return ok, ch
}

func (l *Link) releaseShared(n int) {
	if l.opts.Budget != nil && n != 0 {
		l.sharedReceive.Add(-int64(n))
		l.opts.Budget.receive.release(n)
	}
}

// releaseLocked returns c to where it was admitted. l.mu must be held.
func (l *Link) releaseLocked(c charge) {
	if c.tunnel != nil {
		if c.tunnel.allowance || !c.borrow {
			c.tunnel.queued -= c.n
		}
		c.tunnel.dropLocked()
		return
	}
	switch c.from {
	case sharedPool:
		l.releaseShared(c.n)
	case linkReserve:
		l.stats.LinkReserveBytes -= c.n
	}
}

func (l *Link) releaseCharge(c charge) {
	if c.from == unbudgeted && c.tunnel == nil {
		return
	}
	l.mu.Lock()
	l.releaseLocked(c)
	l.mu.Unlock()
}
