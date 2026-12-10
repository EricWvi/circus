//go:build dev

// circus-fakeworker is a development command for the control plane and Web UI.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
)

func main() {
	if err := run(); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	var o fakeworker.Options
	credentialPath := flag.String("credential", "", "worker credential file (default: the circus join worker credential)")
	flag.StringVar(&o.URL, "url", "", "control plane URL override")
	flag.StringVar(&o.Name, "name", "fakeworker", "worker name in logs")
	flag.BoolVar(&o.EnableCodex, "codex", false, "also advertise the scripted Codex agent and its models")
	maxSessions := flag.Uint("max-sessions", fakeworker.DefaultMaxSessions, "maximum concurrent sessions (1..64)")
	flag.DurationVar(&o.IdleRelease, "idle-release", fakeworker.DefaultIdleRelease, "idle time before releasing a session lease")
	flag.DurationVar(&o.StreamDelay, "stream-delay", 100*time.Millisecond, "delay between streamed chunks")
	ttl := flag.String("cache-ttl", "5m", "reported cache tier (5m or 1h)")
	outcome := flag.String("keepalive-outcome", "ok", "simulated outcome (ok, prefix_changed, failed, missed, canceled)")
	flag.Parse()
	if flag.NArg() != 0 || *maxSessions < 1 || *maxSessions > 64 {
		flag.Usage()
		return errors.New("invalid fake worker arguments")
	}
	tiers := map[string]pb.CacheTtl{"5m": pb.CacheTtl_CACHE_TTL_5M, "1h": pb.CacheTtl_CACHE_TTL_1H}
	outcomes := map[string]pb.ReportKeepalive_Outcome{
		"ok": pb.ReportKeepalive_OUTCOME_OK, "prefix_changed": pb.ReportKeepalive_OUTCOME_PREFIX_CHANGED,
		"failed": pb.ReportKeepalive_OUTCOME_FAILED, "missed": pb.ReportKeepalive_OUTCOME_MISSED,
		"canceled": pb.ReportKeepalive_OUTCOME_CANCELED,
	}
	o.CacheTTL, o.KeepaliveOutcome = tiers[*ttl], outcomes[*outcome]
	if o.CacheTTL == 0 || o.KeepaliveOutcome == 0 {
		return errors.New("invalid cache tier or keepalive outcome")
	}
	o.MaxSessions = uint32(*maxSessions)
	o.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	var err error
	if *credentialPath == "" {
		*credentialPath, err = credfile.Path(credfile.RoleWorker)
		if err != nil {
			return err
		}
	}
	o.CredentialPath = *credentialPath
	o.Credential, err = credfile.Load(*credentialPath)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return fakeworker.Run(ctx, o)
}
