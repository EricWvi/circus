//go:build e2e && linux

package e2e

import (
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

// TestProviderOAuthUsage: an OAuth token provider chosen for a worker's
// Claude Code runs a session with the token alone in the launch
// environment; the session tells its lease's provider while it holds the
// lease and none once released; the CLI's reports then show on the
// provider as its usage windows and what its aliases resolved to.
func TestProviderOAuthUsage(t *testing.T) {
	w := newProviderWorld(t)
	const token = "sk-ant-oat01-fake-e2e-token"
	sub := w.provider(t, &pb.Provider{Name: "subscription", Kind: pb.Provider_KIND_CLAUDE_CODE,
		Credential: &pb.Provider_Oauth{Oauth: &pb.Provider_OAuthToken{Token: token}},
		Env:        []*pb.Provider_EnvVar{{Name: "FAKE_FLAG", Value: proto.String("on")}},
	}, "alpha")
	if got := sub.GetModels(); strings.Join(got, " ") != "fable opus sonnet haiku" || sub.GetOauth().GetTokenLast4() != "oken" ||
		sub.GetUsage() != nil || len(sub.GetResolvedModels()) != 0 {
		t.Fatalf("created %v", sub)
	}
	// The turn's stream (/fake slow 44: 11 s between chunks) waits for the
	// test, so the session is RUNNING while it is read.
	hold := holdClock{entered: make(chan struct{}, 1), release: make(chan struct{})}
	w.runWith(t, "alpha", time.Hour, hold)
	// Before the worker stops (cleanups run last first), should the test end early.
	t.Cleanup(func() { hold.open() })

	s := w.session(t, "opus", "")
	s.send("/fake slow 44", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	testwait.Recv(t, hold.entered)
	running, err := w.sessions.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	must(t, err)
	if running.Msg.GetState() != pb.Session_STATE_RUNNING || running.Msg.GetLeaseProviderId() != sub.GetProviderId() {
		t.Fatalf("running session: state %v, lease provider %q", running.Msg.GetState(), running.Msg.GetLeaseProviderId())
	}
	hold.open()
	s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	launches := w.launches(s.id)
	if len(launches) != 1 || !slices.Equal(envOf(launches[0].reply), []string{"CLAUDE_CODE_OAUTH_TOKEN=" + token, "FAKE_FLAG=on"}) ||
		launches[0].reply.GetLaunchEnv().GetProviderId() != sub.GetProviderId() {
		t.Fatalf("launches %v", launches) // names only, never a value
	}

	// The idle lease is still held: the session still tells its
	// provider, in GetSession and ListSessions.
	got, err := w.sessions.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	must(t, err)
	if got.Msg.GetLeaseProviderId() != sub.GetProviderId() {
		t.Fatalf("session while leased %v", got.Msg)
	}
	list, err := w.sessions.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{}))
	must(t, err)
	if ss := list.Msg.GetSessions(); len(ss) != 1 || ss[0].GetLeaseProviderId() != sub.GetProviderId() {
		t.Fatalf("listed %v", ss)
	}

	// The provider shows the reports: the four aliases resolved, in
	// order, and the usage windows of the reply.
	var p *pb.Provider
	testwait.For(t, func() bool {
		res, err := w.provs.GetProvider(s.ctx, connect.NewRequest(&pb.GetProviderRequest{ProviderId: sub.GetProviderId()}))
		must(t, err)
		p = res.Msg.GetProvider()
		return p.GetUsage() != nil && len(p.GetResolvedModels()) == 4
	})
	var resolved []string
	for _, m := range p.GetResolvedModels() {
		resolved = append(resolved, m.GetValue()+"="+m.GetModelId()+"/"+m.GetDisplayName())
	}
	if want := "fable=claude-fable-5-2/Fable 5.2 opus=claude-opus-5-5/Opus 5.5 sonnet=claude-sonnet-5-5/Sonnet 5.5 haiku=claude-haiku-5-5/Haiku 5.5"; strings.Join(resolved, " ") != want {
		t.Fatalf("resolved %v", resolved)
	}
	ws := p.GetUsage().GetWindows()
	if p.GetResolvedAtUnixMs() == 0 || len(ws) != 2 || ws[0].GetName() != "five_hour" || ws[1].GetName() != "seven_day" ||
		ws[0].GetUtilization() <= 0 || ws[0].GetResetsAtUnixMs() <= p.GetUsage().GetObservedAtUnixMs() {
		t.Fatalf("reports %v", p)
	}
	if p.GetUpdatedAtUnixMs() != sub.GetUpdatedAtUnixMs() {
		t.Fatalf("the reports moved the version: %d, was %d", p.GetUpdatedAtUnixMs(), sub.GetUpdatedAtUnixMs())
	}

	// Stopped, the worker releases the lease: no lease provider any more.
	_, err = w.sessions.StopSession(s.ctx, connect.NewRequest(&pb.StopSessionRequest{SessionId: s.id}))
	must(t, err)
	testwait.For(t, func() bool {
		res, err := w.sessions.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
		must(t, err)
		return res.Msg.GetLeaseProviderId() == ""
	})
}

// holdClock holds the fake worker's 11-second waits (a /fake slow 44
// stream's chunks) until release is closed, then lets them pass at once.
type holdClock struct {
	clock.Real
	entered, release chan struct{}
}

// open lets the held waits pass; it may be called again.
func (c holdClock) open() {
	select {
	case <-c.release:
	default:
		close(c.release)
	}
}

func (c holdClock) After(d time.Duration) <-chan time.Time {
	if d != 11*time.Second {
		return c.Real.After(d)
	}
	select {
	case c.entered <- struct{}{}:
	default:
	}
	<-c.release
	return c.Real.After(0)
}
