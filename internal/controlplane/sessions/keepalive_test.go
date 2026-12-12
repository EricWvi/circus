package sessions_test

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

func setKeepalive(t *testing.T, f *fixture, id string, enabled bool) {
	t.Helper()
	now := ms(f)
	var before, after store.Session
	must(t, f.st.Tx(t.Context(), func(ctx context.Context, tx store.Ops) error {
		var err error
		before, err = tx.GetSession(ctx, id, now)
		if err != nil {
			return err
		}
		after, err = f.cfg.KeepaliveTiming.SetKeepalive(ctx, tx, before, enabled, now)
		return err
	}))
	sessions.PublishCache(f.bus, f.svc, before, after, now)
	f.svc.WakeKeepalive()
}

func TestKeepaliveHoldNudges(t *testing.T) {
	const reason = pb.WorkerEvent_Nudge_REASON_KEEPALIVE
	const limit = 10 * time.Second
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.KeepaliveTiming = sessions.KeepaliveTiming{TTL: time.Minute, Window: 20 * time.Second, Timeout: 4 * time.Second, Limit: limit}
	})
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	state := func(want bool) {
		t.Helper()
		got := call(t, c, wc.State("s1", epoch, pb.GetSessionState_SECTION_NONE)).GetState().GetState()
		if got == nil || got.GetKeepaliveHold() != want {
			t.Fatalf("session state %v, want keepalive hold %t", got, want)
		}
	}
	state(false)
	setKeepalive(t, f, "s1", true)
	nudge(t, ev, "s1", reason)

	// The pending hint follows the lease to its new connection until read.
	c = f.dial(0, "boot-a")
	ev = f.attach(c, 1)
	if !call2resume(t, c, "s1", epoch) {
		t.Fatal("resume")
	}
	nudge(t, ev, "s1", reason)
	state(true)
	f.settle()
	c = f.dial(0, "boot-a")
	ev = f.attach(c, 1)
	if !call2resume(t, c, "s1", epoch) {
		t.Fatal("resume after reading state")
	}
	f.svc.Wake("s1", pb.WorkerEvent_Nudge_REASON_INPUT)
	if n := nudge(t, ev, "s1", pb.WorkerEvent_Nudge_REASON_INPUT); hasReason(n, reason) {
		t.Fatalf("state read did not acknowledge keepalive: %v", n)
	}
	call(t, c, wc.TakeInputs("s1", epoch))
	setKeepalive(t, f, "s1", false)
	nudge(t, ev, "s1", reason)
	state(false)
	setKeepalive(t, f, "s1", true)
	nudge(t, ev, "s1", reason)
	state(true)

	// WAITING eventually reaches its limit even without a cache report.
	f.clk.Advance(limit)
	f.svc.WakeKeepalive()
	f.settle()
	nudge(t, ev, "s1", reason)
	state(false)
	if got := f.get("s1"); !got.Keepalive || got.Cache.State != store.CacheStopped {
		t.Fatalf("expected stopped keepalive with switch on: %+v", got.Cache)
	}
	f.input("s1", "restart", store.InputNormal)
	turn(t, c, "s1", epoch, 2)
	nudge(t, ev, "s1", reason)
	state(true)

	ids := []string{"s1"}
	must(t, sessions.ArchiveWithCacheEvents(t.Context(), f.st, f.bus, f.svc, ids, ms(f), func(ctx context.Context, tx store.Ops) error {
		return tx.SetSessionsArchived(ctx, f.user.ID, ids, true, ms(f))
	}))
	nudge(t, ev, "s1", reason)
	state(false)
}

func TestResumeNudgesKeepaliveAfterRestart(t *testing.T) {
	const reason = pb.WorkerEvent_Nudge_REASON_KEEPALIVE
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	setKeepalive(t, f, "s1", true)
	nudge(t, ev, "s1", reason)
	if state := call(t, c, wc.State("s1", epoch)).GetState().GetState(); !state.GetKeepaliveHold() {
		t.Fatalf("expected hold before disabling keepalive: %v", state)
	}
	setKeepalive(t, f, "s1", false)
	nudge(t, ev, "s1", reason)

	// The worker has not read the cleared hold. Restart loses the pending
	// reasons, so the first resume must raise KEEPALIVE from scratch.
	f.restart()
	<-c.Done()
	c = f.dial(0, "boot-a")
	ev = f.attach(c, 1)
	if !call2resume(t, c, "s1", epoch) {
		t.Fatal("resume after restart refused")
	}
	if n := firstNudge(t, ev, "s1"); !hasReason(n, reason) {
		t.Fatalf("first nudge after restart lacks KEEPALIVE: %v", n)
	}
	state := call(t, c, wc.State("s1", epoch)).GetState().GetState()
	if state == nil || state.GetKeepaliveHold() {
		t.Fatalf("expected cleared hold after resume: %v", state)
	}
}

