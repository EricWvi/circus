//go:build e2efault

package controlplane

import (
	"context"
	"os"
	"strconv"
	"syscall"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/controlplane/gateway"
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

// configureTestLimits lets process tests exercise the production quota checks
// without storing hundreds of MiB of transcript entries.
func configureTestLimits(cfg *Config) {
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
		cfg.MaxUserTranscriptBytes = n
	}
}
