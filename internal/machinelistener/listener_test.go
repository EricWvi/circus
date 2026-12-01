package machinelistener_test

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/machinelistener"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/userservice"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
)

const pairingToken = "pairing-secret"

type fixture struct {
	path, base string
	http       *http.Client
	rpc        circusv1connect.ListenerServiceClient
	accepted   chan credfile.File
	stopped    chan struct{}
	revoked    credfile.File
	err        error
}

func listen(t *testing.T) *fixture {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	file := credfile.File{Listen: ln.Addr().String(), Role: credfile.RoleDaemon, PairingToken: pairingToken}
	f := &fixture{path: filepath.Join(t.TempDir(), "daemon.json"), base: "http://" + ln.Addr().String(),
		http: &http.Client{Transport: http.DefaultTransport.(*http.Transport).Clone()}, accepted: make(chan credfile.File, 1), stopped: make(chan struct{})}
	must(t, credfile.Save(f.path, file))
	f.rpc = circusv1connect.NewListenerServiceClient(f.http, f.base)
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		defer close(f.stopped)
		f.revoked, f.err = machinelistener.Run(ctx, machinelistener.Options{
			Path: f.path, Credential: file, MachineID: "machine", ClientVersion: "dev",
			Link: func(ctx context.Context, c wire.Conn, file credfile.File) error {
				f.accepted <- file
				_, err := c.ReadMessage(ctx)
				return err
			},
		}, ln)
		if f.revoked.PrincipalID != "" {
			_, err := userservice.Daemon.RemoveRejectedCredential(f.path, userservice.RejectedCredential(f.revoked))
			f.err = errors.Join(f.err, err)
		}
	}()
	t.Cleanup(func() {
		cancel()
		wait.Recv(t, f.stopped)
		f.http.CloseIdleConnections()
		must(t, f.err)
	})
	return f
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) pair(t *testing.T, pairing, id, token string, role pb.Role) (*connect.Response[pb.PairResponse], error) {
	t.Helper()
	req := connect.NewRequest(&pb.PairRequest{Role: role, PrincipalId: id, LongTermToken: token})
	req.Header().Set("Authorization", "Bearer "+pairing)
	return f.rpc.Pair(wait.Ctx(t), req)
}

func (f *fixture) revoke(t *testing.T, id, token string) error {
	t.Helper()
	req := connect.NewRequest(&pb.RevokeRequest{PrincipalId: id})
	req.Header().Set("Authorization", "Bearer "+token)
	_, err := f.rpc.Revoke(wait.Ctx(t), req)
	return err
}

func (f *fixture) upgrade(t *testing.T, token string) (*wire.WebSocket, *http.Response, error) {
	t.Helper()
	c, resp, err := wire.DialWebSocket(wait.Ctx(t), f.base+"/v1/link/daemon", &websocket.DialOptions{
		HTTPClient: f.http, HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
	})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if c != nil {
		t.Cleanup(func() { _ = c.Close() })
	}
	return c, resp, err
}

func (f *fixture) refusal(t *testing.T, token string, status int, header, value string) {
	t.Helper()
	_, resp, err := f.upgrade(t, token)
	if err == nil || resp == nil || resp.StatusCode != status || resp.Header.Get(header) != value {
		t.Fatalf("upgrade = %v, %v; want HTTP %d with %s=%s", resp, err, status, header, value)
	}
}

func TestPairAndUpgrade(t *testing.T) {
	f := listen(t)
	f.refusal(t, "", http.StatusUnauthorized, wire.LinkAuthHeader, wire.LinkAuthRejected)
	f.refusal(t, pairingToken, http.StatusUnauthorized, wire.LinkAuthHeader, wire.LinkAuthRejected)
	if _, err := f.pair(t, "wrong", "first", "token1", pb.Role_ROLE_DAEMON); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("wrong pairing token: %v", err)
	}
	if _, err := f.pair(t, pairingToken, "first", "token1", pb.Role_ROLE_WORKER); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("wrong role: %v", err)
	}
	facts, err := f.pair(t, pairingToken, "first", "token1", pb.Role_ROLE_DAEMON)
	must(t, err)
	if facts.Msg.GetMachineId() != "machine" || facts.Msg.GetClientVersion() != "dev" || facts.Msg.GetHostname() == "" {
		t.Fatalf("Pair facts: %v", facts.Msg)
	}
	file, err := credfile.Load(f.path)
	must(t, err)
	if file.PrincipalID != "first" || file.Token != "token1" || file.PairingToken != pairingToken {
		t.Fatal("Pair did not save the first identity and retain the pairing token")
	}
	_, err = f.pair(t, pairingToken, "second", "token2", pb.Role_ROLE_DAEMON)
	must(t, err)
	f.refusal(t, "token1", http.StatusUnauthorized, wire.LinkAuthHeader, wire.LinkAuthRejected)

	c, _, err := f.upgrade(t, "token2")
	must(t, err)
	accepted := wait.Recv(t, f.accepted)
	file, err = credfile.Load(f.path)
	must(t, err)
	if file != accepted || file.PrincipalID != "second" || file.Token != "token2" || file.PairingToken != "" {
		t.Fatal("upgrade did not consume the pairing token and use the replacement identity")
	}
	if _, err := f.pair(t, pairingToken, "third", "token3", pb.Role_ROLE_DAEMON); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("Pair after upgrade: %v", err)
	}
	f.refusal(t, "token2", http.StatusConflict, "Circus-Link", "busy")
	f.refusal(t, "wrong", http.StatusConflict, "Circus-Link", "busy")
	must(t, c.WriteMessage(wait.Ctx(t), []byte("still open")))
}

