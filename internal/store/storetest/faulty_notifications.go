package storetest

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *faultyOps) AppendNotification(ctx context.Context, userID string, createdAt int64, payload []byte) error {
	return o.write(ctx, func(x store.Ops) error { return x.AppendNotification(ctx, userID, createdAt, payload) })
}

func (o *faultyOps) MarkNotificationsSeen(ctx context.Context, userID, through string) error {
	return o.write(ctx, func(x store.Ops) error { return x.MarkNotificationsSeen(ctx, userID, through) })
}

func (o *faultyOps) DismissNotification(ctx context.Context, userID, id string) error {
	return o.write(ctx, func(x store.Ops) error { return x.DismissNotification(ctx, userID, id) })
}

func (o *faultyOps) DismissAllNotifications(ctx context.Context, userID, through string) error {
	return o.write(ctx, func(x store.Ops) error { return x.DismissAllNotifications(ctx, userID, through) })
}

func (o *faultyOps) PurgeNotifications(ctx context.Context, now int64) error {
	return o.write(ctx, func(x store.Ops) error { return x.PurgeNotifications(ctx, now) })
}

func (o *faultyOps) ListNotifications(ctx context.Context, userID string, now int64) (list []store.Notification, seen string, err error) {
	err = o.read(ctx, func(x store.Ops) error { list, seen, err = x.ListNotifications(ctx, userID, now); return err })
	return
}
