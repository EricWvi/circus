package sessions

import (
	"context"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/wait"
)

// Pause the first connection at the instant it reads its receive timestamp.
type receiptClock struct {
	*clock.Fake
	first           atomic.Bool
	stamped, resume chan struct{}
}

func (c *receiptClock) Now() time.Time {
	at := c.Fake.Now()
	if c.first.CompareAndSwap(false, true) {
		close(c.stamped)
		<-c.resume
	}
	return at
}

type receiptStore struct {
	store.Store
	usage chan store.ProviderUsage
}

func (r *receiptStore) Tx(ctx context.Context, apply func(context.Context, store.Ops) error) error {
	return apply(ctx, receiptOps{reports: r})
}

type receiptOps struct {
	store.Ops
	reports *receiptStore
}

func (r receiptOps) GetProvider(context.Context, string, string, int64) (store.Provider, error) {
	return store.Provider{ID: "p", UpdatedAt: 1, CredentialVersion: 1}, nil
}

func (r receiptOps) CheckFence(context.Context, store.Fence) (store.Lease, error) {
	return store.Lease{ProviderID: "p", ProviderCredentialVersion: 1}, nil
}

func (r receiptOps) SetProviderUsage(_ context.Context, _ string, usage store.ProviderUsage) (bool, error) {
	r.reports.usage <- usage
	return true, nil
}

func TestConcurrentReportReceipt(t *testing.T) {
	clk := &receiptClock{Fake: clock.New(), stamped: make(chan struct{}), resume: make(chan struct{})}
	st := &receiptStore{usage: make(chan store.ProviderUsage, 1)}
	s, err := New(Config{Store: st, Clock: clk, Bus: NewBus(BusOptions{}),
		Logger: slog.New(slog.DiscardHandler), InstanceID: "report-receipt"})
	if err != nil {
		t.Fatal(err)
	}
	send := func(id string) <-chan struct{} {
		conn := &Conn{s: s, id: id, bootID: "boot", userID: "owner"}
		entered, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			close(entered)
			conn.Report(&pb.ProviderReport{SessionId: id, Epoch: 1,
				Usage: &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{{Name: id}}},
			})
		}()
		<-entered
		return done
	}
	for _, id := range []string{"first", "second"} {
		s.entries[id] = &entry{holder: holder{conn: id, epoch: 1, provider: "p"}}
	}
	first := send("first")
	<-clk.stamped
	// If the receipt lock was released between the stamp and enqueue, let
	// the second connection overtake the first before it can resume.
	gap := s.reports.mu.TryLock()
	if gap {
		s.reports.mu.Unlock()
	}
	second := send("second")
	if gap {
		<-second
	}
	close(clk.resume)
	<-first
	<-second
	// Both reports are pending with the same timestamp. Run the writer
	// only now so it has to choose the later receipt .
	ctx, stop := context.WithCancel(t.Context())
	s.loops.Add(1)
	go s.writeReports(ctx)
	defer func() {
		stop()
		s.loops.Wait()
	}()
	if usage := wait.Recv(t, st.usage); len(usage.Windows) != 1 || usage.Windows[0].Name != "second" {
		t.Fatalf("stored usage %+v, want the second receipt", usage)
	}

}

func modelReceiptConn(clk clock.Clock) *Conn {
	s := &Service{
		clk: clk, reports: newReportWriter(),
		boots:           map[string]bootRec{"w": {boot: "boot"}},
		agents:          map[string]agentView{"w": installedView("w", "p")},
		codexAttachment: map[string]uint64{"w": 1},
	}
	return &Conn{s: s, workerID: "w", bootID: "boot", seq: 1, attached: true}
}

func TestConcurrentModelsReportReceipt(t *testing.T) {
	clk := &receiptClock{Fake: clock.New(), stamped: make(chan struct{}), resume: make(chan struct{})}
	c := modelReceiptConn(clk)
	send := func(id string) <-chan string {
		entered, done := make(chan struct{}), make(chan string, 1)
		go func() {
			close(entered)
			done <- c.receiveModelsReport(0, &pb.ModelsReport{
				ProviderId: "p", ProviderUpdatedAtUnixMs: 1, AgentVersion: id,
				Models: []*pb.OfferedModel{{ModelId: id}},
			})
		}()
		<-entered
		return done
	}
	first := send("first")
	<-clk.stamped
	gap := c.s.reports.mu.TryLock()
	if gap {
		c.s.reports.mu.Unlock()
	}
	second := send("claude-opus-5-5[1m]")
	if gap {
		if reason := <-second; reason != "" {
			t.Error(reason)
		}
	}
	close(clk.resume)
	if reason := <-first; reason != "" {
		t.Error(reason)
	}
	if !gap {
		if reason := <-second; reason != "" {
			t.Error(reason)
		}
	}

	_, reports := c.s.reports.take()
	got := reports["w"]["p"]
	if len(reports) != 1 || len(reports["w"]) != 1 || got.version != "claude-opus-5-5[1m]" ||
		len(got.models) != 1 || got.models[0].ModelID != "claude-opus-5-5[1m]" || got.at != clk.Fake.Now().UnixMilli() {
		t.Fatalf("pending models = %+v, want only the second receipt", reports)
	}
}

