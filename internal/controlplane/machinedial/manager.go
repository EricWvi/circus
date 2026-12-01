// Package machinedial owns the control plane's outbound machine links.
package machinedial

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"sync"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
)

const (
	firstBackoff  = 500 * time.Millisecond
	maxBackoff    = 30 * time.Second
	stableLink    = time.Minute
	dialTimeout   = 5 * time.Second
	revokeTimeout = 3 * time.Second
	revokeWorkers = 4
	revokeQueue   = 64
)

var (
	// ErrNotListening is returned when an address change targets a dialing identity.
	ErrNotListening = errors.New("this identity dials the control plane")
	errStopped      = errors.New("dial loop stopped")
)

// ServeLink runs the role's control-plane half over an upgraded socket.
// It reports setup completion, then blocks until the link has closed.
type ServeLink func(context.Context, auth.Principal, wire.Conn, func(error))

// Manager runs one dial loop per live listening identity.
type Manager struct {
	st             store.Store
	authn          *auth.Authenticator
	box            *providers.Box
	daemon, worker ServeLink
	logger         *slog.Logger
	clock          clock.Clock
	jitter         func() float64
	http           *http.Client
	ctx            context.Context
	cancel         context.CancelFunc

	mu      sync.Mutex
	loops   map[key]*loop
	closed  chan struct{}
	wg      sync.WaitGroup
	revokes chan store.Identity
}

type key struct {
	kind store.PrincipalKind
	id   string
}

type loop struct {
	cancel context.CancelFunc
	done   chan struct{}
	first  chan Outcome
}

func New(st store.Store, authn *auth.Authenticator, box *providers.Box, daemon, worker ServeLink, logger *slog.Logger) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{st: st, authn: authn, box: box, daemon: daemon, worker: worker, logger: logger,
		clock: clock.Real{}, jitter: rand.Float64, http: outboundClient(), ctx: ctx, cancel: cancel,
		loops: make(map[key]*loop), revokes: make(chan store.Identity, revokeQueue)}
}

// Start restores persisted identities before the server begins serving requests.
func (m *Manager) Start(ctx context.Context) error {
	var ids []store.Identity
	for _, kind := range []store.PrincipalKind{store.KindDevice, store.KindWorker} {
		listeners, err := m.st.ListListening(ctx, kind)
		if err != nil {
			return err
		}
		ids = append(ids, listeners...)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil {
		return errStopped
	}
	for range revokeWorkers {
		m.wg.Go(m.revokeWorker)
	}
	for _, id := range ids {
		m.start(id)
	}
	return nil
}

// Connect starts a newly enrolled identity's loop and returns its first result.
func (m *Manager) Connect(ctx context.Context, kind store.PrincipalKind, id string) (<-chan Outcome, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil {
		return nil, errStopped
	}
	row, err := m.st.GetIdentity(ctx, kind, id)
	if err != nil {
		return nil, err
	}
	if row.DeletedAt != 0 {
		return nil, store.ErrNotFound
	}
	if current := m.loops[key{kind, id}]; current != nil {
		return current.first, nil
	}
	return m.start(row), nil
}

// SetAddress commits an owned identity's address and restarts its loop. The
// restart waits for the previous generation to leave the shared link handler.
func (m *Manager) SetAddress(ctx context.Context, kind store.PrincipalKind, userID, id, address string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil {
		return errStopped
	}
	var row store.Identity
	err := m.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		row, err = tx.GetIdentity(ctx, kind, id)
		if err != nil {
			return err
		}
		if row.DeletedAt != 0 || row.UserID != userID {
			return store.ErrNotFound
		}
		if row.DialAddress == "" {
			return ErrNotListening
		}
		return tx.SetDialAddress(ctx, kind, id, address)
	})
	if err != nil {
		return err
	}
	row.DialAddress = address
	m.start(row)
	return nil
}

// start replaces the slot under m.mu and cancels the previous generation.
func (m *Manager) start(id store.Identity) <-chan Outcome {
	k := key{id.Kind, id.ID}
	previous := m.loops[k]
	if previous != nil {
		previous.cancel()
	}
	ctx, cancel := context.WithCancel(m.ctx)
	l := &loop{cancel: cancel, done: make(chan struct{}), first: make(chan Outcome, 1)}
	m.loops[k] = l
	m.wg.Go(func() {
		defer func() {
			m.mu.Lock()
			if m.loops[k] == l {
				delete(m.loops, k)
			}
			close(l.done)
			m.mu.Unlock()
		}()
		defer cancel()
		defer close(l.first)
		if previous != nil {
			// Even a canceled generation must wait, so it cannot let a third
			// generation race the first generation's disconnect.
			<-previous.done
		}
		m.run(ctx, id, l.first)
	})
	return l.first
}

