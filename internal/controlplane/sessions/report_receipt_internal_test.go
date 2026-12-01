package sessions

import (
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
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

func TestConcurrentReportReceipt(t *testing.T) {
	clk := &receiptClock{Fake: clock.New(), stamped: make(chan struct{}), resume: make(chan struct{})}
	s := &Service{clk: clk, reports: newReportWriter(), log: slog.New(slog.DiscardHandler), entries: map[string]*entry{}}
	send := func(id string) <-chan struct{} {
		conn := &Conn{s: s, id: id, bootID: "boot"}
		entered, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			close(entered)
			conn.Report(&pb.ProviderReport{SessionId: id, Epoch: 1, Usage: &pb.ProviderUsage{}, Models: []*pb.ResolvedModel{{Value: "opus", ModelId: id, DisplayName: id}}})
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
	p := s.reports.take()["p"]
	if p == nil || len(p.usage) != 2 || len(p.models) != 2 {
		t.Fatal("missing report parts")
	}
	if p.usage["first"].usage.ObservedAt != p.usage["second"].usage.ObservedAt ||
		p.usage["first"].order >= p.usage["second"].order || p.models["first"].order >= p.models["second"].order {
		t.Fatal("receipt order was lost between sampling the clock and enqueueing")
	}
}
