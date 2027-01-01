package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/EricWvi/circus/internal/store"
)

const coldCols = `sessions.session_id, user_id, transcript_pack, storage_stage, agent,
	last_activity_at, transcript_bytes, last_event_seq, restore_delay, cold_daily_retry_at,
	(SELECT l.work_epoch FROM session_leases l WHERE l.session_id = sessions.session_id)`

const coldIdle = `draft = 0 AND deleting = 0 AND state NOT IN ('running', 'queued') AND cold_corrupt = 0
	AND NOT EXISTS (SELECT 1 FROM session_leases l WHERE l.session_id = sessions.session_id
		AND l.holder_worker_id IS NOT NULL AND l.keepalive_only = 0)
	AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id = sessions.session_id AND i.state = 'taken')`

func scanCold(row scanner) (store.ColdSession, error) {
	var s store.ColdSession
	err := row.Scan(&s.ID, &s.UserID, &s.Pack, &s.Stage, &s.Agent, &s.LastActivityAt,
		&s.TranscriptBytes, &s.LastEventSeq, &s.RestoreDelay, &s.DailyRetryAt, &s.LeaseEpoch)
	return s, mapErr(err)
}

func (o *ops) ListColdCandidates(ctx context.Context, stage store.StorageStage, before int64, after *store.SessionCursor, limit int) ([]store.ColdSession, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	query := `SELECT ` + coldCols + ` FROM sessions WHERE ` + coldIdle + ` AND storage_stage = ? AND last_activity_at <= ?`
	args := []any{stage, before}
	if after != nil {
		query += ` AND (last_activity_at, session_id) > (?, ?)`
		args = append(args, after.LastActivityAt, after.ID)
	}
	return libraryRows(ctx, o.q, query+` ORDER BY last_activity_at, session_id LIMIT ?`, append(args, limit), scanCold)
}

func (o *ops) ListColdPruning(ctx context.Context, limit int) ([]store.ColdSession, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	return libraryRows(ctx, o.q, `SELECT `+coldCols+` FROM sessions
		WHERE (cold_pruning = 1 OR (cold_restoring = 1 AND state <> 'queued')) AND deleting = 0 ORDER BY session_id LIMIT ?`, []any{limit}, scanCold)
}

func (o *ops) ListSessionRestores(ctx context.Context, now int64, limit int) ([]store.ColdSession, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	return libraryRows(ctx, o.q, `SELECT `+coldCols+` FROM sessions
		WHERE storage_stage <> 'active' AND state = 'queued' AND deleting = 0 AND restore_after <= ?
		ORDER BY last_activity_at, session_id LIMIT ?`, []any{now, limit}, scanCold)
}

func (o *ops) ReadPackSubpaths(ctx context.Context, id string) ([]store.PackSubpath, error) {
	return libraryRows(ctx, o.q, `SELECT subpath, last_seq, bytes, batch_epoch, last_batch_seq
		FROM transcript_subpaths WHERE session_id = ? ORDER BY subpath`, []any{id}, func(row scanner) (store.PackSubpath, error) {
		var p store.PackSubpath
		err := row.Scan(&p.Subpath, &p.LastSeq, &p.Bytes, &p.BatchEpoch, &p.LastBatchSeq)
		return p, mapErr(err)
	})
}