func TestRevokeAnswersAndCleansUp(t *testing.T) {
	f := listen(t)
	if err := f.revoke(t, "", pairingToken); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("revoke pending: %v", err)
	}
	_, err := f.pair(t, pairingToken, "paired", "token", pb.Role_ROLE_DAEMON)
	must(t, err)
	c, _, err := f.upgrade(t, "token")
	must(t, err)
	wait.Recv(t, f.accepted)
	if err := f.revoke(t, "paired", "wrong"); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("revoke wrong token: %v", err)
	}
	if err := f.revoke(t, "wrong", "token"); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("revoke wrong identity: %v", err)
	}
	must(t, f.revoke(t, "paired", "token"))
	wait.Recv(t, f.stopped)
	if f.revoked.PrincipalID != "paired" {
		t.Fatal("listener did not return the revoked credential")
	}
	if _, err := os.Stat(f.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("revoked credential still present: %v", err)
	}
	if _, err := c.ReadMessage(wait.Ctx(t)); err == nil {
		t.Fatal("revoke left the link open")
	}
}

func TestRPCBodyLimitsAndRoutes(t *testing.T) {
	f := listen(t)
	huge := strings.Repeat("x", 64<<10)
	if _, err := f.pair(t, pairingToken, huge, "token", pb.Role_ROLE_DAEMON); connect.CodeOf(err) != connect.CodeResourceExhausted {
		t.Fatalf("oversized Pair: %v", err)
	}
	if _, err := f.pair(t, pairingToken, "paired", "token", pb.Role_ROLE_DAEMON); err != nil {
		t.Fatal(err)
	}
	if err := f.revoke(t, huge, "token"); connect.CodeOf(err) != connect.CodeResourceExhausted {
		t.Fatalf("oversized Revoke: %v", err)
	}
	for _, route := range []struct{ method, path string }{
		{http.MethodGet, "/v1/link/worker"},
		{http.MethodPost, "/v1/link/daemon"},
		{http.MethodGet, circusv1connect.ListenerServicePairProcedure},
		{http.MethodGet, "/"},
	} {
		req, err := http.NewRequestWithContext(wait.Ctx(t), route.method, f.base+route.path, nil)
		must(t, err)
		r, err := f.http.Do(req)
		must(t, err)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusNotFound {
			t.Errorf("%s %s = %d, want 404", route.method, route.path, r.StatusCode)
		}
	}
}

// queuedListener models completed TCP handshakes waiting to be accepted.
type queuedListener struct {
	pending chan net.Conn
	closed  chan struct{}
}

func (l *queuedListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.pending:
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *queuedListener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}

func (l *queuedListener) Addr() net.Addr { return &net.TCPAddr{} }

func TestConnectionLimitWaitsForSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ln := &queuedListener{pending: make(chan net.Conn, 65), closed: make(chan struct{})}
		client := make([]net.Conn, cap(ln.pending))
		for i := range client {
			peer, server := net.Pipe()
			client[i] = peer
			ln.pending <- server
			defer peer.Close()
			defer server.Close()
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			_, err := machinelistener.Run(ctx, machinelistener.Options{
				Credential: credfile.File{Role: credfile.RoleDaemon},
			}, ln)
			done <- err
		}()
		defer func() {
			cancel()
			must(t, <-done)
		}()

		synctest.Wait()
		if pending := len(ln.pending); pending != 1 {
			t.Fatalf("accepted %d connections while all were open, want 64", len(client)-pending)
		}
		must(t, client[0].Close())
		synctest.Wait()
		if len(ln.pending) != 0 {
			t.Fatal("the 65th connection was not accepted after a slot opened")
		}
	})
}