func nextKeepalive(t *testing.T, ev wc.Events) *pb.WorkerEvent_Keepalive {
	t.Helper()
	for {
		if a := next(t, ev).GetKeepalive(); a != nil {
			return a
		}
	}
}

// cacheModel is the model cacheReport's request ran with, which a
// keepalive fork uses; the fixture sessions' model is "m".
const cacheModel = "effective-model"

func cacheReport(age time.Duration) *pb.ReportCache {
	return &pb.ReportCache{RequestStartedMsAgo: age.Milliseconds(), PrefixStable: true, ContextTokens: 45000, ProviderId: baseProvider, Model: cacheModel}
}

// offerCacheModel has provider id offer cacheModel beside "m" on the
// workers: a keepalive offer or lease needs the cache's model.
func (f *fixture) offerCacheModel(id string, workers ...int) {
	f.t.Helper()
	for _, w := range workers {
		f.workerModels(f.stored(id), w, "m", cacheModel)
	}
}

func acceptInitialInput(t *testing.T, c *wc.Client, epoch uint64) {
	t.Helper()
	in := call(t, c, wc.TakeInputs("s1", epoch)).GetInputs().GetInputs()
	if len(in) != 1 {
		t.Fatalf("initial inputs %v", in)
	}
	call(t, c, wc.Started("s1", epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	if r := call(t, c, wc.Ended("s1", epoch, 1, pb.TurnOutcome_TURN_OUTCOME_COMPLETED,
		&pb.ReportTurn_Persisted{InputIds: []string{in[0].GetInputId()}})); r.GetTurn() == nil {
		t.Fatalf("initial turn ended: %v", r)
	}
}

func TestKeepaliveReportsAndSwitch(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	must(t, f.st.SetSessionsRead(t.Context(), f.user.ID, []string{"s1"}, true))
	wantFenced(t, call(t, c, wc.Op("s1", epoch+1, cacheReport(3*time.Minute))), epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute-time.Second))), false)
	before := f.get("s1")
	if before.Keepalive || before.Cache.ExpiresAt != ms(f)+(2*time.Minute+time.Second).Milliseconds() || before.Cache.TTL != "" {
		t.Fatalf("cache reported with switch off: %+v", before.Cache)
	}
	setKeepalive(t, f, "s1", true)
	f.clk.Advance(time.Second - time.Millisecond)
	f.svc.WakeKeepalive()
	if s := f.get("s1"); s.Cache.State != store.CacheScheduled || s.Cache.NextAt != ms(f)+1 {
		t.Fatalf("before window: %+v", s.Cache)
	}
	f.clk.Advance(time.Millisecond)
	f.svc.WakeKeepalive()
	first := nextKeepalive(t, ev)
	if first.GetEpoch() != epoch || first.GetContextTokens() != 45000 ||
		first.GetTimeoutMs() != 45000 || first.GetStartWithinMs() != 74999 || first.GetModel() != cacheModel {
		t.Fatalf("first attempt %v", first)
	}
	setKeepalive(t, f, "s1", false)
	wantKeepaliveCancel(t, ev, first)
	setKeepalive(t, f, "s1", true)
	f.clk.Advance(time.Second)
	f.svc.WakeKeepalive()
	noKeepalive(t, ev)
	if s := f.get("s1"); s.Cache.Attempt.ID != first.GetAttemptId() || !s.Cache.Attempt.Obsolete {
		t.Fatalf("switch toggle lost the in-flight reservation: %+v", s.Cache)
	}
	report := &pb.ReportKeepalive{AttemptId: first.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_PREFIX_CHANGED}
	wantOk(t, call(t, c, wc.Op("s1", epoch, report)), false)
	wantOk(t, call(t, c, wc.Op("s1", epoch, report)), true)
	f.svc.WakeKeepalive()
	second := nextKeepalive(t, ev)
	if second.GetAttemptId() == first.GetAttemptId() {
		t.Fatal("reused attempt id")
	}
	must(t, f.st.SetSessionsArchived(t.Context(), f.user.ID, []string{"s1"}, true, ms(f)))
	f.svc.WakeKeepalive()
	wantKeepaliveCancel(t, ev, second)
	wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: second.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_OK})), false)
	after := f.get("s1")
	if after.Keepalive || after.Cache.State != "" || after.Cache.ExpiresAt != before.Cache.ExpiresAt ||
		after.LastActivityAt != before.LastActivityAt || after.Unread || after.LastEventSeq != before.LastEventSeq+2 ||
		after.Cache.Attempt.ID != "" {
		t.Fatalf("archive, stale reports or activity: before=%+v after=%+v", before.Cache, after)
	}
	page, err := f.st.ReadEvents(t.Context(), store.EventFilter{SessionID: "s1", AfterSeq: before.LastEventSeq, Limit: 10, MaxBytes: 4096})
	must(t, err)
	if len(page.Events) != 2 || page.Events[0].Kind != store.EventKindKeepalive || page.Events[1].Kind != store.EventKindKeepalive {
		t.Fatalf("attempt events %v", page.Events)
	}
}

