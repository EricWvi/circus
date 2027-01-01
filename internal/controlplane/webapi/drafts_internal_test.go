package webapi

import (
	"errors"
	"fmt"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/sessions"
	"github.com/EricWvi/circus/internal/controlplane/tooltext"
	"github.com/EricWvi/circus/internal/controlplane/workspaces"
	"github.com/EricWvi/circus/internal/store"
)

func TestDraftHiddenFromLibraryAndTools(t *testing.T) {
	f := newLibraryFixture(t, nil, store.DefaultUserStorageQuota, nil)
	fence := libraryTestFence(t, f)
	ctx, now := t.Context(), f.now.Load()
	caller, err := f.store.GetSession(ctx, fence.SessionID, now)
	libraryMust(t, err)
	result, err := f.store.CreateSession(ctx, store.Session{ID: "draft", Draft: true, UserID: caller.UserID, ProjectID: caller.ProjectID, DeviceID: caller.DeviceID, ClaudeSessionID: "draft-cli", StartDirectory: caller.StartDirectory, CreatedAt: now, Model: caller.Model}, 10)
	libraryMust(t, err)
	name := result.Session.Name
	api := circusv1connect.NewLibraryServiceClient(f.client, f.server.URL)
	res, err := api.ListSessionStorage(ctx, connect.NewRequest(&pb.ListSessionStorageRequest{}))
	libraryMust(t, err)
	if len(res.Msg.Sessions) != 1 || res.Msg.Sessions[0].SessionId != caller.ID {
		t.Fatalf("library: %v", res.Msg)
	}
	agents := NewAgentService(AgentConfig{Store: f.store})
	team, err := agents.team(ctx, f.store, caller, true, now, 1, 512<<10)
	libraryMust(t, err)
	if len(team.GetTeam().Sessions) != 1 || team.GetTeam().Sessions[0].SessionId != caller.ID || team.GetTeam().OmittedSessions != 0 {
		t.Fatalf("team: %v", team)
	}
	var a agentRejection
	_, _, _, err = agents.sendPeer(ctx, f.store, caller, &pb.AgentRequest_SendPeer{Name: name, Text: "hi"}, now)
	if !errors.As(err, &a) || a.code != pb.AgentReply_Rejected_CODE_NOT_FOUND {
		t.Fatalf("send peer: %v", err)
	}
	_, err = agents.readSession(ctx, f.store, caller, &pb.AgentRequest_Read{Name: name}, now)
	if !errors.As(err, &a) || a.code != pb.AgentReply_Rejected_CODE_NOT_FOUND || a.message != fmt.Sprintf(tooltext.SessionMissing, name) {
		t.Fatalf("read: %v", err)
	}
	number, err := f.store.CreateIssue(ctx, store.Issue{ProjectID: caller.ProjectID, Title: "Assign", Type: 1, Priority: 2, AuthorID: caller.ID, AuthorName: caller.Name, CreatedAt: now})
	libraryMust(t, err)
	_, err = issueUpdateOwner(ctx, f.store, caller, &pb.IssueRequest_Update{Number: number, Owner: &name}, now)
	var i issueRejection
	if !errors.As(err, &i) || i.code != pb.IssueReply_Rejected_CODE_NOT_FOUND {
		t.Fatalf("assignee: %v", err)
	}
}

func TestWorkspaceNoticeQueuedBeforeDraftMove(t *testing.T) {
	ctx := t.Context()
	f := newLibraryFixture(t, nil, store.DefaultUserStorageQuota, nil)
	libraryTestFence(t, f)
	now := f.now.Load()
	d := store.Session{ID: "draft", Draft: true, ProjectID: "project", UserID: libraryTestUser, DeviceID: string(store.KindDevice), ClaudeSessionID: "draft-cli", CreatedAt: now, Workspace: true, StartDirectory: store.DefaultWorkspacePath("project")}
	_, err := f.store.CreateSession(ctx, d, 10)
	libraryMust(t, err)
	w, _, err := f.store.EnsureWorkspace(ctx, store.Workspace{ID: "old", ProjectID: d.ProjectID, DeviceID: d.DeviceID, UserID: d.UserID, CreatedAt: now})
	libraryMust(t, err)
	bus := sessions.NewBus(sessions.BusOptions{})
	defer bus.Close()
	watcher, err := bus.Watch(d.ID, d.UserID)
	libraryMust(t, err)
	defer watcher.Close()
	var sent []*pb.SessionEvent
	stream := watchStream{ctx: ctx, id: d.ID, s: &Service{st: f.store, now: f.library.cfg.Now},
		sendEvent: func(e *pb.SessionEvent) error { sent = append(sent, e); return nil }}
	waiting, err := f.store.TransitionWorkspace(ctx, w.ID, w.Expect(), store.WorkspacePatch{State: store.WorkspacePending, Waiting: store.WorkspaceOffline, UpdatedAt: now + 1})
	libraryMust(t, err)
	take := func() []sessions.Item {
		t.Helper()
		items, err := watcher.Take()
		libraryMust(t, err)
		if len(items) != 1 || !items[0].Event.GetEphemeral() {
			t.Fatalf("missing queued workspace change: %v", items)
		}
		return items
	}
	workspaces.Publish(bus, nil, waiting)
	libraryMust(t, stream.deliver(take()))
	if len(sent) != 1 || sent[0].Kind != pb.SessionEvent_KIND_WORKSPACE {
		t.Fatalf("current notice skipped: %v", sent)
	}
	sent = nil

	// Hold one batch at the stream and leave another in the bus. Both
	// become stale on commit, even before the move's seq is announced.
	workspaces.Publish(bus, nil, waiting)
	batch := take()
	workspaces.Publish(bus, nil, waiting)
	d.Workspace, d.StartDirectory = false, "/path"
	_, err = f.store.MoveDraftSession(ctx, d, now+2)
	libraryMust(t, err)
	libraryMust(t, stream.deliver(batch))
	libraryMust(t, stream.deliver(take()))
	// A publisher can also be delayed until after commit.
	workspaces.Publish(bus, nil, waiting)
	libraryMust(t, stream.deliver(take()))
	if len(sent) != 0 {
		t.Fatalf("old workspace reached the new location: %v", sent)
	}
}
