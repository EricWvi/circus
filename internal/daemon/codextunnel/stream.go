package codextunnel

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"math"
	"unicode/utf8"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/wire"
	"google.golang.org/protobuf/proto"
)

const (
	frameBytes   = wire.CodexTunnelDataBytes
	messageBytes = 64 << 20
	windowBytes  = 8 << 20
	windowFrames = 64
)

type sendState struct {
	window                     []*circusv1.CodexTunnelData
	bytes                      int
	acked, highestSent, cursor uint64
	credit                     bool
	writing                    <-chan struct{}
}

func (s *sendState) noteSent() bool {
	if s.writing != nil {
		select {
		case <-s.writing:
			s.highestSent = max(s.highestSent, s.cursor)
			s.writing = nil
		default:
			return false
		}
	}
	return true
}

func (s *stream) releaseOutput(cursor uint64) {
	w := &s.send
	if cursor <= w.acked {
		return
	}
	n := int(cursor - w.acked)
	for _, f := range w.window[:n] {
		w.bytes -= proto.Size(f)
	}
	w.window = append(w.window[:0], w.window[n:]...)
	clear(w.window[len(w.window):cap(w.window)])
	w.acked = cursor
	// A frame delivered from the previous binding can be acknowledged after
	// reattach, before replay reaches it.
	w.cursor = max(w.cursor, cursor)
	wake(s.wakeOut)
}

func (s *sendState) fits(size int) bool {
	return len(s.window) < windowFrames && size <= windowBytes-s.bytes
}

type receivedFrame struct {
	wire   *circusv1.CodexTunnelData
	digest frameDigest
	size   int
}

type frameDigest struct {
	hash [sha256.Size]byte
	end  bool
}

type receiveState struct {
	queue    []receivedFrame
	bytes    int
	active   *receivedFrame
	accepted uint64
	history  [windowFrames]frameDigest
}

func (r *receiveState) dropQueue() {
	r.queue = nil
	r.bytes = 0
}

func (m *Manager) liveStream(link *Link, id string) *stream {
	s := m.streams[id]
	if s == nil || s.route != link || s.terminal || s.process == nil {
		return nil
	}
	if !m.confirmOpen(s, true) {
		return nil
	}
	return s
}

func (m *Manager) Credit(link *Link, id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.liveStream(link, id); s != nil {
		if s.send.credit || !s.send.noteSent() {
			m.failStream(s, bufferLimit)
			return
		}
		s.send.credit = true
		m.sendReady(s)
	}
}

func (m *Manager) Ack(link *Link, ack *circusv1.CodexTunnelAck) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.liveStream(link, ack.GetTunnelId()); s != nil {
		s.send.noteSent()
		if ack.GetReceivedSeq() > s.send.highestSent {
			m.failStream(s, protocolError)
			return
		}
		s.releaseOutput(ack.GetReceivedSeq())
	}
}

func (m *Manager) sendReady(s *stream) {
	w := &s.send
	if s.route == nil || !w.credit || w.cursor-w.acked >= uint64(len(w.window)) {
		return
	}
	frame := w.window[w.cursor-w.acked]
	writing, err := s.route.Send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelData{CodexTunnelData: frame}})
	if err != nil {
		m.sendFailed(s, err)
		return
	}
	w.credit, w.cursor, w.writing = false, frame.Seq, writing.Started
	w.noteSent()
}

func (m *Manager) sendAck(s *stream) {
	if s.route == nil {
		return
	}
	ack := &circusv1.CodexTunnelAck{TunnelId: s.id, ReceivedSeq: s.receive.accepted}
	if _, err := s.route.Send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelAck{CodexTunnelAck: ack}}); err != nil {
		m.sendFailed(s, err)
	}
}

func (m *Manager) sendFailed(s *stream, err error) {
	if errors.Is(err, wire.ErrBusy) {
		m.failStream(s, bufferLimit)
		return
	}
	m.suspend(s, true)
}

func (m *Manager) failStream(s *stream, reason closeReason) {
	m.close(s, &circusv1.CodexTunnelClose{Reason: reason}, true)
}