func wantKeepaliveCancel(t *testing.T, ev wc.Events, a *pb.WorkerEvent_Keepalive) {
	t.Helper()
	for {
		if cancel := next(t, ev).GetKeepaliveCancel(); cancel != nil {
			if cancel.GetSessionId() != a.GetSessionId() || cancel.GetEpoch() != a.GetEpoch() || cancel.GetAttemptId() != a.GetAttemptId() {
				t.Fatalf("wrong cancellation: %v for %v", cancel, a)
			}
			return
		}
	}
}

func TestKeepaliveLeaseAndRestart(t *testing.T) {
	for _, name := range []string{"second worker", "control plane restart"} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t, func(cfg *sessions.Config) {
				cfg.KeepaliveTiming = sessions.KeepaliveTiming{TTL: 30 * time.Second, Window: 24 * time.Second, Timeout: 3 * time.Second, Limit: time.Hour}
			})
			old, ev, epoch := held(t, f)
			acceptInitialInput(t, old, epoch)
			wantOk(t, call(t, old, wc.Op("s1", epoch, cacheReport(6*time.Second))), false)
			setKeepalive(t, f, "s1", true)
			first := nextKeepalive(t, ev)
			deadline := ms(f) + first.GetStartWithinMs() + first.GetTimeoutMs() + 30000
			c := old
			if name == "control plane restart" {
				f.restart()
				c = f.dial(0, "boot-a")
				r, err := c.Resume(wait.Ctx(t), &pb.ResumeLeases_Held{SessionId: "s1", Epoch: epoch})
				must(t, err)
				if r.GetResumed() == nil {
					t.Fatalf("resume %v", r)
				}
				ev = f.attach(c, 1)
				wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: first.GetAttemptId()})), true)
			} else {
				wantOk(t, call(t, old, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)
				must(t, old.Close())
				f.released()
				c = f.dial(1, "boot-b")
				ev = f.attach(c, 1)
				f.input("s1", "new holder", store.InputNormal)
				offerTo(t, ev, "s1")
				epoch = acquire(t, c, "s1")
				if epoch == first.GetEpoch() {
					t.Fatal("the lease did not move to a new epoch")
				}
				acceptInitialInput(t, c, epoch)
			}
			// Report a new main-thread request whose window is already
			// open. The old expiry alone cannot mask an early dispatch.
			f.clk.Advance(time.Second)
			wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(6*time.Second))), false)
			noKeepalive(t, ev)
			if a := f.get("s1").Cache.Attempt; a.ID != first.GetAttemptId() || a.Deadline != deadline {
				t.Fatalf("lost attempt reservation: %+v, want deadline %d", a, deadline)
			}
			f.clk.Advance(time.Duration(deadline-ms(f)-1) * time.Millisecond)
			wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(6*time.Second))), false)
			noKeepalive(t, ev)
			f.clk.Advance(time.Millisecond)
			f.svc.WakeKeepalive()
			second := nextKeepalive(t, ev)
			if second.GetAttemptId() == first.GetAttemptId() || second.GetEpoch() != epoch {
				t.Fatalf("wrong attempt after occupancy expired: %v", second)
			}
		})
	}
}

