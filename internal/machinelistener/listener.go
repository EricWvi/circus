// Package machinelistener serves the machine side of listen-mode links.
package machinelistener

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/machineid"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/net/netutil"
)

const bodyLimit = 64 << 10

// Options supplies the credential this process serves and its connected phase.
type Options struct {
	Path          string
	Credential    credfile.File
	MachineID     string
	ClientVersion string
	Logger        *slog.Logger
	Link          func(context.Context, wire.Conn, credfile.File) error
}

type listener struct {
	opts   Options
	facts  *pb.PairResponse
	role   pb.Role
	cancel context.CancelFunc
	ctx    context.Context

	mu       sync.Mutex
	file     credfile.File
	linkDone chan struct{}
	revoked  bool
}

// Run serves until cancellation or successful revocation. On revocation it
// returns the credential to remove, after the response and link shutdown.
// A caller may provide a prebound listener, otherwise Run binds the credential address.
func Run(ctx context.Context, opts Options, ln net.Listener) (credfile.File, error) {
	role := pb.Role_ROLE_DAEMON
	if opts.Credential.Role == credfile.RoleWorker {
		role = pb.Role_ROLE_WORKER
	}
	hostname, err := os.Hostname()
	if err != nil {
		return credfile.File{}, err
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if ln == nil {
		var lc net.ListenConfig
		ln, err = lc.Listen(ctx, "tcp", opts.Credential.Listen)
		if err != nil {
			return credfile.File{}, err
		}
	}
	ln = netutil.LimitListener(ln, 64)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	l := &listener{opts: opts, role: role, file: opts.Credential, ctx: ctx, cancel: cancel,
		facts: &pb.PairResponse{Hostname: hostname, MachineId: opts.MachineID, Os: runtime.GOOS, Arch: runtime.GOARCH, ClientVersion: opts.ClientVersion,
			OsUser: machineid.OSUser(), HostBootId: machineid.HostBootID()}}
	srv := &http.Server{Handler: l.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	select {
	case <-ctx.Done():
		// Let the Revoke response finish before closing regular HTTP connections.
		shutdown, stop := context.WithTimeout(context.Background(), time.Second)
		if srv.Shutdown(shutdown) != nil {
			_ = srv.Close()
		}
		stop()
		<-done
		_ = ln.Close()
	case err = <-done:
		cancel()
		_ = srv.Close()
	}
	l.mu.Lock()
	active := l.linkDone
	revoked := l.revoked
	file := l.file
	l.mu.Unlock()
	if active != nil {
		<-active
	}
	if revoked {
		return file, nil
	}
	return credfile.File{}, err
}

func (l *listener) handler() http.Handler {
	_, rpc := circusv1connect.NewListenerServiceHandler(l, connect.WithReadMaxBytes(bodyLimit))
	linkPath := "/v1/link/" + string(l.file.Role)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.EscapedPath() == linkPath:
			l.upgrade(w, r)
		case r.Method == http.MethodPost && (r.URL.EscapedPath() == circusv1connect.ListenerServicePairProcedure ||
			r.URL.EscapedPath() == circusv1connect.ListenerServiceRevokeProcedure):
			// Also cap compressed input before Connect decodes it.
			r.Body = http.MaxBytesReader(w, r.Body, bodyLimit)
			var revoke bool
			rpc.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), revokeKey{}, &revoke)))
			if revoke {
				_ = http.NewResponseController(w).Flush()
				l.cancel()
			}
		default:
			http.NotFound(w, r)
		}
	})
}

type revokeKey struct{}

func matches(header, token string) bool {
	value, ok := strings.CutPrefix(header, "Bearer ")
	actual, expected := sha256.Sum256([]byte(value)), sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(actual[:], expected[:]) == 1 && ok && token != ""
}

var errChanged = errors.New("credential changed; restart the listener")

// save updates only the credential this process is serving, so a stale
// listener cannot overwrite a concurrent join or a changed listen address.
func (l *listener) save(next credfile.File) error {
	if err := credfile.Update(l.opts.Path, func(f *credfile.File) error {
		if *f != l.file {
			return errChanged
		}
		*f = next
		return nil
	}); err != nil {
		return err
	}
	l.file = next
	return nil
}

func (l *listener) Pair(_ context.Context, req *connect.Request[pb.PairRequest]) (*connect.Response[pb.PairResponse], error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.revoked || l.ctx.Err() != nil || l.file.PairingToken == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("already paired"))
	}
	if !matches(req.Header().Get("Authorization"), l.file.PairingToken) {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("pairing token rejected"))
	}
	if req.Msg.GetRole() != l.role || req.Msg.GetPrincipalId() == "" || req.Msg.GetLongTermToken() == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("expected this listener's role, principal id and long-term token"))
	}
	next := l.file
	next.PrincipalID, next.Token = req.Msg.GetPrincipalId(), req.Msg.GetLongTermToken()
	if err := l.save(next); err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("save paired credential: %w", err))
	}
	return connect.NewResponse(l.facts), nil
}

func (l *listener) Revoke(ctx context.Context, req *connect.Request[pb.RevokeRequest]) (*connect.Response[pb.RevokeResponse], error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.revoked || l.ctx.Err() != nil || !matches(req.Header().Get("Authorization"), l.file.Token) {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("credential rejected"))
	}
	if req.Msg.GetPrincipalId() != l.file.PrincipalID {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("principal id does not match"))
	}
	l.revoked = true
	*ctx.Value(revokeKey{}).(*bool) = true
	return connect.NewResponse(&pb.RevokeResponse{}), nil
}

func (l *listener) upgrade(w http.ResponseWriter, r *http.Request) {
	l.mu.Lock()
	if l.linkDone != nil {
		l.mu.Unlock()
		w.Header().Set("Circus-Link", "busy")
		http.Error(w, "link already open", http.StatusConflict)
		return
	}
	if l.revoked || l.ctx.Err() != nil || !matches(r.Header.Get("Authorization"), l.file.Token) {
		l.mu.Unlock()
		w.Header().Set(wire.LinkAuthHeader, wire.LinkAuthRejected)
		http.Error(w, "credential rejected", http.StatusUnauthorized)
		return
	}
	raw, err := wire.AcceptWebSocket(w, r, nil)
	if err != nil {
		l.mu.Unlock()
		return
	}
	if l.file.PairingToken != "" {
		next := l.file
		next.PairingToken = ""
		if err := l.save(next); err != nil {
			_ = raw.Close()
			l.mu.Unlock()
			l.opts.Logger.Error("drop pairing token", "error", err)
			return
		}
	}
	done := make(chan struct{})
	l.linkDone = done
	file := l.file
	l.mu.Unlock()
	defer func() {
		_ = raw.Close()
		l.mu.Lock()
		l.linkDone = nil
		close(done)
		l.mu.Unlock()
	}()
	if err := l.opts.Link(l.ctx, raw, file); err != nil && l.ctx.Err() == nil {
		l.opts.Logger.Warn("listening link disconnected", "error", err)
	}
}
