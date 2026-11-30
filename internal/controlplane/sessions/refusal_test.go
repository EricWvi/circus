package sessions_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

// disagreeStore refuses every acquisition of one session as a provider
// that does not offer its model, whatever this process derives: a
// persistent disagreement between the scheduler and AcquireLease.
type disagreeStore struct {
	store.Store
	session string
	refused atomic.Int64
}

func (d *disagreeStore) Tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	return d.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error { return fn(ctx, disagreeOps{tx, d}) })
}

type disagreeOps struct {
	store.Ops
	d *disagreeStore
}

func (o disagreeOps) AcquireLease(ctx context.Context, r store.LeaseRequest) (store.LeaseAcquired, error) {
	if r.SessionID == o.d.session {
		o.d.refused.Add(1)
		return store.LeaseAcquired{}, store.ErrModelNotOffered
	}
	return o.Ops.AcquireLease(ctx, r)
}

// acquireOffers acquires session id on c for every Offer of it on ev, as a
// worker does, until the scheduler settles with none pending, and returns
// how many Offers it got.
func (f *fixture) acquireOffers(c *wc.Client, ev wc.Events, id string) int {
	f.t.Helper()
	n := 0
	for {
		f.settle()
		ctx, cancel := context.WithTimeout(f.t.Context(), 100_000_000) // 100 ms
		e, err := ev.Next(ctx)
		cancel()
		if err != nil {
			return n
		}
		if e.GetOffer().GetSessionId() != id {
			continue
		}
		n++
		if n > 3 {
			f.t.Fatalf("offered %d times", n)
		}
		if r := call(f.t, c, wc.Acquire(id, true)); r.GetLease() != nil {
			f.t.Fatalf("leased %v", r)
		}
	}
}

// TestRefusalStopsOffers: when AcquireLease keeps refusing a session for
// the worker's provider while the scheduler finds the worker able to run
// it, the session is offered once, refused once, and then waits with the
// refusal's reason and no further Offers to that worker, also across
// Wakes and fallback passes; a change of the session (its model) lets it
// be offered once more.
func TestRefusalStopsOffers(t *testing.T) {
	d := &disagreeStore{session: "s"}
	f := newFixture(t, func(c *sessions.Config) { d.Store = c.Store; c.Store = d })
	sessions.DisableFallback(f.svc)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", 0)
	f.input("s", "1", store.InputNormal)
	if n := f.acquireOffers(c0, ev0, "s"); n != 1 {
		t.Fatalf("offered %d times, want once", n)
	}
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	f.svc.Wake("s")
	sessions.Fallback(f.svc, t.Context())
	if n := f.acquireOffers(c0, ev0, "s"); n != 0 || d.refused.Load() != 1 {
		t.Fatalf("offered %d more times, %d refusals, want none and one", n, d.refused.Load())
	}
	wantEvents(t, f.queueEvents("s"), "model_unavailable")
	// The session's model changed: worth one more try.
	f.setModel("s", "opus") // also offered by the base provider
	if n := f.acquireOffers(c0, ev0, "s"); n != 1 || d.refused.Load() != 2 {
		t.Fatalf("after a change: offered %d times, %d refusals, want one more each", n, d.refused.Load())
	}
}

// TestChoiceSeenThroughRefusal: a worker's new provider choice that this
// process missed (the scheduler was not told, as when RefreshWorkerAgents
// fails) is learned from the refusal of a session offered under the old
// one: that session waits with MODEL_UNAVAILABLE and gets no more Offers,
// and the user's other sessions are evaluated against the new choice, so
// one the new provider runs is offered.
func TestChoiceSeenThroughRefusal(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	sessions.DisableFallback(f.svc)
	f.provider(box, "p", 0, 0)
	q := f.storeProvider(box, "q", 0)
	f.update(otherModels(q))
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("t", 0)
	f.setModel("t", "o") // q's, not p's
	f.input("t", "1", store.InputNormal)
	f.waitReason("t", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	f.session("s", 0)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	f.settle() // no evaluation still queued sees the change below
	// Stored, but the scheduler is not told.
	_, err := f.st.SetWorkerAgentProvider(t.Context(), f.user.ID, f.workers[0].Identity.ID, store.AgentClaudeCode, q.ID)
	must(t, err)
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	offerTo(t, ev0, "t")
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	acquire(t, c0, "t")
	if n := f.acquireOffers(c0, ev0, "s"); n != 0 {
		t.Fatalf("s offered %d more times", n)
	}
}

// fixAfterRefusal is a store that runs fix once, right after an
// AcquireLease transaction the store refused for the worker's provider,
// before the scheduler handles the refusal: a user's fix committed in
// that gap.
type fixAfterRefusal struct {
	store.Store
	once sync.Once
	fix  func()
}

type fixAfterRefusalOps struct {
	store.Ops
	refused *bool
}

func (o fixAfterRefusalOps) AcquireLease(ctx context.Context, r store.LeaseRequest) (store.LeaseAcquired, error) {
	res, err := o.Ops.AcquireLease(ctx, r)
	if errors.Is(err, store.ErrProviderUnavailable) {
		*o.refused = true
	}
	return res, err
}

func (h *fixAfterRefusal) Tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	refused := false
	err := h.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error { return fn(ctx, fixAfterRefusalOps{tx, &refused}) })
	if refused {
		h.once.Do(h.fix)
	}
	return err
}

