package sessions

import (
	"context"
	"errors"
	"log/slog"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
)

// sweepDeleting starts the deletion pass after lease expiry.
func (s *Service) sweepDeleting(ctx context.Context, expiredThrough int64) {
	select {
	case s.deleting <- struct{}{}:
	default:
		return
	}
	s.loops.Go(func() {
		defer func() { <-s.deleting }()
		s.removeDeleting(ctx, expiredThrough)
	})
}

// removeDeleting runs after lease expiry. The store owns the deletion queue,
// including sessions left midway through chunked removal after a restart.
func (s *Service) removeDeleting(ctx context.Context, expiredThrough int64) {
	tctx, cancel := storeCtx(ctx)
	_, err := s.cfg.Store.PruneDeletedSessions(tctx, s.nowMs()-store.DeletedSessionRetentionMs, store.MaxPageSize)
	cancel()
	s.logRemovalError(ctx, "prune deleted session tombstones", "", err)

	var after string
	for ctx.Err() == nil {
		tctx, cancel := storeCtx(ctx)
		page, err := s.cfg.Store.ListDeletingSessions(tctx, after, s.nowMs(), store.MaxPageSize)
		cancel()
		if err != nil {
			s.logRemovalError(ctx, "list deleting sessions", "", err)
			break
		}
		for _, sess := range page {
			if ctx.Err() != nil {
				return
			}
			s.removeSession(ctx, sess, expiredThrough)
		}
		if len(page) < store.MaxPageSize {
			break
		}
		after = page[len(page)-1].ID
	}

	after = ""
	for ctx.Err() == nil {
		tctx, cancel := storeCtx(ctx)
		page, err := s.cfg.Store.ListDeletingProjects(tctx, after, store.MaxPageSize)
		cancel()
		if err != nil {
			s.logRemovalError(ctx, "list deleting projects", "", err)
			return
		}
		for _, project := range page {
			tctx, cancel := storeCtx(ctx)
			remove := s.cfg.RemoveProject
			if remove == nil {
				remove = func(ctx context.Context, p store.Project, now int64) error {
					return s.cfg.Store.DeleteProject(ctx, p.UserID, p.ID, now)
				}
			}
			err := remove(tctx, project, s.nowMs())
			cancel()
			s.logRemovalError(ctx, "remove project", project.ID, err)
		}
		if len(page) < store.MaxPageSize {
			return
		}
		after = page[len(page)-1].ID
	}
}

func (s *Service) removeSession(ctx context.Context, sess store.Session, expiredThrough int64) {
	s.Wake(sess.ID, circusv1.WorkerEvent_Nudge_REASON_RELEASE)
	if s.cfg.StopJobs != nil {
		stopCtx, cancel := storeCtx(ctx)
		err := s.cfg.StopJobs(stopCtx, sess.UserID, sess.ID)
		cancel()
		s.logRemovalError(ctx, "stop device jobs", sess.ID, err)
	}
	tctx, cancel := storeCtx(ctx)
	defer cancel()
	now := s.nowMs()
	if sess.DeletionDeadline > expiredThrough {
		// Let the next expiry pass revoke a lease whose grace period
		// elapsed while this asynchronous deletion pass was running.
		now = min(now, sess.DeletionDeadline-1)
	}
	err := s.cfg.Store.DeleteSession(tctx, sess.ID, now)
	s.logRemovalError(ctx, "remove session", sess.ID, err)
	if err == nil {
		if s.cfg.SnapshotsRemoved != nil {
			s.cfg.SnapshotsRemoved()
		}
		s.mu.Lock()
		s.scanUsers(sess.UserID)
		s.unlock()
	}
}

func (s *Service) logRemovalError(ctx context.Context, op, id string, err error) {
	if err != nil && ctx.Err() == nil && !errors.Is(err, store.ErrNotFound) && !errors.Is(err, store.ErrSessionActive) {
		s.log.WarnContext(ctx, "deletion sweep will retry", "operation", op, "id", id, "error", err)
	}
}

// stopReadOnlyJobs preserves device job cleanup for sessions that can no
// longer submit device calls. The lease release does not wait for it.
func (s *Service) stopReadOnlyJobs(userID, id string) {
	if s.cfg.StopJobs == nil {
		return
	}
	s.mu.Lock()
	defer s.unlock()
	if s.closed {
		return
	}
	select {
	case s.jobStops <- struct{}{}:
	default:
		s.later(slog.LevelWarn, "read-only session job stop dropped", slog.String("session_id", id))
		return
	}
	s.loops.Go(func() {
		defer func() { <-s.jobStops }()
		ctx, cancel := storeCtx(s.bg)
		defer cancel()
		if err := s.cfg.StopJobs(ctx, userID, id); err != nil && ctx.Err() == nil {
			s.log.WarnContext(ctx, "stop read-only session jobs failed", "session_id", id, "error", err)
		}
	})
}
