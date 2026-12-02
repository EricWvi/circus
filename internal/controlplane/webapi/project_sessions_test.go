package webapi_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"connectrpc.com/connect"
	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/controlplane/webapi"
	"github.com/EricWvi/circus/internal/store"
)

func wantDeleteError(t *testing.T, err error, code connect.Code, message string) {
	t.Helper()
	wantCode(t, err, code)
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Message() != message {
		t.Fatalf("delete error = %v, want message %q", err, message)
	}
}

func projectSession(t *testing.T, h *harness, projectID, id string) store.Session {
	t.Helper()
	sess := store.Session{ID: id, ClientRequestID: id, UserID: h.owner.ID, ProjectID: projectID, ClaudeSessionID: "claude-" + id, DefaultDeviceID: "d1", Model: testModel, CreatedAt: h.clock.Load()}
	if _, err := h.st.CreateSession(t.Context(), sess, nil, 100); err != nil {
		t.Fatal(err)
	}
	return sess
}

func sessionWorker(t *testing.T, h *harness, id string) store.Fence {
	t.Helper()
	ctx := t.Context()
	now := h.clock.Load()
	if err := h.st.CreateIdentity(ctx, store.Identity{ID: "w1", Kind: store.KindWorker, UserID: h.owner.ID, Name: "worker", MachineID: "machine", CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	h.leaseProvider(t, "w1")
	lease, err := h.st.AcquireLease(ctx, store.LeaseRequest{SessionID: id, WorkerID: "w1", BootID: "boot", ConnID: "conn", Now: now, ExpiresAt: now + 60_000})
	if err != nil {
		t.Fatal(err)
	}
	return store.Fence{SessionID: id, Epoch: lease.Lease.Epoch, WorkerID: "w1", BootID: "boot", ConnID: "conn", Now: now}
}

func TestDeleteProjectForeignSessions(t *testing.T) {
	h, super := newHarness(t)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	p := super.mustCreate(t, "Project")
	for _, id := range []string{"first", "second"} {
		projectSession(t, h, p.ProjectId, id)
	}
	bob := h.signIn(t, "bob", "bob@example.com")

	_, err := bob.projects.DeleteProject(ctx, connect.NewRequest(&circusv1.DeleteProjectRequest{ProjectId: p.ProjectId}))
	wantDeleteError(t, err, connect.CodeNotFound, "project not found")
	for _, id := range []string{"first", "second"} {
		if _, err := h.st.GetSession(ctx, id, h.clock.Load()); err != nil {
			t.Fatalf("foreign delete removed session %q: %v", id, err)
		}
	}
	if _, err := super.projects.GetProject(ctx, connect.NewRequest(&circusv1.GetProjectRequest{ProjectId: p.ProjectId})); err != nil {
		t.Fatalf("owner's project is missing: %v", err)
	}
}

func TestDeleteProjectSessionsCascade(t *testing.T) {
	h, super := newHarness(t)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	p := super.mustCreate(t, "Project")
	keep := super.mustCreate(t, "Keep")
	projectSession(t, h, p.ProjectId, "bulk")
	projectSession(t, h, p.ProjectId, "empty")
	projectSession(t, h, keep.ProjectId, "keep")
	fence := sessionWorker(t, h, "bulk")
	// More than one chunk of transcript rows stays charged until cleanup.
	entries := make([]store.TranscriptEntry, store.DeleteChunkRows+3)
	for i := range entries {
		entries[i].JSON = []byte(`{}`)
	}
	q := store.TranscriptQuota{MaxEntryBytes: 1024, MaxSessionBytes: 1 << 24}
	if _, err := h.st.AppendTranscript(ctx, fence, store.TranscriptBatch{BatchSeq: 1, Entries: entries}, q); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.AppendEvents(ctx, "bulk", nil, []store.EventInput{{Kind: "ASSISTANT", At: h.clock.Load(), Payload: []byte(`{}`)}}, store.DefaultMaxViewBytes); err != nil {
		t.Fatal(err)
	}
	if err := h.st.CreateCall(ctx, store.Call{CallID: "terminal", UserID: h.owner.ID, DeviceID: "d1", SessionID: "bulk", Tool: "bash", RequestHash: []byte("hash"), State: store.CallAccepted, SubmittedAt: h.clock.Load()}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.TransitionCall(ctx, "terminal", store.CallExpect{States: []store.CallState{store.CallAccepted}}, store.CallCancelled, store.CallPatch{FinishedAt: h.clock.Load()}); err != nil {
		t.Fatal(err)
	}
	if _, err := super.projects.DeleteProject(ctx, connect.NewRequest(&circusv1.DeleteProjectRequest{ProjectId: p.ProjectId})); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"bulk", "empty"} {
		if _, err := h.st.GetSession(ctx, id, h.clock.Load()); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("session remains: %s %v", id, err)
		}
	}
	if call, err := h.st.GetCall(ctx, "terminal"); err != nil || !call.State.Terminal() {
		t.Fatalf("terminal call lost before removal: %+v, %v", call, err)
	}
	if _, err := h.st.ReadEvents(ctx, store.EventFilter{SessionID: "bulk", Limit: 1, MaxBytes: 1}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("events remain: %v", err)
	}
	owner, err := h.st.GetUser(ctx, h.owner.ID)
	if err != nil || owner.TranscriptBytes == 0 {
		t.Fatalf("transcript accounting: %+v %v", owner, err)
	}
	if _, err := h.st.GetSession(ctx, "keep", h.clock.Load()); err != nil {
		t.Fatal(err)
	}
	if got := super.list(t); len(got) != 1 || got[0].ProjectId != keep.ProjectId {
		t.Fatalf("unrelated project changed: %v", got)
	}
}

func TestConcurrentDeleteProjectSessions(t *testing.T) {
	h, super := newHarness(t)
	ctx := t.Context()
	h.device(t, "d1", "box", "linux")
	p := super.mustCreate(t, "Project")
	projectSession(t, h, p.ProjectId, "shared")
	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, err := super.projects.DeleteProject(ctx, connect.NewRequest(&circusv1.DeleteProjectRequest{ProjectId: p.ProjectId}))
			results <- err
		}()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil {
		t.Fatalf("both deletes failed: %v and %v", first, second)
	}
	wantDeleteError(t, second, connect.CodeNotFound, "project not found")
	if _, err := h.st.GetSession(ctx, "shared", h.clock.Load()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("session survived concurrent deletes: %v", err)
	}
	if len(super.list(t)) != 0 {
		t.Fatal("project survived concurrent deletes")
	}
}