func TestKeepaliveWaitingAndApproval(t *testing.T) {
	for _, approval := range []*pb.RequestApproval{
		{Kind: pb.ApprovalKind_APPROVAL_KIND_QUESTION, ToolUseId: "tu1", Tool: "AskUserQuestion",
			Display: "Which color?", InputJson: askInput},
		{Kind: pb.ApprovalKind_APPROVAL_KIND_TOOL, ToolUseId: "tu1", Tool: "Bash",
			Device: "desk", MatchKey: matchKey, Display: "ls"},
	} {
		t.Run(approval.GetTool(), func(t *testing.T) {
			f := newFixture(t)
			c, ev, epoch := held(t, f)
			acceptInitialInput(t, c, epoch)
			wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(5*time.Minute))), false)
			setKeepalive(t, f, "s1", true)
			if s := f.get("s1"); s.Cache.State != store.CacheWaiting || s.Cache.NextAt != 0 {
				t.Fatalf("expired cache should wait for a real turn: %+v", s.Cache)
			}
			noKeepalive(t, ev)
			in := f.input("s1", "run a tool", store.InputNormal)
			if r := call(t, c, wc.TakeInputs("s1", epoch)); len(r.GetInputs().GetInputs()) != 1 {
				t.Fatalf("input was not taken: %v", r)
			}
			call(t, c, wc.Started("s1", epoch, 2, pb.TurnOrigin_TURN_ORIGIN_INPUT))
			wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
			noKeepalive(t, ev)
			if r := call(t, c, wc.Op("s1", epoch, approval)); r.GetApproval() == nil {
				t.Fatalf("approval %v", r)
			}
			f.clk.Advance(time.Second)
			f.svc.WakeKeepalive()
			a := nextKeepalive(t, ev)
			if a.GetEpoch() != epoch {
				t.Fatalf("paused turn attempt %v", a)
			}
			wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_PREFIX_CHANGED})), false)
			f.clk.Advance(time.Second)
			call(t, c, wc.Ended("s1", epoch, 2, pb.TurnOutcome_TURN_OUTCOME_COMPLETED, &pb.ReportTurn_Persisted{InputIds: []string{in.InputID}}))
			if s := f.get("s1"); s.Cache.StopReason != "" || s.Cache.Until != ms(f)+(2*time.Hour).Milliseconds() {
				t.Fatalf("real turn did not reset stop reason and limit: %+v", s.Cache)
			}
		})
	}
}

func TestRemoteKeepaliveWithOfflineDevice(t *testing.T) {
	var online atomic.Bool
	online.Store(true)
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.DeviceAttached = func(string) bool { return online.Load() }
	})
	f.offerCacheModel(baseProvider, 0)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)
	online.Store(false)
	f.svc.DeviceLinksChanged(f.user.ID)
	setKeepalive(t, f, "s1", true)
	for {
		if offer := next(t, ev).GetOffer(); offer != nil {
			if offer.GetSessionId() != "s1" || !offer.GetKeepalive() {
				t.Fatalf("want a keepalive offer for the offline session, got %v", offer)
			}
			break
		}
	}
	newEpoch := acquire(t, c, "s1")
	if newEpoch <= epoch || !f.lease("s1").KeepaliveOnly {
		t.Fatalf("want a new keepalive-only lease, got %+v", f.lease("s1"))
	}
	if attempt := nextKeepalive(t, ev); attempt.GetEpoch() != newEpoch {
		t.Fatalf("keepalive attempt = %v, want epoch %d", attempt, newEpoch)
	}
}

