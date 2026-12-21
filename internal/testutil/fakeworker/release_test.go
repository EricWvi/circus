package fakeworker

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func releaseIdleEvent(epoch uint64) *pb.WorkerEvent {
	return &pb.WorkerEvent{Event: &pb.WorkerEvent_ReleaseIdle_{ReleaseIdle: &pb.WorkerEvent_ReleaseIdle{SessionId: linkSessionID, Epoch: epoch}}}
}

func inputNudge() *pb.WorkerEvent {
	return &pb.WorkerEvent{Event: &pb.WorkerEvent_Nudge_{Nudge: &pb.WorkerEvent_Nudge{
		SessionId: linkSessionID, Reasons: []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_INPUT},
	}}}
}

// TestReleaseIdleRequests: the fake worker, like the real one, releases on
// ReleaseIdle only the lease it holds at that epoch, only while idle: a
// request for another epoch, one that arrives during a turn, and one that
// arrives with an input to run are no-ops; one while idle releases with
// REASON_IDLE long before the idle timer.
func TestReleaseIdleRequests(t *testing.T) {
	f := &fakeLink{inputs: []*input{{InputId: "in-1", Kind: pb.SessionReply_Inputs_Input_KIND_USER, Text: "hello"}},
		hints: make(chan *pb.WorkerEvent, 8)}
	server := httptest.NewServer(http.HandlerFunc(f.serve))
	defer server.Close()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{
			Credential:  credfile.File{ControlPlaneURL: server.URL, Role: credfile.RoleWorker, PrincipalID: linkWorkerID, Token: "token"},
			StreamDelay: time.Millisecond, Logger: slog.New(slog.DiscardHandler),
		})
	}()
	defer func() {
		cancel()
		if err := wait.Recv(t, done); err != nil && !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	}()
	reports := func() (started, ended int) {
		f.mu.Lock()
		defer f.mu.Unlock()
		for _, r := range f.reports {
			if r.GetPhase() == pb.ReportTurn_PHASE_STARTED {
				started++
			} else {
				ended++
			}
		}
		return started, ended
	}
	releases := func() int {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.releases)
	}
	ended := func(n int) {
		t.Helper()
		wait.For(t, func() bool { _, e := reports(); return e == n })
	}
	quiet := func(what string) {
		t.Helper()
		time.Sleep(100 * time.Millisecond)
		if n := releases(); n != 0 {
			t.Fatalf("%s: released", what)
		}
	}
	ended(1)

	// Another epoch.
	f.hints <- releaseIdleEvent(2)
	quiet("another epoch")

	// During a turn: a slow one, asked once it has started.
	f.mu.Lock()
	f.inputs = []*input{{InputId: "in-2", Kind: pb.SessionReply_Inputs_Input_KIND_USER, Text: "/fake slow 1"}}
	f.mu.Unlock()
	f.hints <- inputNudge()
	wait.For(t, func() bool { s, _ := reports(); return s == 2 })
	f.hints <- releaseIdleEvent(1)
	ended(2)
	quiet("during a turn")

	// With an input to run: the request and the input's Nudge together.
	f.mu.Lock()
	f.inputs = []*input{{InputId: "in-3", Kind: pb.SessionReply_Inputs_Input_KIND_USER, Text: "again"}}
	f.mu.Unlock()
	f.hints <- inputNudge()
	f.hints <- releaseIdleEvent(1)
	ended(3)
	quiet("with an input")

	// Idle: released at once, as by the idle timer.
	f.hints <- releaseIdleEvent(1)
	wait.For(t, func() bool { return releases() == 1 })
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.releases[0] != pb.ReleaseLease_REASON_IDLE {
		t.Fatalf("released with %v", f.releases[0])
	}
}

func TestReleaseIdleSurvivesKeepaliveNudge(t *testing.T) {
	l := &connection{}
	s := &session{epoch: 1, wake: make(chan struct{}, 1)}
	w := &worker{ctx: t.Context(), opts: Options{MaxSessions: 1}, link: l,
		sessions: map[string]*session{linkSessionID: s}, offers: make(map[string]bool)}

	// A full worker queues the Offer and waits for the control plane to
	// ask for an idle lease.
	w.hint(l, &pb.WorkerEvent{Event: &pb.WorkerEvent_Offer_{Offer: &pb.WorkerEvent_Offer{SessionId: "waiter"}}})
	if !w.offers["waiter"] || s.pending.release {
		t.Fatalf("Offer should queue without releasing the held lease: offers %v, hints %+v", w.offers, s.pending)
	}
	w.hint(l, releaseIdleEvent(1))
	w.hint(l, &pb.WorkerEvent{Event: &pb.WorkerEvent_Nudge_{Nudge: &pb.WorkerEvent_Nudge{
		SessionId: linkSessionID, Reasons: []pb.WorkerEvent_Nudge_Reason{pb.WorkerEvent_Nudge_REASON_KEEPALIVE},
	}}})
	if !s.pending.release || !s.pending.keepaliveChanged {
		t.Fatalf("expected both ReleaseIdle and KEEPALIVE pending: %+v", s.pending)
	}
}

