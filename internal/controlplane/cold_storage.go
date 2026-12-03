package controlplane

import (
	"context"
	"time"

	"github.com/EricWvi/circus/internal/controlplane/timers"
	"github.com/EricWvi/circus/internal/store"
)

const (
	coldStorageSubject = "daily"
	coldJobRetry       = 10 * time.Minute
)

func nextColdStorageRun(now time.Time) time.Time {
	local := now.In(time.Local)
	y, m, d := local.Date()
	next := time.Date(y, m, d, 1, 45, 0, 0, time.Local)
	if !next.After(local) {
		next = time.Date(y, m, d+1, 1, 45, 0, 0, time.Local)
	}
	return next
}

func (s *Server) seedColdStorage(ctx context.Context, tx store.Ops) error {
	now := s.now()
	job, err := tx.ColdStorageJob(ctx)
	if err != nil {
		return err
	}
	due := nextColdStorageRun(now)
	if job.InProgress || job.FinishedAt == 0 || now.Sub(time.UnixMilli(job.FinishedAt)) > 24*time.Hour {
		due = now
	}
	rows, err := tx.ListTimers(ctx, store.TimerFilter{Kind: timers.ColdStorage, SubjectID: coldStorageSubject, Limit: 1})
	if err != nil {
		return err
	}
	if len(rows) > 0 && rows[0].DueAt <= now.UnixMilli() {
		due = now
	}
	return tx.SetTimer(ctx, timers.ColdStorage, coldStorageSubject, due.UnixMilli())
}

func (s *Server) scheduleColdStorage(ctx context.Context, claim store.Timer) error {
	alreadyRunning := s.coldRunning.Load()
	var completed bool
	err := s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		ok, err := tx.CompleteTimer(ctx, claim)
		if err != nil || !ok {
			return err
		}
		completed = true
		if err := tx.BeginColdStorage(ctx); err != nil {
			return err
		}
		// The runner can process other timers while the daily work runs.
		// This deadline survives a process exit before the job finishes.
		return tx.SetTimer(ctx, timers.ColdStorage, coldStorageSubject, s.now().Add(coldJobRetry).UnixMilli())
	})
	if err == nil && completed && !alreadyRunning && s.coldRunning.CompareAndSwap(false, true) {
		s.coldDaily <- struct{}{}
	}
	return err
}

func (s *Server) runColdStorageDaily(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.coldDaily:
			result, err := s.cold.RunDaily(ctx, s.bus.Watching)
			if err == nil {
				now := s.now()
				err = s.st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
					if err := tx.FinishColdStorage(ctx, now.UnixMilli()); err != nil {
						return err
					}
					next := nextColdStorageRun(now)
					if retry := now.Add(coldJobRetry); result.Failed+result.Deferred > 0 && retry.Before(next) {
						next = retry
					}
					return tx.SetTimer(ctx, timers.ColdStorage, coldStorageSubject, next.UnixMilli())
				})
			}
			s.coldRunning.Store(false)
			if result.Failed+result.Corrupt > 0 {
				s.logger.WarnContext(ctx, "daily cold storage job had failures", "retryable_sessions", result.Failed, "corrupt_sessions", result.Corrupt)
			}
			if err != nil && ctx.Err() == nil {
				s.logger.WarnContext(ctx, "daily cold storage job will retry", "error", err)
			}
		}
	}
}
