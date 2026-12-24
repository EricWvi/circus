package webapi_test

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/store/storetest"
	"google.golang.org/protobuf/proto"
)

func (c *client) notices(t *testing.T) *pb.ListNotificationsResponse {
	t.Helper()
	res, err := c.notifications.ListNotifications(t.Context(), connect.NewRequest(&pb.ListNotificationsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	return res.Msg
}

func checkFoldersLeft(t *testing.T, c *client, p *pb.Project, results []*pb.WorkspaceRemoval) {
	t.Helper()
	want := &pb.ProjectFoldersLeft{ProjectName: p.Name}
	for _, r := range results {
		if r.Outcome != pb.WorkspaceRemoval_OUTCOME_REMOVED {
			want.Removals = append(want.Removals, r)
		}
	}
	got := c.notices(t).Notifications
	if len(got) != 1 || got[0].ProjectId != p.ProjectId || !proto.Equal(got[0].GetProjectFoldersLeft(), want) {
		t.Fatalf("notifications %v, want %v", got, want)
	}
}

func TestDeleteProjectAllRemoved(t *testing.T) {
	release := make(chan struct{})
	close(release)
	h, c := newHarness(t, func(cfg *webapi.Config) {
		cfg.Workspaces = workspaces.New(workspaces.Config{Store: cfg.Store, Supports: func(string, string) (bool, bool) { return true, true },
			Submit: func(context.Context, string, string, *pb.DeviceCall) (workspaces.Subscription, error) {
				result := &pb.RemoveWorkspaceResult{Outcome: pb.RemoveWorkspaceResult_OUTCOME_REMOVED}
				return removalSubscription{release: release, update: &pb.CallUpdate{Update: &pb.CallUpdate_Result{Result: &pb.DeviceResult{Detail: &pb.DeviceResult_RemoveWorkspace{RemoveWorkspace: result}}}}}, nil
			}})
	})
	h.device(t, "d1", "box", "linux")
	p := c.mustCreate(t, "removed", loc("box", ""))
	h.markWorkspaceReady(t, h.prepareWorkspace(t, p.ProjectId, "d1"))
	res, err := c.projects.DeleteProject(t.Context(), connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: p.ProjectId, RemoveWorkspacesOn: []string{"box"}}))
	workspaceCheck(t, err)
	if len(res.Msg.WorkspaceRemovals) != 1 || res.Msg.WorkspaceRemovals[0].Outcome != pb.WorkspaceRemoval_OUTCOME_REMOVED || len(c.notices(t).Notifications) != 0 {
		t.Fatalf("all removed: %v", res.Msg)
	}
}

func TestNotifications(t *testing.T) {
	// UUIDv7 uses the system clock. Keep the service clock ahead of the generated IDs.
	now := time.Now().Add(time.Minute)
	h, c := newHarness(t, func(cfg *webapi.Config) { cfg.Now = func() time.Time { return now } })
	ctx := t.Context()
	_, err := h.browser(t).notifications.ListNotifications(ctx, connect.NewRequest(&pb.ListNotificationsRequest{}))
	wantCode(t, err, connect.CodeUnauthenticated)
	_, err = c.notifications.DismissAllNotifications(ctx, connect.NewRequest(&pb.DismissAllNotificationsRequest{Through: "invalid"}))
	wantCode(t, err, connect.CodeInvalidArgument)
	other := h.signIn(t, "bob", "bob@example.com")
	another := h.browser(t)
	_, err = another.auth.Login(ctx, connect.NewRequest(&pb.LoginRequest{Email: h.owner.Email, Password: password}))
	workspaceCheck(t, err)
	add := func(name string) string {
		p := c.mustCreate(t, name)
		_, err := c.projects.DeleteProject(ctx, connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: p.ProjectId, RemoveWorkspacesOn: []string{"box"}}))
		workspaceCheck(t, err)
		n := c.notices(t).Notifications[0]
		if n.CreatedAtUnixMs != now.UnixMilli() || n.ProjectId != p.ProjectId {
			t.Fatalf("latest %v", n)
		}
		return n.NotificationId
	}
	mark := func(c *client, id string) {
		_, err := c.notifications.MarkNotificationsSeen(ctx, connect.NewRequest(&pb.MarkNotificationsSeenRequest{Through: id}))
		workspaceCheck(t, err)
	}
	dismiss := func(c *client, id string) {
		_, err := c.notifications.DismissNotification(ctx, connect.NewRequest(&pb.DismissNotificationRequest{NotificationId: id}))
		workspaceCheck(t, err)
	}
	all := func(c *client, id string) {
		_, err := c.notifications.DismissAllNotifications(ctx, connect.NewRequest(&pb.DismissAllNotificationsRequest{Through: id}))
		workspaceCheck(t, err)
	}
	first, second := add("first"), add("second")
	mark(other, second)
	dismiss(other, first)
	all(other, second)
	if got := other.notices(t); len(got.Notifications) != 0 || got.SeenThrough != second {
		t.Fatalf("foreign ID as bound %v", got)
	}
	if got := c.notices(t); len(got.Notifications) != 2 || got.SeenThrough != "" {
		t.Fatalf("owner isolation %v", got)
	}
	dismiss(another, second)
	mark(c, second)
	mark(another, first)
	if got := another.notices(t).SeenThrough; got != second {
		t.Fatalf("seen %q", got)
	}
	all(another, second)
	if got := c.notices(t); len(got.Notifications) != 0 || got.SeenThrough != second {
		t.Fatalf("dismiss through missing ID %v", got)
	}
	bound := add("bound")
	last := add("last")
	all(another, bound)
	if got := c.notices(t); len(got.Notifications) != 1 || got.Notifications[0].NotificationId != last || last <= bound || bound <= second || got.SeenThrough != second {
		t.Fatalf("dismiss all %v", got)
	}
	dismiss(c, last)
	dismiss(c, last)
	if got := another.notices(t); len(got.Notifications) != 0 || got.SeenThrough != second {
		t.Fatalf("dismiss %v", got)
	}
}

