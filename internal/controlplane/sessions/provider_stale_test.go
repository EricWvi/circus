package sessions_test

import (
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

// Finish discovery and the attach scan before pausing a scheduling read.
func providerRaceFixture(t *testing.T) (*fixture, *pauseStore, *wc.Client, wc.Events) {
	t.Helper()
	ps := newPauseStore()
	f := newFixture(t, withPause(ps))
	sessions.DisableUpkeep(f.svc)
	c := f.dial(0, "b0")
	ev := f.attach(c, 8)
	codexDiscovery(t, ev)
	f.session("s", -1)
	f.settle()
	return f, ps, c, ev
}

func TestStaleProviderQuotaReset(t *testing.T) {
	f, ps, _, ev := providerRaceFixture(t)
	f.putUsage(baseProvider, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: ms(f) + 1000})
	ps.pauseProvider()
	f.input("s", "1", store.InputNormal)
	wait.Recv(t, ps.entered)
	f.clk.Advance(2 * time.Second)
	f.svc.ProvidersChanged("other")
	ps.resume <- struct{}{}
	f.settle()
	wantEvents(t, f.queueEvents("s"))
	offerTo(t, ev, "s")
}

func TestProviderSelfUnbindWithFullWakeQueue(t *testing.T) {
	f, ps, c, ev := providerRaceFixture(t)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev, "s")
	acquire(t, c, "s")
	f.settle()

	// Release only in the store. The evaluation must unbind the old holder
	// itself. The connection was below capacity so no rescan will help.
	l := f.lease("s")
	_, err := f.st.ReleaseLease(t.Context(), store.Fence{SessionID: "s", Epoch: l.Epoch, WorkerID: l.WorkerID, BootID: l.BootID, ConnID: l.ConnID, Now: ms(f)})
	must(t, err)
	reset := ms(f) + 60_000
	f.putUsage(baseProvider, store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: reset})
	ps.pauseProvider()
	f.svc.Wake("s")
	wait.Recv(t, ps.entered)
	sessions.FillWakes(f.svc, sessions.MaxWakeQueue)
	ps.resume <- struct{}{}
	f.settle()
	if r, at := f.svc.QueueStatus("s"); r != quotaExhausted || at != reset {
		t.Fatalf("after unbind: reason %v, reset %d, want quota exhausted until %d", r, at, reset)
	}
	wantEvents(t, f.queueEvents("s"), "quota_exhausted")
}

func TestStaleProviderModelChange(t *testing.T) {
	f, ps, _, ev := providerRaceFixture(t)
	f.workerModels(f.stored(baseProvider), 0, "other")
	ps.pauseProvider()
	f.input("s", "1", store.InputNormal)
	wait.Recv(t, ps.entered)
	f.setModel("s", "other")
	f.svc.ProvidersChanged("other")
	ps.resume <- struct{}{}
	f.settle()
	wantEvents(t, f.queueEvents("s"))
	offerTo(t, ev, "s")
}

func TestStaleProviderDeletion(t *testing.T) {
	ps := newPauseStore()
	f := newBareFixture(t, withPause(ps))
	sessions.DisableUpkeep(f.svc)
	codexDiscovery(t, f.attach(f.dial(0, "b0"), 8))
	f.session("s", -1)
	f.settle()
	ps.pauseProvider()
	f.input("s", "1", store.InputNormal)
	wait.Recv(t, ps.entered)
	must(t, f.st.MarkSessionDeleting(t.Context(), "s", ms(f)))
	f.svc.Wake("s")
	f.svc.ProvidersChanged("other")
	ps.resume <- struct{}{}
	f.settle()
	wantEvents(t, f.queueEvents("s"))
}

func TestStaleProviderPlacementKeepsQuota(t *testing.T) {
	f, ps, _, _ := providerRaceFixture(t)
	window := store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: ms(f) + 60_000}
	f.putUsage(baseProvider, window)
	f.input("s", "1", store.InputNormal)
	f.settle()
	wantEvents(t, f.queueEvents("s"), "quota_exhausted")

	// The first read sees room. Restore the quota before it can offer s,
	// then inspect the wait while the next evaluation is still reading.
	f.putUsage(baseProvider, store.UsageWindow{Name: window.Name, Utilization: 0.2, ResetsAt: window.ResetsAt})
	ps.pauseProvider()
	f.svc.Wake("s")
	wait.Recv(t, ps.entered)
	f.putUsage(baseProvider, window)
	f.svc.ProvidersChanged("other")
	ps.pauseSettle("s")
	f.svc.Wake("s")
	ps.resume <- struct{}{}
	wait.Recv(t, ps.entered)
	r, at := f.svc.QueueStatus("s")
	ps.resume <- struct{}{}
	f.settle()
	if r != quotaExhausted || at != window.ResetsAt {
		t.Errorf("during retry: reason %v, reset %d, want quota exhausted until %d", r, at, window.ResetsAt)
	}
	wantEvents(t, f.queueEvents("s"), "quota_exhausted")
}

// A quota report would replace the provider wait. Keep invalidating that
// read until the scheduler parks it, then prove the wait still names prov:
// only a release of that provider wakes s before the fallback.
func TestStaleProviderKeepsFullProviderWait(t *testing.T) {
	ps := newPauseStore()
	f := newFixture(t, withPause(ps))
	sessions.DisableUpkeep(f.svc)
	f.provider(f.cfg.Secrets, "prov", 1, 0)
	c := f.dial(0, "b0")
	ev := f.attach(c, 8)
	codexDiscovery(t, ev)
	f.session("held", -1)
	f.input("held", "1", store.InputNormal)
	offerTo(t, ev, "held")
	epoch := acquire(t, c, "held")
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	f.settle()
	wantEvents(t, f.queueEvents("s"), "provider_full")

	window := store.UsageWindow{Name: "five_hour", Utilization: 1, ResetsAt: ms(f) + 60_000}
	f.putUsage("prov", window)
	ps.pauseProvider()
	f.svc.Wake("s")
	for i := range sessions.MaxStaleRetries + 1 {
		wait.Recv(t, ps.entered)
		f.svc.ProvidersChanged("other")
		if i < sessions.MaxStaleRetries {
			ps.pauseProvider()
		}
		ps.resume <- struct{}{}
	}
	f.settle()
	if !sessions.Parked(f.svc, "s") {
		t.Fatal("provider churn did not park the retry")
	}
	wantEvents(t, f.queueEvents("s"), "provider_full")
	window.Utilization = 0.2
	f.putUsage("prov", window)
	turn(t, c, "held", epoch, 1)
	wantOk(t, call(t, c, wc.Release("held", epoch, pb.ReleaseLease_REASON_IDLE)), false)
	offerTo(t, ev, "s")
	wantEvents(t, f.queueEvents("s"), "provider_full", "unspecified")
}
