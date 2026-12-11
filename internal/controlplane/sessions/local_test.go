package sessions_test

import (
	"maps"
	"slices"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

// offers waits until ev has offered every session in want; Offers of other
// sessions fail the test. Nudges are skipped.
func offers(t *testing.T, ev wc.Events, want ...string) {
	t.Helper()
	missing := map[string]bool{}
	for _, id := range want {
		missing[id] = true
	}
	for len(missing) > 0 {
		e := next(t, ev)
		id := e.GetOffer().GetSessionId()
		if id == "" {
			continue
		}
		if !slices.Contains(want, id) {
			t.Fatalf("offer of %q, want only %v (missing %v)", id, want, slices.Sorted(maps.Keys(missing)))
		}
		delete(missing, id)
	}
}

// TestLocalAndRemoteOffers covers both modes on the same connection and
// verifies that a local session waits for its pinned worker.
func TestLocalAndRemoteOffers(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.session("remote", -1)
	f.session("pinned", near)
	other := f.localWorker("other")
	f.provider(f.cfg.Secrets, "other-provider", 0, other)
	f.localSession("local0", near)
	f.localSession("local1", other)
	c0 := f.dial(near, "boot-0")
	ev0 := f.attach(c0, 8)
	for _, id := range []string{"remote", "pinned", "local0", "local1"} {
		f.input(id, "1", store.InputNormal)
	}
	offers(t, ev0, "remote", "pinned", "local0")
	noOffer(t, ev0)
	wantRejected(t, call(t, c0, wc.Acquire("local1", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	if st := f.get("local1").State; st != store.SessionQueued {
		t.Fatalf("local1 is %s after a refused acquisition", st)
	}
	for _, id := range []string{"remote", "pinned", "local0"} {
		r := call(t, c0, wc.Acquire(id, true))
		if l := r.GetLease(); l == nil || l.GetConfig().GetLocal() != (id == "local0") {
			t.Fatalf("lease of %s = %v", id, r)
		}
	}

	c1 := f.dial(other, "boot-1")
	ev1 := f.attach(c1, 8)
	offers(t, ev1, "local1")
	acquire(t, c1, "local1")
	wantRejected(t, call(t, c1, wc.Acquire("pinned", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
}

// TestLocalSessionStaysOnItsWorker: a local session is offered only to its
// pinned worker; while that worker is offline it waits, through the
// worker's reconnects and boot changes, and another worker never gets it.
func TestLocalSessionStaysOnItsWorker(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.localSession("local", near)
	other := f.localWorker("other")
	f.provider(f.cfg.Secrets, "other-provider", 0, other)
	c1 := f.dial(other, "boot-1")
	ev1 := f.attach(c1, 8)
	f.input("local", "1", store.InputNormal)
	f.settle()
	noOffer(t, ev1)
	wantRejected(t, call(t, c1, wc.Acquire("local", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	if st := f.get("local").State; st != store.SessionQueued {
		t.Fatalf("state %s while the worker is offline", st)
	}

	c0 := f.dial(near, "boot-0a")
	ev0 := f.attach(c0, 1)
	offers(t, ev0, "local")
	epoch := acquire(t, c0, "local")

	// A reconnect on the same boot resumes it.
	_ = c0.Close()
	c0 = f.dial(near, "boot-0a")
	ev0 = f.attach(c0, 1)
	if !call2resume(t, c0, "local", epoch) {
		t.Fatal("resume of a local session failed")
	}
	_ = ev0

	// The worker goes away with the lease: it expires, the pending input
	// makes the session queued again, and it waits for its worker.
	_ = c0.Close()
	// Only once the server has dropped the connection does the lease stop
	// being extended.
	wait.For(t, func() bool { return sessions.Connections(f.svc) == 1 })
	f.clk.Advance(sessions.LeaseLifetime + sessions.SweepInterval)
	sessions.Expire(f.svc, t.Context())
	f.settle()
	if st := f.get("local").State; st != store.SessionQueued {
		t.Fatalf("state %s after expiry", st)
	}
	sessions.Fallback(f.svc, t.Context())
	f.settle()
	noOffer(t, ev1)

	// A new boot of the pinned worker gets it again.
	c0 = f.dial(near, "boot-0b")
	ev0 = f.attach(c0, 1)
	offers(t, ev0, "local")
	epoch = acquire(t, c0, "local")
	// Another boot change releases that lease; the session waits for the
	// newest boot's connection, not for the other worker.
	f.input("local", "2", store.InputNormal)
	c0c := f.dial(near, "boot-0c")
	f.settle()
	noOffer(t, ev1)
	ev0c := f.attach(c0c, 1)
	offers(t, ev0c, "local")
	acquire(t, c0c, "local")
	wantFenced(t, call(t, c0, wc.TakeInputs("local", epoch)), epoch+1)
	noOffer(t, ev1)
}

// TestResumeLocalAndRemoteLeases verifies that a reconnect can take over
// both modes and inherit an outstanding remote Offer.
func TestResumeLocalAndRemoteLeases(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.session("remote", -1)
	f.session("waiting", -1)
	f.localSession("local", near)
	c := f.dial(near, "boot")
	ev := f.attach(c, 8)
	f.input("remote", "1", store.InputNormal)
	offers(t, ev, "remote")
	remote := acquire(t, c, "remote")
	f.input("local", "1", store.InputNormal)
	offers(t, ev, "local")
	local := acquire(t, c, "local")
	f.input("waiting", "1", store.InputNormal)
	offers(t, ev, "waiting") // leave the Offer outstanding

	lc := f.dial(near, "boot")
	lev := f.attach(lc, 8)
	offers(t, lev, "waiting")
	r, err := lc.Resume(t.Context(), &circusv1.ResumeLeases_Held{SessionId: "remote", Epoch: remote}, &circusv1.ResumeLeases_Held{SessionId: "local", Epoch: local})
	must(t, err)
	got := r.GetResumed().GetLeases()
	if len(got) != 2 || !got[0].GetOk() || got[0].GetEpoch() != remote || !got[1].GetOk() || got[1].GetEpoch() != local {
		t.Fatalf("resume on the new connection = %v", got)
	}
	wantFenced(t, call(t, c, wc.TakeInputs("remote", remote)), remote)
	wantFenced(t, call(t, c, wc.TakeInputs("local", local)), local)
	if r := call(t, lc, wc.TakeInputs("remote", remote)); len(r.GetInputs().GetInputs()) != 1 {
		t.Fatalf("take remote inputs on the new connection = %v", r)
	}
	if r := call(t, lc, wc.TakeInputs("local", local)); len(r.GetInputs().GetInputs()) != 1 {
		t.Fatalf("take local inputs on the new connection = %v", r)
	}
	acquire(t, lc, "waiting")
}

// TestLocalOfferMovesOnReconnect verifies that a local Offer follows a
// reconnect of the pinned worker on the same boot.
func TestLocalOfferMovesOnReconnect(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.localSession("local", near)
	c := f.dial(near, "boot")
	ev := f.attach(c, 8)
	f.input("local", "1", store.InputNormal)
	offers(t, ev, "local") // not taken
	lc := f.dial(near, "boot")
	lev := f.attach(lc, 8)
	offers(t, lev, "local")
	if r := call(t, lc, wc.Acquire("local", true)); !r.GetLease().GetConfig().GetLocal() {
		t.Fatalf("acquire of the moved Offer = %v", r)
	}
}

// TestResumeLocalWithUnknownSession verifies that a missing session in a
// resume request leaves the local session's resume outcome successful.
func TestResumeLocalWithUnknownSession(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.localSession("local", near)
	c := f.dial(near, "boot")
	ev := f.attach(c, 8)
	f.input("local", "1", store.InputNormal)
	offers(t, ev, "local")
	epoch := acquire(t, c, "local")
	lc := f.dial(near, "boot")
	f.attach(lc, 8)
	r, err := lc.Resume(t.Context(), &circusv1.ResumeLeases_Held{SessionId: "missing", Epoch: 1}, &circusv1.ResumeLeases_Held{SessionId: "local", Epoch: epoch})
	must(t, err)
	got := r.GetResumed().GetLeases()
	if len(got) != 2 || got[0].GetOk() || !got[1].GetOk() || got[1].GetEpoch() != epoch {
		t.Fatalf("resume = %v", r)
	}
}

func TestUnpinnedLocalSessionMovesToAnotherWorkerOnItsMachine(t *testing.T) {
	f := newFixture(t)
	first, second := f.localWorker("first"), f.localWorker("second")
	f.provider(f.cfg.Secrets, "local-provider", 0, first, second)
	farEvents := f.attach(f.dial(0, "far"), 1)
	c := f.dial(first, "first")
	firstEvents := f.attach(c, 1)
	f.localSession("local", -1)
	f.input("local", "1", store.InputNormal)
	offers(t, firstEvents, "local")
	firstEpoch := acquire(t, c, "local")
	turn(t, c, "local", firstEpoch, 1)
	if got := f.get("local"); got.TurnCount != 1 || got.LastTurnOutcome != store.TurnCompleted {
		t.Fatalf("first turn did not complete: %+v", got)
	}
	wantOk(t, call(t, c, wc.Release("local", firstEpoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	must(t, c.Close())
	wait.For(t, func() bool { return len(sessions.AttachedConns(f.svc)) == 1 })
	f.input("local", "2", store.InputNormal)
	noOffer(t, farEvents)

	replacement := f.dial(second, "second")
	events := f.attach(replacement, 1)
	offers(t, events, "local")
	secondEpoch := acquire(t, replacement, "local")
	if secondEpoch <= firstEpoch {
		t.Fatalf("replacement epoch = %d, want later than %d", secondEpoch, firstEpoch)
	}
	turn(t, replacement, "local", secondEpoch, 1)
	got := f.get("local")
	if !got.Local || got.PinnedWorkerID != "" || got.LeaseWorkerID != f.workers[second].Identity.ID ||
		got.TurnCount != 2 || got.LastTurnOutcome != store.TurnCompleted {
		t.Fatalf("replacement worker did not complete the next local turn: %+v", got)
	}
}
