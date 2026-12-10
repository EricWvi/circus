package sessions_test

import (
	"strconv"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

const quotaExhausted = pb.QueueReason_QUEUE_REASON_QUOTA_EXHAUSTED

func (f *fixture) putUsage(id string, windows ...store.UsageWindow) {
	f.t.Helper()
	stored, err := f.st.SetProviderUsage(f.t.Context(), id, store.ProviderUsage{ObservedAt: ms(f), Windows: windows})
	must(f.t, err)
	if !stored {
		f.t.Fatal("usage was not stored")
	}
}

func TestQuotaQueueResetScanKeepsHeldLease(t *testing.T) {
	f := newFixture(t)
	other := f.provider(f.cfg.Secrets, "other", 0, 1)
	c0, c1 := f.dial(0, "first"), f.dial(1, "second")
	ev0, ev1 := f.attach(c0, 2), f.attach(c1, 2)
	f.session("held", 0)
	f.input("held", "1", store.InputNormal)
	offerTo(t, ev0, "held")
	epoch := acquire(t, c0, "held")
	prior := f.lease("held")

	start := ms(f)
	f.putUsage(baseProvider,
		store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: start + 10_000},
		store.UsageWindow{Name: "seven_day", Status: store.UsageRejected, ResetsAt: start + 60_000})
	f.putUsage(other.ID, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: start + 16_000})
	f.session("queued", -1)
	f.input("queued", "1", store.InputNormal)
	assertQueue := func(at int64) {
		t.Helper()
		wait.For(t, func() bool {
			r, reset := f.svc.QueueStatus("queued")
			return r == quotaExhausted && reset == at
		})
		want := `{"queue_reason":"quota_exhausted","resets_at_unix_ms":"` + strconv.FormatInt(at, 10) + `"}`
		for _, e := range f.bus.live() {
			if e.GetKind() == pb.SessionEvent_KIND_QUEUE && e.GetPayloadJson() == want {
				return
			}
		}
		t.Fatalf("missing queue event %s", want)
	}
	assertQueue(start + 16_000)
	f.putUsage(other.ID, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: start + 20_000})
	f.svc.ProvidersChanged(f.user.ID)
	assertQueue(start + 20_000)
	if got := f.lease("held"); got != prior {
		t.Fatalf("held lease changed after quota report: %+v, want %+v", got, prior)
	}
	if got := call(t, c0, wc.State("held", epoch)); got.GetState() == nil {
		t.Fatalf("held lease was fenced: %v", got)
	}
	f.clk.Advance(sessions.ScheduleInterval)
	offerTo(t, ev1, "queued")
	acquire(t, c1, "queued")
	if r, at := f.svc.QueueStatus("queued"); r != 0 || at != 0 {
		t.Fatalf("queue after acquisition = %v, %d", r, at)
	}
}

func TestQuotaModelScope(t *testing.T) {
	f := newFixture(t)
	other := f.provider(f.cfg.Secrets, "other", 0, 1)
	for i, p := range []store.Provider{f.stored(baseProvider), other} {
		f.workerModels(p, i, "m", "claude-fable")
	}
	c1 := f.dial(1, "unlimited")
	ev1 := f.attach(c1, 2)
	c0 := f.dial(0, "scoped")
	ev0 := f.attach(c0, 2)
	f.putUsage(baseProvider, store.UsageWindow{
		Name: "model_fable", ModelScoped: true, ModelMatch: "fable", Utilization: 1, ResetsAt: ms(f) + 3600_000,
	})
	f.session("other-model", -1)
	f.input("other-model", "go", store.InputNormal)
	offerTo(t, ev0, "other-model")
	acquire(t, c0, "other-model")
	f.session("scoped-model", -1)
	f.setModel("scoped-model", "claude-fable")
	offerTo(t, ev1, "scoped-model")
	acquire(t, c1, "scoped-model")
}

func TestQuotaPreferenceTiers(t *testing.T) {
	for _, tc := range []struct {
		name    string
		use     [2]float64
		scored  [2]bool
		windows [2]bool
		load    [2]bool
		want    int
	}{
		{name: "scored before unscorable despite load", use: [2]float64{0.5, 0.1}, scored: [2]bool{true, false}, windows: [2]bool{true, true}, load: [2]bool{true, false}},
		{name: "unscorable before no windows despite load", windows: [2]bool{true, false}, load: [2]bool{true, false}},
		{name: "score before load", use: [2]float64{0.1, 0.5}, scored: [2]bool{true, true}, windows: [2]bool{true, true}, load: [2]bool{true, false}},
		{name: "equal scores prefer less load", use: [2]float64{0.5, 0.5}, scored: [2]bool{true, true}, windows: [2]bool{true, true}, load: [2]bool{false, true}},
		{name: "equal load prefers latest connection", windows: [2]bool{true, true}, want: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			ids := []string{baseProvider, f.provider(f.cfg.Secrets, "other", 0, 1).ID}
			clients := []*wc.Client{f.dial(0, "first"), f.dial(1, "second")}
			events := []wc.Events{f.attach(clients[0], 2), f.attach(clients[1], 2)}
			for i, loaded := range tc.load {
				if loaded {
					f.session("load", i)
					f.input("load", "go", store.InputNormal)
					offerTo(t, events[i], "load")
					acquire(t, clients[i], "load")
				}
			}
			for i, id := range ids {
				if tc.windows[i] {
					w := store.UsageWindow{Name: "five_hour", Utilization: tc.use[i]}
					if tc.scored[i] {
						w.ResetsAt = ms(f) + 3600_000
					}
					f.putUsage(id, w)
				}
			}
			f.session("pick", -1)
			f.input("pick", "go", store.InputNormal)
			offerTo(t, events[tc.want], "pick")
			acquire(t, clients[tc.want], "pick")
		})
	}
}