// TestLocalKeepaliveStaysOnTheLocalWorker: a local session's keepalive
// fork goes to the worker local to its device, never to a newer
// connection of another machine's worker offering the cache's model.
func TestLocalKeepaliveStaysOnTheLocalWorker(t *testing.T) {
	f := newBareFixture(t)
	near := f.localWorker("keeper")
	p := f.provider(f.cfg.Secrets, baseProvider, 0, near, 0)
	f.offerCacheModel(p.ID, near, 0)
	keeper := f.dial(near, "keeper")
	events := f.attach(keeper, 1)
	f.localSession("s1", -1)
	f.input("s1", "warm the cache", store.InputNormal)
	offerTo(t, events, "s1")
	epoch := acquire(t, keeper, "s1")
	acceptInitialInput(t, keeper, epoch)
	wantOk(t, call(t, keeper, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	wantOk(t, call(t, keeper, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)

	// The newer connection would win if its worker were local.
	otherEvents := f.attach(f.dial(0, "other"), 1)
	setKeepalive(t, f, "s1", true)
	for {
		if offer := next(t, events).GetOffer(); offer != nil {
			if offer.GetSessionId() != "s1" || !offer.GetKeepalive() {
				t.Fatalf("want a keepalive offer, got %v", offer)
			}
			break
		}
	}
	newEpoch := acquire(t, keeper, "s1")
	if l := f.lease("s1"); newEpoch <= epoch || !l.KeepaliveOnly {
		t.Fatalf("want a new keepalive-only lease, got %+v", l)
	}
	noKeepalive(t, otherEvents)
}

func TestKeepaliveInputAdmission(t *testing.T) {
	f := newBareFixture(t)
	f.provider(f.cfg.Secrets, baseProvider, 1, 0, 1)
	f.offerCacheModel(baseProvider, 0)
	f.session("s1", 0)
	c := f.dial(0, "keeper")
	ev := f.attach(c, 1)
	f.input("s1", "warm the cache", store.InputNormal)
	offerTo(t, ev, "s1")
	epoch := acquire(t, c, "s1")
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)

	regular := f.dial(1, "regular")
	regularEvents := f.attach(regular, 1)
	f.session("s2", 1)
	f.input("s2", "occupy provider", store.InputNormal)
	offerTo(t, regularEvents, "s2")
	occupied := acquire(t, regular, "s2")

	setKeepalive(t, f, "s1", true)
	for {
		if offer := next(t, ev).GetOffer(); offer != nil {
			if !offer.GetKeepalive() {
				t.Fatalf("ordinary offer: %v", offer)
			}
			break
		}
	}
	epoch = acquire(t, c, "s1")
	a := nextKeepalive(t, ev)
	if r := call(t, c, wc.LaunchEnv("s1", epoch)); r.GetLaunchEnv() == nil || !f.lease("s1").KeepaliveOnly {
		t.Fatalf("fork environment changed lease kind: %v", r.GetRejected())
	}
	wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_CANCELED})), false)
	// A fresh retry has no Offer and must stay exempt at a full provider.
	epoch = acquire(t, c, "s1")
	if !f.lease("s1").KeepaliveOnly {
		t.Fatal("fresh acquisition converted the lease")
	}
	if r := call(t, c, wc.LaunchEnv("s1", epoch)); r.GetLaunchEnv() == nil || !f.lease("s1").KeepaliveOnly {
		t.Fatalf("environment without an outstanding attempt changed lease kind: %v", r.GetRejected())
	}
	in := f.input("s1", "real work", store.InputNormal)
	wantRejected(t, call(t, c, wc.TakeInputs("s1", epoch)), pb.SessionReply_Rejected_CODE_PROVIDER_FULL)
	if !f.lease("s1").KeepaliveOnly {
		t.Fatal("refused input converted the lease")
	}
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)
	if s := f.get("s1"); s.State != store.SessionQueued {
		t.Fatalf("input did not remain queued: %v", s.State)
	}
	wantOk(t, call(t, regular, wc.Release("s2", occupied, pb.ReleaseLease_REASON_IDLE)), false)
	offerTo(t, ev, "s1")
	epoch = acquire(t, c, "s1")
	got := call(t, c, wc.TakeInputs("s1", epoch)).GetInputs().GetInputs()
	if len(got) != 1 || got[0].GetInputId() != in.InputID || f.lease("s1").KeepaliveOnly {
		t.Fatalf("real input was not reoffered: %v", got)
	}
}

func TestKeepaliveProviderUnavailable(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute-time.Second))), false)
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)
	must(t, c.Close())
	f.released()
	setKeepalive(t, f, "s1", true)
	f.clk.Advance(76 * time.Second)
	f.svc.WakeKeepalive()
	wait.For(t, func() bool { return f.get("s1").Cache.State == store.CacheStopped })
	if got := f.get("s1"); got.Cache.StopReason != store.CacheProviderUnavailable || !got.Keepalive {
		t.Fatalf("unavailable provider: %+v", got.Cache)
	}
}

func noKeepalive(t *testing.T, ev wc.Events) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	for {
		h, err := ev.Next(ctx)
		if err != nil {
			return
		}
		if a := h.GetKeepalive(); a != nil || h.GetOffer().GetKeepalive() {
			t.Fatalf("unexpected keepalive hint: %v", h)
		}
	}
}

