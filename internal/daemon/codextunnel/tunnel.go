// Package codextunnel owns the device endpoint of native Codex streams.
package codextunnel

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"sync"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/wire"
)

const (
	maxSlots    = 64
	maxBound    = 16
	resumeGrace = 2 * time.Minute
	idleGrace   = 10 * time.Minute
)

type closeReason = circusv1.CodexTunnelClose_Reason

const (
	noLeases             = circusv1.CodexTunnelClose_REASON_NO_LEASES
	leaseEnded           = circusv1.CodexTunnelClose_REASON_LEASE_ENDED
	deviceRevoked        = circusv1.CodexTunnelClose_REASON_DEVICE_REVOKED
	processExited        = circusv1.CodexTunnelClose_REASON_PROCESS_EXITED
	resumeTimeout        = circusv1.CodexTunnelClose_REASON_RESUME_TIMEOUT
	idleTimeout          = circusv1.CodexTunnelClose_REASON_IDLE_TIMEOUT
	bufferLimit          = circusv1.CodexTunnelClose_REASON_BUFFER_LIMIT
	protocolError        = circusv1.CodexTunnelClose_REASON_PROTOCOL_ERROR
	workerReplaced       = circusv1.CodexTunnelClose_REASON_WORKER_REPLACED
	daemonShutdown       = circusv1.CodexTunnelClose_REASON_DAEMON_SHUTDOWN
	workerReset          = circusv1.CodexTunnelClose_REASON_WORKER_RESET
	authorityUnavailable = circusv1.CodexTunnelClose_REASON_AUTHORITY_UNAVAILABLE
)

// Link identifies one authenticated physical connection. Send enqueues one
// envelope and returns the writer's start and completion receipts.
// Fence discards queued envelopes for an obsolete binding. Neither waits for I/O.
type Link struct {
	DeviceID     string
	Fits         bool
	Send         func(*circusv1.DaemonUplink) (wire.CodexWrite, error)
	Fence        func(string)
	Reserve      func(string) bool
	Release      func(string)
	disconnected bool // protected by Manager.mu
}

type Manager struct {
	mu      sync.Mutex
	ctx     context.Context
	cancel  context.CancelFunc
	stopped chan struct{}
	wg      sync.WaitGroup
	clock   clock.Clock
	logger  *slog.Logger
	install *installer
	start   func(context.Context, string, string, *slog.Logger) (*process, error)
	streams map[string]*stream
	workers map[workerKey]*stream
}

type workerKey struct{ device, worker string }

type stream struct {
	id, boot        string
	worker          workerKey
	manifest        manifest
	route, notify   *Link
	deadline        time.Time
	expiry          closeReason
	expiryCancel    context.CancelFunc
	ctx             context.Context
	cancel          context.CancelFunc
	done            chan struct{}
	terminal        bool
	process         *process
	opening         wire.CodexWrite
	openConfirmed   bool
	wakeOut, wakeIn chan struct{}
	send            sendState
	receive         receiveState
}

func New(state, registry string, clk clock.Clock, logger *slog.Logger) (*Manager, error) {
	installer, err := newInstaller(filepath.Join(state, "codex"), registry)
	if err != nil {
		return nil, err
	}
	installer.logger = logger
	if err := installer.prepare(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		ctx: ctx, cancel: cancel, stopped: make(chan struct{}), clock: clk, logger: logger, install: installer,
		start: startProcess, streams: make(map[string]*stream), workers: make(map[workerKey]*stream),
	}, nil
}

// Collect runs the cache collector until the daemon stops. Call once when
// starting the physical link loop.
func (m *Manager) Collect() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil {
		return
	}
	m.wg.Go(func() {
		for {
			m.install.collect(m.clock.Now())
			select {
			case <-m.ctx.Done():
				return
			case <-m.clock.After(time.Hour):
			}
		}
	})
}

