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
	usage  chan store.ProviderUsage
	models chan []store.ResolvedModel
}

func (r *receiptStore) Tx(ctx context.Context, apply func(context.Context, store.Ops) error) error {
	return apply(ctx, receiptOps{reports: r})
}

type receiptOps struct {
	store.Ops
	reports *receiptStore
}

func (r receiptOps) CheckFence(context.Context, store.Fence) (store.Lease, error) {
	return store.Lease{ProviderID: "p"}, nil
}

func (r receiptOps) SetProviderUsage(_ context.Context, _ string, usage store.ProviderUsage) (bool, error) {
	r.reports.usage <- usage
	return true, nil
}

func (r receiptOps) SetProviderResolvedModels(_ context.Context, _ string, models []store.ResolvedModel, _ int64) (bool, error) {
	r.reports.models <- models
	return true, nil
}

func TestConcurrentReportReceipt(t *testing.T) {
	clk := &receiptClock{Fake: clock.New(), stamped: make(chan struct{}), resume: make(chan struct{})}
	st := &receiptStore{usage: make(chan store.ProviderUsage, 1), models: make(chan []store.ResolvedModel, 1)}
	s := &Service{
		cfg: Config{Store: st}, clk: clk, reports: newReportWriter(),
		log: slog.New(slog.DiscardHandler), entries: map[string]*entry{},
	}
	send := func(id string) <-chan struct{} {
		conn := &Conn{s: s, id: id, bootID: "boot"}
		entered, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			close(entered)
			conn.Report(&pb.ProviderReport{SessionId: id, Epoch: 1,
				Usage:  &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{{Name: id}}},
				Models: []*pb.ResolvedModel{{Value: "opus", ModelId: id, DisplayName: id}},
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
	// only now so it has to choose the later receipt for both parts.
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
	if models := wait.Recv(t, st.models); len(models) != 1 || models[0].ModelID != "second" {
		t.Fatalf("stored models %+v, want the second receipt", models)
	}
}
