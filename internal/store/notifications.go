package store

import (
	"context"
	"time"
)

const (
	MaxNotifications     = 100
	NotificationLifetime = 30 * 24 * time.Hour
)

// Notification keeps the project and typed content as opaque protobuf bytes.
type Notification struct {
	ID        string
	CreatedAt int64
	Payload   []byte
}

type NotificationOps interface {
	// AppendNotification assigns a time-ordered ID and trims the user's oldest rows atomically.
	AppendNotification(ctx context.Context, userID string, createdAt int64, payload []byte) error
	// ListNotifications reads newest first and the seen mark from one snapshot.
	ListNotifications(ctx context.Context, userID string, now int64) ([]Notification, string, error)
	// MarkNotificationsSeen advances the user's mark even if the row is gone.
	MarkNotificationsSeen(ctx context.Context, userID, through string) error
	DismissNotification(ctx context.Context, userID, id string) error
	// DismissAllNotifications uses an inclusive upper bound even if that row is gone.
	DismissAllNotifications(ctx context.Context, userID, through string) error
	PurgeNotifications(ctx context.Context, now int64) error
}
