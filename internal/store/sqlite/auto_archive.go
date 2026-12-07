package sqlite

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) ListAutoArchiveUsers(ctx context.Context, after string, limit int) ([]string, error) {
	if err := store.CheckOptionalID("user id cursor", after); err != nil {
		return nil, err
	}
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	rows, err := o.q.QueryContext(ctx, `SELECT id FROM users
		WHERE id > ? AND auto_archive_days > 0 ORDER BY id LIMIT ?`, after, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(s scanner) (string, error) {
		var id string
		err := s.Scan(&id)
		return id, mapErr(err)
	})
}

// The activity cutoff is in milliseconds, with 24 hours per day. Use the
// same pending approval definition as the session snapshot.
const autoArchiveScope = ` WHERE user_id = ?1 AND archived_at = 0 AND deleting = 0
	AND parent_session_id IS NULL AND state NOT IN ('running', 'queued') AND unread = 0
	AND last_activity_at < (SELECT ?2 - auto_archive_days * 86400000 FROM users WHERE id = ?1 AND auto_archive_days > 0)
	AND unarchived_at < (SELECT ?2 - auto_archive_days * 86400000 FROM users WHERE id = ?1 AND auto_archive_days > 0)
	AND NOT EXISTS (SELECT 1 FROM session_approvals a WHERE a.session_id = sessions.session_id
		AND a.state = 'pending' AND (a.expires_at IS NULL OR a.expires_at > ?2))`

func (o *ops) ListAutoArchiveCandidates(ctx context.Context, userID string, now int64, after *store.SessionCursor) ([]store.SessionCursor, error) {
	q := `SELECT last_activity_at, session_id FROM sessions` + autoArchiveScope
	args := []any{userID, now}
	if after != nil {
		q += ` AND (last_activity_at, session_id) < (?, ?)`
		args = append(args, after.LastActivityAt, after.ID)
	}
	q += ` ORDER BY last_activity_at DESC, session_id DESC LIMIT ?`
	rows, err := o.q.QueryContext(ctx, q, append(args, store.MaxSessionBatch)...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(s scanner) (store.SessionCursor, error) {
		var c store.SessionCursor
		err := s.Scan(&c.LastActivityAt, &c.ID)
		return c, mapErr(err)
	})
}

func (o *ops) AutoArchiveSessions(ctx context.Context, userID string, now int64, ids []string) error {
	if len(ids) == 0 || len(ids) > store.MaxSessionBatch {
		return invalid("auto-archive batch needs 1..%d session ids", store.MaxSessionBatch)
	}
	scope := autoArchiveScope + ` AND session_id IN (` + placeholders(len(ids)) + `)`
	args := append([]any{userID, now}, anys(ids)...)
	return o.unit(ctx, func(tx *ops) error {
		if _, err := tx.exec(ctx, `UPDATE sessions SET updated_at = ?2, interrupt_turn_no = turn_count
			WHERE state = 'running' AND deleting = 0 AND interrupt_turn_no < turn_count
			AND parent_session_id IN (SELECT session_id FROM sessions`+scope+`)`, args...); err != nil {
			return err
		}
		_, err := tx.exec(ctx, `UPDATE sessions SET archived_at = ?2, `+clearKeepalive+scope, args...)
		return err
	})
}
