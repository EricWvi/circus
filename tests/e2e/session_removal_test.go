//go:build e2e && linux

package e2e

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	"github.com/EricWvi/circus/internal/testutil/providertest"
)

func deleteSession(t *testing.T, s *sessionBrowser) {
	t.Helper()
	_, err := s.api.DeleteSession(s.ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: s.id}))
	must(t, err)
}

func assertSessionHidden(t *testing.T, s *sessionBrowser, w *sessionWatch) {
	t.Helper()
	_, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("get after deletion = %v", err)
	}
	_, err = s.api.ListApprovals(s.ctx, connect.NewRequest(&pb.ListApprovalsRequest{SessionId: s.id}))
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("approvals after deletion = %v", err)
	}
	list, err := s.api.ListSessions(s.ctx, connect.NewRequest(&pb.ListSessionsRequest{}))
	must(t, err)
	for _, sess := range list.Msg.GetSessions() {
		if sess.GetSessionId() == s.id {
			t.Fatal("deleting session still listed")
		}
	}
	_, err = s.api.SendMessage(s.ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.id, ClientMsgId: "late", Text: "too late"}))
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("send after deletion = %v", err)
	}
	_, err = s.api.DeleteSession(s.ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: s.id}))
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("second deletion = %v", err)
	}
	if w != nil {
		w.within(eventWait, func() {
			for w.stream.Receive() {
			}
			if err := w.stream.Err(); connect.CodeOf(err) != connect.CodeNotFound {
				t.Fatalf("watch after deletion = %v", err)
			}
		})
	}
}

func waitSessionRemoved(t *testing.T, h *harness, id string) {
	t.Helper()
	// The sweep runs every five seconds. This also proves a live holder gave
	// back its lease, since the lease would otherwise live for a minute.
	wait(t, 12*time.Second, func() bool {
		_, err := h.st.GetSessionIncludingDeleting(t.Context(), id, time.Now().UnixMilli())
		if errors.Is(err, store.ErrNotFound) {
			return true
		}
		must(t, err)
		return false
	})
	_, err := h.st.GetLease(t.Context(), id)
	if !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("lease row after removal = %v", err)
	}
}

func TestSessionRemoval(t *testing.T) {
	t.Run("project with a running session", func(t *testing.T) {
		h := newHarness(t)
		api, project := browserSessionAPI(t, h)
		projects, _ := browserClients(t, h)
		startScriptedWorker(t, h, interruptClock{entered: make(chan struct{}, 1), release: make(chan struct{})})
		s := openFakeSession(t, api, project)
		w := s.watch(0)
		w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake slow 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		w.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		s.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)

		_, err := projects.DeleteProject(s.ctx, connect.NewRequest(&pb.DeleteProjectRequest{ProjectId: project}))
		must(t, err)
		_, err = projects.GetProject(s.ctx, connect.NewRequest(&pb.GetProjectRequest{ProjectId: project}))
		if connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("get project after delete = %v", err)
		}
		_, err = api.CreateSession(s.ctx, connect.NewRequest(&pb.CreateSessionRequest{
			ProjectId: project, ClientRequestId: "too-late", Config: sessionConfig(),
		}))
		if connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("create in deleted project = %v", err)
		}
		assertSessionHidden(t, s, w)
		waitSessionRemoved(t, h, s.id)
		wait(t, 12*time.Second, func() bool {
			queue, err := h.st.ListDeletingProjects(t.Context(), "", store.MaxPageSize)
			must(t, err)
			for _, p := range queue {
				if p.ID == project {
					return false
				}
			}
			return true
		})
	})

	t.Run("restart resumes deletion", func(t *testing.T) {
		h := newHarness(t)
		disconnectCatalog := h.attachInstalledWorker()
		api, project := browserSessionAPI(t, h)
		ctx := t.Context()
		created, err := api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{
			ProjectId: project, ClientRequestId: "restart", Config: sessionConfig(),
		}))
		must(t, err)
		disconnectCatalog()
		s := &sessionBrowser{t: t, ctx: ctx, api: api, id: created.Msg.GetSession().GetSessionId()}
		h.waitForMemorySnapshot(t, s.id)
		now := time.Now().UnixMilli()
		worker := h.worker.PrincipalID
		providertest.Report(s.ctx, t, h.st, h.user(), h.worker.PrincipalID, h.providerID, providertest.Model)
		lease, err := h.st.AcquireLease(s.ctx, store.LeaseRequest{
			SessionID: s.id, WorkerID: worker, BootID: "holder", ConnID: "old-connection", Now: now, ExpiresAt: now + 60_000, Local: true,
		})
		must(t, err)
		deleteSession(t, s)
		assertSessionHidden(t, s, nil)

		h.server.signal(t, syscall.SIGKILL)
		_ = h.server.wait(t, 2*time.Second)
		marked, err := h.st.GetSessionIncludingDeleting(s.ctx, s.id, now)
		must(t, err)
		if !marked.Deleting {
			t.Fatal("deletion marker was lost")
		}
		_, err = h.st.ReleaseLease(s.ctx, store.Fence{SessionID: s.id, WorkerID: worker, BootID: "holder",
			ConnID: "old-connection", Epoch: lease.Lease.Epoch, Now: time.Now().UnixMilli()})
		must(t, err)
		h.startServer(false)
		waitSessionRemoved(t, h, s.id)
	})
}

