package machinedial

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/sqlite"
	"github.com/EricWvi/circus/internal/store/sqlite/sqlitetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/EricWvi/circus/internal/wire"
	"golang.org/x/net/http/httpproxy"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (rt roundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return rt(req) }

func httpResult(status int, contentType, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {contentType}}, Body: io.NopCloser(strings.NewReader(body))}
}

func TestDialProblems(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		err    error
		want   pb.DialProblem
	}{
		{name: "missing host", err: &net.DNSError{Name: "tls", Err: "no such host"}, want: pb.DialProblem_DIAL_PROBLEM_UNREACHABLE},
		{name: "proxy connect", err: &net.OpError{Op: "proxyconnect", Net: "tcp", Err: errors.New("connection refused")}, want: pb.DialProblem_DIAL_PROBLEM_UNREACHABLE},
		{name: "timeout", err: context.DeadlineExceeded, want: pb.DialProblem_DIAL_PROBLEM_TIMEOUT},
		{name: "certificate", err: &tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}, want: pb.DialProblem_DIAL_PROBLEM_TLS},
		{name: "rejected", status: http.StatusUnauthorized, want: pb.DialProblem_DIAL_PROBLEM_REJECTED},
		{name: "busy", status: http.StatusConflict, want: pb.DialProblem_DIAL_PROBLEM_BUSY},
		{name: "forward proxy denied", status: http.StatusProxyAuthRequired, want: pb.DialProblem_DIAL_PROBLEM_UNREACHABLE},
		{name: "bad upgrade", status: http.StatusSwitchingProtocols, want: pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS},
		{name: "html", status: http.StatusOK, want: pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS},
		{name: "other status", status: http.StatusNotFound, want: pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const secret = "long-term-secret"
			m := &Manager{http: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
				if r.Method != http.MethodGet || r.URL.Path != "/v1/link/daemon" || auth.BearerToken(r) != secret {
					t.Errorf("upgrade did not use its role and credential")
				}
				if tc.err != nil {
					return nil, tc.err
				}
				return httpResult(tc.status, "text/plain", "some page"), nil
			})}}
			conn, o := m.dial(t.Context(), store.Identity{Kind: store.KindDevice, DialAddress: "http://machine.example"}, secret)
			if conn != nil || o.Problem != tc.want || o.Detail == "" {
				t.Fatalf("dial result = %v, %v; want %v with detail", conn, o, tc.want)
			}
		})
	}
}

func TestPairProblems(t *testing.T) {
	for _, tc := range []struct {
		name              string
		status            int
		contentType, body string
		err               error
		want              pb.DialProblem
	}{
		{name: "TLS", err: tls.RecordHeaderError{}, want: pb.DialProblem_DIAL_PROBLEM_TLS},
		{name: "timeout", err: context.DeadlineExceeded, want: pb.DialProblem_DIAL_PROBLEM_TIMEOUT},
		{name: "connection", err: io.ErrUnexpectedEOF, want: pb.DialProblem_DIAL_PROBLEM_UNREACHABLE},
		{name: "auth", status: http.StatusUnauthorized, contentType: "application/json", body: `{"code":"unauthenticated","message":"bad pairing-secret"}`, want: pb.DialProblem_DIAL_PROBLEM_REJECTED},
		{name: "already paired", status: http.StatusBadRequest, contentType: "application/json", body: `{"code":"failed_precondition","message":"already paired"}`, want: pb.DialProblem_DIAL_PROBLEM_ALREADY_PAIRED},
		{name: "proxy", status: http.StatusProxyAuthRequired, contentType: "text/plain", want: pb.DialProblem_DIAL_PROBLEM_UNREACHABLE},
		{name: "not a listener", status: http.StatusOK, contentType: "text/html", want: pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := &Manager{http: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
				if r.Method != http.MethodPost || r.URL.Path != circusv1connect.ListenerServicePairProcedure || auth.BearerToken(r) != "pairing-secret" || r.Header.Get("Content-Type") != "application/proto" {
					t.Errorf("unexpected Pair request method, path, credential or codec")
				}
				if tc.err != nil {
					return nil, tc.err
				}
				return httpResult(tc.status, tc.contentType, tc.body), nil
			})}}
			facts, o := m.Pair(t.Context(), "http://machine.example", "pairing-secret", &pb.PairRequest{LongTermToken: "long-term-secret"})
			if facts != nil || o.Problem != tc.want || o.Detail == "" || strings.Contains(o.Detail, "pairing-secret") {
				t.Fatalf("Pair result = %v, %v; want %v with safe detail", facts, o, tc.want)
			}
		})
	}
}

