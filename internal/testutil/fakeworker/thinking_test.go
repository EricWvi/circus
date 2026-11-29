package fakeworker

import (
	"sync"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
)

// steppingClock is a real clock (timers, sleeps) whose Now reads a fixed
// start moved step further on each call, so durations measured with it are
// whole steps whatever the machine's speed.
type steppingClock struct {
	clock.Real
	step time.Duration

	mu     sync.Mutex
	start  time.Time
	offset time.Duration
}

func (c *steppingClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.start.IsZero() {
		c.start = c.Real.Now()
	}
	c.offset += c.step
	return c.start.Add(c.offset)
}

// /fake think's thinking block carries thinking_duration_ms, measured on
// the worker's clock from its content_block_start to its durable message;
// the text block carries none.
func TestThinkDuration(t *testing.T) {
	const step = 700 * time.Millisecond
	f := &fakeLink{inputs: []*input{userInput("in-1", "/fake think")}, clock: &steppingClock{step: step}}
	f.run(t)
	assistants := f.kinds(pb.SessionEvent_KIND_ASSISTANT)
	if len(assistants) != 2 {
		t.Fatalf("%d assistant messages, want 2: %v", len(assistants), assistants)
	}
	ms, ok := assistants[0]["thinking_duration_ms"].(float64)
	stepMs := float64(step / time.Millisecond)
	// At least one step, and whole steps: the block was timed between two
	// readings of the worker's clock.
	if !ok || ms < stepMs || ms != float64(int64(ms)) || int64(ms)%int64(stepMs) != 0 {
		t.Errorf("thinking_duration_ms = %v, want a positive multiple of %v", assistants[0]["thinking_duration_ms"], stepMs)
	}
	if _, ok := assistants[1]["thinking_duration_ms"]; ok {
		t.Errorf("the text block carries thinking_duration_ms: %v", assistants[1])
	}
}

func TestThinkingMs(t *testing.T) {
	for _, tc := range []struct {
		d    time.Duration
		want int64
	}{
		{0, 1}, {400 * time.Microsecond, 1}, {1499 * time.Microsecond, 1}, {2500 * time.Microsecond, 3}, {1234400 * time.Microsecond, 1234},
	} {
		if got := thinkingMs(tc.d); got != tc.want {
			t.Errorf("thinkingMs(%v) = %d, want %d", tc.d, got, tc.want)
		}
	}
}
