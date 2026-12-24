package webapi

import (
	"context"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

func (s *Service) notifyFoldersLeft(ctx context.Context, project store.Project, results []*pb.WorkspaceRemoval) error {
	left := &pb.ProjectFoldersLeft{ProjectName: project.Name}
	for _, r := range results {
		switch r.GetOutcome() {
		case pb.WorkspaceRemoval_OUTCOME_KEPT, pb.WorkspaceRemoval_OUTCOME_FAILED:
			left.Removals = append(left.Removals, r)
		}
	}
	if len(left.Removals) == 0 {
		return nil
	}
	payload, err := proto.Marshal(&pb.Notification{ProjectId: project.ID, Content: &pb.Notification_ProjectFoldersLeft{ProjectFoldersLeft: left}})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, sessions.StoreTimeout)
	defer cancel()
	return s.st.AppendNotification(ctx, project.UserID, s.now().UnixMilli(), payload)
}

func (s *Service) ListNotifications(ctx context.Context, _ *connect.Request[pb.ListNotificationsRequest]) (*connect.Response[pb.ListNotificationsResponse], error) {
	u, err := user(ctx)
	if err != nil {
		return nil, err
	}
	rows, seen, err := s.st.ListNotifications(ctx, u.ID, s.now().UnixMilli())
	if err != nil {
		return nil, s.internal(ctx, "list notifications", err)
	}
	out := &pb.ListNotificationsResponse{SeenThrough: seen}
	for _, r := range rows {
		n := &pb.Notification{}
		if err := proto.Unmarshal(r.Payload, n); err != nil {
			return nil, s.internal(ctx, "decode notification", err)
		}
		n.NotificationId, n.CreatedAtUnixMs = r.ID, r.CreatedAt
		out.Notifications = append(out.Notifications, n)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) changeNotifications(ctx context.Context, field, id string, rejectFuture bool, write func(context.Context, string, string) error) error {
	u, err := user(ctx)
	if err != nil {
		return err
	}
	parsed, err := uuid.Parse(id)
	if err != nil || parsed.Version() != 7 || parsed.Variant() != uuid.RFC4122 || parsed.String() != id {
		return invalidField(field, "expected a notification id")
	}
	if rejectFuture && time.Unix(parsed.Time().UnixTime()).After(s.now()) {
		return invalidField(field, "notification id is in the future")
	}
	if err := write(ctx, u.ID, id); err != nil {
		return s.internal(ctx, "update notifications", err)
	}
	return nil
}

func (s *Service) MarkNotificationsSeen(ctx context.Context, req *connect.Request[pb.MarkNotificationsSeenRequest]) (*connect.Response[pb.MarkNotificationsSeenResponse], error) {
	if err := s.changeNotifications(ctx, "through", req.Msg.GetThrough(), true, s.st.MarkNotificationsSeen); err != nil {
		return nil, err
	}
	return connect.NewResponse(&pb.MarkNotificationsSeenResponse{}), nil
}

func (s *Service) DismissNotification(ctx context.Context, req *connect.Request[pb.DismissNotificationRequest]) (*connect.Response[pb.DismissNotificationResponse], error) {
	if err := s.changeNotifications(ctx, "notification_id", req.Msg.GetNotificationId(), false, s.st.DismissNotification); err != nil {
		return nil, err
	}
	return connect.NewResponse(&pb.DismissNotificationResponse{}), nil
}

func (s *Service) DismissAllNotifications(ctx context.Context, req *connect.Request[pb.DismissAllNotificationsRequest]) (*connect.Response[pb.DismissAllNotificationsResponse], error) {
	if err := s.changeNotifications(ctx, "through", req.Msg.GetThrough(), false, s.st.DismissAllNotifications); err != nil {
		return nil, err
	}
	return connect.NewResponse(&pb.DismissAllNotificationsResponse{}), nil
}
