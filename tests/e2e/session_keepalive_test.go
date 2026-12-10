//go:build e2e && linux

package e2e

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"google.golang.org/protobuf/proto"
)

func TestSessionKeepalive(t *testing.T) {
	start := func(t *testing.T, delay time.Duration, outcome pb.ReportKeepalive_Outcome) (*harness, *sessionBrowser, <-chan *pb.WorkerEvent_Keepalive) {
		t.Helper()
		h := newHarnessWithEnv(t, true, []string{"CIRCUS_E2E_KEEPALIVE_TIMING=13s,10s,4s,9s"})
		api, project := browserSessionAPI(t, h)
		ctx, cancel := context.WithCancel(t.Context())
		started := make(chan *pb.WorkerEvent_Keepalive, 16)
		done := make(chan error, 1)
		go func() {
			done <- fakeworker.Run(ctx, fakeworker.Options{
				Credential: h.worker, MaxSessions: 1, StreamDelay: 5 * time.Millisecond,
				IdleRelease: 150 * time.Millisecond, KeepaliveDelay: delay, KeepaliveOutcome: outcome,
				KeepaliveStarted: func(a *pb.WorkerEvent_Keepalive) {
					select {
					case started <- a:
					default:
					}
				},
				Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
			})
		}()
		t.Cleanup(func() {
			cancel()
			if err := testwait.Recv(t, done); !errors.Is(err, context.Canceled) {
				t.Errorf("fake worker exited: %v", err)
			}
		})
		s := openFakeSession(t, api, project)
		for i, text := range []string{"prepare the cache", "stabilize the prefix"} {
			s.send(text, pb.InputPriority_INPUT_PRIORITY_NORMAL)
			// The initial offer may still be outstanding. Wait for the
			// corresponding real turn and the lease's idle release.
			testwait.For(t, func() bool {
				got := testKeepaliveSession(t, s)
				want := uint64(i + 1)
				return got.GetState() == pb.Session_STATE_IDLE && got.GetTurnCount() == want &&
					!testKeepaliveLease(t, h, s).Live(time.Now().UnixMilli())
			})
		}
		return h, s, started
	}

	t.Run("refresh release limit and archive", func(t *testing.T) {
		h, s, started := start(t, 400*time.Millisecond, pb.ReportKeepalive_OUTCOME_OK)
		_, err := s.api.SetSessionsRead(s.ctx, connect.NewRequest(&pb.SetSessionsReadRequest{SessionIds: []string{s.id}, Read: true}))
		must(t, err)
		before := testKeepaliveSession(t, s)
		if before.GetKeepalive() || before.GetCache().GetTtl() != pb.CacheTtl_CACHE_TTL_5M || before.GetCache().GetExpiresAtUnixMs() == 0 {
			t.Fatalf("cache before enabling: %v", before)
		}
		oldEpoch := testKeepaliveLease(t, h, s).Epoch
		w := watchKeepalive(t, h, s)
		w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		on := testSwitchKeepalive(t, s, true)
		if !on.GetKeepalive() || on.GetCache().GetKeepaliveUntilUnixMs() == 0 {
			t.Fatalf("enable response: %v", on)
		}
		live := w.until(contains(pb.SessionEvent_KIND_CACHE, `"keepalive":true`))
		if !live.GetEphemeral() || live.GetSeq() != 0 ||
			eventString(t, live, "expires_at_unix_ms") != strconv.FormatInt(before.GetCache().GetExpiresAtUnixMs(), 10) {
			t.Fatalf("cache event %v", live)
		}
		a := testwait.Recv(t, started)
		if a.GetEpoch() <= uint64(oldEpoch) {
			t.Fatalf("unleased session did not get a fresh epoch: %v", a)
		}
		attempt := w.until(durableContains(pb.SessionEvent_KIND_KEEPALIVE, `"outcome":"ok"`))
		if attempt.GetSeq() == 0 || attempt.GetEphemeral() {
			t.Fatalf("attempt is not durable: %v", attempt)
		}
		refreshed := testKeepaliveSession(t, s)
		if refreshed.GetCache().GetExpiresAtUnixMs() <= before.GetCache().GetExpiresAtUnixMs() ||
			refreshed.GetLastActivityAtUnixMs() != before.GetLastActivityAtUnixMs() || refreshed.GetUnread() ||
			refreshed.GetTurnCount() != before.GetTurnCount() {
			t.Fatalf("unexpected session after keepalive: %v", refreshed)
		}
		testwait.For(t, func() bool {
			l := testKeepaliveLease(t, h, s)
			return uint64(l.Epoch) == a.GetEpoch() && l.WorkerID == ""
		})
		w.until(contains(pb.SessionEvent_KIND_CACHE, `"stop_reason":"limit"`))
		stopped := testKeepaliveSession(t, s)
		if !stopped.GetKeepalive() || stopped.GetCache().GetKeepaliveState() != pb.KeepaliveState_KEEPALIVE_STATE_STOPPED ||
			stopped.GetCache().GetStopReason() != pb.KeepaliveStopReason_KEEPALIVE_STOP_REASON_LIMIT {
			t.Fatalf("expected limit stop: %v", stopped)
		}
		_, err = s.api.SetSessionsArchived(s.ctx, connect.NewRequest(&pb.SetSessionsArchivedRequest{SessionIds: []string{s.id}, Archived: true}))
		must(t, err)
		w.until(contains(pb.SessionEvent_KIND_CACHE, `"keepalive":false`))
		archived := testKeepaliveSession(t, s)
		if archived.GetArchivedAtUnixMs() == 0 || archived.GetKeepalive() || archived.GetCache().GetKeepaliveUntilUnixMs() != 0 {
			t.Fatalf("archive did not clear keepalive: %v", archived)
		}
		_, err = s.api.UpdateSession(s.ctx, connect.NewRequest(&pb.UpdateSessionRequest{SessionId: s.id, Keepalive: proto.Bool(true)}))
		if connect.CodeOf(err) != connect.CodeFailedPrecondition {
			t.Fatalf("enabling keepalive when archived: %v", err)
		}
	})

	t.Run("input and switch cancel attempts", func(t *testing.T) {
		h, s, started := start(t, 3*time.Second, pb.ReportKeepalive_OUTCOME_OK)
		w := watchKeepalive(t, h, s)
		w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		on := testSwitchKeepalive(t, s, true)
		a := testwait.Recv(t, started)
		l := testKeepaliveLease(t, h, s)
		if !l.KeepaliveOnly || uint64(l.Epoch) != a.GetEpoch() || a.GetModel() == "" {
			t.Fatalf("fork lease %+v, attempt %v", l, a)
		}
		s.send("real input during the attempt", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		canceled := w.until(durableContains(pb.SessionEvent_KIND_KEEPALIVE, `"outcome":"canceled"`))
		result := w.until(durableContains(pb.SessionEvent_KIND_RESULT, "real input during the attempt"))
		if canceled.GetSeq() >= result.GetSeq() {
			t.Fatalf("turn ran before the canceled attempt ended: %v, %v", canceled, result)
		}
		after := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		if after.GetTurnCount() != 3 || after.GetCache().GetKeepaliveUntilUnixMs() <= on.GetCache().GetKeepaliveUntilUnixMs() {
			t.Fatalf("real input did not run normally: %v", after)
		}

		testwait.Recv(t, started)
		testSwitchKeepalive(t, s, false)
		w.until(durableContains(pb.SessionEvent_KIND_KEEPALIVE, `"outcome":"canceled"`))
		off := testKeepaliveSession(t, s)
		if off.GetKeepalive() || off.GetCache().GetExpiresAtUnixMs() != after.GetCache().GetExpiresAtUnixMs() {
			t.Fatalf("canceled fork changed the switched-off cache: %v", off)
		}
	})

	t.Run("changed prefix stops", func(t *testing.T) {
		h, s, _ := start(t, 0, pb.ReportKeepalive_OUTCOME_PREFIX_CHANGED)
		before := testKeepaliveSession(t, s)
		w := watchKeepalive(t, h, s)
		w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		testSwitchKeepalive(t, s, true)
		w.until(durableContains(pb.SessionEvent_KIND_KEEPALIVE, `"outcome":"prefix_changed"`))
		after := testKeepaliveSession(t, s)
		if !after.GetKeepalive() || after.GetCache().GetKeepaliveState() != pb.KeepaliveState_KEEPALIVE_STATE_STOPPED ||
			after.GetCache().GetStopReason() != pb.KeepaliveStopReason_KEEPALIVE_STOP_REASON_PREFIX_CHANGED ||
			after.GetCache().GetExpiresAtUnixMs() != before.GetCache().GetExpiresAtUnixMs() {
			t.Fatalf("prefix mismatch: %v", after)
		}
	})
}

func TestKeepaliveIdleRelease(t *testing.T) {
	const idle = 1500 * time.Millisecond
	h := newHarness(t)
	api, project := browserSessionAPI(t, h)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(ctx, fakeworker.Options{
			Credential: h.worker, MaxSessions: 2, IdleRelease: idle, StreamDelay: 5 * time.Millisecond,
			Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
	}()
	t.Cleanup(func() {
		cancel()
		if err := testwait.Recv(t, done); !errors.Is(err, context.Canceled) {
			t.Errorf("fake worker exited: %v", err)
		}
	})

	held := openFakeSession(t, api, project)
	testSwitchKeepalive(t, held, true)
	held.send("keep the CLI", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	held.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	original := testKeepaliveLease(t, h, held)
	if !original.Live(time.Now().UnixMilli()) || original.KeepaliveOnly {
		t.Fatalf("keepalive session after its turn: %+v", original)
	}

	plain := openFakeSession(t, api, project)
	plain.send("release the CLI", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	plain.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	testwait.For(t, func() bool { return testKeepaliveLease(t, h, plain).WorkerID == "" })
	if l := testKeepaliveLease(t, h, held); l.WorkerID != original.WorkerID || l.Epoch != original.Epoch {
		t.Fatalf("keepalive session lost its lease after the idle interval: %+v", l)
	}

	offAt := time.Now()
	testSwitchKeepalive(t, held, false)
	testwait.For(t, func() bool { return testKeepaliveLease(t, h, held).WorkerID == "" })
	if elapsed := time.Since(offAt); elapsed < idle {
		t.Fatalf("lease released %v after switching off keepalive, want at least %v", elapsed, idle)
	}
}

func TestKeepaliveProviderPressure(t *testing.T) {
	w := newProviderWorld(t)
	capped := apiProvider("capped", pb.Provider_ApiEndpoint_SCHEME_X_API_KEY, "sk-fake-capped")
	capped.MaxSessions = 2
	w.provider(t, capped, "alpha")
	w.run(t, "alpha", time.Hour)

	held := w.session(t, fakeworker.SonnetModel, "")
	testSwitchKeepalive(t, held, true)
	held.send("oldest idle session", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	held.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	plain := w.session(t, fakeworker.SonnetModel, "")
	plain.send("newer idle session", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	plain.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	heldLease, plainLease := testKeepaliveLease(t, w.h, held), testKeepaliveLease(t, w.h, plain)
	if heldLease.WorkerID == "" || heldLease.ProviderID == "" || plainLease.WorkerID != heldLease.WorkerID || plainLease.ProviderID != heldLease.ProviderID {
		t.Fatalf("expected two idle leases on the capped provider: %+v, %+v", heldLease, plainLease)
	}

	third := w.session(t, fakeworker.SonnetModel, "")
	testSwitchKeepalive(t, third, true)
	third.send("needs the provider slot", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	third.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if l := testKeepaliveLease(t, w.h, plain); l.WorkerID != "" || l.Epoch != plainLease.Epoch {
		t.Fatalf("the idle lease without keepalive was not released: %+v", l)
	}
	if l := testKeepaliveLease(t, w.h, held); l.WorkerID != heldLease.WorkerID || l.Epoch != heldLease.Epoch {
		t.Fatalf("keepalive lease was released first: %+v", l)
	}

	// Once both idle leases are held, capacity pressure can still free one.
	fourth := w.session(t, fakeworker.SonnetModel, "")
	fourth.send("needs a slot even while both leases are held", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	fourth.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	if l := testKeepaliveLease(t, w.h, held); l.WorkerID != "" || l.Epoch != heldLease.Epoch {
		t.Fatalf("oldest keepalive lease was not released under pressure: %+v", l)
	}
}

func testKeepaliveSession(t *testing.T, s *sessionBrowser) *pb.Session {
	t.Helper()
	r, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	must(t, err)
	return r.Msg
}

func testKeepaliveLease(t *testing.T, h *harness, s *sessionBrowser) store.Lease {
	t.Helper()
	l, err := h.st.GetLease(s.ctx, s.id)
	must(t, err)
	return l
}

func testSwitchKeepalive(t *testing.T, s *sessionBrowser, on bool) *pb.Session {
	t.Helper()
	r, err := s.api.UpdateSession(s.ctx, connect.NewRequest(&pb.UpdateSessionRequest{SessionId: s.id, Keepalive: proto.Bool(on)}))
	must(t, err)
	return r.Msg
}

func watchKeepalive(t *testing.T, h *harness, s *sessionBrowser) *sessionWatch {
	t.Helper()
	sess, err := h.st.GetSession(s.ctx, s.id, time.Now().UnixMilli())
	must(t, err)
	return s.watch(uint64(sess.LastEventSeq))
}
