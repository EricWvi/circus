package sessions_test

import (
	"context"
	"maps"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/auth"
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

// TestLocalAndRemoteOffers covers both modes on the same connection: the
// worker local to the session's device is its only candidate, and a worker
// of another machine never gets a local session.
func TestLocalAndRemoteOffers(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.session("remote", -1)
	f.session("pinned", near)
	f.localSession("local0", near)
	f.localSession("local1", -1)
	// Worker 0 runs on a machine of its own.
	c1 := f.dial(0, "boot-1")
	ev1 := f.attach(c1, 8)
	for _, id := range []string{"remote", "pinned", "local0", "local1"} {
		f.input(id, "1", store.InputNormal)
	}
	offers(t, ev1, "remote")
	f.waitReason("local1", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	noOffer(t, ev1)
	wantRejected(t, call(t, c1, wc.Acquire("local1", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	if st := f.get("local1").State; st != store.SessionQueued {
		t.Fatalf("local1 is %s after a refused acquisition", st)
	}
	if l := call(t, c1, wc.Acquire("remote", true)).GetLease(); l == nil || l.GetConfig().GetLocal() {
		t.Fatalf("lease of remote = %v", l)
	}

	c0 := f.dial(near, "boot-0")
	ev0 := f.attach(c0, 8)
	offers(t, ev0, "pinned", "local0", "local1")
	for _, id := range []string{"pinned", "local0", "local1"} {
		r := call(t, c0, wc.Acquire(id, true))
		if l := r.GetLease(); l == nil || l.GetConfig().GetLocal() != (id != "pinned") {
			t.Fatalf("lease of %s = %v", id, r)
		}
	}
	noOffer(t, ev1)
}

// TestLocalSessionStaysOnItsWorker: a local session is offered only to its
// pinned worker, the device's local one; while that worker is offline it waits, through the
// worker's reconnects and boot changes, and another worker never gets it.
func TestLocalSessionStaysOnItsWorker(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.localSession("local", near)
	other := 0 // a machine of its own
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

// TestUnpinnedLocalSessionQueuesForItsWorker: an unpinned local session
// runs on the worker local to its device; while that worker is offline it
// queues (WORKER_OFFLINE), whatever other workers are connected, and runs
// again when the worker returns.
func TestUnpinnedLocalSessionQueuesForItsWorker(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	farEvents := f.attach(f.dial(0, "far"), 1)
	c := f.dial(near, "first")
	firstEvents := f.attach(c, 1)
	f.localSession("local", -1)
	f.input("local", "1", store.InputNormal)
	offers(t, firstEvents, "local")
	firstEpoch := acquire(t, c, "local")
	turn(t, c, "local", firstEpoch, 1)
	wantOk(t, call(t, c, wc.Release("local", firstEpoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	must(t, c.Close())
	wait.For(t, func() bool { return len(sessions.AttachedConns(f.svc)) == 1 })
	f.input("local", "2", store.InputNormal)
	f.waitReason("local", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	noOffer(t, farEvents)

	back := f.dial(near, "second")
	events := f.attach(back, 1)
	offers(t, events, "local")
	secondEpoch := acquire(t, back, "local")
	if secondEpoch <= firstEpoch {
		t.Fatalf("epoch after the return = %d, want later than %d", secondEpoch, firstEpoch)
	}
	turn(t, back, "local", secondEpoch, 1)
	got := f.get("local")
	if !got.Local || got.PinnedWorkerID != "" || got.LeaseWorkerID != f.workers[near].Identity.ID ||
		got.TurnCount != 2 || got.LastTurnOutcome != store.TurnCompleted {
		t.Fatalf("the returned worker did not complete the next local turn: %+v", got)
	}
}

// TestLocalMatchNeedsOneHostBoot: a worker on the device's machine id is
// local to it only from the same host boot (an unknown one on either side
// does not block the match): a link from another host boot makes the
// machine duplicated, and a duplicated machine has no local worker.
func TestLocalMatchNeedsOneHostBoot(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.deviceHosts("hb-1")
	f.hostBoots[near] = "hb-2"
	c := f.dial(near, "other-host")
	ev := f.attach(c, 2)
	f.localSession("local", -1)
	f.input("local", "1", store.InputNormal)
	f.waitReason("local", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	noOffer(t, ev)
	if !f.svc.MachineDuplicated(f.user.ID, f.device.MachineID) {
		t.Fatal("two host boots on one machine id do not make it duplicated")
	}

	// The worker on the device's host boot is local to it.
	must(t, c.Close())
	f.hostBoots[near] = "hb-1"
	c = f.dial(near, "same-host")
	ev = f.attach(c, 2)
	offers(t, ev, "local")
	acquire(t, c, "local")

	// Another daemon link from another host on the same machine id: the
	// machine is duplicated, and its worker takes no new local session.
	clone := sessions.Host{ID: "clone", MachineID: f.device.MachineID, HostBootID: "hb-9"}
	f.deviceHosts("hb-1", clone)
	f.svc.DeviceLinksChanged(f.user.ID)
	f.localSession("next", -1)
	f.input("next", "1", store.InputNormal)
	f.waitReason("next", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	noOffer(t, ev)

	// Once the clone is gone, the worker is local again.
	f.deviceHosts("hb-1")
	f.svc.DeviceLinksChanged(f.user.ID)
	offers(t, ev, "next")
	acquire(t, c, "next")
}

// TestLeaseGateRefusesUnmatchedWorker: the store's lease gate checks the
// local match at acquisition, so an Offer made while the worker was local
// is refused once it no longer is (PROVIDER_UNAVAILABLE); the refusal does
// not stand once the match is back.
func TestLeaseGateRefusesUnmatchedWorker(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.deviceHosts("hb-1")
	f.hostBoots[near] = "hb-1"
	c := f.dial(near, "near")
	ev := f.attach(c, 1)
	f.localSession("local", -1)
	f.input("local", "1", store.InputNormal)
	offers(t, ev, "local")

	// Drain the Attach rescan and input Wake before changing the hosts.
	// Either can offer first and the other can withdraw that offer.
	f.settle()
	f.deviceHosts("hb-1", sessions.Host{ID: "clone", MachineID: f.device.MachineID, HostBootID: "hb-9"})
	wantRejected(t, call(t, c, wc.Acquire("local", true)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	if l := f.lease("local"); l.WorkerID != "" {
		t.Fatalf("an unmatched worker took the lease: %+v", l)
	}
	f.waitReason("local", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)

	f.deviceHosts("hb-1")
	f.svc.DeviceLinksChanged(f.user.ID)
	offers(t, ev, "local")
	acquire(t, c, "local")
}

// TestLocalSessionWithTheDeviceOffline: the worker on the device's machine
// stays local to it while the device's daemon is offline (a local
// session's agent runs its native tools on the worker): a new session is
// placed locally and leased there, and another machine's worker gets
// nothing.
func TestLocalSessionWithTheDeviceOffline(t *testing.T) {
	var online atomic.Bool
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.DeviceAttached = func(string) bool { return online.Load() }
	})
	near := f.localWorker("near")
	p := f.provider(f.cfg.Secrets, "local-provider", 0, near)
	farEvents := f.attach(f.dial(0, "far"), 1)
	c := f.dial(near, "near")
	ev := f.attach(c, 1)

	ctx := t.Context()
	ps, err := f.st.ListProviders(ctx, f.user.ID, ms(f))
	must(t, err)
	got, err := f.svc.PreviewSessionPlacements(ctx, f.st, f.user.ID, f.device.ID, ps,
		[]sessions.AgentModel{{Kind: store.AgentClaudeCode, Model: "m"}}, ms(f))
	must(t, err)
	if want := (sessions.SessionPlacement{ProviderID: p.ID, WorkerID: f.workers[near].Identity.ID, Local: true}); len(got) != 1 || got[0] != want {
		t.Fatalf("placement with the device offline = %+v, want %+v", got, want)
	}

	f.localSession("local", -1)
	f.input("local", "1", store.InputNormal)
	offers(t, ev, "local")
	if l := call(t, c, wc.Acquire("local", true)).GetLease(); l == nil || !l.GetConfig().GetLocal() {
		t.Fatalf("lease with the device offline = %v", l)
	}
	if l := f.lease("local"); l.WorkerID != f.workers[near].Identity.ID {
		t.Fatalf("lease = %+v", l)
	}
	noOffer(t, farEvents)
}

// TestLocalSessionOfAReplacedDevice: a rejoin of the daemon on the same
// machine replaces (deletes) the device identity a local session names;
// the session keeps running on that machine's worker, matched by the
// deleted identity's stored machine id.
func TestLocalSessionOfAReplacedDevice(t *testing.T) {
	var online atomic.Bool
	online.Store(true)
	f := newFixture(t, func(cfg *sessions.Config) {
		cfg.DeviceAttached = func(string) bool { return online.Load() }
	})
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.localSession("local", -1)

	// The daemon is reinstalled: its old identity goes offline and an
	// ordinary join on the same machine replaces it.
	online.Store(false)
	ctx := t.Context()
	now := f.clk.Now()
	token, _, err := auth.CreateEnrollToken(ctx, f.st, f.user.ID, store.KindDevice, time.Hour, now)
	must(t, err)
	replaced, err := auth.Enroll(ctx, f.st, auth.EnrollRequest{Token: token, Kind: store.KindDevice, MachineID: f.device.MachineID,
		Hostname: "host-desk", OS: "linux", Arch: "amd64",
		Presence: func(context.Context, store.PrincipalKind, string, string) (auth.Presence, error) {
			return auth.Presence{}, nil
		}}, now)
	must(t, err)
	if len(replaced.Replaced) != 1 || replaced.Replaced[0].ID != f.device.ID {
		t.Fatalf("the join replaced %+v, want the device %s", replaced.Replaced, f.device.ID)
	}
	if old, err := f.st.GetIdentity(ctx, store.KindDevice, f.device.ID); err != nil || old.DeletedAt == 0 {
		t.Fatalf("old device = %+v, %v", old, err)
	}
	// The new identity's daemon is connected on the machine.
	f.deviceHosts("", sessions.Host{ID: replaced.Identity.ID, MachineID: f.device.MachineID})

	c := f.dial(near, "near")
	ev := f.attach(c, 1)
	f.input("local", "1", store.InputNormal)
	offers(t, ev, "local")
	if l := call(t, c, wc.Acquire("local", true)).GetLease(); l == nil || !l.GetConfig().GetLocal() {
		t.Fatalf("lease of the replaced device's local session = %v", l)
	}
}

// TestCloneLinkCloseRescans: a worker link from another host on the
// device's machine id makes the machine duplicated, and a local session
// queues; when that link closes the user's queued sessions are evaluated
// again at once, without the fallback scan.
func TestCloneLinkCloseRescans(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.deviceHosts("hb-1")
	f.hostBoots[near] = "hb-1"
	c := f.dial(near, "near")
	ev := f.attach(c, 1)
	// A process of another worker identity on a clone of the machine.
	clone, err := f.svc.Connect(t.Context(), sessions.ConnInfo{WorkerID: f.workers[0].Identity.ID, UserID: f.user.ID,
		BootID: f.boot("clone"), MachineID: f.device.MachineID, HostBootID: "hb-2"})
	must(t, err)
	defer clone.Close()
	f.localSession("local", -1)
	f.input("local", "1", store.InputNormal)
	f.waitReason("local", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	noOffer(t, ev)

	clone.Close()
	offers(t, ev, "local")
	acquire(t, c, "local")
}