func TestKeepaliveColdAndAutoArchiveEligibility(t *testing.T) {
	f := newFixture(t)
	f.offerCacheModel(baseProvider, 0)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)
	must(t, f.st.SetSessionsRead(t.Context(), f.user.ID, []string{"s1"}, true))
	before := f.get("s1")
	setKeepalive(t, f, "s1", true)
	for {
		if offer := next(t, ev).GetOffer(); offer != nil {
			if !offer.GetKeepalive() || offer.GetSessionId() != "s1" {
				t.Fatalf("expected keepalive-only offer: %v", offer)
			}
			break
		}
	}
	keeperEpoch := acquire(t, c, "s1")
	attempt := nextKeepalive(t, ev)
	cold, err := f.st.ListColdCandidates(t.Context(), store.StorageActive, before.LastActivityAt, nil, 10)
	must(t, err)
	if len(cold) != 1 || cold[0].ID != "s1" || cold[0].LeaseEpoch != int64(epoch) {
		t.Fatalf("keepalive-only binding altered cold-storage eligibility: %+v", cold)
	}
	wantOk(t, call(t, c, wc.Op("s1", keeperEpoch, &pb.ReportKeepalive{
		AttemptId: attempt.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_OK, CacheReadTokens: attempt.GetContextTokens(),
	})), false)
	archiveAt := ms(f) + (15 * 24 * time.Hour).Milliseconds()
	candidates, err := f.st.ListAutoArchiveCandidates(t.Context(), f.user.ID, archiveAt, nil)
	must(t, err)
	if len(candidates) != 1 || candidates[0].ID != "s1" || candidates[0].LastActivityAt != before.LastActivityAt {
		t.Fatalf("keepalive altered auto-archive eligibility: %+v", candidates)
	}
	ids := []string{"s1"}
	must(t, sessions.ArchiveWithCacheEvents(t.Context(), f.st, f.bus, f.svc, ids, archiveAt, func(ctx context.Context, tx store.Ops) error {
		return tx.AutoArchiveSessions(ctx, f.user.ID, archiveAt, ids)
	}))
	after := f.get("s1")
	if after.ArchivedAt != archiveAt || after.Keepalive {
		t.Fatalf("auto-archive did not clear keepalive: %+v", after)
	}
	events := f.bus.live()
	if last := events[len(events)-1]; last.GetKind() != pb.SessionEvent_KIND_CACHE || !last.GetEphemeral() || last.GetTsUnixMs() != archiveAt {
		t.Fatalf("auto-archive cache event: %v", last)
	}
}

func TestKeepaliveReportMetadata(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	main := cacheReport(50 * time.Minute)
	main.Ttl = pb.CacheTtl_CACHE_TTL_1H
	main.PrefixStable = false
	wantOk(t, call(t, c, wc.Op("s1", epoch, main)), false)
	if sessions.ProtoCache(f.get("s1").Cache).GetPrefixStable() {
		t.Fatal("unstable prefix shown as stable")
	}
	main.Ttl = pb.CacheTtl_CACHE_TTL_UNSPECIFIED
	main.PrefixStable = true
	wantOk(t, call(t, c, wc.Op("s1", epoch, main)), false)
	cache := f.get("s1").Cache
	if cache.TTL != store.Cache1h || cache.ExpiresAt != ms(f)+(10*time.Minute).Milliseconds() {
		t.Fatalf("unknown TTL replaced the last known tier: %+v", cache)
	}
	if !sessions.ProtoCache(cache).GetPrefixStable() {
		t.Fatal("stable prefix missing from SessionCache")
	}
	var live struct {
		PrefixStable bool `json:"prefix_stable"`
	}
	events := f.bus.live()
	must(t, json.Unmarshal([]byte(events[len(events)-1].GetPayloadJson()), &live))
	if !live.PrefixStable {
		t.Fatal("stable prefix missing from KIND_CACHE")
	}
	setKeepalive(t, f, "s1", true)
	a := nextKeepalive(t, ev)
	if a.GetModel() != main.GetModel() {
		t.Fatalf("fork model %q, want %q", a.GetModel(), main.GetModel())
	}
	wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_OK})), false)
	refreshed := f.get("s1").Cache
	wantOk(t, call(t, c, wc.Op("s1", epoch, main)), false)
	if got := f.get("s1").Cache; got != refreshed || got.ExpiresAt != ms(f)+time.Hour.Milliseconds() {
		t.Fatalf("stale report rolled back refresh: %+v", got)
	}
}