func (m *Manager) Open(link *Link, order *circusv1.OpenCodexTunnel) {
	o := order.GetOpen()
	id := o.GetTunnelId()
	manifest, code := parseManifest(order, link.DeviceID)
	if code != 0 {
		if !validUUID(id, 4) {
			id = ""
		}
		rejected(link, id, code)
		return
	}
	if !link.Fits {
		rejected(link, id, limit)
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if link.disconnected {
		return
	}
	if m.ctx.Err() != nil {
		rejected(link, id, stateLost)
		return
	}
	m.expire(m.streams[id])
	worker := workerKey{link.DeviceID, order.GetWorkerId()}
	if o.ReceivedSeq != nil {
		m.attach(link, id, worker, order.GetWorkerBootId(), manifest, o.GetReceivedSeq())
		return
	}
	if current := m.streams[id]; current != nil {
		code := limit
		if !sameManifest(current.manifest, manifest) {
			code = invalid
		}
		rejected(link, id, code)
		return
	}
	old := m.workers[worker]
	m.expire(old)
	if (old != nil && !old.terminal && old.boot == order.GetWorkerBootId()) || len(m.streams) == maxSlots || m.bound(link) == maxBound {
		rejected(link, id, limit)
		return
	}
	a, ok := manifest.artifacts[platform()]
	if !ok {
		rejected(link, id, unsupported)
		return
	}
	if !reserveBinding(link, id) {
		rejected(link, id, limit)
		return
	}
	if old != nil {
		m.close(old, nil, false)
	}
	ctx, cancel := context.WithCancel(m.ctx)
	s := &stream{
		id: id, boot: order.GetWorkerBootId(), worker: worker, manifest: manifest, route: link, notify: link,
		ctx: ctx, cancel: cancel, done: make(chan struct{}), wakeOut: make(chan struct{}, 1), wakeIn: make(chan struct{}, 1),
	}
	m.streams[id], m.workers[worker] = s, s
	m.install.keep(manifest.version)
	deadline, cancelOpen := clock.WithTimeout(s.ctx, m.clock, openTimeout)
	m.wg.Go(func() {
		defer cancelOpen()
		m.run(deadline, cancelOpen, s, old, a)
	})
}

func sameManifest(a, b manifest) bool {
	return a.version == b.version && maps.Equal(a.artifacts, b.artifacts)
}

func (m *Manager) bound(link *Link) int {
	count := 0
	for _, s := range m.streams {
		if s.route == link {
			count++
		}
	}
	return count
}

func (m *Manager) attach(link *Link, id string, worker workerKey, boot string, manifest manifest, cursor uint64) {
	s := m.streams[id]
	switch {
	case s == nil || s.terminal || s.worker != worker || s.boot != boot:
		rejected(link, id, stateLost)
	case !sameManifest(s.manifest, manifest):
		rejected(link, id, invalid)
	case s.route != nil || m.bound(link) == maxBound:
		rejected(link, id, limit)
	case cursor < s.send.acked || cursor > s.send.highestSent:
		rejected(link, id, invalid)
	case !reserveBinding(link, id):
		rejected(link, id, limit)
	default:
		s.route, s.notify = link, link
		s.releaseOutput(cursor)
		s.send.cursor = cursor
		if s.process != nil {
			m.opened(s, true)
		}
	}
}

func reserveBinding(link *Link, id string) bool {
	return link.Reserve == nil || link.Reserve(id)
}

func releaseBinding(link *Link, id string) {
	if link.Release != nil {
		link.Release(id)
	}
}

func (m *Manager) run(ctx context.Context, cancelOpen context.CancelFunc, s, old *stream, a artifact) {
	defer func() {
		// This slot may itself be replaced while waiting to start.
		// Preserve the predecessor's cleanup barrier for its successor.
		if old != nil {
			<-old.done
		}
		m.install.release(s.manifest.version)
		m.mu.Lock()
		defer m.mu.Unlock()
		s.cancel()
		m.clearExpiry(s)
		delete(m.streams, s.id)
		if m.workers[s.worker] == s {
			delete(m.workers, s.worker)
		}
		close(s.done)
	}()
	if old != nil {
		select {
		case <-old.done:
		case <-ctx.Done():
			m.rejectOpening(s, timeout)
			return
		}
	}
	binary, code := m.install.binary(ctx, m.ctx, s.manifest.version, a)
	if code != 0 {
		m.rejectOpening(s, code)
		return
	}
	if ctx.Err() != nil {
		m.rejectOpening(s, timeout)
		return
	}
	home, err := os.UserHomeDir()
	var p *process
	if err == nil {
		p, err = m.start(ctx, binary, home, m.logger.With("tunnel_id", s.id))
	}
	if err != nil {
		m.logger.Warn("could not start codex exec-server", "tunnel_id", s.id, "error", err)
		code := spawnError
		if ctx.Err() != nil {
			code = timeout
		}
		m.rejectOpening(s, code)
		return
	}
	var pipes sync.WaitGroup
	defer func() {
		p.stop()
		pipes.Wait()
	}()
	m.mu.Lock()
	if s.terminal || ctx.Err() != nil {
		m.mu.Unlock()
		m.rejectOpening(s, timeout)
		return
	}
	s.process = p
	if s.route != nil {
		m.opened(s, false)
	} else {
		m.startRetention(s, s.expiry)
	}
	m.mu.Unlock()
	cancelOpen()

	stdoutDone := make(chan struct{})
	pipes.Go(func() {
		defer close(stdoutDone)
		m.readOutput(s, p)
	})
	pipes.Go(func() { m.writeInput(s, p) })
	select {
	case <-p.exited:
		// A clean pipe can still contain complete lines when Wait returns.
		// Drain what fits without prolonging exit on a held-open pipe.
		timer := time.NewTimer(reapGrace)
		select {
		case <-stdoutDone:
		case <-s.ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
		m.reportExit(s, p)
	case <-s.ctx.Done():
	}
}

func (m *Manager) rejectOpening(s *stream, code rejectCode) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !s.terminal {
		link := s.route
		m.close(s, nil, false)
		if link != nil {
			rejected(link, s.id, code)
		}
	}
}

func rejected(link *Link, id string, code rejectCode) {
	_, _ = link.Send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelOpenResult{
		CodexTunnelOpenResult: &circusv1.CodexTunnelOpenResult{TunnelId: id, Result: &circusv1.CodexTunnelOpenResult_Rejected_{
			Rejected: &circusv1.CodexTunnelOpenResult_Rejected{Code: code},
		}},
	}})
}

