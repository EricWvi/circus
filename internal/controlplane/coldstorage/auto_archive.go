package coldstorage

import (
	"context"
	"time"

	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
)

const autoArchiveUserPageSize = 100

func (m *Manager) expireDrafts(ctx context.Context, now time.Time) {
	if m.deleteDraft == nil {
		return
	}
	before := now.Add(-7 * 24 * time.Hour).UnixMilli()
	filter := store.SessionFilter{DraftsOnly: true, Oldest: true, Now: now.UnixMilli(), Limit: candidateBatch}
	for ctx.Err() == nil {
		rows, err := m.st.ListSessions(ctx, filter)
		if err != nil {
			m.log.WarnContext(ctx, "could not list drafts", "error", err)
			return
		}
		for _, row := range rows {
			if row.LastActivityAt >= before || ctx.Err() != nil {
				return
			}
			if err := m.deleteDraft(ctx, row.ID, before); err != nil {
				m.log.WarnContext(ctx, "could not delete draft", "session_id", row.ID, "error", err)
			}
		}
		if len(rows) < filter.Limit {
			return
		}
		last := rows[len(rows)-1]
		filter.After = &store.SessionCursor{LastActivityAt: last.LastActivityAt, ID: last.ID}
	}
}

func (m *Manager) autoArchive(ctx context.Context, now int64, watching func(string) bool) {
	var after string
	for ctx.Err() == nil {
		// The store closes the page's rows before returning. Each user's
		// reads and write batches use their own transactions.
		users, err := m.st.ListAutoArchiveUsers(ctx, after, autoArchiveUserPageSize)
		if err != nil {
			m.log.WarnContext(ctx, "auto-archive could not list users", "error", err)
			return
		}
		for _, id := range users {
			if ctx.Err() != nil {
				return
			}
			if err := m.autoArchiveUser(ctx, id, now, watching); err != nil {
				m.log.WarnContext(ctx, "auto-archive skipped user", "user_id", id, "error", err)
			}
		}
		if len(users) < autoArchiveUserPageSize {
			return
		}
		after = users[len(users)-1]
	}
}

func (m *Manager) autoArchiveUser(ctx context.Context, userID string, now int64, watching func(string) bool) error {
	var after *store.SessionCursor
	for ctx.Err() == nil {
		rows, err := m.st.ListAutoArchiveCandidates(ctx, userID, now, after)
		if err != nil || len(rows) == 0 {
			return err
		}
		ids := make([]string, 0, len(rows))
		// Watchers live in memory. A stream can open after this check and
		// before the archive write; the job accepts that race.
		for _, row := range rows {
			if !watching(row.ID) {
				ids = append(ids, row.ID)
			}
		}
		if len(ids) > 0 {
			if err := m.archiveSessions(ctx, userID, now, ids); err != nil {
				return err
			}
		}
		if len(rows) < store.MaxSessionBatch {
			return nil
		}
		after = &rows[len(rows)-1]
	}
	return ctx.Err()
}

func (m *Manager) archiveSessions(ctx context.Context, userID string, now int64, ids []string) error {
	if m.filterTerminals != nil {
		var release func()
		ids, release = m.filterTerminals(ids)
		defer release()
		if len(ids) == 0 {
			return nil
		}
	}
	archive := func(ctx context.Context, tx store.Ops) error { return tx.AutoArchiveSessions(ctx, userID, now, ids) }
	if m.archiveBus == nil {
		return archive(ctx, m.st)
	}
	err := sessions.ArchiveWithCacheEvents(ctx, m.st, m.archiveBus, m.archiveWaker, ids, now, archive)
	if err == nil && m.wakeKeepalive != nil {
		m.wakeKeepalive()
	}
	return err
}