func TestKeepaliveEarlierCacheReport(t *testing.T) {
	f := newFixture(t)
	c, _, epoch := held(t, f)
	first := cacheReport(0)
	first.PrefixStable = false
	wantOk(t, call(t, c, wc.Op("s1", epoch, first)), false)
	started := f.get("s1").Cache.StartedAt

	f.clk.Advance(10 * time.Second)
	report := cacheReport(10*time.Second + 5*time.Millisecond)
	report.Ttl = pb.CacheTtl_CACHE_TTL_1H
	report.Model = "updated-model"
	report.ContextTokens = 46000
	wantOk(t, call(t, c, wc.Op("s1", epoch, report)), false)
	cache := f.get("s1").Cache
	if cache.TTL != store.Cache1h || !cache.PrefixStable || cache.Model != report.Model || cache.ContextTokens != report.ContextTokens {
		t.Fatalf("re-report did not update cache metadata: %+v", cache)
	}
	if cache.StartedAt != started || cache.ExpiresAt != started+time.Hour.Milliseconds() {
		t.Fatalf("re-report extended the TTL from the wrong start: %+v", cache)
	}

	report.Ttl = pb.CacheTtl_CACHE_TTL_5M
	wantOk(t, call(t, c, wc.Op("s1", epoch, report)), false)
	if got := f.get("s1").Cache; got.TTL != store.Cache5m || got.StartedAt != started || got.ExpiresAt != cache.ExpiresAt {
		t.Fatalf("shorter TTL re-report rolled back the expiry or lost the tier: %+v", got)
	}
}

func TestKeepaliveAttemptCap(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	setKeepalive(t, f, "s1", true)
	for i := 1; i <= 3; i++ {
		a := nextKeepalive(t, ev)
		wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_FAILED})), false)
		cache := f.get("s1").Cache
		if i == 3 {
			if cache.State != store.CacheStopped || cache.StopReason != store.CacheMissed {
				t.Fatalf("third failure did not stop keepalive: %+v", cache)
			}
			break
		}
		if cache.NextAt != ms(f)+10000 {
			t.Fatalf("failed attempt did not back off: %+v", cache)
		}
		f.clk.Advance(10*time.Second - time.Millisecond)
		f.svc.WakeKeepalive()
		noKeepalive(t, ev)
		f.clk.Advance(time.Millisecond)
		f.svc.WakeKeepalive()
	}
	f.clk.Advance(10 * time.Second)
	f.svc.WakeKeepalive()
	noKeepalive(t, ev)

	setKeepalive(t, f, "s1", false)
	setKeepalive(t, f, "s1", true)
	if cache := f.get("s1").Cache; cache.Attempts > 1 || cache.RetryAt != 0 || cache.State == store.CacheStopped {
		t.Fatalf("re-enabling did not reset the attempt budget: %+v", cache)
	}
	a := nextKeepalive(t, ev)
	wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_FAILED})), false)
	if cache := f.get("s1").Cache; cache.Attempts != 1 || cache.State != store.CacheScheduled {
		t.Fatalf("first failure after re-enabling did not leave room for retries: %+v", cache)
	}
}

func TestKeepaliveDeleteCancels(t *testing.T) {
	f := newFixture(t)
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	setKeepalive(t, f, "s1", true)
	a := nextKeepalive(t, ev)
	must(t, f.st.MarkSessionDeleting(t.Context(), "s1", ms(f)))
	f.svc.WakeKeepalive()
	wantKeepaliveCancel(t, ev, a)
	wantOk(t, call(t, c, wc.Op("s1", epoch, &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_CANCELED})), false)
}

type cacheWrites struct {
	store.Store
	writes   atomic.Int64
	failNext atomic.Bool
}

type cacheWriteOps struct {
	store.Ops
	probe *cacheWrites
}

func (s *cacheWrites) Tx(ctx context.Context, f func(context.Context, store.Ops) error) error {
	return s.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		return f(ctx, cacheWriteOps{tx, s})
	})
}

func (o cacheWriteOps) SaveSessionCache(ctx context.Context, id string, enabled bool, cache store.SessionCache) error {
	o.probe.writes.Add(1)
	if o.probe.failNext.Swap(false) {
		return store.ErrBusy
	}
	return o.Ops.SaveSessionCache(ctx, id, enabled, cache)
}

func TestKeepaliveWriteAndReportRetry(t *testing.T) {
	probe := &cacheWrites{}
	f := newFixture(t, func(cfg *sessions.Config) { probe.Store, cfg.Store = cfg.Store, probe })
	c, ev, epoch := held(t, f)
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	setKeepalive(t, f, "s1", true)
	a := nextKeepalive(t, ev)
	writes := probe.writes.Load()
	f.clk.Advance(time.Second)
	f.svc.WakeKeepalive()
	noKeepalive(t, ev)
	if got := probe.writes.Load(); got != writes {
		t.Fatalf("in-flight poll wrote session cache: %d -> %d", writes, got)
	}
	seq := f.get("s1").LastEventSeq
	probe.failNext.Store(true)
	r := &pb.ReportKeepalive{AttemptId: a.GetAttemptId(), Outcome: pb.ReportKeepalive_OUTCOME_OK}
	wantRejected(t, call(t, c, wc.Op("s1", epoch, r)), pb.SessionReply_Rejected_CODE_STORE_UNAVAILABLE)
	if s := f.get("s1"); s.Cache.Attempt.ID != a.GetAttemptId() || s.LastEventSeq != seq {
		t.Fatalf("failed write changed the reservation or committed an event: %+v", s.Cache)
	}
	wantOk(t, call(t, c, wc.Op("s1", epoch, r)), false)
	wantOk(t, call(t, c, wc.Op("s1", epoch, r)), true)
	if s := f.get("s1"); s.LastEventSeq != seq+1 || s.Cache.Attempt.ID != "" {
		t.Fatalf("retried report did not commit exactly once: %+v", s.Cache)
	}
}