// Stop cancels a revoked identity immediately; its datastore recheck also
// closes links revoked by an administrative process outside this server.
func (m *Manager) Stop(kind store.PrincipalKind, id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l := m.loops[key{kind, id}]; l != nil {
		l.cancel()
	}
}

// Close stops retries and joins dial loops and Revoke work.
func (m *Manager) Close(ctx context.Context) error {
	m.mu.Lock()
	if m.closed == nil {
		m.cancel()
		m.closed = make(chan struct{})
		go func() { m.wg.Wait(); m.http.CloseIdleConnections(); close(m.closed) }()
	}
	done := m.closed
	m.mu.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) run(ctx context.Context, id store.Identity, first chan<- Outcome) {
	save := func(o Outcome) {
		if ctx.Err() != nil {
			return
		}
		if err := m.st.SetDialProblem(ctx, id.Kind, id.ID, id.DialAddress, int32(o.Problem), o.Detail); err != nil && ctx.Err() == nil {
			m.logger.WarnContext(ctx, "record dial problem", "principal_id", id.ID, "error", err)
		}
		if first != nil {
			first <- o
			first = nil
		}
	}
	token, err := m.box.OpenDialToken(id.ID, id.DialToken)
	if err != nil {
		save(failure(pb.DialProblem_DIAL_PROBLEM_REJECTED, errors.New("stored listener token cannot be decrypted")))
		return
	}
	base := firstBackoff
	for ctx.Err() == nil {
		linkedAt, revoked := m.attempt(ctx, id, token, save)
		if revoked {
			return
		}
		if !linkedAt.IsZero() && m.clock.Now().Sub(linkedAt) >= stableLink {
			base = firstBackoff
		}
		delay := time.Duration(float64(base) * (0.5 + 0.5*m.jitter()))
		base = min(maxBackoff, base*2)
		select {
		case <-ctx.Done():
			return
		case <-m.clock.After(delay):
		}
	}
}

// attempt reports the time a link became ready, or that its credential was revoked.
func (m *Manager) attempt(ctx context.Context, id store.Identity, token string, report func(Outcome)) (linkedAt time.Time, revoked bool) {
	dialCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	principal, err := m.authn.AuthenticateToken(dialCtx, token)
	if errors.Is(err, auth.ErrRevoked) || errors.Is(err, auth.ErrUnauthenticated) || err == nil && (!principal.Listen || principal.ID != id.ID || principal.Kind != id.Kind) {
		cancel()
		return time.Time{}, true
	}
	if err != nil {
		cancel()
		report(failure(networkProblem(err), err, token))
		return time.Time{}, false
	}
	conn, outcome := m.dial(dialCtx, id, token)
	cancel()
	if conn == nil {
		report(outcome)
		return time.Time{}, false
	}
	serve := m.daemon
	if id.Kind == store.KindWorker {
		serve = m.worker
	}
	serve(ctx, principal, conn, func(err error) {
		if err != nil {
			report(failure(pb.DialProblem_DIAL_PROBLEM_HANDSHAKE, err, token))
			return
		}
		linkedAt = m.clock.Now()
		report(Outcome{})
	})
	return linkedAt, false
}

// Revoke schedules one best-effort notification after the delete commits.
func (m *Manager) Revoke(id store.Identity) {
	if id.DialAddress == "" || m.ctx.Err() != nil {
		return
	}
	select {
	case m.revokes <- id:
	default:
		m.logger.Warn("skip listener revoke: queue full", "principal_id", id.ID)
	}
}

func (m *Manager) revokeWorker() {
	for m.ctx.Err() == nil {
		select {
		case <-m.ctx.Done():
			return
		case id := <-m.revokes:
			m.revoke(id)
		}
	}
}

func (m *Manager) revoke(id store.Identity) {
	token, err := m.box.OpenDialToken(id.ID, id.DialToken)
	if err != nil {
		m.logger.Warn("could not decrypt listener token for revoke", "principal_id", id.ID)
		return
	}
	ctx, cancel := context.WithTimeout(m.ctx, revokeTimeout)
	defer cancel()
	req := connect.NewRequest(&pb.RevokeRequest{PrincipalId: id.ID})
	req.Header().Set("Authorization", "Bearer "+token)
	if _, err := listenerRPC(m.http, id.DialAddress).Revoke(ctx, req); err != nil {
		m.logger.DebugContext(ctx, "listener revoke failed", "principal_id", id.ID, "error", failure(networkProblem(err), err, token).Detail)
	}
}
