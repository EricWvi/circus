package sessions_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/storetest"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

var testKey = bytes.Repeat([]byte{3}, providers.KeyBytes)

// withSecrets gives the session service a provider key.
func withSecrets(box *providers.Box) option {
	return func(c *sessions.Config) { c.Secrets = box }
}

func newBox(t *testing.T, key []byte) *providers.Box {
	t.Helper()
	b, err := providers.NewBox(key)
	must(t, err)
	return b
}

// storeProvider stores a provider of the fixture's user, sealed with box,
// configured for the fixture sessions' model "m".
func (f *fixture) storeProvider(box *providers.Box, id string, maxSessions int) store.Provider {
	f.t.Helper()
	sealed, err := box.Seal(id, providers.Secrets{Key: "sk-fake-" + id, Env: []providers.EnvValue{{Name: "FAKE_VAR", Value: "fake-value-" + id}}})
	must(f.t, err)
	p := store.Provider{ID: id, UserID: f.user.ID, Name: id, Kind: store.ProviderKindClaudeCode, Credential: store.ProviderCredentialAPI, Scheme: store.ProviderSchemeBearer,
		BaseURL: "https://gw.example", SonnetModel: "m", Secrets: sealed, KeyLast4: "last", EnvNames: []string{"FAKE_VAR"},
		EnvLast4: []string{"last"}, MaxSessions: maxSessions, CreatedAt: ms(f), UpdatedAt: ms(f)}
	got, err := f.st.CreateProvider(f.t.Context(), p)
	must(f.t, err)
	return got
}

// provider stores a provider as storeProvider does and chooses it for the
// given worker indexes (use).
func (f *fixture) provider(box *providers.Box, id string, maxSessions int, workers ...int) store.Provider {
	f.t.Helper()
	p := f.storeProvider(box, id, maxSessions)
	for _, w := range workers {
		f.workerModels(p, w, "m")
	}
	f.use(p.ID, workers...)
	return p
}

// use chooses provider id for the Claude Code of the given worker indexes
// and tells the scheduler, as SetWorkerAgentProvider does.
func (f *fixture) workerModels(p store.Provider, worker int, ids ...string) {
	f.t.Helper()
	var models []store.OfferedModel
	for _, id := range ids {
		models = append(models, store.OfferedModel{ModelID: id, SupportedEfforts: store.Efforts})
	}
	ok, err := f.st.SetWorkerProviderModels(f.t.Context(), f.workers[worker].Identity.ID, p.ID, p.UpdatedAt, "fixture", models, max(ms(f), p.UpdatedAt))
	must(f.t, err)
	if !ok {
		f.t.Fatal("fixture model report was not stored")
	}
}

func (f *fixture) use(id string, workers ...int) {
	f.t.Helper()
	for _, w := range workers {
		worker := f.workers[w].Identity.ID
		_, err := f.st.SetWorkerAgentProvider(f.t.Context(), f.user.ID, worker, store.AgentClaudeCode, id)
		must(f.t, err)
		must(f.t, f.svc.RefreshWorkerAgents(f.t.Context(), worker))
	}
	f.svc.ProvidersChanged(f.user.ID)
}

// update stores p (its cap, models or secrets changed) and tells the
// scheduler, as UpdateProvider does.
func (f *fixture) update(p store.Provider) store.Provider {
	f.t.Helper()
	p.UpdatedAt = ms(f)
	got, err := f.st.UpdateProvider(f.t.Context(), f.user.ID, p, nil)
	must(f.t, err)
	f.svc.ProvidersChanged(f.user.ID)
	return got
}

// setModel submits an input with a model selection.
func (f *fixture) setModel(id, model string) {
	f.t.Helper()
	_, err := f.st.SubmitInput(f.t.Context(), store.Input{SessionID: id, InputID: id + "-model", ClientMsgID: "select", Kind: store.InputUser, Priority: store.InputNormal, Text: "select", Model: &model, CreatedAt: ms(f)})
	must(f.t, err)
	f.svc.Wake(id, circusv1.WorkerEvent_Nudge_REASON_INPUT)
}