func (m *Manager) opened(s *stream, attached bool) {
	m.expire(s)
	if s.terminal {
		return
	}
	receipt, err := s.route.Send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelOpenResult{
		CodexTunnelOpenResult: &circusv1.CodexTunnelOpenResult{TunnelId: s.id, Result: &circusv1.CodexTunnelOpenResult_Opened_{
			Opened: &circusv1.CodexTunnelOpenResult_Opened{Attached: attached, ReceivedSeq: s.receive.accepted},
		}},
	}})
	if err != nil {
		if errors.Is(err, wire.ErrBusy) {
			rejected(s.route, s.id, limit)
		}
		m.sendFailed(s, err)
		return
	}
	s.opening = receipt
	m.confirmOpen(s, false)
	wake(s.wakeIn)
}

func (m *Manager) reportExit(s *stream, p *process) {
	m.mu.Lock()
	defer m.mu.Unlock()
	close := &circusv1.CodexTunnelClose{Reason: processExited}
	if status := p.status(); status.Signaled() {
		close.Status = &circusv1.CodexTunnelClose_Signal{Signal: uint32(status.Signal())}
	} else {
		close.Status = &circusv1.CodexTunnelClose_ExitCode{ExitCode: int32(status.ExitStatus())}
	}
	m.close(s, close, true)
}

func (m *Manager) clearExpiry(s *stream) {
	if s.expiryCancel != nil {
		s.expiryCancel()
		s.expiryCancel = nil
	}
	s.deadline = time.Time{}
}

func (m *Manager) setExpiry(s *stream, reason closeReason, after time.Duration) {
	if !s.deadline.IsZero() {
		return
	}
	s.deadline, s.expiry = m.clock.Now().Add(after), reason
	timer := clock.Until(m.clock, s.deadline)
	ctx, cancel := context.WithCancel(s.ctx)
	s.expiryCancel = cancel
	m.wg.Go(func() {
		select {
		case <-timer:
			m.mu.Lock()
			defer m.mu.Unlock()
			m.expire(s)
		case <-ctx.Done():
		}
	})
}

func writeReached(receipt <-chan struct{}) bool {
	select {
	case <-receipt:
		return true
	default:
		return false
	}
}

// A frame sent by the peer on the new binding proves receipt even if the
// local write has yet to return. Taking Opened off the queue is insufficient.
func (m *Manager) confirmOpen(s *stream, peer bool) bool {
	if !s.openConfirmed && (writeReached(s.opening.Written) || peer && writeReached(s.opening.Started)) {
		s.openConfirmed = true
		m.clearExpiry(s)
		wake(s.wakeIn)
	}
	return s.openConfirmed
}

