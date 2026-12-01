package machinedial

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"unicode/utf8"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/auth"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/coder/websocket"
)

const rpcBodyLimit = 64 << 10

// Address validates a listener base URL and strips a trailing slash.
func Address(raw string) (string, error) {
	invalid := errors.New("expected an http or https URL with a host, optional port, and no credentials, path, query or fragment")
	if len(raw) > 2048 || strings.Contains(raw, "#") {
		return "", invalid
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		u.User != nil || u.ForceQuery || u.RawQuery != "" || (u.EscapedPath() != "" && u.EscapedPath() != "/") {
		return "", invalid
	}
	host := u.Hostname()
	if strings.HasPrefix(u.Host, "[") {
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.Is6() || strings.HasSuffix(u.Host, ":") {
			return "", invalid
		}
	} else {
		if strings.HasSuffix(u.Host, ":") {
			return "", invalid
		}
		for _, label := range strings.Split(strings.TrimSuffix(host, "."), ".") {
			if label == "" || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
				return "", invalid
			}
			for _, r := range label {
				if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
					return "", invalid
				}
			}
		}
	}
	if p := u.Port(); p != "" {
		port, err := strconv.ParseUint(p, 10, 16)
		if err != nil || port == 0 {
			return "", invalid
		}
	}
	u.Path, u.RawPath = "", ""
	return u.String(), nil
}

func outboundClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = http.ProxyFromEnvironment
	return &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

func listenerRPC(client connect.HTTPClient, address string) circusv1connect.ListenerServiceClient {
	return circusv1connect.NewListenerServiceClient(client, address, connect.WithReadMaxBytes(rpcBodyLimit), connect.WithSendMaxBytes(rpcBodyLimit))
}

// Outcome is the last failure for an identity or the result of pairing.
type Outcome struct {
	Problem pb.DialProblem
	Detail  string
}

func failure(problem pb.DialProblem, err error, secrets ...string) Outcome {
	detail := err.Error()
	for _, secret := range secrets {
		if secret != "" {
			detail = strings.ReplaceAll(detail, secret, "[redacted]")
		}
	}
	detail = strings.Map(func(r rune) rune {
		if store.IsForbiddenDisplayRune(r) {
			return ' '
		}
		return r
	}, detail)
	if len(detail) > 2048 {
		detail = detail[:2048]
		for !utf8.ValidString(detail) {
			detail = detail[:len(detail)-1]
		}
	}
	return Outcome{Problem: problem, Detail: detail}
}

type httpDoer func(*http.Request) (*http.Response, error)

func (do httpDoer) Do(r *http.Request) (*http.Response, error) { return do(r) }

// Pair presents the pairing token and returns the machine's enrollment facts.
func (m *Manager) Pair(ctx context.Context, address, token string, req *pb.PairRequest) (*pb.PairResponse, Outcome) {
	request := connect.NewRequest(req)
	request.Header().Set("Authorization", "Bearer "+token)
	type exchange struct {
		status int
		err    error
	}
	var exchanged atomic.Pointer[exchange]
	do := httpDoer(func(r *http.Request) (*http.Response, error) {
		resp, err := m.http.Do(r)
		result := &exchange{err: err}
		if resp != nil {
			result.status = resp.StatusCode
		}
		exchanged.Store(result)
		return resp, err
	})
	reply, err := listenerRPC(do, address).Pair(ctx, request)
	if err == nil {
		return reply.Msg, Outcome{}
	}
	result := exchanged.Load()
	if result == nil {
		result = &exchange{}
	}

	var problem pb.DialProblem
	switch {
	case timeout(err), ctx.Err() == context.DeadlineExceeded:
		problem = pb.DialProblem_DIAL_PROBLEM_TIMEOUT
	case result.err != nil:
		problem = networkProblem(result.err)
	case result.status == http.StatusProxyAuthRequired:
		problem = pb.DialProblem_DIAL_PROBLEM_UNREACHABLE
	case result.status == http.StatusUnauthorized || connect.CodeOf(err) == connect.CodeUnauthenticated:
		problem = pb.DialProblem_DIAL_PROBLEM_REJECTED
	case result.status == http.StatusConflict && !connect.IsWireError(err):
		problem = pb.DialProblem_DIAL_PROBLEM_BUSY
	case connect.CodeOf(err) == connect.CodeFailedPrecondition && connect.IsWireError(err):
		problem = pb.DialProblem_DIAL_PROBLEM_ALREADY_PAIRED
	default:
		problem = pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS
	}
	return nil, failure(problem, err, token, req.GetLongTermToken())
}

func (m *Manager) dial(ctx context.Context, id store.Identity, token string) (wire.Conn, Outcome) {
	endpoint := "ws" + strings.TrimPrefix(id.DialAddress, "http") + "/v1/link/" + auth.RoleName(id.Kind)
	conn, response, err := wire.DialWebSocket(ctx, endpoint, &websocket.DialOptions{
		HTTPClient: m.http, HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
	})
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err == nil {
		return conn, Outcome{}
	}
	problem := networkProblem(err)
	if response != nil {
		switch response.StatusCode {
		case http.StatusUnauthorized:
			problem = pb.DialProblem_DIAL_PROBLEM_REJECTED
		case http.StatusConflict:
			problem = pb.DialProblem_DIAL_PROBLEM_BUSY
		case http.StatusProxyAuthRequired:
			problem = pb.DialProblem_DIAL_PROBLEM_UNREACHABLE
		default:
			if !timeout(err) {
				problem = pb.DialProblem_DIAL_PROBLEM_NOT_CIRCUS
			}
		}
	}
	return nil, failure(problem, err, token)
}

func timeout(err error) bool {
	var network net.Error
	return errors.Is(err, context.DeadlineExceeded) || connect.CodeOf(err) == connect.CodeDeadlineExceeded ||
		errors.As(err, &network) && network.Timeout()
}

func networkProblem(err error) pb.DialProblem {
	if timeout(err) {
		return pb.DialProblem_DIAL_PROBLEM_TIMEOUT
	}
	var cert *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var record tls.RecordHeaderError
	var alert tls.AlertError
	if errors.As(err, &cert) || errors.As(err, &authority) || errors.As(err, &record) || errors.As(err, &alert) {
		return pb.DialProblem_DIAL_PROBLEM_TLS
	}
	for cause := err; cause != nil; cause = errors.Unwrap(cause) {
		message := cause.Error()
		if strings.HasPrefix(message, "tls: ") || message == "http: server gave HTTP response to HTTPS client" {
			return pb.DialProblem_DIAL_PROBLEM_TLS
		}
	}
	return pb.DialProblem_DIAL_PROBLEM_UNREACHABLE
}