func TestModelsReportRejectsUnauthorizedAndOlderConfiguration(t *testing.T) {
	c := modelReceiptConn(clock.New())
	send := func(provider string, updated int64, model string) string {
		return c.receiveModelsReport(0, &pb.ModelsReport{
			ProviderId: provider, ProviderUpdatedAtUnixMs: updated, AgentVersion: "1",
			Models: []*pb.OfferedModel{{ModelId: model}},
		})
	}
	if reason := send("other", 4, "unauthorized"); reason == "" {
		t.Error("accepted a report for an unassigned provider")
	}
	if reason := send("p", 2, "new"); reason != "" {
		t.Error(reason)
	}
	if reason := send("p", 1, "old"); reason == "" {
		t.Error("accepted an older provider configuration")
	}
	_, reports := c.s.reports.take()
	got := reports["w"]["p"]
	if len(reports) != 1 || len(reports["w"]) != 1 || got.config != 2 || len(got.models) != 1 || got.models[0].ModelID != "new" {
		t.Fatalf("pending models = %+v, want only the newer report for p", reports)
	}
}

func TestModelsReportBeforeAgentViewUpdate(t *testing.T) {
	c := modelReceiptConn(clock.New())
	s := c.s
	s.cfg.Store = &modelReceiptStore{provider: store.Provider{ID: "p", Kind: store.ProviderKindClaudeCode, UpdatedAt: 1}}
	c.agentsDue, c.providersWantedDue = true, true
	c.senderDone = make(chan struct{})
	ctx, stop := context.WithCancel(wait.Ctx(t))
	defer stop()
	c.send = func(_ context.Context, event *pb.WorkerEvent) error {
		if event.GetAgentsWanted() != nil {
			// ProvidersWanted is already built in this batch. Simulate
			// the scheduler view lagging behind as the batch goes out.
			s.mu.Lock()
			delete(s.agents, c.workerID)
			s.unlock()
			return nil
		}
		wants := event.GetProvidersWanted().GetProviders()
		if len(wants) != 1 || wants[0].GetProviderId() != "p" {
			t.Fatalf("published providers = %v, want p", wants)
		}
		reason := c.receiveModelsReport(0, &pb.ModelsReport{
			ProviderId: wants[0].GetProviderId(), ProviderUpdatedAtUnixMs: wants[0].GetProviderUpdatedAtUnixMs(), AgentVersion: "cli",
			Models: []*pb.OfferedModel{{ModelId: "model"}},
		})
		if reason != "" {
			t.Fatalf("report for the advertised provider was dropped: %s", reason)
		}
		stop()
		return nil
	}
	c.run(ctx)
	_, pending := s.reports.take()
	if report := pending[c.workerID]["p"]; len(report.models) != 1 || report.models[0].ModelID != "model" {
		t.Fatalf("pending report = %+v, want model", report)
	}
}

type modelReceiptStore struct {
	store.Store
	provider store.Provider
	agents   store.WorkerAgents
}

func (r *modelReceiptStore) Tx(ctx context.Context, apply func(context.Context, store.Ops) error) error {
	return apply(ctx, r)
}

func (r *modelReceiptStore) GetProvider(context.Context, string, string, int64) (store.Provider, error) {
	return r.provider, nil
}

func (r *modelReceiptStore) ListProviders(context.Context, string, int64) ([]store.Provider, error) {
	return []store.Provider{r.provider}, nil
}

func (r *modelReceiptStore) ListWorkerAgents(context.Context, string) (store.WorkerAgents, error) {
	return r.agents, nil
}

func (r *modelReceiptStore) SetWorkerProviderModels(_ context.Context, worker, _ string, _ int64, version string, models []store.OfferedModel, at int64) (bool, error) {
	r.provider.WorkerModels = []store.WorkerModels{{WorkerID: worker, AgentVersion: version, Models: models, ReportedAt: at}}
	return true, nil
}

func TestModelsReportScansOnListChange(t *testing.T) {
	c := modelReceiptConn(clock.New())
	c.userID = "user"
	s := c.s
	s.conns = map[string]*Conn{"c": c}
	s.rescan, s.userScans = make(map[string]struct{}), make(map[string]struct{})
	s.log = slog.New(slog.DiscardHandler)
	st := &modelReceiptStore{provider: store.Provider{ID: "p", Kind: store.ProviderKindClaudeCode, UpdatedAt: 1}, agents: s.agents["w"].agents}
	s.cfg.Store = st

	apply := func(version, model string, at int64, epoch uint64, wantScan, wantNotice bool) {
		t.Helper()
		clear(s.rescan)
		clear(s.userScans)
		c.providersWantedDue = false
		c.applyModelsReport(t.Context(), "p", pendingModelsReport{conn: c, config: 1, version: version, at: at,
			models: []store.OfferedModel{{ModelID: model}}})
		_, rescan := s.rescan[c.userID]
		_, fullScan := s.userScans[c.userID]
		if s.provEpoch != epoch || rescan != wantScan || fullScan != wantScan || c.providersWantedDue != wantNotice {
			t.Fatalf("epoch %d, rescans %t/%t, notice %t, want epoch %d, rescans %t, notice %t",
				s.provEpoch, rescan, fullScan, c.providersWantedDue, epoch, wantScan, wantNotice)
		}
		if stored := st.provider.WorkerModels[0]; stored.AgentVersion != version || stored.ReportedAt != at {
			t.Fatalf("stored report = %+v, want version %s received at %d", stored, version, at)
		}
	}
	apply("1", "one", 1, 1, true, true)
	apply("1", "one", 2, 1, false, false)
	apply("2", "one", 3, 1, false, true)
	apply("2", "two", 4, 2, true, true)
}
