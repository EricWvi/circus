package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/EricWvi/circus/internal/store"
)

func reserveSessionName(ctx context.Context, q querier, projectID, name string) (string, error) {
	if name != "" {
		_, err := q.ExecContext(ctx, `INSERT INTO session_names (project_id, name) VALUES (?, ?)`, projectID, name)
		if errors.Is(mapErr(err), store.ErrExists) {
			return "", store.ErrSessionNameTaken
		}
		return name, mapErr(err)
	}
	const randomAttempts = 16
	base := store.DrawSessionName()
	for attempt := 0; ; attempt++ {
		name := base
		switch {
		case attempt >= randomAttempts:
			name = fmt.Sprintf("%s-%d", base, attempt-randomAttempts+1)
		case attempt != 0:
			name = store.DrawSessionName()
		}
		n, err := q.ExecContext(ctx, `INSERT INTO session_names (project_id, name)
			VALUES (?, ?) ON CONFLICT (project_id, name) DO NOTHING`, projectID, name)
		if err != nil {
			return "", mapErr(err)
		}
		rows, err := n.RowsAffected()
		if err != nil || rows != 0 {
			return name, mapErr(err)
		}
	}
}

func backfillSessionNames(ctx context.Context, q querier) error {
	var after string
	for {
		var id, projectID string
		err := q.QueryRow(ctx, `SELECT session_id, project_id FROM sessions WHERE session_id > ? ORDER BY session_id LIMIT 1`, after).Scan(&id, &projectID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return mapErr(err)
		}
		name, err := reserveSessionName(ctx, q, projectID, "")
		if err != nil {
			return err
		}
		if _, err = q.ExecContext(ctx, `UPDATE sessions SET name = ? WHERE session_id = ?`, name, id); err != nil {
			return mapErr(err)
		}
		after = id
	}
}

func backfillDisplayNames(ctx context.Context, q querier) error {
	var after string
	for {
		var id, email string
		err := q.QueryRow(ctx, `SELECT id, COALESCE(email, '') FROM users WHERE id > ? ORDER BY id LIMIT 1`, after).Scan(&id, &email)
		if errors.Is(err, sql.ErrNoRows) {
			_, err := q.ExecContext(ctx, `UPDATE session_leases SET user_display_name = (
				SELECT u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
				WHERE s.session_id = session_leases.session_id) WHERE holder_worker_id IS NOT NULL`)
			return mapErr(err)
		}
		if err != nil {
			return mapErr(err)
		}
		if _, err = q.ExecContext(ctx, `UPDATE users SET display_name = ? WHERE id = ?`, store.EmailDisplayName(email), id); err != nil {
			return mapErr(err)
		}
		after = id
	}
}