func (o *ops) ReadPackEntries(ctx context.Context, id string, p store.TranscriptPageRequest) ([]store.PackEntry, error) {
	if err := store.CheckID("session id", id); err != nil {
		return nil, err
	}
	if err := checkSubpath(p.Subpath); err != nil {
		return nil, err
	}
	if p.Limit < 1 || p.Limit > store.ColdBatchRows || p.MaxBytes < 1 || p.MaxBytes > store.ColdBatchBytes || p.AfterSeq < 0 {
		return nil, invalid("invalid transcript pack page")
	}
	return libraryRows(ctx, o.q, `WITH page AS (
		SELECT seq, SUM(bytes) OVER (ORDER BY seq) AS total, ROW_NUMBER() OVER (ORDER BY seq) AS n
		FROM (SELECT seq, bytes FROM transcript_entries WHERE session_id = ?1 AND subpath = ?2 AND seq > ?3
			ORDER BY seq LIMIT ?4))
		SELECT t.subpath, t.seq, t.uuid, t.entry, t.epoch, t.source_uuid FROM page p
		JOIN transcript_entries t ON t.session_id = ?1 AND t.subpath = ?2 AND t.seq = p.seq
		WHERE p.n = 1 OR p.total <= ?5 ORDER BY t.seq`,
		[]any{id, p.Subpath, p.AfterSeq, p.Limit, p.MaxBytes}, func(row scanner) (store.PackEntry, error) {
			var e store.PackEntry
			err := row.Scan(&e.Subpath, &e.Seq, nullStr{&e.UUID}, &e.JSON, &e.Epoch, nullStr{&e.SourceUUID})
			return e, mapErr(err)
		})
}

func (o *ops) stillColdCandidate(ctx context.Context, s store.ColdSession, view bool) (bool, error) {
	got, err := scanCold(o.q.QueryRow(ctx, `SELECT `+coldCols+` FROM sessions WHERE `+coldIdle+` AND session_id = ?`, s.ID))
	if isNotFound(err) {
		return false, nil
	}
	if err != nil || got.Stage != s.Stage || got.Pack != s.Pack || got.UserID != s.UserID ||
		got.LastActivityAt != s.LastActivityAt || got.LeaseEpoch != s.LeaseEpoch || got.TranscriptBytes != s.TranscriptBytes ||
		(view && got.LastEventSeq != s.LastEventSeq) {
		return false, err
	}
	work, err := o.pendingWork(ctx, s.ID)
	return !work, err
}

func (o *ops) PackSession(ctx context.Context, s store.ColdSession, key store.LibraryObjectKey, size, now int64, pruneLater bool) (bool, error) {
	if s.Stage != store.StorageActive || key.UserID != s.UserID || !key.Valid() {
		return false, invalid("invalid transcript pack")
	}
	var applied bool
	err := o.unit(ctx, func(tx *ops) error {
		ok, err := tx.stillColdCandidate(ctx, s, false)
		if err != nil || !ok {
			return err
		}
		if err := tx.addLibraryRef(ctx, key, size); err != nil {
			return err
		}
		if !pruneLater {
			if _, err := tx.exec(ctx, `DELETE FROM transcript_entries WHERE session_id = ?`, s.ID); err != nil {
				return err
			}
		}
		_, err = tx.exec(ctx, `UPDATE sessions SET storage_stage = 'packed', transcript_pack = ?, cold_pruning = ?, cold_daily_retry_at = 0 WHERE session_id = ?`,
			key.SHA256, pruneLater, s.ID)
		applied = err == nil
		return err
	})
	return applied && err == nil, err
}

func (o *ops) PruneSessionPack(ctx context.Context, s store.ColdSession, discardRestore bool) (bool, error) {
	done := false
	err := o.unit(ctx, func(tx *ops) error {
		var pruning bool
		err := tx.q.QueryRow(ctx, `SELECT cold_pruning OR (cold_restoring AND (? OR state <> 'queued')) FROM sessions
			WHERE session_id = ? AND transcript_pack = ? AND storage_stage <> 'active' AND deleting = 0`, discardRestore, s.ID, s.Pack).Scan(&pruning)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && !pruning) {
			done = true
			return nil
		}
		if err != nil {
			return mapErr(err)
		}
		const query = `SELECT rowid, bytes FROM transcript_entries WHERE session_id = ? ORDER BY subpath, seq LIMIT ?`
		rows, err := libraryRows(ctx, tx.q, query, []any{s.ID, store.ColdBatchRows + 1}, func(row scanner) ([2]int64, error) {
			var v [2]int64
			return v, mapErr(row.Scan(&v[0], &v[1]))
		})
		if err != nil {
			return err
		}
		var args []any
		var size int64
		for _, row := range rows {
			if len(args) == store.ColdBatchRows || (len(args) > 0 && size+row[1] > store.ColdBatchBytes) {
				break
			}
			args = append(args, row[0])
			size += row[1]
		}
		if len(args) > 0 {
			if _, err := tx.exec(ctx, `DELETE FROM transcript_entries WHERE rowid IN (`+
				strings.TrimSuffix(strings.Repeat("?,", len(args)), ",")+`)`, args...); err != nil {
				return err
			}
		}
		done = len(args) == len(rows)
		_, err = tx.exec(ctx, `UPDATE sessions SET cold_pruning = ?, cold_restoring = 0 WHERE session_id = ?`, !done, s.ID)
		return err
	})
	return done && err == nil, err
}

