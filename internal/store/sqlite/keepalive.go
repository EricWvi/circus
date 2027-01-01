package sqlite

import (
	"context"
	"strconv"

	"github.com/EricWvi/circus/internal/store"
)

const cacheCols = `keepalive, cache_expires_at, cache_ttl, cache_prefix_stable, cache_context_tokens,
	cache_provider_id, keepalive_state, keepalive_stop, keepalive_next_at, keepalive_until,
	keepalive_on_at, cache_turn_ended_at, keepalive_check_at, keepalive_had_worker, keepalive_eager, keepalive_reported_epoch,
	keepalive_attempt_id, keepalive_attempt_epoch, keepalive_attempt_conn, keepalive_attempt_at,
	keepalive_attempt_ttl, keepalive_attempt_context, keepalive_attempt_obsolete,
    cache_started_at, cache_model, keepalive_attempt_count, keepalive_retry_at, keepalive_attempt_deadline, keepalive_cancel_pending`

// Archiving and deletion withdraw any outstanding attempt. The worker's
// report or the deadline still ends its reservation.
const clearKeepalive = `keepalive = 0, keepalive_state = '', keepalive_stop = '',
	keepalive_next_at = 0, keepalive_until = 0, keepalive_on_at = 0,
	keepalive_had_worker = 0, keepalive_eager = 0, keepalive_attempt_obsolete = (keepalive_attempt_id <> ''),
    keepalive_cancel_pending = (keepalive_attempt_id <> ''),
	keepalive_check_at = CASE WHEN keepalive OR keepalive_attempt_id <> '' THEN 1 ELSE 0 END`

func (o *ops) SaveSessionCache(ctx context.Context, id string, enabled bool, c store.SessionCache) error {
	a := c.Attempt
	_, err := o.exec(ctx, `UPDATE sessions SET (`+cacheCols+`) =
		(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) WHERE session_id = ? AND draft = 0`,
		enabled, c.ExpiresAt, c.TTL, c.PrefixStable, strconv.FormatUint(c.ContextTokens, 10), c.ProviderID,
		c.State, c.StopReason, c.NextAt, c.Until, c.OnAt, c.TurnEndedAt, c.CheckAt, c.HadWorker, c.Eager, c.ReportedEpoch,
		a.ID, a.Epoch, a.ConnID, a.At, a.TTL, strconv.FormatUint(a.ContextTokens, 10), a.Obsolete,
		c.StartedAt, c.Model, c.Attempts, c.RetryAt, a.Deadline, a.CancelPending, id)
	return err
}

func (o *ops) ListDueKeepalives(ctx context.Context, now int64, after store.KeepaliveCursor, limit int) ([]store.KeepaliveCursor, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	rows, err := o.q.QueryContext(ctx, `SELECT keepalive_check_at, session_id FROM sessions
        WHERE draft = 0 AND agent = 'claude_code' AND keepalive_check_at <> 0 AND keepalive_check_at <= ? AND (keepalive_check_at, session_id) > (?, ?)
        ORDER BY keepalive_check_at, session_id LIMIT ?`, now, after.CheckAt, after.ID, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(s scanner) (store.KeepaliveCursor, error) {
		var cursor store.KeepaliveCursor
		return cursor, mapErr(s.Scan(&cursor.CheckAt, &cursor.ID))
	})
}

func (o *ops) KeepaliveHasInputs(ctx context.Context, id string) (bool, error) {
	var pending bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_inputs i JOIN sessions s USING (session_id) WHERE i.session_id = ?1
		AND ((i.state = 'pending' AND `+startsTurn+`) OR (i.state = 'taken' AND NOT EXISTS (
			SELECT 1 FROM session_turns WHERE session_id = ?1 AND ended_at IS NULL))))`, id).Scan(&pending)
	return pending, mapErr(err)
}
