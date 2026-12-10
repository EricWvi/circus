package sessions_test

import (
	"context"
	"errors"
	"math"
	"slices"
	"sync"
	"testing"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/providers"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
)

// leaseUnder leases a new session id with model on worker 0, which uses
// provider p, and returns its epoch and the worker's connection.
func (f *fixture) leaseUnder(p store.Provider, id, model string) (uint64, *wc.Client) {
	f.t.Helper()
	f.workerModels(p, 0, model)
	f.use(p.ID, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session(id, -1)
	if model != "m" {
		f.setModel(id, model)
	}
	f.input(id, "1", store.InputNormal)
	offerTo(f.t, ev0, id)
	return acquire(f.t, c0, id), c0
}

// TestLaunchEnvOAuth: an OAuth token provider's CLI gets
// CLAUDE_CODE_OAUTH_TOKEN and the custom variables, no ANTHROPIC_*.
func TestLaunchEnvOAuth(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	sealed, err := box.Seal("sub", providers.Secrets{Key: "sk-ant-oat01-fake", Env: []providers.EnvValue{{Name: "FAKE_VAR", Value: "fake-value"}}})
	must(t, err)
	p, err := f.st.CreateProvider(t.Context(), store.Provider{ID: "sub", UserID: f.user.ID, Name: "sub", Kind: store.ProviderKindClaudeCode,
		Credential: store.ProviderCredentialOAuth, Secrets: sealed, KeyLast4: "fake", EnvNames: []string{"FAKE_VAR"}, EnvLast4: []string{"alue"},
		CreatedAt: ms(f), UpdatedAt: ms(f)})
	must(t, err)
	epoch, c0 := f.leaseUnder(p, "s", "claude-opus-5-5")
	r := call(t, c0, wc.LaunchEnv("s", epoch))
	var got, names []string
	for _, v := range r.GetLaunchEnv().GetEnv() {
		got = append(got, v.GetName()+"="+v.GetValue())
		names = append(names, v.GetName())
	}
	// A failure names the variables, never a value.
	if !slices.Equal(got, []string{"CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-fake", "FAKE_VAR=fake-value"}) {
		t.Fatalf("launch env %v: not the token and the custom variable alone, with their values", names)
	}
}

var reportClockStart = clock.New().Now().UnixMilli()

// sendReport sends a one-way ProviderReport for session id at epoch on c.
func (f *fixture) sendReport(c *wc.Client, id string, epoch uint64, at int64, usage *circusv1.ProviderUsage) {
	f.t.Helper()
	// Each previous send has crossed the receive loop before its clock advances.
	origin := time.UnixMilli(reportClockStart)
	f.clk.Advance(origin.Add(time.Duration(at) * time.Millisecond).Sub(f.clk.Now()))
	must(f.t, c.SendRaw(wait.Ctx(f.t), wc.ProviderReport(&circusv1.ProviderReport{
		SessionId: id, Epoch: epoch, Usage: usage,
	})))
	call(f.t, c, wc.State(id, epoch))
}

func usageOf(ws ...*circusv1.ProviderUsage_Window) *circusv1.ProviderUsage {
	return &circusv1.ProviderUsage{Windows: ws}
}

func window(name string, u float64) *circusv1.ProviderUsage_Window {
	return &circusv1.ProviderUsage_Window{Name: name, Utilization: u, ResetsAtUnixMs: 5000, Status: circusv1.ProviderUsage_Window_STATUS_ALLOWED}
}

// stored reads provider id as stored.
func (f *fixture) stored(id string) store.Provider {
	f.t.Helper()
	p, err := f.st.GetProvider(f.t.Context(), f.user.ID, id, ms(f))
	must(f.t, err)
	return p
}

func TestProviderReports(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.provider(box, "prov", 0, 0)
	c0 := f.dial(0, "reporter")
	ev0 := f.attach(c0, 2)
	lease := func(id string) uint64 {
		f.session(id, 0)
		f.input(id, "1", store.InputNormal)
		offerTo(t, ev0, id)
		return acquire(t, c0, id)
	}
	epoch, barrier := lease("s"), lease("barrier")

	f.sendReport(c0, "s", epoch, 100, &circusv1.ProviderUsage{ObservedAtUnixMs: 1, Windows: []*circusv1.ProviderUsage_Window{window("five_hour", 1.5)}})
	wait.For(t, func() bool {
		return f.stored(p.ID).Usage != nil && f.stored(p.ID).Usage.ObservedAt == reportClockStart+100
	})
	got := f.stored(p.ID)
	if got.Usage == nil || got.Usage.ObservedAt != reportClockStart+100 || got.Usage.Windows[0].Utilization != 1 || got.UpdatedAt != p.UpdatedAt {
		t.Fatalf("stored %+v", got)
	}

	// Hold the writer while an earlier valid report from another lease
	// and the invalid reports collect in its next batch.
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(c0, "s", epoch, 100, usageOf(window("five_hour", 1.5)))
	wait.Recv(t, gate.entered)
	f.sendReport(c0, "barrier", barrier, 150, usageOf(window("five_hour", 1.5)))

	// Dropped, each: invalid, unknown, not current, or from the wrong lease.
	for _, bad := range []struct {
		id    string
		epoch uint64
		at    int64
		usage *circusv1.ProviderUsage
	}{
		{"s", epoch, 200, nil},
		{"s", epoch, 200, usageOf(window("five_hour", math.NaN()))},
		{"s", epoch, 200, usageOf(window("five_hour", math.Inf(1)))},
		{"s", epoch, 200, usageOf(window("five_hour", -0.1))},
		{"s", epoch, 200, usageOf(window("Five hour", 0.2))},
		{"s", epoch, 200, usageOf(window("a", 0.2), window("a", 0.3))},
		{"s", epoch + 1, 200, usageOf(window("five_hour", 0.2))},
		{"nope", 3, 200, usageOf(window("five_hour", 0.2))},
	} {
		f.sendReport(c0, bad.id, bad.epoch, bad.at, bad.usage)
	}
	// State crosses the receive loop. The valid report crosses the writer:
	// if a later invalid report won the batch, this report would not land.
	if r := call(t, c0, wc.State("s", epoch)); r.GetState() == nil {
		t.Fatalf("state after dropped reports: %v", r)
	}
	gate.release()
	wait.For(t, func() bool { return f.stored(p.ID).Usage.ObservedAt == reportClockStart+150 })
	if got := f.stored(p.ID); len(got.Usage.Windows) != 1 || got.Usage.Windows[0].Utilization != 1 {
		t.Fatalf("after the dropped reports %+v", got.Usage)
	}
	// A worker's clock, even far ahead, is ignored.
	f.sendReport(c0, "s", epoch, 400, &circusv1.ProviderUsage{ObservedAtUnixMs: math.MaxInt64, Windows: []*circusv1.ProviderUsage_Window{window("five_hour", 0.3)}})
	wait.For(t, func() bool { return f.stored(p.ID).Usage.ObservedAt == reportClockStart+400 })
}

// TestReportWriterKeepsAnOlderLeasesPart: a newer part whose lease ends
// before the writer applies it does not cost an older part of another
// lease of the same provider that is still current.
func TestReportWriterKeepsAnOlderLeasesPart(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.storeProvider(box, "prov", 0)
	f.workerModels(p, 0, "m")
	f.use(p.ID, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	lease := func(id string) uint64 {
		f.session(id, -1)
		f.input(id, "1", store.InputNormal)
		offerTo(t, ev0, id)
		return acquire(t, c0, id)
	}
	ea, eb := lease("a"), lease("b")
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(c0, "a", ea, 50, usageOf(window("five_hour", 0.1)))
	wait.Recv(t, gate.entered) // the writer waits with a's usage
	f.sendReport(c0, "a", ea, 100, usageOf(window("five_hour", 0.3)))
	f.sendReport(c0, "b", eb, 200, usageOf(window("five_hour", 0.4)))
	turn(t, c0, "b", eb, 1)
	wantOk(t, call(t, c0, wc.Release("b", eb, circusv1.ReleaseLease_REASON_IDLE)), false)
	gate.release()
	wait.For(t, func() bool {
		return f.stored(p.ID).Usage != nil && f.stored(p.ID).Usage.ObservedAt == reportClockStart+100
	})
	if got := f.stored(p.ID); got.Usage.Windows[0].Utilization != 0.3 {
		t.Fatalf("stored %+v", got)
	}
}

// writerGate holds the writer before each report part it writes, once
// armed, until opened.
type writerGate struct {
	mu      sync.Mutex
	armed   bool
	done    int // parts written or dropped
	entered chan struct{}
	open    chan struct{}
}

func newWriterGate(t *testing.T, svc *sessions.Service) *writerGate {
	g := &writerGate{entered: make(chan struct{}, 16), open: make(chan struct{})}
	sessions.SetReportHook(svc, func(done bool) {
		g.mu.Lock()
		armed := g.armed
		if done {
			g.done++
		}
		g.mu.Unlock()
		if armed && !done {
			g.entered <- struct{}{}
			<-g.open
		}
	})
	// Opened before the fixture stops, should the test end early.
	t.Cleanup(g.release)
	return g
}

func (g *writerGate) finished() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.done
}

func (g *writerGate) arm() {
	g.mu.Lock()
	g.armed = true
	g.mu.Unlock()
}

func (g *writerGate) release() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.armed {
		g.armed = false
		close(g.open)
	}
}