// queueEvents returns the queue reasons the bus announced for session id,
// in order.
func (f *fixture) queueEvents(id string) []string {
	f.t.Helper()
	var out []string
	f.bus.mu.Lock()
	defer f.bus.mu.Unlock()
	for i, ev := range f.bus.ephemeral {
		if ev.GetKind() != circusv1.SessionEvent_KIND_QUEUE || f.bus.ephemeralIDs[i] != id {
			continue
		}
		var p struct {
			QueueReason string `json:"queue_reason"`
		}
		must(f.t, json.Unmarshal([]byte(ev.GetPayloadJson()), &p))
		if !ev.GetEphemeral() || ev.GetSeq() != 0 {
			f.t.Fatalf("queue event not ephemeral: %v", ev)
		}
		out = append(out, p.QueueReason)
	}
	return out
}

func (f *fixture) reason(id string) circusv1.QueueReason { return f.svc.QueueReason(id) }

func (f *fixture) waitReason(id string, want circusv1.QueueReason) {
	f.t.Helper()
	wait.For(f.t, func() bool { return f.reason(id) == want })
}

func wantEvents(t *testing.T, got []string, want ...string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("queue events %q, want %q", got, want)
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("queue events %q, want %q", got, want)
		}
	}
}

// otherModels makes p offer only "f", "o", "s" and "h", not the
// sessions' model "m".
func otherModels(p store.Provider) store.Provider {
	p.FableModel, p.OpusModel, p.SonnetModel, p.HaikuModel = "f", "o", "s", "h"
	return p
}

// TestNoProviderUntilChosen: a session waits with NO_PROVIDER while the
// online workers chose no provider for its agent, is offered to none of
// them (nor taken without an Offer), and runs once one is chosen.
func TestNoProviderUntilChosen(t *testing.T) {
	box := newBox(t, testKey)
	f := newBareFixture(t, withSecrets(box))
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER)
	noOffer(t, ev0)
	wantEvents(t, f.queueEvents("s"), "no_provider")
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	f.provider(box, "prov", 0, 0)
	offerTo(t, ev0, "s")
	f.waitReason("s", 0)
	wantEvents(t, f.queueEvents("s"), "no_provider", "unspecified")
	acquire(t, c0, "s")
}