func TestDeleteProjectContextErrors(t *testing.T) {
	for _, tc := range []struct {
		code       connect.Code
		newContext func(context.Context) (context.Context, context.CancelFunc)
		message    string
	}{
		{connect.CodeCanceled, func(ctx context.Context) (context.Context, context.CancelFunc) {
			ctx, cancel := context.WithCancel(ctx)
			cancel()
			return ctx, cancel
		}, context.Canceled.Error()},
		{connect.CodeDeadlineExceeded, func(ctx context.Context) (context.Context, context.CancelFunc) {
			return context.WithDeadline(ctx, time.Now().Add(-time.Second))
		}, context.DeadlineExceeded.Error()},
	} {
		t.Run(tc.code.String(), func(t *testing.T) {
			var logs bytes.Buffer
			h, super := newHarness(t, func(c *webapi.Config) {
				c.Logger = slog.New(slog.NewTextHandler(&logs, nil))
				auth := c.Interceptor
				c.Interceptor = connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
					return auth.WrapUnary(func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
						if req.Spec().Procedure == circusv1connect.ProjectServiceDeleteProjectProcedure {
							// Leave the HTTP client connected so it can observe
							// the code returned by the canceled server handler.
							var cancel context.CancelFunc
							ctx, cancel = tc.newContext(ctx)
							defer cancel()
						}
						return next(ctx, req)
					})
				})
			})
			p := super.mustCreate(t, "Project")
			_, err := super.projects.DeleteProject(t.Context(), connect.NewRequest(&circusv1.DeleteProjectRequest{ProjectId: p.ProjectId}))
			wantDeleteError(t, err, tc.code, tc.message)
			if len(super.list(t)) != 1 {
				t.Fatal("canceled request deleted project")
			}
			h.server.Close()
			if logs.Len() != 0 {
				t.Fatalf("context error was logged: %q", logs.String())
			}
		})
	}
}

func TestDeletingProjectsReleaseTheirNames(t *testing.T) {
	h, owner := newHarness(t)
	ctx := t.Context()
	p := owner.mustCreate(t, "Reusable")
	q := owner.mustCreate(t, "Renameable")
	r := owner.mustCreate(t, "Other")
	for _, id := range []string{p.ProjectId, q.ProjectId} {
		if _, err := owner.projects.DeleteProject(ctx, connect.NewRequest(&circusv1.DeleteProjectRequest{ProjectId: id})); err != nil {
			t.Fatal(err)
		}
	}
	owner.mustCreate(t, "Reusable")
	if _, err := owner.projects.UpdateProject(ctx, connect.NewRequest(&circusv1.UpdateProjectRequest{
		ProjectId: r.ProjectId, Name: new("Renameable"),
	})); err != nil {
		t.Fatal(err)
	}
	rows, err := h.st.ListDeletingProjects(ctx, "", store.MaxPageSize)
	if err != nil || len(rows) != 2 {
		t.Fatalf("projects awaiting cleanup = %v, %v", rows, err)
	}
}