// RewriteColdView keeps the original sequence and applies the same individual
// payload bound as event publishing. Each transaction keeps view_bytes in step.
func (o *ops) RewriteColdView(ctx context.Context, s store.ColdSession, events []store.ColdEvent) (bool, error) {
	if s.Stage != store.StoragePacked || len(events) > store.ColdBatchRows {
		return false, invalid("invalid cold view batch")
	}
	if len(events) == 0 {
		return true, nil
	}
	var cost int64
	for _, event := range events {
		if event.OldBytes < 0 || event.OldBytes > store.MaxEventPayloadBytes {
			return false, invalid("invalid cold view payload size")
		}
		cost += int64(event.OldBytes + len(event.Payload))
	}
	if cost > store.ColdBatchBytes {
		return false, invalid("cold view batch exceeds byte budget")
	}
	var applied bool
	err := o.unit(ctx, func(tx *ops) error {
		ok, err := tx.stillColdCandidate(ctx, s, true)
		if err != nil || !ok {
			return err
		}
		var view int64
		if err := tx.q.QueryRow(ctx, `SELECT view_bytes FROM sessions WHERE session_id = ?`, s.ID).Scan(&view); err != nil {
			return mapErr(err)
		}
		update, err := tx.q.(txQuerier).PrepareContext(ctx, `UPDATE session_events SET payload = ?, payload_bytes = ?,
			truncated = ? WHERE session_id = ? AND seq = ? AND length(payload) = ? AND truncated = 0`)
		if err != nil {
			return mapErr(err)
		}
		defer update.Close()
		for _, event := range events {
			payload := event.Payload
			size := len(payload)
			view -= int64(event.OldBytes)
			cut := size > store.MaxEventPayloadBytes || view+int64(size) > store.DefaultMaxViewBytes
			if cut {
				payload = nil
			}
			result, err := update.ExecContext(ctx, payload, size, cut, s.ID, event.Seq, event.OldBytes)
			if err != nil {
				return mapErr(err)
			}
			n, err := result.RowsAffected()
			if err != nil {
				return mapErr(err)
			}
			if n != 1 {
				return invalid("cold view row changed during rewrite")
			}
			view += int64(len(payload))
		}
		_, err = tx.exec(ctx, `UPDATE sessions SET view_bytes = ? WHERE session_id = ?`, view, s.ID)
		applied = err == nil
		return err
	})
	return applied && err == nil, err
}

func (o *ops) ClearSessionPack(ctx context.Context, s store.ColdSession, key store.LibraryObjectKey, size, now int64, paths []store.PackSubpath) (bool, error) {
	if s.Stage != store.StoragePacked || key.UserID != s.UserID || !key.Valid() {
		return false, invalid("invalid cleared transcript pack")
	}
	var applied bool
	err := o.unit(ctx, func(tx *ops) error {
		ok, err := tx.stillColdCandidate(ctx, s, true)
		if err != nil || !ok {
			return err
		}
		if err := tx.addLibraryRef(ctx, key, size); err != nil {
			return err
		}
		if err := tx.dropPackRef(ctx, s.ID, s.UserID, now); err != nil {
			return err
		}

		var total int64
		for _, path := range paths {
			if _, err := tx.exec(ctx, `UPDATE transcript_subpaths SET bytes = ? WHERE session_id = ? AND subpath = ?`,
				path.Bytes, s.ID, path.Subpath); err != nil {
				return err
			}
			total += path.Bytes
		}
		if err := tx.chargeTranscript(ctx, s.ID, s.UserID, total-s.TranscriptBytes); err != nil {
			return err
		}
		_, err = tx.exec(ctx, `UPDATE sessions SET storage_stage = 'cleared', transcript_pack = ?, cold_restoring = 0, cold_daily_retry_at = 0,
			cold_pruning = EXISTS (SELECT 1 FROM transcript_entries WHERE session_id = ?2)
			WHERE session_id = ?2`, key.SHA256, s.ID)
		applied = err == nil
		return err
	})
	return applied && err == nil, err
}