func (m *Manager) expire(s *stream) {
	if s != nil && !s.deadline.IsZero() && !m.confirmOpen(s, false) && !m.clock.Now().Before(s.deadline) {
		reason, route := s.expiry, s.route
		started := m.unbind(s)
		if route != nil && !started {
			m.close(s, nil, false)
			rejected(route, s.id, stateLost)
		} else {
			m.close(s, &circusv1.CodexTunnelClose{Reason: reason}, true)
		}
	}
}

func (m *Manager) unbind(s *stream) bool {
	started := false
	if s.route != nil {
		s.route.Fence(s.id)
		releaseBinding(s.route, s.id)
		m.confirmOpen(s, false)
		started = writeReached(s.opening.Started)
		s.send.noteSent()
		s.route = nil
	}
	s.opening = wire.CodexWrite{}
	s.openConfirmed = false
	s.send.credit = false
	s.send.writing = nil
	s.receive.dropQueue()
	return started
}

func (m *Manager) suspend(s *stream, disconnected bool) {
	m.unbind(s)
	if disconnected {
		s.notify = nil
	}
	m.startRetention(s, resumeTimeout)
}

// A pending install retains its original open deadline. Start the
// suspension or idle clock when there is a process to retain.
func (m *Manager) startRetention(s *stream, reason closeReason) {
	if s.process == nil {
		if s.expiry == 0 {
			s.expiry = reason
		}
		return
	}
	if reason == idleTimeout {
		m.setExpiry(s, idleTimeout, idleGrace)
	} else {
		m.setExpiry(s, resumeTimeout, resumeGrace)
	}
}

func (m *Manager) Suspended(link *Link, id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.streams[id]; s != nil && s.route == link && !s.terminal {
		m.suspend(s, false)
	}
}

func (m *Manager) Disconnect(link *Link) {
	m.mu.Lock()
	defer m.mu.Unlock()
	link.disconnected = true
	for _, s := range m.streams {
		if s.route == link {
			m.suspend(s, true)
		} else if s.notify == link {
			s.notify = nil
		}
	}
}

func (m *Manager) Close(link *Link, msg *circusv1.CodexTunnelClose) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.streams[msg.GetTunnelId()]
	if link.disconnected || s == nil || s.terminal || s.worker.device != link.DeviceID || s.route != nil && s.route != link ||
		s.route == nil && s.notify != nil && s.notify != link {
		return
	}
	reason := msg.GetReason()
	if msg.Status != nil {
		if s.route != nil {
			m.close(s, &circusv1.CodexTunnelClose{Reason: protocolError}, true)
		}
		return
	}
	switch reason {
	case noLeases, leaseEnded:
		m.unbind(s)
		s.notify = link
		m.startRetention(s, idleTimeout)
	case deviceRevoked, workerReplaced, workerReset, authorityUnavailable, bufferLimit, protocolError:
		m.close(s, nil, false)
	default:
		if s.route != nil {
			m.close(s, &circusv1.CodexTunnelClose{Reason: protocolError}, true)
		}
	}
}

func (m *Manager) close(s *stream, msg *circusv1.CodexTunnelClose, notify bool) {
	if s.terminal {
		return
	}
	s.terminal = true
	link := s.notify
	if notify && link != nil {
		msg.TunnelId = s.id
		_, _ = link.Send(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelClose{CodexTunnelClose: msg}})
		if s.route != nil {
			releaseBinding(s.route, s.id)
		}
		s.route = nil // keep Opened and admitted output ordered ahead of Close
	} else {
		m.unbind(s)
	}
	m.clearExpiry(s)
	s.receive.dropQueue()
	s.cancel()
}

// Shutdown ends all in-flight opens and processes. A confirmed off-link
// credential revocation uses DEVICE_REVOKED as the terminal reason.
func (m *Manager) Shutdown(ctx context.Context, revoked bool) error {
	m.mu.Lock()
	if m.ctx.Err() == nil {
		reason := daemonShutdown
		if revoked {
			reason = deviceRevoked
		}
		for _, s := range m.streams {
			if !s.terminal && s.process == nil {
				route := s.route
				m.close(s, nil, false)
				if route != nil && !revoked {
					rejected(route, s.id, stateLost)
				}
			} else {
				m.close(s, &circusv1.CodexTunnelClose{Reason: reason}, !revoked)
			}
		}
		m.cancel()
		go func() {
			m.wg.Wait()
			m.install.wg.Wait()
			m.install.client.CloseIdleConnections()
			close(m.stopped)
		}()
	}
	m.mu.Unlock()
	select {
	case <-m.stopped:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func wake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}