func TestSessionTranscriptQuotas(t *testing.T) {
	t.Run("session cap makes it read-only", func(t *testing.T) {
		h := newHarnessWithEnv(t, true, []string{"CIRCUS_E2E_SESSION_TRANSCRIPT_BYTES=16384"})
		api, project := browserSessionAPI(t, h)
		startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
		s := openFakeSession(t, api, project)
		w := s.watch(0)
		w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send(strings.Repeat("x", 20<<10), pb.InputPriority_INPUT_PRIORITY_NORMAL)
		w.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		e := w.expect(pb.SessionEvent_KIND_SESSION_STATE)
		if e.GetPayloadJson() != `{"state":"read_only","reason":"transcript_full"}` {
			t.Fatalf("quota event = %v", e)
		}
		_, err := api.SendMessage(s.ctx, connect.NewRequest(&pb.SendMessageRequest{SessionId: s.id, ClientMsgId: "late", Text: "hello"}))
		if connect.CodeOf(err) != connect.CodeFailedPrecondition {
			t.Fatalf("send to read-only = %v", err)
		}
		reply, err := api.UpdateSession(s.ctx, connect.NewRequest(&pb.UpdateSessionRequest{SessionId: s.id, Title: new("Renamed")}))
		must(t, err)
		if reply.Msg.GetState() != pb.Session_STATE_READ_ONLY || reply.Msg.GetTitle() != "Renamed" {
			t.Fatalf("rename read-only = %v", reply.Msg)
		}
	})

	t.Run("user cap blocks new turns until deletion", func(t *testing.T) {
		h := newHarnessWithEnv(t, true, []string{"CIRCUS_E2E_USER_TRANSCRIPT_BYTES=32768"})
		api, project := browserSessionAPI(t, h)
		startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
		first := openFakeSession(t, api, project)
		second := openFakeSession(t, api, project)
		w := first.watch(0)
		w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		first.send("/fake job while [ ! -f quota-release ]; do sleep 0.05; done", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		w.until(contains(pb.SessionEvent_KIND_RESULT, "started a background job"))
		w.expect(pb.SessionEvent_KIND_CONTEXT)
		first.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		first.send(strings.Repeat("y", 40<<10), pb.InputPriority_INPUT_PRIORITY_NORMAL)
		w.until(contains(pb.SessionEvent_KIND_RESULT, "You said"))
		first.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		total, err := h.st.UserTranscriptBytes(first.ctx, h.user())
		must(t, err)
		if total < 32768 {
			t.Fatalf("user transcript charge = %d", total)
		}
		must(t, os.WriteFile(filepath.Join(h.dir, "quota-release"), nil, 0o600))
		wait(t, eventWait, func() bool {
			r, err := api.GetSession(first.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: first.id}))
			must(t, err)
			if r.Msg.GetTurnCount() > 2 {
				t.Fatal("a background notification started a turn at the user cap")
			}
			return r.Msg.GetState() == pb.Session_STATE_QUEUED && r.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_STORAGE_FULL
		})
		second.send("waiting for space", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		wait(t, eventWait, func() bool {
			r, err := api.GetSession(second.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: second.id}))
			must(t, err)
			return r.Msg.GetState() == pb.Session_STATE_QUEUED && r.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_STORAGE_FULL &&
				r.Msg.GetTurnCount() == 0
		})
		deleteSession(t, first)
		waitSessionRemoved(t, h, first.id)
		second.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})
}