// recordUsage records the times SetProviderUsage is called with.
type recordUsage struct {
	store.Store
	mu  sync.Mutex
	ats []int64
}

func (r *recordUsage) Tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	return r.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error { return fn(ctx, recordedOps{tx, r}) })
}

func (r *recordUsage) times() []int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.ats)
}

type recordedOps struct {
	store.Ops
	r *recordUsage
}

func (o recordedOps) SetProviderUsage(ctx context.Context, id string, usage store.ProviderUsage) (bool, error) {
	o.r.mu.Lock()
	o.r.ats = append(o.r.ats, usage.ObservedAt)
	o.r.mu.Unlock()
	return o.Ops.SetProviderUsage(ctx, id, usage)
}

// TestReportWriterCoalesces: while the writer is stalled, session
// operations go on, and the reports that arrive meanwhile wait as one per
// provider and session. Equal timestamps preserve receive order.
func TestReportWriterCoalesces(t *testing.T) {
	box := newBox(t, testKey)
	rec := &recordUsage{}
	f := newFixture(t, withSecrets(box), func(c *sessions.Config) {
		rec.Store = c.Store
		c.Store = rec
	})
	p := f.storeProvider(box, "prov", 0)
	epoch, c0 := f.leaseUnder(p, "s", "m")
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(c0, "s", epoch, 100, usageOf(window("five_hour", 0.2)))
	wait.Recv(t, gate.entered)
	// The writer waits; the connection's operations do not.
	if r := call(t, c0, wc.State("s", epoch)); r.GetState() == nil {
		t.Fatalf("state while the writer waits: %v", r)
	}
	f.sendReport(c0, "s", epoch, 200, usageOf(window("five_hour", 0.3)))
	f.sendReport(c0, "s", epoch, 300, usageOf(window("five_hour", 0.4)))
	f.sendReport(c0, "s", epoch, 310, usageOf(window("five_hour", 0.4)))
	f.sendReport(c0, "s", epoch, 320, usageOf(window("five_hour", 0.5)))
	// The clock steps backwards. The last receipt still replaces the pending usage.
	f.sendReport(c0, "s", epoch, 150, usageOf(window("five_hour", 0.1)))
	// A report under another epoch is dropped on receipt: it does not take
	// the place of the newer ones that wait.
	f.sendReport(c0, "s", epoch+1, 320, usageOf(window("five_hour", 0.9)))
	// Handled in receive order: once this answers, all of them wait.
	call(t, c0, wc.State("s", epoch))
	gate.release()
	wait.For(t, func() bool { u := f.stored(p.ID).Usage; return u != nil && u.ObservedAt == reportClockStart+320 })
	got := f.stored(p.ID)
	if got.Usage.ObservedAt != reportClockStart+320 || got.Usage.Windows[0].Utilization != 0.1 {
		t.Fatalf("stored %+v", got)
	}
	if ats := rec.times(); !slices.Equal(ats, []int64{reportClockStart + 100, reportClockStart + 320}) {
		t.Fatalf("usage written at %v, want 100 then 320", ats)
	}
	// If the control plane clock moves back, the stored time still wins.
	f.sendReport(c0, "s", epoch, 250, usageOf(window("five_hour", 0.6)))
	wait.For(t, func() bool { return f.stored(p.ID).Usage.Windows[0].Utilization == 0.6 })
	if got := f.stored(p.ID); got.Usage.ObservedAt != reportClockStart+320 {
		t.Fatalf("a later receipt after a clock step was lost: %+v", got)
	}
}