// The rejected Acquire schedules a read between creating the provider and
// reporting its models. By the time the worker chooses it, m is available.
func TestProviderReadRacingChoice(t *testing.T) {
	box := newBox(t, testKey)
	ps := newPauseStore()
	f := newBareFixture(t, withSecrets(box), withPause(ps))
	sessions.DisableFallback(f.svc)
	c := f.dial(0, "b0")
	ev := f.attach(c, 8)
	codexDiscovery(t, ev) // Drain the initial ProvidersWanted read before pausing ListProviders.
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	f.settle()
	wantEvents(t, f.queueEvents("s"), "no_provider")

	p := f.storeProvider(box, "prov", 0)
	ps.pauseProvider()
	wantRejected(t, call(t, c, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	wait.Recv(t, ps.entered)
	f.workerModels(p, 0, "m")
	f.use(p.ID, 0)
	ps.resume <- struct{}{}

	offerTo(t, ev, "s")
	f.settle()
	wantEvents(t, f.queueEvents("s"), "no_provider", "unspecified")
}

// An unrelated user's changes invalidate the read without waking s. Even
// with no Wake slots, the retry must publish the current reason on its own.
func TestProviderReadRacingChangesWithFullWakeQueue(t *testing.T) {
	ps := newPauseStore()
	f := newBareFixture(t, withPause(ps))
	sessions.DisableUpkeep(f.svc)
	codexDiscovery(t, f.attach(f.dial(0, "b0"), 8))
	f.session("s", -1)
	f.settle()

	ps.pauseProvider()
	f.input("s", "1", store.InputNormal)
	wait.Recv(t, ps.entered)
	sessions.FillWakes(f.svc, sessions.MaxWakeQueue)
	f.svc.ProvidersChanged("other")
	ps.resume <- struct{}{}
	f.settle()
	wantEvents(t, f.queueEvents("s"))
	if !sessions.Parked(f.svc, "s") {
		t.Fatal("lost the retry when the Wake queue was full")
	}

	ps.pauseProvider()
	sessions.Fallback(f.svc, t.Context())
	wait.Recv(t, ps.entered)
	f.svc.ProvidersChanged("other")
	ps.resume <- struct{}{}
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_NO_PROVIDER)
	wantEvents(t, f.queueEvents("s"), "no_provider")
}

// TestOffersOnlyWhereTheModelIsOffered: a session goes only to workers
// whose provider offers its model; one pinned to a worker whose provider
// does not waits with MODEL_UNAVAILABLE until its model changes to one
// that provider offers.
func TestOffersOnlyWhereTheModelIsOffered(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	other := f.storeProvider(box, "other", 0)
	other = f.update(otherModels(other))
	f.workerModels(other, 0, "o")
	f.use(other.ID, 0)
	c0, c1 := f.dial(0, "b0"), f.dial(1, "b1")
	ev0, ev1 := f.attach(c0, 8), f.attach(c1, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev1, "s")
	noOffer(t, ev0)
	if f.reason("s") != 0 {
		t.Fatalf("offered session has reason %v", f.reason("s"))
	}
	// Worker 0 is refused even when it asks without an Offer.
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	acquire(t, c1, "s")

	f.session("pinned", 0)
	f.input("pinned", "1", store.InputNormal)
	f.waitReason("pinned", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
	noOffer(t, ev0)
	wantEvents(t, f.queueEvents("pinned"), "model_unavailable")
	// A model worker 0's provider offers lets it run.
	f.setModel("pinned", "o")
	offerTo(t, ev0, "pinned")
	f.waitReason("pinned", 0)
	wantEvents(t, f.queueEvents("pinned"), "model_unavailable", "unspecified")
	acquire(t, c0, "pinned")
	if l := f.lease("pinned"); l.ProviderID != other.ID {
		t.Fatalf("lease %+v, want provider %s", l, other.ID)
	}
}

// TestProviderFullQueuesAndWakes: with max_sessions 1 the second session
// waits with PROVIDER_FULL (announced by a KIND_QUEUE event) and runs once
// the first releases its lease.
func TestProviderFullQueuesAndWakes(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	f.provider(box, "prov", 1, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("a", -1)
	f.input("a", "1", store.InputNormal)
	offerTo(t, ev0, "a")
	epoch := acquire(t, c0, "a")
	f.session("b", -1)
	f.input("b", "1", store.InputNormal)
	f.waitReason("b", circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL)
	noOffer(t, ev0)
	wantEvents(t, f.queueEvents("b"), "provider_full")
	// Without an Offer it cannot be taken either.
	wantRejected(t, call(t, c0, wc.Acquire("b", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	if l := f.lease("b"); l.Epoch != 0 {
		t.Fatalf("refused acquisition wrote %+v", l)
	}
	// The release wakes b.
	turn(t, c0, "a", epoch, 1)
	wantOk(t, call(t, c0, wc.Release("a", epoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	offerTo(t, ev0, "b")
	acquire(t, c0, "b")
	f.waitReason("b", 0)
	wantEvents(t, f.queueEvents("b"), "provider_full", "unspecified")
}

// TestProviderFullRaceAtAcquire: two sessions offered while the provider
// had room; the second AcquireLease is refused PROVIDER_FULL, writes
// nothing, and the session waits with PROVIDER_FULL until a release.
func TestProviderFullRaceAtAcquire(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.provider(box, "prov", 0, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("a", -1)
	f.session("b", -1)
	f.input("a", "1", store.InputNormal)
	f.input("b", "1", store.InputNormal)
	offers(t, ev0, "a", "b")
	// Lower the cap behind the offers' back (no ProvidersChanged).
	p.MaxSessions, p.UpdatedAt = 1, ms(f)
	p, err := f.st.UpdateProvider(t.Context(), f.user.ID, p, nil)
	must(t, err)
	f.workerModels(p, 0, "m")
	epoch := acquire(t, c0, "a")
	wantRejected(t, call(t, c0, wc.Acquire("b", true)), circusv1.SessionReply_Rejected_CODE_PROVIDER_FULL)
	f.waitReason("b", circusv1.QueueReason_QUEUE_REASON_PROVIDER_FULL)
	if l := f.lease("b"); l.Epoch != 0 || f.get("b").State != store.SessionQueued {
		t.Fatalf("refused acquisition wrote %+v", l)
	}
	turn(t, c0, "a", epoch, 1)
	wantOk(t, call(t, c0, wc.Release("a", epoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	offerTo(t, ev0, "b")
	acquire(t, c0, "b")
}

// TestAcquireRefusesWithoutProvider: an Offer made while the worker had a
// provider for the model is refused PROVIDER_UNAVAILABLE at AcquireLease
// once the provider no longer offers it, writing nothing; the session
// then waits with MODEL_UNAVAILABLE.
func TestAcquireRefusesWithoutProvider(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.provider(box, "prov", 0, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	// An attach rescan can offer s before the input Wake runs. Drain both
	// so neither can withdraw the Offer after the provider changes.
	f.settle()
	// Behind the Offer's back (no ProvidersChanged).
	p = otherModels(p)
	p.UpdatedAt = ms(f)
	_, err := f.st.UpdateProvider(t.Context(), f.user.ID, p, nil)
	must(t, err)
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	if l := f.lease("s"); l.Epoch != 0 || f.get("s").State != store.SessionQueued {
		t.Fatalf("refused acquisition wrote %+v", l)
	}
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_MODEL_UNAVAILABLE)
}

// TestGetLaunchEnv: fenced like every session op; the decrypted variables
// of the lease's provider, also after the worker chose another one;
// PROVIDER_UNAVAILABLE once that provider no longer offers the session's
// model; READ_ONLY when the transcript is full.
func TestGetLaunchEnv(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.provider(box, "prov", 0, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	epoch := acquire(t, c0, "s")
	wantFenced(t, call(t, c0, wc.LaunchEnv("s", epoch+1)), epoch)
	env := func() []string {
		t.Helper()
		r := call(t, c0, wc.LaunchEnv("s", epoch))
		if r.GetLaunchEnv().GetProviderId() != p.ID {
			t.Fatalf("launch env %v", r)
		}
		var got []string
		for _, v := range r.GetLaunchEnv().GetEnv() {
			got = append(got, v.GetName()+"="+v.GetValue())
		}
		return got
	}
	want := []string{"ANTHROPIC_BASE_URL=https://gw.example", "ANTHROPIC_AUTH_TOKEN=sk-fake-prov",
		"ANTHROPIC_DEFAULT_SONNET_MODEL=m", "FAKE_VAR=fake-value-prov"}
	wantEvents(t, env(), want...)
	// Another provider for the worker leaves the lease's alone.
	f.use(baseProvider, 0)
	f.settle()
	wantEvents(t, env(), want...)
	// The provider dropping the model revokes nothing, but the next start
	// is refused.
	f.update(otherModels(p))
	f.settle()
	// A Nudge for the pending input may still arrive; only a revocation
	// would be wrong.
	noRevoke(t, ev0, "s")
	if l := f.lease("s"); uint64(l.Epoch) != epoch || l.WorkerID == "" {
		t.Fatalf("the change touched the lease: %+v", l)
	}
	wantRejected(t, call(t, c0, wc.LaunchEnv("s", epoch)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
	// The worker releases for its provider: the session queues again and
	// runs with the worker's provider now.
	wantOk(t, call(t, c0, wc.Release("s", epoch, circusv1.ReleaseLease_REASON_PROVIDER)), false)
	if st := f.get("s").State; st != store.SessionQueued {
		t.Fatalf("after REASON_PROVIDER the session is %s", st)
	}
	offerTo(t, ev0, "s")
	epoch = acquire(t, c0, "s")
	if l := f.lease("s"); l.ProviderID != baseProvider {
		t.Fatalf("lease %+v, want provider %s", l, baseProvider)
	}

	// READ_ONLY when the transcript is full.
	err := storetest.MakeReadOnly(t.Context(), f.st, "s", ms(f))
	must(t, err)
	wantRejected(t, call(t, c0, wc.LaunchEnv("s", epoch)), circusv1.SessionReply_Rejected_CODE_READ_ONLY)
}

// TestProviderUnreadable: unreadable secrets keep the session from the
// worker with SECRETS_UNREADABLE; re-entering them lets it run.
func TestProviderUnreadable(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	other := newBox(t, bytes.Repeat([]byte{4}, providers.KeyBytes))
	p := f.provider(other, "unreadable", 0, 0) // sealed with another key
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE)
	noOffer(t, ev0)
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)

	// Re-entering the secrets lets it run.
	sealed, err := box.Seal(p.ID, providers.Secrets{Key: "k", Env: []providers.EnvValue{{Name: "FAKE_VAR", Value: "v"}}})
	must(t, err)
	p.Secrets = sealed
	p = f.update(p)
	f.workerModels(p, 0, "m")
	f.svc.ProvidersChanged(f.user.ID)
	offerTo(t, ev0, "s")
}

// TestWorkerOfflineReason: a session whose only possible worker is
// offline waits with WORKER_OFFLINE. Once it is online and busy, the
// next session pinned to it waits with WORKERS_FULL.
func TestWorkerOfflineReason(t *testing.T) {
	f := newFixture(t)
	near := f.localWorker("near")
	f.provider(f.cfg.Secrets, "local-provider", 0, near)
	f.localSession("s", near)
	f.input("s", "1", store.InputNormal)
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	c0 := f.dial(near, "b0")
	ev0 := f.attach(c0, 1)
	offerTo(t, ev0, "s")
	f.waitReason("s", 0)
	acquire(t, c0, "s")
	f.localSession("t", near)
	f.input("t", "1", store.InputNormal)
	f.settle()
	if r := f.reason("t"); r != circusv1.QueueReason_QUEUE_REASON_WORKERS_FULL {
		t.Fatalf("session waiting for capacity has reason %v, want WORKERS_FULL", r)
	}
}

// TestQueueReasonsGiveWayToLeases: entries that hold only a queue reason
// never keep a lease out of the full table.
func TestQueueReasonsGiveWayToLeases(t *testing.T) {
	f := newFixture(t)
	sessions.DisableFallback(f.svc)
	for _, id := range []string{"q1", "q2"} {
		f.session(id, 1) // worker 1 never connects
		f.input(id, "1", store.InputNormal)
		f.waitReason(id, circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	}
	sessions.SetMaxTracked(f.svc, sessions.Tracked(f.svc))
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("run", -1)
	f.input("run", "1", store.InputNormal)
	offerTo(t, ev0, "run")
	acquire(t, c0, "run")
	if n := sessions.Tracked(f.svc); n != 2 {
		t.Fatalf("tracked %d, want 2", n)
	}
	// The evicted reason did not clear, so no event says it did.
	for _, id := range []string{"q1", "q2"} {
		wantEvents(t, f.queueEvents(id), "worker_offline")
	}
}

// TestAcquireRefusesUnreadableSecrets: secrets that stopped opening after
// the Offer refuse the acquisition with PROVIDER_UNAVAILABLE, write
// nothing, and the session waits with SECRETS_UNREADABLE.
func TestAcquireRefusesUnreadableSecrets(t *testing.T) {
	for _, fresh := range []bool{true, false} {
		t.Run(map[bool]string{true: "fresh", false: "not fresh"}[fresh], func(t *testing.T) {
			box := newBox(t, testKey)
			f := newFixture(t, withSecrets(box))
			p := f.provider(box, "prov", 0, 0)
			c0 := f.dial(0, "b0")
			ev0 := f.attach(c0, 8)
			f.session("s", -1)
			f.input("s", "1", store.InputNormal)
			offerTo(t, ev0, "s")
			// No evaluation still queued sees the change below and
			// withdraws the Offer first.
			f.settle()
			// Resealed with another key behind the Offer's back.
			sealed, err := newBox(t, bytes.Repeat([]byte{5}, providers.KeyBytes)).Seal(p.ID, providers.Secrets{Key: "k", Env: []providers.EnvValue{{Name: "FAKE_VAR"}}})
			must(t, err)
			p.Secrets, p.UpdatedAt = sealed, ms(f)
			p, err = f.st.UpdateProvider(t.Context(), f.user.ID, p, nil)
			must(t, err)
			f.workerModels(p, 0, "m")
			wantRejected(t, call(t, c0, wc.Acquire("s", fresh)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
			if l := f.lease("s"); l.Epoch != 0 || f.get("s").State != store.SessionQueued {
				t.Fatalf("refused acquisition wrote %+v", l)
			}
			f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE)
		})
	}
}

// hideProvider is a store whose transactions no longer find one provider,
// as if it had been deleted under a live lease.
type hideProvider struct {
	store.Store
	id atomic.Value // string
}

func (h *hideProvider) Tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	return h.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error { return fn(ctx, hiddenOps{tx, h}) })
}

type hiddenOps struct {
	store.Ops
	h *hideProvider
}

func (o hiddenOps) GetProvider(ctx context.Context, userID, id string, now int64) (store.Provider, error) {
	if hidden, _ := o.h.id.Load().(string); hidden == id {
		return store.Provider{}, store.ErrNotFound
	}
	return o.Ops.GetProvider(ctx, userID, id, now)
}

// TestLaunchEnvDeletedProvider: a lease's provider gone under a live
// lease is PROVIDER_UNAVAILABLE.
func TestLaunchEnvDeletedProvider(t *testing.T) {
	box := newBox(t, testKey)
	hide := &hideProvider{}
	f := newFixture(t, withSecrets(box), func(c *sessions.Config) {
		hide.Store = c.Store
		c.Store = hide
	})
	p := f.provider(box, "prov", 0, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	epoch := acquire(t, c0, "s")
	hide.id.Store(p.ID)
	wantRejected(t, call(t, c0, wc.LaunchEnv("s", epoch)), circusv1.SessionReply_Rejected_CODE_PROVIDER_UNAVAILABLE)
}

// A release can precede registration of the waiter. Discard the stale
// evaluation and offer from a fresh read without announcing PROVIDER_FULL.
func TestProviderReadRacingRelease(t *testing.T) {
	box := newBox(t, testKey)
	ps := newPauseStore()
	f := newFixture(t, withSecrets(box), withPause(ps))
	sessions.DisableFallback(f.svc)
	f.provider(box, "prov", 1, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("a", -1)
	f.input("a", "1", store.InputNormal)
	offerTo(t, ev0, "a")
	epoch := acquire(t, c0, "a")
	f.session("b", -1)
	f.settle()
	ps.pauseProvider()
	f.input("b", "1", store.InputNormal)
	wait.Recv(t, ps.entered) // b's evaluation read the provider full
	turn(t, c0, "a", epoch, 1)
	wantOk(t, call(t, c0, wc.Release("a", epoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	ps.resume <- struct{}{}
	offerTo(t, ev0, "b")
	wantEvents(t, f.queueEvents("b"))
}

// TestProvidersChangedScansUntracked: ProvidersChanged evaluates every
// queued session of the user, also those the scheduler never saw and no
// rescan reaches (the only worker is full): after their provider's secrets
// became unreadable they wait with SECRETS_UNREADABLE.
func TestProvidersChangedScansUntracked(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	sessions.DisableFallback(f.svc)
	p := f.provider(box, "prov", 0, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 1)
	f.session("busy", -1)
	f.input("busy", "1", store.InputNormal)
	offerTo(t, ev0, "busy")
	acquire(t, c0, "busy")
	f.session("u", -1)
	_, err := f.st.SubmitInput(t.Context(), store.Input{InputID: "u-1", SessionID: "u", ClientMsgID: "1", Kind: store.InputUser, Text: "x", Priority: store.InputNormal, CreatedAt: ms(f)})
	must(t, err) // queued, no Wake
	f.settle()
	if r := f.reason("u"); r != 0 {
		t.Fatalf("untracked session has reason %v", r)
	}
	sealed, err := newBox(t, bytes.Repeat([]byte{6}, providers.KeyBytes)).Seal(p.ID, providers.Secrets{Key: "k", Env: []providers.EnvValue{{Name: "FAKE_VAR"}}})
	must(t, err)
	p.Secrets = sealed
	p = f.update(p)
	f.workerModels(p, 0, "m")
	f.svc.ProvidersChanged(f.user.ID)
	f.waitReason("u", circusv1.QueueReason_QUEUE_REASON_PROVIDER_SECRETS_UNREADABLE)
}

// TestFallbackRederivesStaleReasons: a reason no event re-derived for
// ReasonRecheck is evaluated again by the fallback, so one whose session
// left the queue unseen clears; a fresher one is left alone.
func TestFallbackRederivesStaleReasons(t *testing.T) {
	f := newFixture(t)
	// Advance the clock for the manual fallback without running the
	// periodic removal sweep, which independently wakes deleted sessions.
	sessions.DisableUpkeep(f.svc)
	f.session("s", 1) // worker 1 never connects
	f.input("s", "1", store.InputNormal)
	f.waitReason("s", circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE)
	// The session leaves the queue without a Wake.
	err := f.st.MarkSessionDeleting(t.Context(), "s", ms(f))
	must(t, err)
	f.clk.Advance(sessions.ReasonRecheck - time.Second)
	sessions.Fallback(f.svc, t.Context())
	f.settle()
	if r := f.reason("s"); r != circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE {
		t.Fatalf("a fresh reason was evaluated again: %v", r)
	}
	f.clk.Advance(time.Second)
	sessions.Fallback(f.svc, t.Context())
	f.waitReason("s", 0)
}

// TestWorkerProviderChangeMovesOffer: an Offer to a worker that then
// chooses a provider without the session's model is withdrawn, and the
// session is offered to a worker whose new provider offers it.
func TestWorkerProviderChangeMovesOffer(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	sessions.DisableFallback(f.svc)
	other := f.storeProvider(box, "other", 0)
	f.update(otherModels(other))
	f.use(other.ID, 1)
	c0, c1 := f.dial(0, "b0"), f.dial(1, "b1")
	ev0, ev1 := f.attach(c0, 8), f.attach(c1, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	f.use(other.ID, 0)
	f.use(baseProvider, 1)
	offerTo(t, ev1, "s")
	wantRejected(t, call(t, c0, wc.Acquire("s", true)), circusv1.SessionReply_Rejected_CODE_NOT_OFFERED)
	acquire(t, c1, "s")
}

// settleCounter counts the scheduler's SettleSession reads.
type settleCounter struct {
	store.Store
	n atomic.Int64
}

func (c *settleCounter) SettleSession(ctx context.Context, id string, now int64) (store.SessionSettled, error) {
	c.n.Add(1)
	return c.Store.SettleSession(ctx, id, now)
}

// TestFallbackRecheckCap: one fallback pass evaluates at most
// MaxReasonRechecks of the reasons due for a recheck; the next pass takes
// the rest.
func TestFallbackRecheckCap(t *testing.T) {
	counter := &settleCounter{}
	f := newFixture(t, func(c *sessions.Config) {
		counter.Store = c.Store
		c.Store = counter
	})
	sessions.DisableUpkeep(f.svc)
	const extra = 10
	n := sessions.MaxReasonRechecks + extra
	for i := range n {
		id := fmt.Sprintf("s%03d", i)
		f.session(id, -1)
		f.input(id, "1", store.InputNormal)
	}
	f.settle()
	for i := range n {
		if r := f.reason(fmt.Sprintf("s%03d", i)); r != circusv1.QueueReason_QUEUE_REASON_WORKER_OFFLINE {
			t.Fatalf("reason %v", r)
		}
	}
	f.clk.Advance(sessions.ReasonRecheck)
	for _, want := range []int64{sessions.MaxReasonRechecks, extra, 0} {
		counter.n.Store(0)
		sessions.Fallback(f.svc, t.Context())
		f.settle()
		if got := counter.n.Load(); got != want {
			t.Fatalf("fallback pass evaluated %d sessions, want %d", got, want)
		}
	}
}

// pagedRestart answers Start's first extension page with a cursor and
// records what the next page is asked for.
type pagedRestart struct {
	store.Store
	calls  []*store.RestartCursor
	nows   []int64
	cursor store.RestartCursor
}

func (p *pagedRestart) ExtendLeasesAfterRestart(_ context.Context, now, _ int64, after *store.RestartCursor, limit int) (int, *store.RestartCursor, error) {
	p.calls = append(p.calls, after)
	p.nows = append(p.nows, now)
	if len(p.calls) == 1 {
		return limit, &p.cursor, nil
	}
	return 0, nil, nil
}

// TestStartExtendsLeasesInPages: Start runs the restart extension page by
// page, passing each page's cursor on with the same time, until the store
// says the run is done.
func TestStartExtendsLeasesInPages(t *testing.T) {
	p := &pagedRestart{cursor: store.RestartCursor{Providers: true, ProviderID: "p", Within: true, AcquiredAt: 7, SessionID: "s"}}
	newFixture(t, func(c *sessions.Config) { p.Store = c.Store; c.Store = p })
	if len(p.calls) != 2 || p.calls[0] != nil || p.calls[1] == nil || *p.calls[1] != p.cursor || p.nows[0] != p.nows[1] {
		t.Fatalf("pages asked for %v at %v", p.calls, p.nows)
	}
}

// pauseSweep holds the next lease expiry sweep until resume is closed.
type pauseSweep struct {
	store.Store
	next            atomic.Bool
	entered, resume chan struct{}
}

func (p *pauseSweep) ExpireLeases(ctx context.Context, now int64, limit int) ([]store.LeaseLoss, error) {
	if p.next.Swap(false) {
		close(p.entered)
		select {
		case <-p.resume:
		case <-ctx.Done():
		}
	}
	return p.Store.ExpireLeases(ctx, now, limit)
}

// TestUpkeepRoundDueDuringRound: a round due while the previous round's
// store work ran starts at once, not one interval after that work ends.
func TestUpkeepRoundDueDuringRound(t *testing.T) {
	p := &pauseSweep{entered: make(chan struct{}), resume: make(chan struct{})}
	f := newFixture(t, func(c *sessions.Config) { p.Store = c.Store; c.Store = p })
	p.next.Store(true)
	f.clk.Advance(sessions.SweepInterval)
	wait.Recv(t, p.entered)
	// The next sweep falls due while this one waits on the store.
	f.clk.Advance(sessions.SweepInterval)
	close(p.resume)
	wait.For(t, func() bool { return sessions.Rounds(f.svc) == 2 })
}

// stepOnArm is a fake clock that, when a timer is armed for the instant at
// (by After or Until), first advances to it: another goroutine moving the
// clock between a reader's Now and its arming.
type stepOnArm struct {
	*clock.Fake
	mu sync.Mutex
	at time.Time
}

func (c *stepOnArm) arming(at time.Time) {
	c.mu.Lock()
	hit := !c.at.IsZero() && at.Equal(c.at)
	if hit {
		c.at = time.Time{}
	}
	c.mu.Unlock()
	if hit {
		c.Advance(at.Sub(c.Now()))
	}
}

func (c *stepOnArm) After(d time.Duration) <-chan time.Time {
	c.arming(c.Now().Add(d))
	return c.Fake.After(d)
}

func (c *stepOnArm) Until(at time.Time) <-chan time.Time {
	c.arming(at)
	return c.Fake.Until(at)
}

// TestFirstUpkeepDespiteAdvanceWhileArming: the first upkeep round runs
// once the clock reaches its time, even when the clock gets there while
// Start arms the alarm.
func TestFirstUpkeepDespiteAdvanceWhileArming(t *testing.T) {
	f := newFixture(t, func(c *sessions.Config) {
		fake := c.Clock.(*clock.Fake)
		c.Clock = &stepOnArm{Fake: fake, at: fake.Now().Add(sessions.SweepInterval)}
	})
	wait.For(t, func() bool { return sessions.Rounds(f.svc) == 1 })
}
