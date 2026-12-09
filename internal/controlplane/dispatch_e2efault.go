//go:build e2efault

package controlplane

import (
	"context"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
	"golang.org/x/crypto/bcrypt"
)

type faultSender struct{ calls.Sender }

func dispatchSender(s calls.Sender) calls.Sender { return faultSender{s} }
func (s faultSender) Deliver(ctx context.Context, target gateway.Target, m *circusv1.DaemonDownlink) error {
	// Deliver is reached only after the dispatch transaction committed, before
	// the gateway can admit a DispatchCall to wire.
	if m.GetDispatchCall() != nil && os.Getenv("CIRCUS_E2E_CRASH_DISPATCH") == "1" {
		_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
	}
	return s.Sender.Deliver(ctx, target, m)
}

type agentCreateClock struct {
	clock.Real
	wait time.Duration
}

func (c agentCreateClock) After(d time.Duration) <-chan time.Time {
	if d == 10*time.Minute {
		d = c.wait
	}
	return c.Real.After(d)
}

// configureTestLimits lets process tests exercise production limits and
// deadlines without large transcripts or long waits.
func configureTestLimits(cfg *Config) {
	if cfg.BcryptCost == 0 && os.Getenv("CIRCUS_E2E_FAST_AUTH") == "1" {
		cfg.BcryptCost = bcrypt.MinCost
	}
	if v := os.Getenv("CIRCUS_E2E_AGENT_CREATE_WAIT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 || d >= 10*time.Minute {
			panic("invalid CIRCUS_E2E_AGENT_CREATE_WAIT duration")
		}
		cfg.agentClock = agentCreateClock{wait: d}
	}
	if v := os.Getenv("CIRCUS_E2E_KEEPALIVE_TIMING"); v != "" {
		parts := strings.Split(v, ",")
		if len(parts) != 4 {
			panic("CIRCUS_E2E_KEEPALIVE_TIMING needs TTL, window, timeout and limit")
		}
		timing := &cfg.keepaliveTiming
		for i, field := range []*time.Duration{&timing.TTL, &timing.Window, &timing.Timeout, &timing.Limit} {
			d, err := time.ParseDuration(parts[i])
			if err != nil || d < time.Millisecond {
				panic("invalid CIRCUS_E2E_KEEPALIVE_TIMING duration")
			}
			*field = d
		}
		if timing.Timeout >= timing.Window || timing.Window >= timing.TTL {
			panic("invalid CIRCUS_E2E_KEEPALIVE_TIMING window")
		}
	}
	if v := os.Getenv("CIRCUS_E2E_SESSION_TRANSCRIPT_BYTES"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 1 {
			panic("invalid CIRCUS_E2E_SESSION_TRANSCRIPT_BYTES")
		}
		cfg.MaxSessionTranscriptBytes = n
	}
	if v := os.Getenv("CIRCUS_E2E_USER_TRANSCRIPT_BYTES"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 1 {
			panic("invalid CIRCUS_E2E_USER_TRANSCRIPT_BYTES")
		}
		cfg.UserStorageQuotaBytes = n
	}
}