// TestRefusalRacedByProviderFix: the provider stops offering the model
// while an Offer is pending, the worker's acquisition is refused, and the
// user restores the model between the refusing transaction and the
// scheduler's handling of the refusal: the refusal does not outlive its
// cause, and the session is offered again and runs.
func TestRefusalRacedByProviderFix(t *testing.T) {
	box := newBox(t, testKey)
	h := &fixAfterRefusal{}
	f := newFixture(t, withSecrets(box), func(c *sessions.Config) { h.Store = c.Store; c.Store = h })
	sessions.DisableFallback(f.svc)
	p := f.provider(box, "p", 0, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", 0)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	// No evaluation still queued sees the change below and withdraws the
	// Offer first.
	f.settle()
	// Stored without telling the scheduler: its scan would only race.
	broken := otherModels(p)
	broken.UpdatedAt = ms(f)
	_, err := f.st.UpdateProvider(t.Context(), f.user.ID, broken, nil)
	must(t, err)
	h.fix = func() {
		cur, err := f.st.GetProvider(context.Background(), f.user.ID, p.ID, ms(f))
		must(t, err)
		cur.SonnetModel = "m"
		f.update(cur)
	}
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	offerTo(t, ev0, "s")
	acquire(t, c0, "s")
}

// TestRefusalRacedByChoiceFix: as TestRefusalRacedByProviderFix, with the
// worker's provider choice: the worker switched to a provider without the
// model unseen, and the user chooses a provider with it again in the gap.
func TestRefusalRacedByChoiceFix(t *testing.T) {
	box := newBox(t, testKey)
	h := &fixAfterRefusal{}
	f := newFixture(t, withSecrets(box), func(c *sessions.Config) { h.Store = c.Store; c.Store = h })
	sessions.DisableFallback(f.svc)
	p := f.provider(box, "p", 0, 0)
	q := f.update(otherModels(f.storeProvider(box, "q", 0)))
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", 0)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	f.settle() // no evaluation still queued sees the change below
	_, err := f.st.SetWorkerAgentProvider(t.Context(), f.user.ID, f.workers[0].Identity.ID, store.AgentClaudeCode, q.ID)
	must(t, err)
	h.fix = func() { f.use(p.ID, 0) }
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	offerTo(t, ev0, "s")
	acquire(t, c0, "s")
}

// TestRefusalGoesWithTheQueue: a refusal keeps the session's entry only
// while the session is queued: once it leaves the queue (stopped), the
// entry and its refusal go.
func TestRefusalGoesWithTheQueue(t *testing.T) {
	d := &disagreeStore{session: "s"}
	f := newFixture(t, func(c *sessions.Config) { d.Store = c.Store; c.Store = d })
	sessions.DisableFallback(f.svc)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", 0)
	f.input("s", "1", store.InputNormal)
	if n := f.acquireOffers(c0, ev0, "s"); n != 1 {
		t.Fatalf("offered %d times, want once", n)
	}
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	_, _, _, err := f.st.StopSession(t.Context(), "s", ms(f), "user")
	must(t, err)
	f.svc.Wake("s")
	f.settle()
	if n := sessions.Tracked(f.svc); n != 0 {
		t.Fatalf("%d entries kept after the session left the queue", n)
	}
}

// TestRefusalGivesWayToLeases: an entry kept only by a refusal (another
// worker, busy, could run the session, so it has no queue reason) never
// keeps a lease out of the full table.
func TestRefusalGivesWayToLeases(t *testing.T) {
	d := &disagreeStore{session: "s"}
	f := newFixture(t, func(c *sessions.Config) { d.Store = c.Store; c.Store = d })
	sessions.DisableFallback(f.svc)
	c1 := f.dial(1, "b1")
	ev1 := f.attach(c1, 1)
	f.session("busy", 1)
	f.input("busy", "1", store.InputNormal)
	offerTo(t, ev1, "busy")
	acquire(t, c1, "busy")
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	if n := f.acquireOffers(c0, ev0, "s"); n != 1 {
		t.Fatalf("offered %d times, want once", n)
	}
	if r := f.reason("s"); r != 0 {
		t.Fatalf("reason %v, want none: worker 1 could run it", r)
	}
	if n := sessions.Tracked(f.svc); n != 2 {
		t.Fatalf("tracked %d, want the lease and the refusal", n)
	}
	sessions.SetMaxTracked(f.svc, 2)
	f.session("run", 0)
	f.input("run", "1", store.InputNormal)
	offerTo(t, ev0, "run")
	acquire(t, c0, "run")
}