// TestReportStaleLeaseAtApply: a report taken under the current lease is
// dropped when that lease ended before the writer applied it, even though
// the session holds a new lease under the same provider by then.
func TestReportStaleLeaseAtApply(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.storeProvider(box, "prov", 0)
	f.workerModels(p, 0, "m")
	f.use(p.ID, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	f.session("s", -1)
	f.input("s", "1", store.InputNormal)
	offerTo(t, ev0, "s")
	epoch := acquire(t, c0, "s")
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(c0, "s", epoch, 100, usageOf(window("five_hour", 0.5)))
	wait.Recv(t, gate.entered)
	turn(t, c0, "s", epoch, 1)
	wantOk(t, call(t, c0, wc.Release("s", epoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	f.input("s", "2", store.InputNormal)
	offerTo(t, ev0, "s")
	if again := acquire(t, c0, "s"); again <= epoch || f.lease("s").ProviderID != p.ID {
		t.Fatalf("new lease %+v", f.lease("s"))
	}
	gate.release()
	// The report was tried and dropped.
	wait.For(t, func() bool { return gate.finished() == 1 })
	if got := f.stored(p.ID); got.Usage != nil {
		t.Fatalf("the stale lease's report was stored: %+v", got)
	}
}

// TestLeaseProviderID: a session read tells the provider of its lease
// while one is held, and "" before and after.
func TestLeaseProviderID(t *testing.T) {
	box := newBox(t, testKey)
	f := newFixture(t, withSecrets(box))
	p := f.storeProvider(box, "prov", 0)
	f.session("other", -1)
	if got := f.get("other").LeaseProviderID; got != "" {
		t.Fatalf("before %q", got)
	}
	epoch, c0 := f.leaseUnder(p, "s", "m")
	if got := f.get("s").LeaseProviderID; got != p.ID {
		t.Fatalf("held %q", got)
	}
	turn(t, c0, "s", epoch, 1)
	wantOk(t, call(t, c0, wc.Release("s", epoch, circusv1.ReleaseLease_REASON_IDLE)), false)
	if got := f.get("s").LeaseProviderID; got != "" {
		t.Fatalf("released %q", got)
	}
}

// failUsageAt makes SetProviderUsage fail for the store (not a
// fence) when called with time at.
type failUsageAt struct {
	store.Store
	at int64
}

func (f *failUsageAt) Tx(ctx context.Context, fn func(ctx context.Context, tx store.Ops) error) error {
	return f.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error { return fn(ctx, failingOps{tx, f.at}) })
}

type failingOps struct {
	store.Ops
	at int64
}

func (o failingOps) SetProviderUsage(ctx context.Context, id string, usage store.ProviderUsage) (bool, error) {
	if usage.ObservedAt == o.at {
		return false, errors.New("disk I/O error")
	}
	return o.Ops.SetProviderUsage(ctx, id, usage)
}

// TestReportWriterStopsOnStoreError: a part the store fails to write is
// dropped and ends that kind for the provider in this pass: the older
// candidates of other leases are not tried after it (only a lease that is
// not current any more passes to the next).
func TestReportWriterStopsOnStoreError(t *testing.T) {
	box := newBox(t, testKey)
	fail := &failUsageAt{at: reportClockStart + 200}
	f := newFixture(t, withSecrets(box), func(c *sessions.Config) {
		fail.Store = c.Store
		c.Store = fail
	})
	p := f.storeProvider(box, "prov", 0)
	f.workerModels(p, 0, "m")
	f.use(p.ID, 0)
	c0 := f.dial(0, "b0")
	ev0 := f.attach(c0, 8)
	lease := func(id string) uint64 {
		f.session(id, -1)
		f.input(id, "1", store.InputNormal)
		offerTo(t, ev0, id)
		return acquire(t, c0, id)
	}
	ea, eb := lease("a"), lease("b")
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(c0, "a", ea, 50, usageOf(window("five_hour", 0.1)))
	wait.Recv(t, gate.entered) // the writer waits with a's usage
	f.sendReport(c0, "a", ea, 100, usageOf(window("five_hour", 0.3)))
	f.sendReport(c0, "b", eb, 200, usageOf(window("five_hour", 0.4))) // the store fails it
	call(t, c0, wc.State("a", ea))                                    // both taken, in receive order
	gate.release()
	wait.For(t, func() bool { return gate.finished() >= 2 })
	if got := f.stored(p.ID); got.Usage.ObservedAt != reportClockStart+50 {
		t.Fatalf("an older candidate was written after the store failed the newer one: %+v", got.Usage)
	}
}

func TestReportReceiptOrderAcrossConnections(t *testing.T) {
	f := newFixture(t)
	ids := []string{"a", "b"}
	clients := []*wc.Client{f.dial(0, "w0"), f.dial(1, "w1")}
	epochs := make([]uint64, len(ids))
	for i, id := range ids {
		ev := f.attach(clients[i], 2)
		f.session(id, i)
		f.input(id, "1", store.InputNormal)
		offerTo(t, ev, id)
		epochs[i] = acquire(t, clients[i], id)
	}
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(clients[0], ids[0], epochs[0], 90, usageOf(window("five_hour", 0)))
	wait.Recv(t, gate.entered)
	for i, id := range ids {
		f.sendReport(clients[i], id, epochs[i], 100, usageOf(window("five_hour", float64(i+1)/10)))
	}
	gate.release()
	wait.For(t, func() bool { return gate.finished() >= 2 })
	p := f.stored(baseProvider)
	if p.Usage.ObservedAt != reportClockStart+100 || p.Usage.Windows[0].Utilization != 0.2 {
		t.Fatal("the last receipt did not win for usage")
	}
}

func TestQuotaReportsMergeAcrossWorkers(t *testing.T) {
	f := newFixture(t)
	p := f.stored(baseProvider)
	clients := []*wc.Client{f.dial(0, "fable"), f.dial(1, "opus")}
	ids := []string{"fable", "opus"}
	epochs := make([]uint64, len(ids))
	for i, id := range ids {
		f.workerModels(p, i, "m", "claude-fable", "claude-opus")
		ev := f.attach(clients[i], 2)
		f.session(id, i)
		f.setModel(id, "claude-"+id)
		offerTo(t, ev, id)
		epochs[i] = acquire(t, clients[i], id)
	}
	gate := newWriterGate(t, f.svc)
	gate.arm()
	f.sendReport(clients[0], ids[0], epochs[0], 100, usageOf(window("five_hour", 0.1)))
	wait.Recv(t, gate.entered)
	reset := ms(f) + 60_000
	fable := &circusv1.ProviderUsage_Window{Name: "model_fable", ModelScoped: true, ModelMatch: "claude-fable",
		Utilization: 1, ResetsAtUnixMs: reset}
	opus := &circusv1.ProviderUsage_Window{Name: "model_opus", ModelScoped: true, ModelMatch: "claude-opus",
		Utilization: 0.2, ResetsAtUnixMs: reset}
	f.sendReport(clients[0], ids[0], epochs[0], 200, usageOf(window("five_hour", 0.2), fable))
	f.sendReport(clients[1], ids[1], epochs[1], 200, usageOf(window("five_hour", 0.4), opus))
	// Coalescing another report from B keeps its model window and advances
	// only the account snapshot.
	f.sendReport(clients[1], ids[1], epochs[1], 300, usageOf(window("seven_day", 0.3)))
	gate.release()
	wait.For(t, func() bool { return gate.finished() >= 2 })
	u := f.stored(p.ID).Usage
	if u == nil || len(u.Windows) != 3 || u.Windows[0].Name != "seven_day" ||
		u.Windows[1].Name != "model_opus" || u.Windows[2].Name != "model_fable" {
		t.Fatalf("merged windows = %+v", u)
	}
	// An account-only event in a later batch leaves committed model
	// windows in place and replaces the committed account set.
	f.sendReport(clients[0], ids[0], epochs[0], 400, usageOf(window("five_hour", 0.5)))
	wait.For(t, func() bool { return gate.finished() >= 3 })
	committed := f.stored(p.ID).Usage
	if committed == nil || len(committed.Windows) != 3 || committed.Windows[0].Name != "five_hour" ||
		committed.Windows[1] != u.Windows[1] || committed.Windows[2] != u.Windows[2] {
		t.Fatalf("account-only event lost model windows: %+v", committed)
	}
	f.session("waiting", -1)
	f.setModel("waiting", "claude-fable")
	f.waitReason("waiting", quotaExhausted)
}

func TestQuotaReportsUseProviderCredentialVersion(t *testing.T) {
	for _, change := range []string{"token", "endpoint"} {
		t.Run(change, func(t *testing.T) { testQuotaReportCredentialChange(t, change) })
	}
}

func testQuotaReportCredentialChange(t *testing.T, change string) {
	f := newFixture(t)
	box := f.cfg.Secrets
	secrets, err := box.Seal("oauth", providers.Secrets{Key: "sk-ant-oat01-fake"})
	must(t, err)
	p, err := f.st.CreateProvider(t.Context(), store.Provider{ID: "oauth", Name: "Subscription", UserID: f.user.ID,
		Kind: store.ProviderKindClaudeCode, Credential: store.ProviderCredentialOAuth, Secrets: secrets,
		CreatedAt: ms(f), UpdatedAt: ms(f)})
	must(t, err)
	f.workerModels(p, 0, "m")
	f.use(p.ID, 0)
	c := f.dial(0, "reporter")
	ev := f.attach(c, 3)
	f.session("old", 0)
	f.input("old", "go", store.InputNormal)
	offerTo(t, ev, "old")
	epoch := acquire(t, c, "old")
	before := f.lease("old")
	if before.ProviderCredentialVersion != p.CredentialVersion {
		t.Fatalf("lease credential version = %d, want %d", before.ProviderCredentialVersion, p.CredentialVersion)
	}
	gate := newWriterGate(t, f.svc)
	window := &circusv1.ProviderUsage_Window{Name: "five_hour", Utilization: 1, ResetsAtUnixMs: ms(f) + time.Hour.Milliseconds()}
	f.sendReport(c, "old", epoch, 100, usageOf(window))
	wait.For(t, func() bool { return gate.finished() == 1 })
	for i, edit := range []func(*store.Provider){
		func(p *store.Provider) { p.Name = "Renamed subscription" },
		func(p *store.Provider) { p.MaxSessions = 3 },
	} {
		prior := p.UpdatedAt
		usage := f.stored(p.ID).Usage
		edit(&p)
		p = f.update(p)
		if p.UpdatedAt <= prior || p.CredentialVersion != before.ProviderCredentialVersion ||
			p.Usage == nil || !slices.Equal(p.Usage.Windows, usage.Windows) || p.Usage.ObservedAt != usage.ObservedAt {
			t.Fatalf("metadata update lost usage or changed its version: %+v", p.Usage)
		}
		at := int64(120 + 30*i)
		// The old lease stays authoritative through a metadata edit.
		f.sendReport(c, "old", epoch, at, usageOf(window))
		wait.For(t, func() bool { return gate.finished() == i+2 })
		if got := f.stored(p.ID).Usage; got == nil || got.ObservedAt != reportClockStart+at {
			t.Fatalf("report after metadata edit %d = %+v", i, got)
		}
	}
	f.workerModels(p, 0, "m")
	f.session("waiting", 0)
	f.input("waiting", "go", store.InputNormal)
	f.waitReason("waiting", quotaExhausted)

	switch change {
	case "token":
		p.Secrets, err = box.Seal(p.ID, providers.Secrets{Key: "sk-ant-oat01-replacement"})
		must(t, err)
	case "endpoint":
		p.Credential, p.Scheme, p.BaseURL = store.ProviderCredentialAPI, store.ProviderSchemeXAPIKey, "https://api.example.test"
	}
	p = f.update(p)
	if p.CredentialVersion <= before.ProviderCredentialVersion || p.Usage != nil {
		t.Fatalf("account update kept the old version or usage: %d, %+v", p.CredentialVersion, p.Usage)
	}
	f.workerModels(p, 0, "m")
	f.svc.ProvidersChanged(f.user.ID)
	offerTo(t, ev, "waiting")
	acquire(t, c, "waiting")
	f.sendReport(c, "old", epoch, 200, usageOf(window))
	wait.For(t, func() bool { return gate.finished() == 4 })
	if got := f.stored(p.ID).Usage; got != nil {
		t.Fatalf("superseded lease repopulated usage: %+v", got)
	}
	window = &circusv1.ProviderUsage_Window{Name: "five_hour", Utilization: 0.2}
	f.sendReport(c, "waiting", uint64(f.lease("waiting").Epoch), 300, usageOf(window))
	wait.For(t, func() bool { return gate.finished() == 5 })
	if got := f.stored(p.ID).Usage; got == nil || len(got.Windows) != 1 || got.Windows[0].Utilization != 0.2 {
		t.Fatalf("current lease report = %+v", got)
	}
}
