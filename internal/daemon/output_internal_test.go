package daemon

import (
	"testing"
	"testing/synctest"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
)

func TestOutputPolling(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		clk := clock.New()
		o := &callOutput{clock: clk}
		d := &Dispatcher{calls: map[string]*callRecord{"fg": {output: o}}}
		reads, reports := 0, 0
		text := "ready"
		o.setReader(func() *pb.CallOutput {
			reads++
			return &pb.CallOutput{Output: text, TotalBytes: uint64(len(text))}
		})
		defer o.setReader(nil)
		want := func() {
			d.WatchOutput(t.Context(), "fg", func(out *pb.CallOutput) bool {
				if out.Output != text {
					t.Errorf("got %q, want %q", out.Output, text)
				}
				reports++
				return true
			})
		}
		check := func(elapsed time.Duration, wantReads, wantReports int) {
			t.Helper()
			synctest.Wait()
			clk.Advance(elapsed)
			// Let the poller handle all ready timers before checking silence.
			synctest.Wait()
			if reads != wantReads || reports != wantReports {
				t.Fatalf("got %d reads and %d reports, want %d and %d", reads, reports, wantReads, wantReports)
			}
		}
		check(time.Second, 0, 0)
		want()
		check(0, 1, 1)
		text = "more"
		check(499*time.Millisecond, 1, 1)
		check(time.Millisecond, 2, 2)
		for i := 3; i <= 5; i++ {
			check(500*time.Millisecond, i, 2)
		}
		// A second watcher gets the unchanged tail immediately, even between polls.
		check(100*time.Millisecond, 5, 2)
		want()
		check(0, 6, 3)
		check(100*time.Millisecond, 6, 3)
		d.WatchOutput(t.Context(), "fg", nil)
		synctest.Wait()
		want()
		check(399*time.Millisecond, 6, 3)
		check(time.Millisecond, 7, 4)
		d.WatchOutput(t.Context(), "fg", nil)
		text = "unwatched"
		check(time.Second, 7, 4)
	})
}

func TestOutputReusesBlockedRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		o := &callOutput{clock: clock.New()}
		d := &Dispatcher{calls: map[string]*callRecord{"fg": {output: o}}}
		release := make(chan struct{})
		reads := 0
		o.setReader(func() *pb.CallOutput {
			reads++
			<-release
			return &pb.CallOutput{Output: "ready", TotalBytes: 5}
		})
		defer o.setReader(nil)
		got := []int{}
		for i := range 41 {
			d.WatchOutput(t.Context(), "fg", func(*pb.CallOutput) bool {
				got = append(got, i)
				return true
			})
			synctest.Wait()
			if i < 40 {
				d.WatchOutput(t.Context(), "fg", nil)
				synctest.Wait()
			}
		}
		if reads != 1 {
			t.Errorf("%d simultaneous reads", reads)
		}
		close(release)
		synctest.Wait()
		if reads != 1 || len(got) != 1 || got[0] != 40 {
			t.Fatalf("reads %d, reports to %v, want one read delivered to latest subscriber", reads, got)
		}
	})
}