func TestKeepaliveQuotaChecks(t *testing.T) {
	for _, staleOffer := range []bool{false, true} {
		name := "suppresses new offer"
		if staleOffer {
			name = "rejects stale offer"
		}
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.offerCacheModel(baseProvider, 0)
			c, ev, epoch := held(t, f)
			acceptInitialInput(t, c, epoch)
			wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
			wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)
			exhaust := func() {
				f.putUsage(baseProvider, store.UsageWindow{Name: "model_effective", ModelScoped: true, ModelMatch: cacheModel, Utilization: 1, ResetsAt: ms(f) + time.Hour.Milliseconds()})
			}
			if !staleOffer {
				exhaust()
			}
			setKeepalive(t, f, "s1", true)
			if staleOffer {
				for {
					if o := next(t, ev).GetOffer(); o != nil && o.GetKeepalive() {
						break
					}
				}
				exhaust()
				wantRejected(t, call(t, c, wc.Acquire("s1", true)), pb.SessionReply_Rejected_CODE_PROVIDER_EXHAUSTED)
				if got := f.lease("s1"); got.WorkerID != "" || got.Epoch != int64(epoch) {
					t.Fatalf("stale keepalive offer created a lease: %+v", got)
				}
			} else {
				noKeepalive(t, ev)
				f.clk.Advance(76 * time.Second)
				f.svc.WakeKeepalive()
				wait.For(t, func() bool { return f.get("s1").Cache.State == store.CacheStopped })
				if got := f.get("s1").Cache; got.HadWorker || got.StopReason != store.CacheProviderUnavailable {
					t.Fatalf("quota-blocked keepalive dispatched: %+v", got)
				}
			}
		})
	}
}

// TestKeepaliveOffersTheCacheModel: the only candidate's provider offers
// the cache's model but no longer the session's current one; it still gets
// the keepalive offer, acquires the keepalive-only lease and runs the
// attempt with the cache's model.
func TestKeepaliveOffersTheCacheModel(t *testing.T) {
	f := newBareFixture(t)
	p := f.provider(f.cfg.Secrets, baseProvider, 0, 0)
	f.offerCacheModel(p.ID, 0)
	f.session("s1", -1)
	c := f.dial(0, "keeper")
	ev := f.attach(c, 1)
	f.input("s1", "warm the cache", store.InputNormal)
	offerTo(t, ev, "s1")
	epoch := acquire(t, c, "s1")
	acceptInitialInput(t, c, epoch)
	wantOk(t, call(t, c, wc.Op("s1", epoch, cacheReport(3*time.Minute))), false)
	wantOk(t, call(t, c, wc.Release("s1", epoch, pb.ReleaseLease_REASON_IDLE)), false)

	f.workerModels(f.stored(p.ID), 0, cacheModel)
	if s := f.get("s1"); s.Model == cacheModel || f.stored(p.ID).OffersOn(f.workers[0].Identity.ID, s.Model, s.Effort) {
		t.Fatalf("the provider still offers the session's model %q", s.Model)
	}
	setKeepalive(t, f, "s1", true)
	for {
		if offer := next(t, ev).GetOffer(); offer != nil {
			if offer.GetSessionId() != "s1" || !offer.GetKeepalive() {
				t.Fatalf("want a keepalive offer, got %v", offer)
			}
			break
		}
	}
	newEpoch := acquire(t, c, "s1")
	if l := f.lease("s1"); newEpoch <= epoch || !l.KeepaliveOnly || l.ProviderID != p.ID {
		t.Fatalf("want a keepalive-only lease under %s, got %+v", p.ID, l)
	}
	if a := nextKeepalive(t, ev); a.GetEpoch() != newEpoch || a.GetModel() != cacheModel {
		t.Fatalf("keepalive attempt = %v, want epoch %d with %s", a, newEpoch, cacheModel)
	}
}
