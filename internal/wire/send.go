package wire

import (
	"bytes"
	"context"
	"fmt"
	"slices"
	"strings"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"google.golang.org/protobuf/proto"
)

// TerminalInputBudget bounds bytes waiting for a single PTY at each hop.
const TerminalInputBudget = 1 << 20

// Send serializes one bounded message, scheduled by its class and ordering
// key (see Class). Accepted sends survive caller context cancellation. A full
// queue returns ErrBusy for session replies, telemetry and live output and aborts other sends.
// Local size rejection leaves Link usable.
func (l *Link) Send(ctx context.Context, m proto.Message) error {
	class, key, err := classify(m)
	if err != nil {
		return err
	}
	if class == Tunnel {
		if err := ctx.Err(); err != nil {
			return err
		}
		_, err := l.SendTunnel(m, nil)
		return err
	}
	var written chan struct{}
	if isLibrary(payload(m).Name()) && l.outgoing != WorkerUplink {
		written = make(chan struct{})
	}
	return l.send(ctx, m, class, key, written)
}

// SendQueryChunk waits for the socket write so one query cannot fill
// the shared send queue. An optional start check can skip an expired
// part. The caller can stop waiting while the writer finishes the part.
func (l *Link) SendQueryChunk(ctx context.Context, result *circusv1.DeviceQueryResult, start func() bool) error {
	m := &circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_DeviceQueryResult{DeviceQueryResult: result}}
	class, key, err := classify(m)
	if err != nil {
		return err
	}
	written := make(chan struct{})
	if err := l.sendIf(ctx, m, class, key, written, start); err != nil {
		return err
	}
	select {
	case <-written:
		return nil
	case <-l.Done():
		return l.Err()
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Library frames use a separate per-link queue budget sized for the
// worker request slots and the daemon transfer batches, plus compact refusals.
const (
	LibraryOperations            = 4
	AttachmentTransferOperations = 2
	LibraryChunkBytes            = 192 << 10
	LibraryRefusals              = 64
	librarySendBytes             = (LibraryOperations+AttachmentTransferOperations)*DefaultMaxFragmentBytes + LibraryRefusals*256
)

// SendAttachmentReply queues one reply in the bounded Library send reserve.
// The returned channel closes after the socket write succeeds. If the link
// closes before the write, callers can stop waiting on Link.Done.
func (l *Link) SendAttachmentReply(ctx context.Context, m *circusv1.WorkerDownlink) (<-chan struct{}, error) {
	if m.GetAttachmentReply() == nil {
		return nil, fmt.Errorf("wire: expected a Library reply")
	}
	written := make(chan struct{})
	if err := l.send(ctx, m, Data, "", written); err != nil {
		return nil, err
	}
	return written, nil
}

// SendAttachmentTransferReply orders the reply with messages of its transfer
// and returns a notification of the completed socket write.
func (l *Link) SendAttachmentTransferReply(ctx context.Context, transferID string, reply *circusv1.AttachmentTransferReply) (<-chan struct{}, error) {
	m := &circusv1.DaemonDownlink{Payload: &circusv1.DaemonDownlink_AttachmentTransferReply{AttachmentTransferReply: reply}}
	written := make(chan struct{})
	if err := l.send(ctx, m, Data, libraryOrderingKey(transferID), written); err != nil {
		return nil, err
	}
	return written, nil
}

func (l *Link) send(ctx context.Context, m proto.Message, class Class, orderingKey string, written chan struct{}) error {
	return l.sendIf(ctx, m, class, orderingKey, written, nil)
}

func (l *Link) sendIf(ctx context.Context, m proto.Message, class Class, orderingKey string, written chan struct{}, start func() bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	l.mu.Lock()
	err := l.err
	closing := l.closing
	if up, ok := m.(*circusv1.DaemonUplink); ok && up.GetResult() != nil {
		// A final result supersedes any snapshot still waiting to be written.
		l.dropOutputLocked("call/" + up.GetResult().GetCallId())
	}
	l.mu.Unlock()
	if err != nil {
		return err
	}
	if closing {
		return ErrClosing
	}
	if len(orderingKey) > MaxOrderingKeyBytes {
		return ErrTooLarge
	}
	field := payload(m)
	if class > Tunnel || field == nil || m.ProtoReflect().Descriptor() != l.outgoing.newMessage().ProtoReflect().Descriptor() {
		return fmt.Errorf("wire: wrong class, direction or payload")
	}
	switch body(m).(type) {
	case *circusv1.Fragment, *circusv1.Heartbeat:
		return fmt.Errorf("wire: reserved transport payload")
	}
	name := field.Name()
	size := proto.Size(m)
	fragmented := size > l.opts.MaxFragmentBytes
	limit := min(l.opts.MaxMessageBytes, payloadLimit(name, l.opts.MaxFragmentBytes, l.opts.MaxMessageBytes))
	if name == "session_reply" {
		limit = min(limit, l.opts.MaxQueuedBytes)
	}
	if size > limit || fragmented && size > l.opts.MaxInFlightBytes {
		return ErrTooLarge
	}
	// A fragmented message is copied into fragment-sized chunks so each written
	// fragment really frees its share; reserve that brief overlap before Marshal.
	library := written != nil && isLibrary(name)
	charged := size
	switch {
	case library:
		charged = 0 // The Library reserve is charged when the frame is queued.
	case fragmented:
		charged = 2 * size
	}
	if charged != 0 && !l.reserveSend(charged) {
		return ErrBusy
	}
	accepted := false
	defer func() {
		if !accepted {
			l.releaseSend(charged)
		}
	}()
	if name == "call_output" {
		// Never wait for a concurrent sender or start a fragmented preview.
		if fragmented || !l.sendMu.TryLock() {
			return ErrBusy
		}
	} else {
		l.sendMu.Lock()
	}
	defer l.sendMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	// A timeout can race a full queue of outstanding results. The
	// control plane also has a deadline if the notice cannot be queued.
	up, _ := m.(*circusv1.DaemonUplink)
	gitTimeout := up.GetDeviceQueryResult().GetError().GetCode() == circusv1.DeviceQueryError_CODE_GIT_TIMEOUT
	if gitTimeout || name == "session_reply" || name == "models_report" || name == "provider_report" || name == "call_output_wanted" {
		// Refuse without closing the link. Check before marshaling:
		// sendMu serializes all additions to the ordinary queue budget.
		l.mu.Lock()
		full := l.sendQueueFullLocked(size)
		l.mu.Unlock()
		if full {
			return ErrBusy
		}
	}
	data, err := proto.Marshal(m)
	if err != nil {
		return err
	}
	if len(data) != size {
		return fmt.Errorf("wire: message changed during Send")
	}
	if _, err := scan(l.outgoing, data, l.opts.MaxMessageBytes, l.opts.MaxFragmentBytes); err != nil {
		return fmt.Errorf("%w: %v", ErrTooLarge, err)
	}
	out := &outbound{data: data, size: size, class: class, key: strings.Clone(orderingKey), written: written, library: library, tunnelName: name}
	out.startQueryPart = start
	if name == "terminal_input" {
		q := m.(*circusv1.DaemonDownlink).GetTerminalInput()
		out.terminalID = q.GetTerminalId()
		out.inputBytes = len(q.GetData())
	}
	if name == "terminal_exit" {
		out.terminalID = m.(*circusv1.DaemonUplink).GetTerminalExit().GetTerminalId()
	}
	if up, ok := m.(*circusv1.WorkerUplink); ok && (up.GetCodexTunnelOpen() != nil || up.GetUnwatch() != nil) {
		out.request = up.GetRequestId()
	}
	if fragmented {
		out.data = nil
		for off := 0; off < size; off += l.opts.MaxFragmentBytes {
			out.chunks = append(out.chunks, bytes.Clone(data[off:min(off+l.opts.MaxFragmentBytes, size)]))
		}
		data = nil
		l.releaseSend(size) // the marshaled buffer is garbage now
		charged = size
	}
	out.charged = charged
	err = l.enqueue(out)
	accepted = err == nil
	return err
}

// sendQueueFullLocked checks the ordinary send budget. l.mu must be held.
func (l *Link) sendQueueFullLocked(size int) bool {
	return size > l.opts.MaxQueuedBytes-(l.stats.QueuedBytes-l.librarySendBytes-l.tunnelQueuedBytes) ||
		l.stats.QueuedMessages-l.librarySendCount-l.tunnelSendCount >= l.opts.MaxQueuedMessages
}

func (l *Link) enqueue(m *outbound) error {
	l.mu.Lock()
	if l.err != nil {
		err := l.err
		l.mu.Unlock()
		return err
	}
	if l.closing {
		l.mu.Unlock()
		return ErrClosing
	}
	if m.tunnelName == "call_output" {
		// Leave capacity for results. A missed snapshot can be sampled again.
		if l.stats.QueuedMessages >= l.opts.MaxQueuedMessages/2 || l.stats.QueuedBytes+m.size > l.opts.MaxQueuedBytes/2 {
			l.mu.Unlock()
			return ErrBusy
		}
		l.dropOutputLocked(m.key)
	}
	if m.tunnelName == "terminal_input" {
		// Leave room in the ordinary queue for commands to other terminals
		// and device calls, including when pastes arrive one byte at a time.
		bytes, count := m.inputBytes, 1
		totalBytes, totalCount := m.size, 1
		for _, q := range l.queue {
			if q.tunnelName != "terminal_input" {
				continue
			}
			totalBytes += q.size
			totalCount++
			if q.terminalID == m.terminalID {
				bytes += q.inputBytes
				count++
			}
		}
		if bytes > TerminalInputBudget || count > max(1, l.opts.MaxQueuedMessages/2) ||
			totalCount > max(1, l.opts.MaxQueuedMessages*3/4) || totalBytes > l.opts.MaxQueuedBytes*3/4 ||
			l.sendQueueFullLocked(m.size) {
			l.mu.Unlock()
			return ErrBusy
		}
	}
	if m.library {
		if m.size > librarySendBytes-l.librarySendBytes || l.librarySendCount >= LibraryOperations+AttachmentTransferOperations+LibraryRefusals {
			l.mu.Unlock()
			return ErrBusy
		}
		l.librarySendBytes += m.size
		l.librarySendCount++
	} else if !m.heartbeat && l.sendQueueFullLocked(m.size) {
		l.mu.Unlock()
		l.fail(ErrQueueFull)
		return ErrQueueFull
	}
	if m.heartbeat {
		if l.heartbeatQueued {
			l.mu.Unlock()
			return nil
		}
		l.heartbeatQueued = true
	}
	l.order++
	m.order = l.order
	l.queue = append(l.queue, m)
	if !m.heartbeat {
		l.stats.QueuedBytes += m.size
		l.stats.QueuedMessages++
	}
	l.mu.Unlock()
	signal(l.wake)
	return nil
}

// Snapshots are single frames. Once picked by the writer they must finish.
func (l *Link) dropOutputLocked(key string) {
	for i, q := range l.queue {
		if q.tunnelName == "call_output" && q.key == key && !q.writing {
			l.queue = slices.Delete(l.queue, i, i+1)
			l.stats.QueuedMessages--
			l.stats.QueuedBytes -= q.size
			l.releaseSend(q.charged)
			return
		}
	}
}

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (l *Link) reserveSend(n int) bool {
	if l.opts.Budget == nil {
		return true
	}
	ok, _ := l.opts.Budget.send.reserve(n)
	if ok {
		l.sharedSend.Add(int64(n))
	}
	return ok
}

func (l *Link) releaseSend(n int) {
	if l.opts.Budget != nil && n != 0 {
		l.sharedSend.Add(-int64(n))
		l.opts.Budget.send.release(n)
	}
}

func (l *Link) blocked(m *outbound) bool {
	for _, p := range l.queue {
		if p.order >= m.order {
			continue
		}
		// A bounded final drain can time out with a frame still queued.
		if m.tunnelName == "terminal_exit" && p.tunnelName == "terminal_frame" && p.key == "terminal/"+m.terminalID {
			return true
		}
		if m.tunnelName == "unwatch" && m.request != 0 && p.request == m.request && p.tunnelName == "codex_tunnel_open" {
			return true
		}
		if m.key != "" && p.key == m.key {
			if m.class != Tunnel || p.tunnelName != "codex_tunnel_data" ||
				(m.tunnelName != "codex_tunnel_ack" && m.tunnelName != "codex_tunnel_credit") {
				return true
			}
		}
		if m.class == Tunnel || p.class == Tunnel {
			continue
		}
		if (m.class == Barrier || p.class == Barrier) && p.class != Control && m.class != Control && !p.library {
			return true
		}
	}
	return false
}

func (l *Link) canStart(m *outbound) bool {
	if m.id != 0 || m.chunks == nil {
		return true
	}
	active, bytes := 0, 0
	for _, p := range l.queue {
		if p.id != 0 {
			active++
			bytes += p.size
		}
	}
	return active < min(2, l.opts.MaxInFlightMessages) && m.size <= l.opts.MaxInFlightBytes-bytes
}

// Each round gives eligible urgent traffic first service, then one small
// business message, then up to K rotating large fragments. A started large
// control joins rotation; it cannot monopolize the link until logical completion.
func (l *Link) next() *outbound {
	var tunnel, first *outbound
	if l.tunnelSendCount > 0 {
		for _, m := range l.queue {
			if m.class == Control && m.chunks == nil && !l.blocked(m) {
				return m
			}
			if m.class != Tunnel || l.blocked(m) {
				continue
			}
			if preferTunnel(m, first) {
				first = m
			}
			if m.key > l.tunnelLastKey && preferTunnel(m, tunnel) {
				tunnel = m
			}
		}
		if tunnel == nil {
			tunnel = first
		}
	}
	var library *outbound
	if l.librarySendCount > 0 {
		for _, m := range l.queue {
			if m.library && !l.blocked(m) {
				library = m
				break
			}
		}
		for _, m := range l.queue {
			if m.class == Control && m.chunks == nil {
				return m
			}
		}
	}
	controlUsed, smallUsed, largeUsed := l.controlUsed, l.smallUsed, l.largeUsed
	if business := l.nextBusiness(); business != nil {
		if business.class != Control || business.chunks != nil {
			if tunnel != nil && l.tunnelBusinessFrames >= 8 {
				l.controlUsed, l.smallUsed, l.largeUsed = controlUsed, smallUsed, largeUsed
				l.tunnelBusinessFrames = 0
				l.tunnelLastKey = tunnel.key
				return tunnel
			}
			if business.class != Control && library != nil && l.libraryBusinessFrames >= 8 {
				l.controlUsed, l.smallUsed, l.largeUsed = controlUsed, smallUsed, largeUsed
				l.libraryBusinessFrames = 0
				return library
			}
			if tunnel != nil {
				l.tunnelBusinessFrames = min(8, l.tunnelBusinessFrames+1)
			}
			if business.class != Control && l.librarySendCount > 0 {
				l.libraryBusinessFrames = min(8, l.libraryBusinessFrames+1)
			}
		}
		return business
	}
	l.libraryBusinessFrames = 0
	l.tunnelBusinessFrames = 0
	if tunnel != nil && (library == nil || !l.tunnelLastWasIdle) {
		l.tunnelLastKey = tunnel.key
		l.tunnelLastWasIdle = true
		return tunnel
	}
	l.tunnelLastWasIdle = false
	return library
}

func (l *Link) nextBusiness() *outbound {
	for attempt := 0; attempt < 2; attempt++ {
		if !l.controlUsed {
			for _, m := range l.queue {
				if m.class == Control && !l.blocked(m) && l.canStart(m) {
					if m.chunks != nil && m.id != 0 {
						continue
					}
					l.controlUsed = true
					return m
				}
			}
		}
		if !l.smallUsed {
			for _, m := range l.queue {
				if (m.class == Data || m.class == Barrier) && m.chunks == nil && !m.library && !l.blocked(m) {
					l.smallUsed = true
					return m
				}
			}
		}
		if l.largeUsed < min(2, l.opts.MaxInFlightMessages) {
			for _, m := range l.queue {
				if m.chunks != nil && !l.blocked(m) && l.canStart(m) {
					l.largeUsed++
					return m
				}
			}
		}
		l.controlUsed = false
		l.smallUsed = false
		l.largeUsed = 0
	}
	return nil
}

func (l *Link) write() {
	defer func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		for _, m := range l.queue {
			if !m.heartbeat {
				l.stats.QueuedBytes -= m.size
				l.stats.QueuedMessages--
				l.releaseSend(m.charged)
				if m.class == Tunnel {
					l.finishTunnelLocked(m)
				}
				m.charged = 0
				if m.library {
					l.librarySendBytes -= m.size
					l.librarySendCount--
				}
			} else {
				l.heartbeatQueued = false
			}
			if m.id != 0 {
				l.stats.ActiveMessages--
			}
		}
		l.queue = nil
		signal(l.changed)
	}()
	var id uint64
	for {
		if l.ctx.Err() != nil {
			return
		}
		l.mu.Lock()
		m := l.next()
		if m != nil {
			m.writing = true
			if m.started != nil {
				close(m.started)
			}
			if m.tunnelName == "codex_tunnel_credit" {
				if credit := l.tunnelIngress[strings.TrimPrefix(m.key, "codex_tunnel/")]; credit != nil {
					credit.announced = true
				}
			}
		}
		if m != nil && m.chunks != nil && m.id == 0 {
			id++
			if id == 0 {
				l.mu.Unlock()
				l.fail(protocol("message ID exhausted"))
				return
			}
			m.id = id
			l.stats.ActiveMessages++
		}
		l.mu.Unlock()
		if m == nil {
			select {
			case <-l.ctx.Done():
				return
			case <-l.wake:
				continue
			}
		}
		// Only this goroutine advances m's progress fields and chunks.
		data, written := m.data, m.size
		if m.chunks != nil {
			chunk := m.chunks[m.index]
			f := &circusv1.Fragment{MessageId: m.id, Index: m.index, Last: int(m.index) == len(m.chunks)-1, Data: chunk}
			if m.index == 0 {
				f.TotalSize = uint64(m.size)
			}
			data, _ = proto.Marshal(wrap(l.outgoing, "fragment", f))
			written = len(chunk)
		}
		// A partial WebSocket write or an abandoned fragment sequence
		// would break the entire link. Only skip a part before it starts.
		skip := m.index == 0 && m.startQueryPart != nil && !m.startQueryPart()
		if !skip {
			if err := l.conn.WriteMessage(l.ctx, data); err != nil {
				l.fail(err)
				return
			}
		}
		l.mu.Lock()
		if !skip {
			l.stats.FramesWritten++
		}
		if m.heartbeat {
			l.stats.HeartbeatsWritten++
		}
		for i, q := range l.queue {
			if q == m {
				copy(l.queue[i:], l.queue[i+1:])
				l.queue[len(l.queue)-1] = nil
				l.queue = l.queue[:len(l.queue)-1]
				break
			}
		}
		// Progressive release: each written fragment returns its share at once.
		done := true
		if !skip && m.chunks != nil {
			m.chunks[m.index] = nil
			m.index++
			done = int(m.index) == len(m.chunks)
		}
		released := min(written, m.charged)
		if done {
			released = m.charged
		}
		m.charged -= released
		l.releaseSend(released)
		if done {
			m.data = nil
			if m.class == Tunnel {
				l.finishTunnelLocked(m)
			}
			if m.library {
				l.librarySendBytes -= m.size
				l.librarySendCount--
				if l.librarySendCount == 0 {
					l.libraryBusinessFrames = 0
				}
			}
			if !skip && m.written != nil {
				close(m.written)
			}
			if !m.heartbeat {
				l.stats.QueuedBytes -= m.size
				l.stats.QueuedMessages--
			} else {
				l.heartbeatQueued = false
			}
			if m.id != 0 {
				l.stats.ActiveMessages--
			}
		} else {
			l.queue = append(l.queue, m)
		}
		l.mu.Unlock()
		signal(l.changed)
	}
}

// SendAgentReply returns a receipt for the socket write. An agent operation
// keeps its slot until the reply leaves the writer or the link closes.
func (l *Link) SendAgentReply(ctx context.Context, m *circusv1.WorkerDownlink) (<-chan struct{}, error) {
	if m.GetAgentReply() == nil {
		return nil, fmt.Errorf("wire: expected an agent reply")
	}
	written := make(chan struct{})
	if err := l.send(ctx, m, Data, "", written); err != nil {
		return nil, err
	}
	return written, nil
}