func (o *ops) RestoreSessionPack(ctx context.Context, s store.ColdSession, entries []store.PackEntry, finalPaths []store.PackSubpath, now int64) (bool, error) {
	if !s.Stage.Cold() {
		return false, invalid("restoring an active transcript")
	}
	var applied bool
	err := o.unit(ctx, func(tx *ops) error {
		var ready bool
		err := tx.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM sessions WHERE session_id = ? AND storage_stage = ?
			AND transcript_pack = ? AND cold_pruning = 0 AND state = 'queued' AND deleting = 0)`, s.ID, s.Stage, s.Pack).Scan(&ready)
		if err != nil || !ready {
			return mapErr(err)
		}
		if len(entries) > 0 {
			q, err := tx.q.(txQuerier).PrepareContext(ctx, `INSERT INTO transcript_entries
				(session_id, subpath, seq, uuid, entry, bytes, epoch, source_uuid)
				VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(session_id, subpath, seq) DO NOTHING`)
			if err != nil {
				return mapErr(err)
			}
			defer q.Close()
			for _, e := range entries {
				if _, err := q.ExecContext(ctx, s.ID, e.Subpath, e.Seq, nstr(e.UUID), e.JSON, store.TranscriptCharge(e.TranscriptEntry),
					e.Epoch, nstr(e.SourceUUID)); err != nil {
					return mapErr(err)
				}
			}
		}
		if finalPaths != nil {
			if err := tx.verifyRestoredPaths(ctx, s.ID, finalPaths); err != nil {
				return err
			}
			if err := tx.dropPackRef(ctx, s.ID, s.UserID, now); err != nil {
				return err
			}
			if _, err := tx.exec(ctx, `UPDATE sessions SET storage_stage = 'active', transcript_pack = '',
				restore_after = 0, restore_delay = 0, cold_restoring = 0, cold_daily_retry_at = 0 WHERE session_id = ?`, s.ID); err != nil {
				return err
			}
		} else {
			if _, err := tx.exec(ctx, `UPDATE sessions SET cold_restoring = 1 WHERE session_id = ?`, s.ID); err != nil {
				return err
			}
		}
		applied = true
		return nil
	})
	return applied && err == nil, err
}

// Check the retained counters against the verified pack and the actual rows
// against those counters. The primary-key index covers the aggregate, so
// verification does not read entry payloads while the write lock is held.
func (o *ops) verifyRestoredPaths(ctx context.Context, id string, expected []store.PackSubpath) error {
	paths, err := o.ReadPackSubpaths(ctx, id)
	if err != nil {
		return err
	}
	if !slices.Equal(paths, expected) {
		return errors.New("retained transcript subpaths do not match the pack")
	}
	if len(paths) == 0 {
		return nil
	}
	seqs, err := o.q.(txQuerier).PrepareContext(ctx, `SELECT COUNT(*), COALESCE(MAX(seq), 0)
		FROM transcript_entries WHERE session_id = ? AND subpath = ?`)
	if err != nil {
		return mapErr(err)
	}
	defer seqs.Close()
	for _, path := range paths {
		var count, last int64
		if err := seqs.QueryRowContext(ctx, id, path.Subpath).Scan(&count, &last); err != nil {
			return mapErr(err)
		}
		if count != path.LastSeq || last != path.LastSeq {
			return fmt.Errorf("restored transcript subpath %q has %d entries through %d, want %d", path.Subpath, count, last, path.LastSeq)
		}
	}
	return nil
}

func (o *ops) BreakSessionPack(ctx context.Context, s store.ColdSession, now int64) (bool, error) {
	n, err := o.exec(ctx, `UPDATE sessions SET state = CASE WHEN agent_shutdown_at <> 0 THEN state ELSE 'broken' END, cold_corrupt = 1,
		unread = CASE WHEN parent_session_id IS NOT NULL THEN 0 WHEN state = 'broken' THEN unread ELSE 1 END,
		broken_turn_no = max(turn_count, 1), updated_at = ? WHERE session_id = ? AND storage_stage = ?
		AND transcript_pack = ? AND state <> 'running' AND cold_corrupt = 0 AND deleting = 0`, now, s.ID, s.Stage, s.Pack)
	return n > 0, err
}

func (o *ops) DeferColdCandidate(ctx context.Context, s store.ColdSession, until int64) error {
	_, err := o.exec(ctx, `UPDATE sessions SET cold_daily_retry_at = max(cold_daily_retry_at, ?) WHERE session_id = ?
		AND storage_stage = ? AND transcript_pack = ? AND cold_corrupt = 0 AND deleting = 0`,
		until, s.ID, s.Stage, s.Pack)
	return err
}

func (o *ops) RetrySessionPack(ctx context.Context, s store.ColdSession, after, delay int64) error {
	_, err := o.exec(ctx, `UPDATE sessions SET restore_after = ?, restore_delay = ? WHERE session_id = ?
		AND storage_stage = ? AND transcript_pack = ? AND state = 'queued' AND deleting = 0`,
		after, delay, s.ID, s.Stage, s.Pack)
	return err
}

func (o *ops) dropPackRef(ctx context.Context, id, userID string, now int64) error {
	return o.dropLibraryRefs(ctx, userID, now, `SELECT transcript_pack AS sha256 FROM sessions WHERE session_id = ? AND transcript_pack <> ''`, id)
}

func (o *ops) discardCorruptPack(ctx context.Context, s store.Session, now int64) error {
	var corrupt bool
	if err := o.q.QueryRow(ctx, `SELECT cold_corrupt FROM sessions WHERE session_id = ?`, s.ID).Scan(&corrupt); err != nil || !corrupt {
		return mapErr(err)
	}
	if err := o.dropPackRef(ctx, s.ID, s.UserID, now); err != nil {
		return err
	}
	if _, err := o.exec(ctx, `DELETE FROM transcript_subpaths WHERE session_id = ?`, s.ID); err != nil {
		return err
	}
	if err := o.chargeTranscript(ctx, s.ID, s.UserID, -s.TranscriptBytes); err != nil {
		return err
	}
	_, err := o.exec(ctx, `UPDATE sessions SET storage_stage = 'active', transcript_pack = '', cold_pruning = 0,
		cold_corrupt = 0, cold_restoring = 0, restore_after = 0, restore_delay = 0 WHERE session_id = ?`, s.ID)
	return err
}

func (o *ops) ColdStorageJob(ctx context.Context) (store.ColdStorageJob, error) {
	var job store.ColdStorageJob
	err := o.q.QueryRow(ctx, `SELECT finished_at, in_progress FROM cold_storage_job WHERE singleton = 1`).Scan(&job.FinishedAt, &job.InProgress)
	if errors.Is(err, sql.ErrNoRows) {
		return job, nil
	}
	return job, mapErr(err)
}

func (o *ops) BeginColdStorage(ctx context.Context) error {
	_, err := o.exec(ctx, `INSERT INTO cold_storage_job (singleton, finished_at, in_progress) VALUES (1, 0, 1)
		ON CONFLICT(singleton) DO UPDATE SET in_progress = 1`)
	return err
}

func (o *ops) FinishColdStorage(ctx context.Context, now int64) error {
	_, err := o.exec(ctx, `UPDATE cold_storage_job SET finished_at = ?, in_progress = 0 WHERE singleton = 1`, now)
	return err
}