func TestOutboundUsesProxyFromEnvironment(t *testing.T) {
	client := outboundClient()
	t.Cleanup(client.CloseIdleConnections)
	proxy := client.Transport.(*http.Transport).Proxy
	if reflect.ValueOf(proxy).Pointer() != reflect.ValueOf(http.ProxyFromEnvironment).Pointer() {
		t.Fatal("outbound transport must use http.ProxyFromEnvironment")
	}
}

func TestOutboundUsesProxyAndRefusesRedirects(t *testing.T) {
	var requests atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Host != "machine.example" {
			t.Errorf("proxy received the wrong destination")
		}
		if r.URL.Path == "/redirected" {
			t.Error("redirect was followed")
		}
		w.Header().Set("Location", "http://machine.example/redirected")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	t.Cleanup(proxy.Close)
	m := &Manager{http: outboundClient()}
	proxyFor := (&httpproxy.Config{HTTPProxy: proxy.URL}).ProxyFunc()
	m.http.Transport.(*http.Transport).Proxy = func(r *http.Request) (*url.URL, error) {
		return proxyFor(r.URL)
	}
	t.Cleanup(m.http.CloseIdleConnections)
	_, paired := m.Pair(wait.Ctx(t), "http://machine.example", "pairing-secret", &pb.PairRequest{})
	_, dialed := m.dial(wait.Ctx(t), store.Identity{Kind: store.KindWorker, DialAddress: "http://machine.example"}, "long-term-secret")
	if requests.Load() != 2 || paired.Problem != pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS || dialed.Problem != pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS {
		t.Fatalf("proxy requests %d, Pair %v, dial %v", requests.Load(), paired, dialed)
	}
}

func TestAddress(t *testing.T) {
	for input, want := range map[string]string{
		"https://machine.example":   "https://machine.example",
		"http://machine:1234/":      "http://machine:1234",
		"http://192.0.2.3":          "http://192.0.2.3",
		"http://[fe80::1%25eth0]/":  "http://[fe80::1%25eth0]",
		"https://[2001:db8::1]:443": "https://[2001:db8::1]:443",
		"machine":                   "", "http://": "", "ftp://machine": "", "http://user@machine": "", "http://machine/#": "",
		"http://machine?": "", "http://machine/x": "", "http://machine/%2f": "", "http://machine:0": "", "http://machine:65536": "",
		"http://[machine]": "", "http://machine:": "", "http://2001:db8::1": "",
		"http://" + strings.Repeat("a", 2042): "",
	} {
		got, err := Address(input)
		if got != want || (err == nil) != (want != "") {
			t.Errorf("Address(%q) = %q, %v; want %q", input, got, err, want)
		}
	}
}

type retryClock struct {
	*clock.Fake
	delays chan time.Duration
}

func (c retryClock) After(d time.Duration) <-chan time.Time {
	alarm := c.Fake.After(d)
	c.delays <- d
	return alarm
}

func newTestManager(t *testing.T, address string, serve ServeLink) (*Manager, store.Identity) {
	t.Helper()
	st, err := sqlite.Open(t.Context(), sqlitetest.Path(t), sqlite.Options{})
	mustManager(t, err)
	t.Cleanup(func() { mustManager(t, st.Close()) })
	box, err := providers.NewBox(make([]byte, providers.KeyBytes))
	mustManager(t, err)
	clock := retryClock{clock.New(), make(chan time.Duration, 16)}
	now := clock.Now()
	mustManager(t, st.CreateUser(t.Context(), store.User{ID: "owner", Name: "owner", CreatedAt: now.UnixMilli()}))
	keys, err := auth.NewEnrollmentCredentials()
	mustManager(t, err)
	sealed, err := box.SealDialToken(keys.PrincipalID, keys.Token)
	mustManager(t, err)
	en, err := auth.EnrollListening(t.Context(), st, auth.EnrollRequest{Kind: store.KindDevice, Name: "device", MachineID: "machine"}, "owner", "", keys, address, sealed, now)
	mustManager(t, err)
	m := New(st, auth.NewAuthenticator(st, auth.Options{Now: clock.Now}), box, serve, nil, slog.New(slog.DiscardHandler))
	m.clock, m.jitter = clock, func() float64 { return 1 }
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), wait.Timeout)
		defer cancel()
		mustManager(t, m.Close(ctx))
	})
	return m, en.Identity
}