func TestQuotaCacheAffinity(t *testing.T) {
	for _, tc := range []struct {
		name string
		use  float64
		want int
	}{
		{name: "excluded", use: 1, want: 1},
		{name: "above threshold", use: 0.901, want: 1},
		{name: "at threshold", use: 0.9},
		{name: "below threshold", use: 0.89},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			other := f.provider(f.cfg.Secrets, "other", 0, 1)
			clients := []*wc.Client{f.dial(0, "affinity"), f.dial(1, "ordinary")}
			events := []wc.Events{f.attach(clients[0], 1), f.attach(clients[1], 1)}
			reset := ms(f) + 3600_000
			f.putUsage(baseProvider, store.UsageWindow{Name: "five_hour", Utilization: tc.use, ResetsAt: reset})
			f.putUsage(other.ID, store.UsageWindow{Name: "five_hour", Utilization: 0.1, ResetsAt: reset})
			f.session("cached", -1)
			must(t, f.st.SaveSessionCache(t.Context(), "cached", false, store.SessionCache{ProviderID: baseProvider, ExpiresAt: reset}))
			f.input("cached", "go", store.InputNormal)
			offerTo(t, events[tc.want], "cached")
			acquire(t, clients[tc.want], "cached")
		})
	}
}

func TestQuotaStaleOfferRefused(t *testing.T) {
	f := newFixture(t)
	sessions.DisableFallback(f.svc)
	c := f.dial(0, "first")
	ev := f.attach(c, 1)
	f.session("stale", -1)
	f.input("stale", "go", store.InputNormal)
	offerTo(t, ev, "stale")
	f.settle() // Let the attachment scan finish before changing usage behind the offer.
	reset := ms(f) + 60_000
	f.putUsage(baseProvider, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: reset})
	// The scheduler still has the original Offer. The lease transaction sees the report.
	wantRejected(t, call(t, c, wc.Acquire("stale", true)), pb.SessionReply_Rejected_CODE_PROVIDER_EXHAUSTED)
	f.waitReason("stale", quotaExhausted)
	if l := f.lease("stale"); l.WorkerID != "" || l.Epoch != 0 {
		t.Fatalf("refusal wrote a lease: %+v", l)
	}
}

func TestQuotaResetWakeWithFullWorker(t *testing.T) {
	f := newFixture(t)
	c := f.dial(0, "full")
	ev := f.attach(c, 1)
	f.session("running", 0)
	f.input("running", "start", store.InputNormal)
	offerTo(t, ev, "running")
	epoch := acquire(t, c, "running")
	if inputs := call(t, c, wc.TakeInputs("running", epoch)).GetInputs().GetInputs(); len(inputs) != 1 || inputs[0].GetInputId() != "running-start" {
		t.Fatalf("running input: %v", inputs)
	}
	if started := call(t, c, wc.Started("running", epoch, 1, pb.TurnOrigin_TURN_ORIGIN_INPUT)); started.GetTurn().GetTurnNo() != 1 {
		t.Fatalf("start running turn: %v", started)
	}
	reset := ms(f) + 10_000
	f.putUsage(baseProvider, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: reset})
	f.session("waiting", 0)
	f.input("waiting", "go", store.InputNormal)
	f.waitReason("waiting", quotaExhausted)
	f.settle()
	f.clk.Advance(sessions.ScheduleInterval)
	f.waitReason("waiting", pb.QueueReason_QUEUE_REASON_WORKERS_FULL)
	if _, at := f.svc.QueueStatus("waiting"); at != 0 {
		t.Fatalf("expired quota reset is still advertised: %d", at)
	}
	if l := f.lease("running"); !l.Live(ms(f)) || l.Epoch != int64(epoch) {
		t.Fatalf("the worker stopped being full across the reset: %+v", l)
	}
}

func TestQuotaFreshHolderCanReacquire(t *testing.T) {
	f := newFixture(t)
	c := f.dial(0, "held")
	ev := f.attach(c, 1)
	f.session("held", 0)
	f.input("held", "start", store.InputNormal)
	offerTo(t, ev, "held")
	epoch := acquire(t, c, "held")
	f.putUsage(baseProvider, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: ms(f) + time.Hour.Milliseconds()})
	if fresh := acquire(t, c, "held"); fresh <= epoch {
		t.Fatalf("fresh acquisition got epoch %d after %d", fresh, epoch)
	}
}
