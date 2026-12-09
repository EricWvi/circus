package sqlite

import (
	"context"
	"encoding/json"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) ListPendingSnapshotNotes(ctx context.Context, sessionID string, kind store.RepositoryKind) ([]store.SnapshotNote, error) {
	rows, err := o.q.QueryContext(ctx, `SELECT i.input_id, i.note, n.changes
		FROM snapshot_notes n JOIN session_inputs i ON n.input_id = i.input_id
		WHERE n.session_id = ? AND n.kind = ? AND i.state = 'pending'
		ORDER BY i.created_at, i.input_id`, sessionID, kind)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(row scanner) (store.SnapshotNote, error) {
		var n store.SnapshotNote
		var data string
		if err := row.Scan(&n.InputID, &n.Category, &data); err != nil {
			return n, mapErr(err)
		}
		err := json.Unmarshal([]byte(data), &n.Changes)
		return n, err
	})
}

func (o *ops) RecordSnapshotNote(ctx context.Context, in store.Input, kind store.RepositoryKind, changes store.SnapshotChanges, replaces []string) (bool, error) {
	if !in.Deferred || in.Kind != store.InputNote || !kind.Valid() || len(changes.Files) > store.MaxSnapshotNoteEntries || changes.Dropped < 0 {
		return false, invalid("expected a held snapshot note")
	}
	data, err := json.Marshal(changes)
	if err != nil {
		return false, err
	}
	var created bool
	err = o.unit(ctx, func(tx *ops) error {
		res, err := tx.submitInput(ctx, in)
		if err != nil || !res.Created {
			return err
		}
		for _, id := range replaces {
			if _, err := tx.exec(ctx, `DELETE FROM session_inputs WHERE input_id = ? AND session_id = ? AND state = 'pending'
				AND EXISTS (SELECT 1 FROM snapshot_notes n WHERE n.input_id = session_inputs.input_id AND n.kind = ?)`,
				id, in.SessionID, kind); err != nil {
				return err
			}
		}
		_, err = tx.exec(ctx, `INSERT INTO snapshot_notes (input_id, session_id, kind, changes) VALUES (?, ?, ?, ?)`,
			in.InputID, in.SessionID, kind, string(data))
		created = err == nil
		return err
	})
	return created, err
}
