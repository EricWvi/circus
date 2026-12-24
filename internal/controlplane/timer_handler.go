package controlplane

import (
	"context"
	"time"

	"github.com/EricWvi/circus/internal/controlplane/timers"
	"github.com/EricWvi/circus/internal/store"
)

const enrollmentCleanupPeriod = 10 * time.Minute

// seedCleanup preserves an existing claim or deadline across process restarts.
func (s *Server) seedCleanup(ctx context.Context) error {
	return s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		return s.ensureCleanupTimer(ctx, tx, timers.EnrollTokenExpiry)
	})
}
func (s *Server) ensureCleanupTimer(ctx context.Context, tx store.Ops, kind string) error {
	rows, err := tx.ListTimers(ctx, store.TimerFilter{Kind: kind, SubjectID: "purge", Limit: 1})
	if err != nil || len(rows) > 0 {
		return err
	}
	return tx.SetTimer(ctx, kind, "purge", s.now().UnixMilli())
}

func (s *Server) handleTimer(ctx context.Context, claim store.Timer) error {
	switch claim.Kind {
	case timers.DeviceGrace, timers.CallWatchdog:
		return s.router.HandleTimer(ctx, claim)
	case timers.MachineUpdate:
		if s.updates == nil {
			return s.completeUnhandledTimer(ctx, claim, "no update manager")
		}
		return s.updates.HandleTimer(ctx, claim)
	case timers.ColdStorage:
		return s.scheduleColdStorage(ctx, claim)
	case timers.LibraryCleanup:
		if s.library == nil {
			return s.completeUnhandledTimer(ctx, claim, "no Library")
		}
		var completed bool
		err := s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			ok, err := tx.CompleteTimer(ctx, claim)
			completed = ok
			if err != nil || !ok {
				return err
			}
			return tx.SetTimer(ctx, timers.LibraryCleanup, "purge", s.now().Add(time.Minute).UnixMilli())
		})
		if err == nil && completed {
			// Reuse the durable timer for cadence. Object-store I/O runs
			// outside the timer runner so it cannot delay other timers.
			select {
			case s.libraryCleanup <- struct{}{}:
			default:
			}
		}
		return err
	case timers.EnrollTokenExpiry:
		var purged, webPurged int
		err := s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			ok, err := tx.CompleteTimer(ctx, claim)
			if err != nil || !ok {
				return err
			}
			now := s.now()
			n, err := tx.PurgeEnrollTokens(ctx, now.UnixMilli())
			if err != nil {
				return err
			}
			purged = n
			if err := tx.PurgeNotifications(ctx, now.UnixMilli()); err != nil {
				return err
			}
			webPurged, err = tx.PurgeWebSessions(ctx, now.UnixMilli())
			if err != nil {
				return err
			}
			return tx.SetTimer(ctx, timers.EnrollTokenExpiry, "purge", now.Add(enrollmentCleanupPeriod).UnixMilli())
		})
		if err == nil && purged > 0 {
			s.logger.InfoContext(ctx, "purged expired enroll tokens", "count", purged)
		}
		if err == nil && webPurged > 0 {
			s.logger.InfoContext(ctx, "purged expired web sessions", "count", webPurged)
		}
		return err
	default:
		return s.completeUnhandledTimer(ctx, claim, "unknown timer kind")
	}
}

// completeUnhandledTimer consumes a claim that has no live handler. Completing
// it prevents an unknown kind from being reclaimed forever.
func (s *Server) completeUnhandledTimer(ctx context.Context, claim store.Timer, reason string) error {
	completed := false
	err := s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		completed, err = tx.CompleteTimer(ctx, claim)
		return err
	})
	if err == nil && completed {
		s.logger.WarnContext(ctx, "completed unhandled durable timer", "kind", claim.Kind, "subject_id", claim.SubjectID, "reason", reason)
	}
	return err
}
