package sqlite

import (
	"context"
	"database/sql"

	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

func (o *ops) AppendNotification(ctx context.Context, userID string, createdAt int64, payload []byte) error {
	if err := store.CheckID("user id", userID); err != nil {
		return err
	}
	if createdAt <= 0 || len(payload) == 0 {
		return invalid("missing notification timestamp or payload")
	}
	return o.unit(ctx, func(tx *ops) error {
		// Mint under the writer lock so concurrent appends commit in ID order.
		id, err := uuid.NewV7()
		if err != nil {
			return err
		}
		if _, err = tx.exec(ctx, `INSERT INTO notifications (user_id, id, created_at, payload) VALUES (?, ?, ?, ?)`, userID, id.String(), createdAt, payload); err != nil {
			return err
		}
		_, err = tx.exec(ctx, `DELETE FROM notifications WHERE user_id = ? AND id IN
			(SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?)`, userID, userID, store.MaxNotifications)
		return err
	})
}

func (o *ops) ListNotifications(ctx context.Context, userID string, now int64) ([]store.Notification, string, error) {
	if err := store.CheckID("user id", userID); err != nil {
		return nil, "", err
	}
	rows, err := o.q.QueryContext(ctx, `SELECT u.notifications_seen_through, n.id, n.created_at, n.payload
		FROM users u LEFT JOIN notifications n ON n.user_id = u.id AND n.created_at >= ?
		WHERE u.id = ? ORDER BY n.id DESC`, now-store.NotificationLifetime.Milliseconds(), userID)
	if err != nil {
		return nil, "", mapErr(err)
	}
	defer rows.Close()
	var list []store.Notification
	var seen string
	for rows.Next() {
		var id sql.NullString
		var created sql.NullInt64
		var payload []byte
		if err := rows.Scan(&seen, &id, &created, &payload); err != nil {
			return nil, "", mapErr(err)
		}
		if id.Valid {
			list = append(list, store.Notification{ID: id.String, CreatedAt: created.Int64, Payload: payload})
		}
	}
	return list, seen, mapErr(rows.Err())
}

func (o *ops) MarkNotificationsSeen(ctx context.Context, userID, through string) error {
	if err := store.CheckIDs("user and notification ids", []string{userID, through}); err != nil {
		return err
	}
	_, err := o.exec(ctx, `UPDATE users SET notifications_seen_through = ?
		WHERE id = ? AND notifications_seen_through < ?`, through, userID, through)
	return err
}

func (o *ops) DismissNotification(ctx context.Context, userID, id string) error {
	if err := store.CheckIDs("user and notification ids", []string{userID, id}); err != nil {
		return err
	}
	_, err := o.exec(ctx, `DELETE FROM notifications WHERE user_id = ? AND id = ?`, userID, id)
	return err
}

func (o *ops) DismissAllNotifications(ctx context.Context, userID, through string) error {
	if err := store.CheckIDs("user and notification ids", []string{userID, through}); err != nil {
		return err
	}
	_, err := o.exec(ctx, `DELETE FROM notifications WHERE user_id = ? AND id <= ?`, userID, through)
	return err
}

func (o *ops) PurgeNotifications(ctx context.Context, now int64) error {
	_, err := o.exec(ctx, `DELETE FROM notifications WHERE created_at < ?`, now-store.NotificationLifetime.Milliseconds())
	return err
}