func mustManager(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestDialLoopBackoffAndRevocation(t *testing.T) {
	m, id := newTestManager(t, "http://machine.example", nil)
	retry := m.clock.(retryClock)
	var attempts atomic.Int32
	m.http.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		attempts.Add(1)
		return httpResult(http.StatusUnauthorized, "text/plain", "bad bearer"), nil
	})
	first, err := m.Connect(t.Context(), id.Kind, id.ID)
	mustManager(t, err)
	if problem := wait.Recv(t, first); problem.Problem != pb.DialProblem_DIAL_PROBLEM_REJECTED {
		t.Fatalf("first result = %v", problem)
	}
	m.mu.Lock()
	loop := m.loops[key{id.Kind, id.ID}]
	m.mu.Unlock()
	for i, want := range []time.Duration{500 * time.Millisecond, time.Second, 2 * time.Second} {
		if d := wait.Recv(t, retry.delays); d != want || attempts.Load() != int32(i+1) {
			t.Fatalf("attempt %d: backoff %s, want %s", attempts.Load(), d, want)
		}
		if i < 2 {
			retry.Advance(want)
		}
	}
	_, _, err = auth.RevokeByID(t.Context(), m.st, id.Kind, id.UserID, id.ID, retry.Now())
	mustManager(t, err)
	retry.Advance(2 * time.Second)
	wait.Recv(t, loop.done)
	if attempts.Load() != 3 {
		t.Fatal("revoked identity was dialed again")
	}
}

func TestStopCancelsActiveDialedLink(t *testing.T) {
	ln := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := wire.AcceptWebSocket(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = conn.ReadMessage(r.Context())
	}))
	t.Cleanup(ln.Close)
	closed := make(chan struct{})
	serve := func(ctx context.Context, _ auth.Principal, conn wire.Conn, report func(error)) {
		defer close(closed)
		defer conn.Close()
		report(nil)
		<-ctx.Done()
	}
	m, id := newTestManager(t, ln.URL, serve)
	first, err := m.Connect(t.Context(), id.Kind, id.ID)
	mustManager(t, err)
	if problem := wait.Recv(t, first); problem.Problem != 0 {
		t.Fatalf("initial link = %v", problem)
	}
	m.Stop(id.Kind, id.ID)
	wait.Recv(t, closed)
}

func TestDialLoopResetsAfterStableLink(t *testing.T) {
	var attempted atomic.Int32
	ln := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempted.Add(1) == 1 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		conn, err := wire.AcceptWebSocket(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = conn.ReadMessage(r.Context())
	}))
	t.Cleanup(ln.Close)
	established := make(chan struct{})
	disconnect := make(chan struct{})
	serve := func(ctx context.Context, _ auth.Principal, conn wire.Conn, report func(error)) {
		defer conn.Close()
		report(nil)
		close(established)
		select {
		case <-ctx.Done():
		case <-disconnect:
		}
	}
	m, id := newTestManager(t, ln.URL, serve)
	retry := m.clock.(retryClock)
	first, err := m.Connect(t.Context(), id.Kind, id.ID)
	mustManager(t, err)
	if got := wait.Recv(t, first).Problem; got != pb.DialProblem_DIAL_PROBLEM_BUSY {
		t.Fatalf("first result: %s", got)
	}
	if d := wait.Recv(t, retry.delays); d != 500*time.Millisecond {
		t.Fatalf("first backoff: %s", d)
	}
	retry.Advance(500 * time.Millisecond)
	wait.Recv(t, established)
	retry.Advance(time.Minute)
	close(disconnect)
	if d := wait.Recv(t, retry.delays); d != 500*time.Millisecond {
		t.Fatalf("backoff after stable link: %s", d)
	}
}