func TestNotificationRetention(t *testing.T) {
	h, c := newHarness(t)
	payload, err := proto.Marshal(&pb.Notification{ProjectId: "project", Content: &pb.Notification_ProjectFoldersLeft{ProjectFoldersLeft: &pb.ProjectFoldersLeft{ProjectName: "project"}}})
	workspaceCheck(t, err)
	for i := range 101 {
		workspaceCheck(t, h.st.AppendNotification(t.Context(), h.owner.ID, h.clock.Load()+int64(i), payload))
	}
	start := h.clock.Load()
	h.clock.Add(100)
	if got := c.notices(t).Notifications; len(got) != 100 || got[99].CreatedAtUnixMs != start+1 || got[0].CreatedAtUnixMs != start+100 {
		t.Fatalf("cap %v", got)
	}
	h.clock.Add((30 * 24 * time.Hour).Milliseconds())
	c = h.browser(t)
	_, err = c.auth.Login(t.Context(), connect.NewRequest(&pb.LoginRequest{Email: h.owner.Email, Password: password}))
	workspaceCheck(t, err)
	if got := c.notices(t).Notifications; len(got) != 1 || got[0].CreatedAtUnixMs != start+100 {
		t.Fatalf("boundary %v", got)
	}
	h.clock.Add(1)
	if got := c.notices(t).Notifications; len(got) != 0 {
		t.Fatalf("expired %v", got)
	}
}

func TestDeleteProjectNotificationWriteFailure(t *testing.T) {
	var faulty *storetest.Faulty
	var logs bytes.Buffer
	_, c := newHarness(t, func(cfg *webapi.Config) {
		faulty = storetest.NewFaulty(cfg.Store)
		cfg.Store = faulty
		cfg.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})
	p := c.mustCreate(t, "folders")
	// MarkProjectDeleting and the commit succeed, then AppendNotification fails.
	faulty.FailWrite(3, nil)
	ctx := t.Context()
	res, err := c.projects.DeleteProject(ctx, connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: p.ProjectId, RemoveWorkspacesOn: []string{"box", "laptop"}}))
	workspaceCheck(t, err)
	want := &pb.DeleteProjectResponse{WorkspaceRemovals: []*pb.WorkspaceRemoval{
		{Device: "box", Outcome: pb.WorkspaceRemoval_OUTCOME_KEPT},
		{Device: "laptop", Outcome: pb.WorkspaceRemoval_OUTCOME_KEPT},
	}}
	if !proto.Equal(res.Msg, want) {
		t.Fatalf("delete response %v, want %v", res.Msg, want)
	}
	_, err = c.projects.GetProject(ctx, connect.NewRequest(&pb.GetProjectRequest{ProjectId: p.ProjectId}))
	wantCode(t, err, connect.CodeNotFound)
	if got := c.notices(t).Notifications; len(got) != 0 {
		t.Fatalf("unexpected notifications %v", got)
	}
	if !strings.Contains(logs.String(), storetest.ErrInjected.Error()) {
		t.Fatalf("missing write failure in log %q", logs.String())
	}
}

func TestDeleteProjectWithoutRemoval(t *testing.T) {
	_, c := newHarness(t)
	p := c.mustCreate(t, "plain")
	_, err := c.projects.DeleteProject(t.Context(), connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: p.ProjectId}))
	workspaceCheck(t, err)
	if got := c.notices(t).Notifications; len(got) != 0 {
		t.Fatalf("unexpected notifications %v", got)
	}
}

func TestNotificationIDs(t *testing.T) {
	h, c := newHarness(t)
	ctx := t.Context()
	mark := func(id string) error {
		_, err := c.notifications.MarkNotificationsSeen(ctx, connect.NewRequest(&pb.MarkNotificationsSeenRequest{Through: id}))
		return err
	}
	for _, id := range []string{
		"00000000-0000-4000-8000-000000000abc",
		"00000000-0000-7000-8000-000000000ABC",
		"00000000000070008000000000000abc",
		"00000000-0000-7000-f000-000000000abc",
	} {
		t.Run(id, func(t *testing.T) {
			wantCode(t, mark(id), connect.CodeInvalidArgument)
			_, err := c.notifications.DismissNotification(ctx, connect.NewRequest(&pb.DismissNotificationRequest{NotificationId: id}))
			wantCode(t, err, connect.CodeInvalidArgument)
			_, err = c.notifications.DismissAllNotifications(ctx, connect.NewRequest(&pb.DismissAllNotificationsRequest{Through: id}))
			wantCode(t, err, connect.CodeInvalidArgument)
		})
	}
	bound := func(ms int64) string { return fmt.Sprintf("%08x-%04x-7000-8000-000000000abc", ms>>16, ms&0xffff) }
	now := bound(h.clock.Load())
	workspaceCheck(t, mark(now))
	wantCode(t, mark(bound(h.clock.Load()+1)), connect.CodeInvalidArgument)
	if got := c.notices(t).SeenThrough; got != now {
		t.Fatalf("seen %q, want %q", got, now)
	}
}