func (m *Manager) ReceiveLimit(link *Link, id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.liveStream(link, id); s != nil {
		m.failStream(s, bufferLimit)
	}
}

func (m *Manager) Data(link *Link, f *circusv1.CodexTunnelData) {
	if f == nil {
		return
	}
	// Hash only the bounded payload. Fingerprints allow duplicate checking
	// even after the message containing a frame has reached stdin.
	var digest frameDigest
	if len(f.Data) <= frameBytes {
		digest = frameDigest{sha256.Sum256(f.Data), f.EndOfMessage}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.liveStream(link, f.TunnelId)
	if s == nil {
		return
	}
	if len(f.Data) > frameBytes {
		m.failStream(s, bufferLimit)
		return
	}
	if f.Seq == 0 || len(f.Data) == 0 {
		m.failStream(s, protocolError)
		return
	}
	r := &s.receive
	if f.Seq <= r.accepted {
		if r.accepted-f.Seq < windowFrames && r.history[f.Seq%windowFrames] != digest {
			m.failStream(s, protocolError)
		} else {
			m.sendAck(s)
		}
		return
	}
	next := r.accepted + 1
	if r.active != nil {
		if f.Seq == next {
			if r.active.digest != digest {
				m.failStream(s, protocolError)
			} else {
				m.sendAck(s)
			}
			return
		}
		next++
	}
	if f.Seq >= next && f.Seq-next < uint64(len(r.queue)) {
		if r.queue[f.Seq-next].digest != digest {
			m.failStream(s, protocolError)
		} else {
			m.sendAck(s)
		}
		return
	}
	if f.Seq < next || f.Seq-next != uint64(len(r.queue)) {
		m.failStream(s, protocolError)
		return
	}
	size := proto.Size(f)
	if len(r.queue) >= windowFrames || size > windowBytes-r.bytes {
		m.failStream(s, bufferLimit)
		return
	}
	r.queue = append(r.queue, receivedFrame{wire: f, digest: digest, size: size})
	r.bytes += size
	wake(s.wakeIn)
}

func (m *Manager) nextInput(s *stream) *receivedFrame {
	for {
		m.mu.Lock()
		if s.ctx.Err() != nil {
			m.mu.Unlock()
			return nil
		}
		r := &s.receive
		if s.route != nil && len(r.queue) != 0 {
			f := r.queue[0]
			r.queue[0] = receivedFrame{}
			r.queue = r.queue[1:]
			r.bytes -= f.size
			r.active = &f
			m.mu.Unlock()
			return &f
		}
		m.mu.Unlock()
		select {
		case <-s.ctx.Done():
			return nil
		case <-s.wakeIn:
		}
	}
}

func (m *Manager) writeInput(s *stream, p *process) {
	var message []byte
	for {
		f := m.nextInput(s)
		if f == nil {
			return
		}
		data := f.wire.Data
		reason := closeReason(0)
		switch {
		case len(data) > messageBytes-len(message):
			reason = bufferLimit
		case bytes.ContainsAny(data, "\r\n"):
			reason = protocolError
		default:
			message = appendBounded(message, data, messageBytes+1)
			if f.wire.EndOfMessage {
				if !validMessage(message) {
					reason = protocolError
				} else {
					if !m.inputAuthorized(s) {
						return
					}
					if _, err := p.stdin.Write(append(message, '\n')); err != nil {
						m.pipeFailure(s, p)
						return
					}
				}
				message = nil
			}
		}
		m.mu.Lock()
		if reason != 0 {
			m.failStream(s, reason)
			m.mu.Unlock()
			return
		}
		s.receive.accepted = f.wire.Seq
		s.receive.history[f.wire.Seq%windowFrames] = f.digest
		s.receive.active = nil
		m.sendAck(s)
		m.mu.Unlock()
	}
}

// A completing message awaiting delivery survives an idle period or
// suspension. Admitting a write is serialized with binding changes.
func (m *Manager) inputAuthorized(s *stream) bool {
	for s.ctx.Err() == nil {
		m.mu.Lock()
		bound := s.route != nil && !s.terminal && m.confirmOpen(s, false)
		written := s.opening.Written
		m.mu.Unlock()
		if bound {
			return true
		}
		select {
		case <-s.ctx.Done():
			return false
		case <-s.wakeIn:
		case <-written:
		}
	}
	return false
}

func (m *Manager) outputSpace(s *stream, exited <-chan struct{}, size int) bool {
	for {
		m.mu.Lock()
		if size == 0 {
			next := s.send.acked + uint64(len(s.send.window)) + 1
			smallest := &circusv1.CodexTunnelData{TunnelId: s.id, Seq: next, Data: []byte{0}}
			size = proto.Size(smallest)
		}
		fits := s.send.fits(size)
		m.mu.Unlock()
		if s.ctx.Err() != nil {
			return false
		}
		if fits {
			return true
		}
		select {
		case <-s.ctx.Done():
			return false
		case <-exited:
			return false
		case <-s.wakeOut:
		}
	}
}

func (m *Manager) readOutput(s *stream, p *process) {
	r := bufio.NewReaderSize(p.stdout, 32<<10)
	for m.outputSpace(s, p.exited, 0) {
		message, err := readLine(r)
		if err != nil {
			switch {
			case errors.Is(err, errMessageTooLarge):
				m.mu.Lock()
				m.failStream(s, bufferLimit)
				m.mu.Unlock()
			default:
				m.pipeFailure(s, p)
			}
			return
		}
		if !validMessage(message) {
			m.mu.Lock()
			m.failStream(s, protocolError)
			m.mu.Unlock()
			return
		}
		for len(message) != 0 {
			n := min(len(message), frameBytes)
			m.mu.Lock()
			last := s.send.acked + uint64(len(s.send.window))
			if last == math.MaxUint64 {
				m.failStream(s, protocolError)
				m.mu.Unlock()
				return
			}
			f := &circusv1.CodexTunnelData{TunnelId: s.id, Seq: last + 1, Data: message[:n], EndOfMessage: n == len(message)}
			m.mu.Unlock()
			size := proto.Size(f)
			if !m.outputSpace(s, p.exited, size) {
				return
			}
			f.Data = bytes.Clone(f.Data)
			m.mu.Lock()
			if s.terminal {
				m.mu.Unlock()
				return
			}
			s.send.window = append(s.send.window, f)
			s.send.bytes += size
			m.sendReady(s)
			m.mu.Unlock()
			message = message[n:]
		}
	}
}

// A pipe can close just before the leader's wait status becomes available.
// On an actual leader exit its status takes precedence over a torn line.
func (m *Manager) pipeFailure(s *stream, p *process) {
	select {
	case <-s.ctx.Done():
		return
	default:
	}
	if waitForExit(p.exited, reapGrace) {
		m.reportExit(s, p)
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failStream(s, protocolError)
}

var errMessageTooLarge = errors.New("codex message exceeds 64 MiB")

func appendBounded(dst, src []byte, maxCapacity int) []byte {
	if need := len(dst) + len(src); need > cap(dst) {
		grown := make([]byte, len(dst), min(maxCapacity, max(need, 2*cap(dst))))
		copy(grown, dst)
		dst = grown
	}
	return append(dst, src...)
}

func readLine(r *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, err := r.ReadSlice('\n')
		if len(line)+len(part) > messageBytes+2 {
			return nil, errMessageTooLarge
		}
		if err != nil && err != bufio.ErrBufferFull {
			return nil, err
		}
		line = appendBounded(line, part, messageBytes+2)
		if err == nil {
			line = bytes.TrimSuffix(line[:len(line)-1], []byte{'\r'})
			if len(line) > messageBytes {
				return nil, errMessageTooLarge
			}
			return line, nil
		}
	}
}

func validMessage(message []byte) bool {
	if bytes.ContainsAny(message, "\r\n") || !utf8.Valid(message) {
		return false
	}
	trimmed := bytes.TrimSpace(message)
	return len(trimmed) != 0 && trimmed[0] == '{' && json.Valid(message)
}
