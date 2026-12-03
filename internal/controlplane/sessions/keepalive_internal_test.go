package sessions

import (
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

func TestKeepaliveTimingAndOutcomes(t *testing.T) {
	const now int64 = 100000000
	for _, tc := range []struct {
		name                                 string
		ttl, window, timeout, limit, backoff time.Duration
	}{
		{"", 5 * time.Minute, 2 * time.Minute, 45 * time.Second, 2 * time.Hour, 10 * time.Second},
		{store.Cache5m, 5 * time.Minute, 2 * time.Minute, 45 * time.Second, 2 * time.Hour, 10 * time.Second},
		{store.Cache1h, time.Hour, 10 * time.Minute, 3 * time.Minute, 20 * time.Hour, 30 * time.Second},
	} {
		name := tc.name
		if name == "" {
			name = "unknown"
		}
		t.Run(name, func(t *testing.T) {
			tier := (KeepaliveTiming{}).tier(tc.name)
			expiry := now + tc.ttl.Milliseconds()
			due := expiry - tc.window.Milliseconds()
			limit := now + tc.limit.Milliseconds()
			for _, test := range []struct {
				name       string
				expiry, at int64
				stable     bool
				state      string
				next       int64
			}{
				{"before window", expiry, due - 1, true, store.CacheScheduled, due},
				{"window boundary", expiry, due, true, store.CacheScheduled, due},
				{"inside window", expiry, due + 1, true, store.CacheScheduled, due + 1},
				{"expiry boundary", expiry, expiry, true, store.CacheWaiting, 0},
				{"unstable prefix", expiry, now, false, store.CacheWaiting, 0},
				{"no cache yet", 0, now, false, store.CacheWaiting, 0},
			} {
				t.Run(test.name, func(t *testing.T) {
					c := store.SessionCache{OnAt: now - 1, TurnEndedAt: now, ExpiresAt: test.expiry, PrefixStable: test.stable}
					tier.reset(&c, test.at)
					if c.State != test.state || c.NextAt != test.next || c.Until != limit {
						t.Fatalf("schedule %#v, want %s at %d until %d", c, test.state, test.next, limit)
					}
				})
			}
			cutoff := expiry - tc.timeout.Milliseconds()
			for _, test := range []struct {
				name              string
				outcome           pb.ReportKeepalive_Outcome
				at, age, duration int64
				state, stop       string
				next, expires     int64
			}{
				{"success uses start", pb.ReportKeepalive_OUTCOME_OK, due + 3000, 2000, 2000,
					store.CacheScheduled, "", due + 1000 + tc.ttl.Milliseconds() - tc.window.Milliseconds(), due + 1000 + tc.ttl.Milliseconds()},
				{"retry with full budget", pb.ReportKeepalive_OUTCOME_FAILED, cutoff - 1 - tc.backoff.Milliseconds(), 0, 0, store.CacheScheduled, "", cutoff - 1, expiry},
				{"retry ending at expiry is too late", pb.ReportKeepalive_OUTCOME_FAILED, cutoff - tc.backoff.Milliseconds(), 0, 0, store.CacheStopped, store.CacheMissed, 0, expiry},
				{"missed start can retry", pb.ReportKeepalive_OUTCOME_MISSED, due + 1, 0, 0, store.CacheScheduled, "", due + 1, expiry},
				{"prefix changed", pb.ReportKeepalive_OUTCOME_PREFIX_CHANGED, due + 1, 0, 0, store.CacheStopped, store.CachePrefixChanged, 0, expiry},
				{"limit boundary", pb.ReportKeepalive_OUTCOME_FAILED, limit, 0, 0, store.CacheStopped, store.CacheLimit, 0, expiry},
				{"late success", pb.ReportKeepalive_OUTCOME_OK, expiry, 1, 1, store.CacheStopped, store.CacheMissed, 0, expiry},
			} {
				t.Run(test.name, func(t *testing.T) {
					c := store.SessionCache{ExpiresAt: expiry, Until: limit, HadWorker: true, State: store.CacheRunning}
					tier.finish(&c, store.KeepaliveAttempt{At: due}, &pb.ReportKeepalive{
						Outcome: test.outcome, StartedMsAgo: test.age, DurationMs: test.duration,
					}, test.at)
					if c.State != test.state || c.StopReason != test.stop || c.NextAt != test.next || c.ExpiresAt != test.expires {
						t.Fatalf("outcome %#v, want %s/%s at %d, expiry %d", c, test.state, test.stop, test.next, test.expires)
					}
				})
			}
		})
	}
}