// idleClock reports when the session starts checking idleness and when it
// sets a deadline. The fake clock controls when the deadline expires.
type idleClock struct {
	*clock.Fake
	checked chan struct{}
	armed   chan time.Time
}

func (c idleClock) Now() time.Time {
	select {
	case c.checked <- struct{}{}:
	default:
	}
	return c.Fake.Now()
}

func (c idleClock) Until(at time.Time) <-chan time.Time {
	alarm := c.Fake.Until(at)
	c.armed <- at
	return alarm
}

func TestKeepaliveIdleClockDuringDisconnect(t *testing.T) {
	const idle = time.Minute
	clk := idleClock{Fake: clock.New(), checked: make(chan struct{}, 1), armed: make(chan time.Time, 8)}
	f := &fakeLink{}
	server := httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(server.Close)
	ctx, cancel := context.WithCancel(t.Context())
	c, err := wc.Dial(ctx, wc.Options{URL: server.URL, PrincipalID: linkWorkerID, Token: "token"})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	l := &connection{c: c, ops: make(chan struct{}, 1)}
	w := &worker{ctx: ctx, opts: Options{Clock: clk, IdleRelease: idle}, link: l, changed: make(chan struct{}),
		log: slog.New(slog.DiscardHandler), sessions: make(map[string]*session)}
	s := &session{w: w, id: linkSessionID, epoch: 1, ctx: ctx, keepaliveHold: true, wake: make(chan struct{}, 1)}
	w.sessions[s.id] = s
	done := make(chan struct{})
	var serveErr error
	go func() {
		serveErr = s.serve(&pb.SessionReply_Lease{Config: &pb.SessionConfig{Effort: "medium"}})
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		// The actor returns from serve when it closes the local CLI. Its
		// caller can report the release only once the link returns.
		wait.Recv(t, done)
		if serveErr != nil && !errors.Is(serveErr, context.Canceled) {
			t.Error(serveErr)
		}
	})
	wait.Recv(t, clk.checked)
	clk.Advance(2 * idle)
	disconnectedAt := clk.Fake.Now()
	if !w.disrupt(l, blip) {
		t.Fatal("disconnect failed")
	}
	if got, want := wait.Recv(t, clk.armed), disconnectedAt.Add(idle); !got.Equal(want) {
		t.Fatalf("idle deadline = %v, want %v", got, want)
	}
	select {
	case <-done:
		t.Fatalf("idle session exited before the disconnected deadline: %v", serveErr)
	default:
	}
	clk.Advance(idle)
	wait.Recv(t, done)
	if serveErr != nil {
		t.Fatal(serveErr)
	}
}

// quotaTurnClock holds each quarter of a one-second stream until the
// worker has seen the quota refusal.
type quotaTurnClock struct {
	clock.Real
	stream <-chan time.Time
}

func (c quotaTurnClock) After(delay time.Duration) <-chan time.Time {
	if delay == 250*time.Millisecond {
		return c.stream
	}
	return c.Real.After(delay)
}

func TestStorageFullDuringTurnReleasesAfterEnded(t *testing.T) {
	stream := make(chan time.Time)
	f := &fakeLink{inputs: []*input{userInput("first", "/fake slow 1")}, hints: make(chan *pb.WorkerEvent, 1)}
	server := httptest.NewServer(http.HandlerFunc(f.serve))
	defer server.Close()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{
			Credential:  credfile.File{ControlPlaneURL: server.URL, Role: credfile.RoleWorker, PrincipalID: linkWorkerID, Token: "token"},
			StreamDelay: time.Millisecond, Clock: quotaTurnClock{stream: stream}, Logger: slog.New(slog.DiscardHandler),
		})
	}()
	defer func() {
		cancel()
		if err := wait.Recv(t, done); err != nil && !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	}()
	wait.For(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.reports) == 1
	})
	f.mu.Lock()
	f.storageFull = true
	f.mu.Unlock()
	f.hints <- inputNudge()
	wait.For(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.refusedInputs != 0
	})
	close(stream)
	wait.For(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.releases) != 0
	})
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.reports) != 2 || f.reports[1].GetOutcome() != pb.TurnOutcome_TURN_OUTCOME_COMPLETED ||
		len(f.releases) != 1 || f.releases[0] != pb.ReleaseLease_REASON_RELEASED {
		t.Fatalf("reports = %v, release = %v", f.reports, f.releases)
	}
}
