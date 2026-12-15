//go:build e2e && linux

package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/gen/go/circus/v1/circusv1connect"
	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakeworker"
	testwait "github.com/EricWvi/circus/internal/testutil/wait"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

func startScriptedWorker(t *testing.T, h *harness, clk clock.Clock) context.CancelFunc {
	t.Helper()
	return startScriptedWorkerAtCapacity(t, h, clk, 1)
}

func startScriptedWorkerAtCapacity(t *testing.T, h *harness, clk clock.Clock, capacity uint32) context.CancelFunc {
	t.Helper()
	return startFakeWorker(t, h, fakeworker.Options{MaxSessions: capacity, Clock: clk})
}

const fakeWorkerStreamDelay = 40 * time.Millisecond

func startFakeWorker(t *testing.T, h *harness, opts fakeworker.Options) context.CancelFunc {
	t.Helper()
	opts.Credential = h.worker
	opts.StreamDelay = fakeWorkerStreamDelay
	opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- fakeworker.Run(ctx, opts)
	}()
	t.Cleanup(func() {
		cancel()
		if err := testwait.Recv(t, done); !errors.Is(err, context.Canceled) {
			t.Errorf("fake worker exited: %v", err)
		}
	})

	return cancel
}

func openFakeSession(t *testing.T, api circusv1connect.SessionServiceClient, project string) *sessionBrowser {
	t.Helper()
	return openSessionWithConfig(t, api, project, sessionConfig())
}

func openSessionWithConfig(t *testing.T, api circusv1connect.SessionServiceClient, project string, config *pb.SessionConfig) *sessionBrowser {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	t.Cleanup(cancel)
	created := createSessionWhenModelReported(t, ctx, api, &pb.CreateSessionRequest{ClientRequestId: uuid.NewString(), ProjectId: project, Config: config, Orchestrator: true})
	s := &sessionBrowser{t: t, ctx: ctx, api: api, id: created.GetSessionId()}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.Timeout)
		defer cancel()
		// Fixture cleanup can run while a turn's snapshot collection is due.
		_, err := api.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: s.id, DiscardLedgerChanges: true}))
		if connect.CodeOf(err) != connect.CodeNotFound {
			must(t, err)
		}
	})
	return s
}

// A worker started by a fixture can attach before it publishes its model
// catalog. Wait only for that CreateSession precondition.
func createSessionWhenModelReported(t *testing.T, ctx context.Context, api circusv1connect.SessionServiceClient, req *pb.CreateSessionRequest) *pb.Session {
	t.Helper()
	var created *pb.Session
	testwait.For(t, func() bool {
		res, err := api.CreateSession(ctx, connect.NewRequest(req))
		var ce *connect.Error
		if errors.As(err, &ce) && ce.Code() == connect.CodeInvalidArgument && ce.Message() == "no worker has reported this model" {
			return false
		}
		must(t, err)
		created = res.Msg.GetSession()
		return true
	})
	return created
}

func TestFakeWorkerContextReplay(t *testing.T) {
	h := newHarness(t)
	api, project := browserSessionAPI(t, h)
	startScriptedWorker(t, h, fakeworker.RecordingClock{Fake: clock.New()})
	s := openFakeSession(t, api, project)
	w := s.watch(0)
	w.expect(pb.SessionEvent_KIND_UNSPECIFIED)
	s.send("hello", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	result := w.until(durableContains(pb.SessionEvent_KIND_RESULT, "You said"))
	context := w.expect(pb.SessionEvent_KIND_CONTEXT)
	s.send("/fake compact", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	boundary := w.until(func(e *pb.SessionEvent) bool {
		return !e.GetEphemeral() && (e.GetKind() == pb.SessionEvent_KIND_SDK_NOTICE || e.GetKind() == pb.SessionEvent_KIND_RESULT)
	})
	if !durableContains(pb.SessionEvent_KIND_SDK_NOTICE, "compact_boundary")(boundary) {
		t.Fatalf("expected compaction boundary, got %v", boundary.GetKind())
	}
	if result.GetSeq() >= context.GetSeq() || context.GetSeq() >= boundary.GetSeq() {
		t.Fatal("context or boundary out of order")
	}
	replay := s.watch(result.GetSeq())
	if got := replay.expect(pb.SessionEvent_KIND_CONTEXT); !proto.Equal(got, context) {
		t.Fatal("context changed on replay")
	}
	if got := replay.until(durableContains(pb.SessionEvent_KIND_SDK_NOTICE, "compact_boundary")); !proto.Equal(got, boundary) {
		t.Fatal("boundary changed on replay")
	}
}

func TestFakeWorkerSessions(t *testing.T) {
	h := newHarness(t)
	api, project := browserSessionAPI(t, h)
	gate := interruptClock{entered: make(chan struct{}, 1), release: make(chan struct{})}
	cancel := startScriptedWorker(t, h, gate)
	open := func(t *testing.T) *sessionBrowser { return openFakeSession(t, api, project) }

	t.Run("stream and replay", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		sent := s.send("Hello, **worker**", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		accepted := watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		if accepted.GetSeq() != sent.GetEventSeq() {
			t.Fatalf("SendMessage seq %d, WatchSession %v", sent.GetEventSeq(), accepted)
		}
		started := watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		delivered := watch.expect(pb.SessionEvent_KIND_USER)
		if eventString(t, delivered, "uuid") != sent.GetInputId() {
			t.Fatalf("input UUID %q, delivered %v", sent.GetInputId(), delivered)
		}
		var chunks strings.Builder
		n := 0
		for e := watch.next(); ; e = watch.next() {
			if !e.GetEphemeral() {
				if e.GetKind() != pb.SessionEvent_KIND_ASSISTANT || !strings.Contains(e.GetPayloadJson(), "> Hello, **worker**") {
					t.Fatalf("assistant event %v", e)
				}
				break
			}
			var frame struct {
				Type  string
				Event struct {
					Delta struct{ Type, Text string }
				}
			}
			must(t, json.Unmarshal([]byte(e.GetPayloadJson()), &frame))
			if frame.Type == "stream_event" && frame.Event.Delta.Type == "text_delta" {
				n++
				chunks.WriteString(frame.Event.Delta.Text)
			}
		}
		if n < 2 || chunks.String() != "You said:\n\n> Hello, **worker**" {
			t.Fatalf("streamed %d deltas: %q", n, chunks.String())
		}
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		must(t, watch.stream.Close())

		replay := s.watch(started.GetSeq())
		for _, want := range watch.durable[2:] {
			if got := replay.next(); !proto.Equal(got, want) {
				t.Fatalf("replayed %v, want %v", got, want)
			}
		}
		sent = s.send("new live input", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		if got := replay.next(); got.GetKind() != pb.SessionEvent_KIND_INPUT_ACCEPTED || got.GetSeq() != sent.GetEventSeq() {
			t.Fatalf("first event after replay: %v", got)
		}
	})

	t.Run("device tools", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake bash printf 'fake-bash\n'; pwd", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		toolUse := watch.until(durableContains(pb.SessionEvent_KIND_ASSISTANT, `"type":"tool_use"`))
		result := watch.until(contains(pb.SessionEvent_KIND_USER, `"type":"tool_result"`))
		checkToolPair(t, toolUse, result, "Bash", false, "fake-bash", h.dir)
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)

		must(t, os.WriteFile(filepath.Join(h.dir, "read.txt"), []byte("from a real file\n"), 0o600))
		s.send("/fake read read.txt", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		toolUse = watch.until(durableContains(pb.SessionEvent_KIND_ASSISTANT, `"type":"tool_use"`))
		result = watch.until(contains(pb.SessionEvent_KIND_USER, `"type":"tool_result"`))
		checkToolPair(t, toolUse, result, "Read", false, "from a real file")
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})

	t.Run("approval", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		cmd := "/fake approve printf approved-bash > approval.txt; cat approval.txt"
		s.send(cmd, pb.InputPriority_INPUT_PRIORITY_NORMAL)
		toolUse := watch.until(durableContains(pb.SessionEvent_KIND_ASSISTANT, `"type":"tool_use"`))
		denial := watch.expect(pb.SessionEvent_KIND_PERMISSION_DENIED)
		// As from the real worker: the approval request before the denial's tool_result.
		pending := watch.expect(pb.SessionEvent_KIND_APPROVAL_PENDING)
		denied := watch.expect(pb.SessionEvent_KIND_USER)
		checkToolPair(t, toolUse, denied, "Bash", true, "denied by the Claude Code auto mode classifier")
		if eventString(t, denial, "subtype") != "permission_denied" || eventString(t, denial, "tool_use_id") != toolUseID(t, toolUse) {
			t.Fatalf("permission denial: %v", denial)
		}
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "I need approval"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		list, err := api.ListApprovals(s.ctx, connect.NewRequest(&pb.ListApprovalsRequest{SessionId: s.id}))
		must(t, err)
		if len(list.Msg.GetApprovals()) != 1 || list.Msg.GetApprovals()[0].GetExpiresAtUnixMs() != 0 {
			t.Fatalf("pending approvals: %v", list.Msg)
		}
		id := list.Msg.GetApprovals()[0].GetApprovalId()
		if id != eventString(t, pending, "approval_id") {
			t.Fatalf("approval %q, event %v", id, pending)
		}
		if _, err := os.Stat(filepath.Join(h.dir, "approval.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Bash ran before the grant: %v", err)
		}
		_, err = api.ResolveApproval(s.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{ApprovalId: id, Approve: true}))
		must(t, err)
		if e := watch.expect(pb.SessionEvent_KIND_APPROVAL_RESOLVED); eventString(t, e, "state") != "approved" {
			t.Fatalf("resolution: %v", e)
		}
		started := watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		if eventString(t, started, "turn_no") != "2" {
			t.Fatalf("approval must start a retry turn: %v", started)
		}
		if delivered := watch.expect(pb.SessionEvent_KIND_USER); !strings.Contains(delivered.GetPayloadJson(), "The user approved") {
			t.Fatalf("approval input: %v", delivered)
		}
		retry := watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		if toolUseID(t, retry) == toolUseID(t, toolUse) {
			t.Fatal("approval retried with the denied tool-use ID")
		}
		result := watch.expect(pb.SessionEvent_KIND_USER)
		checkToolPair(t, retry, result, "Bash", false, "approved-bash")
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})

	t.Run("approval joins a running turn", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake approve printf merged-approval", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		original := watch.until(durableContains(pb.SessionEvent_KIND_ASSISTANT, `"type":"tool_use"`))
		pending := watch.until(contains(pb.SessionEvent_KIND_APPROVAL_PENDING, "merged-approval"))
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "I need approval"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)

		s.send("/fake slow 2", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		started := watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		if eventString(t, started, "turn_no") != "2" {
			t.Fatalf("unexpected active turn: %v", started)
		}
		watch.expect(pb.SessionEvent_KIND_USER)
		watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		_, err := api.ResolveApproval(s.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{
			ApprovalId: eventString(t, pending, "approval_id"), Approve: true,
		}))
		must(t, err)
		watch.expect(pb.SessionEvent_KIND_APPROVAL_RESOLVED)
		watch.expect(pb.SessionEvent_KIND_ASSISTANT) // Final block of the slow reply.
		if delivered := watch.expect(pb.SessionEvent_KIND_USER); !strings.Contains(delivered.GetPayloadJson(), "The user approved") {
			t.Fatalf("expected approval input within the active turn: %v", delivered)
		}
		retry := watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		if toolUseID(t, retry) == toolUseID(t, original) {
			t.Fatal("approval retried with the denied tool-use ID")
		}
		checkToolPair(t, retry, watch.expect(pb.SessionEvent_KIND_USER), "Bash", false, "merged-approval")
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		if state := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 2 {
			t.Fatalf("approval created a separate turn: %v", state)
		}
	})

	t.Run("denied approval stays idle", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake approve touch denied.txt", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		pending := watch.until(contains(pb.SessionEvent_KIND_APPROVAL_PENDING, "denied.txt"))
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "I need approval"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		_, err := api.ResolveApproval(s.ctx, connect.NewRequest(&pb.ResolveApprovalRequest{
			ApprovalId: eventString(t, pending, "approval_id"), Approve: false,
		}))
		must(t, err)
		if e := watch.expect(pb.SessionEvent_KIND_APPROVAL_RESOLVED); eventString(t, e, "state") != "denied" {
			t.Fatalf("denial resolution: %v", e)
		}
		state := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		if state.GetTurnCount() != 1 || state.GetPendingApprovalCount() != 0 {
			t.Fatalf("state after denial: %v", state)
		}
		if _, err := os.Stat(filepath.Join(h.dir, "denied.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("denied Bash ran: %v", err)
		}
		next := s.send("still ready", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		if e := watch.expect(pb.SessionEvent_KIND_TURN_STARTED); eventString(t, e, "turn_no") != "2" {
			t.Fatalf("unexpected retry: %v", e)
		}
		if e := watch.expect(pb.SessionEvent_KIND_USER); eventString(t, e, "uuid") != next.GetInputId() {
			t.Fatalf("unexpected user input: %v", e)
		}
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "still ready"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
	})

	t.Run("interrupt and now", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake slow 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		delta := watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		_, err := api.Interrupt(s.ctx, connect.NewRequest(&pb.InterruptRequest{SessionId: s.id}))
		must(t, err)
		partial := watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		checkAbortedText(t, delta, partial)
		if annotation := watch.expect(pb.SessionEvent_KIND_USER); !strings.Contains(annotation.GetPayloadJson(), "[Request interrupted by user]") {
			t.Fatalf("interrupt annotation: %v", annotation)
		}
		checkAbortedResult(t, watch.expect(pb.SessionEvent_KIND_RESULT), "error_during_execution", "aborted_streaming", true)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		boundary := watch.expect(pb.SessionEvent_KIND_TURN_STOPPED)
		if eventString(t, boundary, "turn_no") != "1" {
			t.Fatalf("interrupt boundary: %v", boundary)
		}
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_STOPPED)

		s.send("/fake slow 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		delta = watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		next := s.send("right now", pb.InputPriority_INPUT_PRIORITY_NOW)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		text := checkAbortedText(t, delta, watch.expect(pb.SessionEvent_KIND_ASSISTANT))
		result := watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		checkAbortedResult(t, result, "success", "aborted_streaming", false)
		if eventString(t, result, "result") != text {
			t.Fatalf("NOW result did not preserve %q: %v", text, result)
		}
		boundary = watch.expect(pb.SessionEvent_KIND_TURN_STOPPED)
		if eventString(t, boundary, "turn_no") != "2" {
			t.Fatalf("NOW boundary: %v", boundary)
		}
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		delivered := watch.expect(pb.SessionEvent_KIND_USER)
		if eventString(t, delivered, "uuid") != next.GetInputId() {
			t.Fatalf("replacement input: %v", delivered)
		}
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "right now"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})

	t.Run("interrupt during tool call", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake bash sleep 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		use := watch.until(durableContains(pb.SessionEvent_KIND_ASSISTANT, `"type":"tool_use"`))
		var id string
		// The call is in flight once dispatched; the daemon's ack moves it to
		// running at any moment, so a poll after the ack must match too.
		testwait.For(t, func() bool {
			rows, err := h.st.ListCalls(s.ctx, store.CallFilter{UserID: h.user(), SessionID: s.id, States: []store.CallState{store.CallDispatched, store.CallRunning}, Limit: 10})
			must(t, err)
			if len(rows) == 0 {
				return false
			}
			id = rows[0].CallID
			return true
		})
		_, err := api.Interrupt(s.ctx, connect.NewRequest(&pb.InterruptRequest{SessionId: s.id}))
		must(t, err)
		checkToolPair(t, use, watch.expect(pb.SessionEvent_KIND_USER), "Bash", true, "this call was stopped while running")
		watch.until(contains(pb.SessionEvent_KIND_USER, "[Request interrupted by user for tool use]"))
		checkAbortedResult(t, watch.expect(pb.SessionEvent_KIND_RESULT), "error_during_execution", "aborted_tools", true)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		watch.expect(pb.SessionEvent_KIND_TURN_STOPPED)
		row, err := h.st.GetCall(s.ctx, id)
		must(t, err)
		if row.ReturnedAt == 0 || row.PersistedAt == 0 {
			t.Fatalf("interrupted call was not returned and persisted: %+v", row)
		}
	})

	t.Run("crash and new boot", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send(strings.Repeat("usage before the crash ", 64), pb.InputPriority_INPUT_PRIORITY_NORMAL)
		costBefore := resultCost(t, watch.until(contains(pb.SessionEvent_KIND_RESULT, "usage before the crash")))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		s.send("/fake crash", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_USER, "/fake crash"))
		next := s.send("after the crash", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		boundary := watch.expect(pb.SessionEvent_KIND_TURN_INTERRUPTED)
		if eventString(t, boundary, "turn_no") != "2" {
			t.Fatalf("crash boundary: %v", boundary)
		}
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		watch.expect(pb.SessionEvent_KIND_USER) // previous-turn notice
		if e := watch.expect(pb.SessionEvent_KIND_USER); eventString(t, e, "uuid") != next.GetInputId() {
			t.Fatalf("input after the crash: %v", e)
		}
		costAfter := resultCost(t, watch.until(contains(pb.SessionEvent_KIND_RESULT, "after the crash")))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		if costAfter <= costBefore {
			t.Fatalf("cumulative cost failed to advance across worker boots: before %g, after %g", costBefore, costAfter)
		}
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})

	t.Run("network blip resumes", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake blip", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		watch.expect(pb.SessionEvent_KIND_USER)
		before, err := h.st.GetLease(s.ctx, s.id)
		must(t, err)
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		after, err := h.st.GetLease(s.ctx, s.id)
		must(t, err)
		if before.ConnID == "" || after.ConnID == "" || before.ConnID == after.ConnID ||
			before.BootID != after.BootID || before.Epoch != after.Epoch {
			t.Fatalf("blip lease before %+v, after %+v", before, after)
		}
		if state := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 1 {
			t.Fatalf("blip created another turn: %v", state)
		}
	})

	t.Run("delete releases a running lease", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake slow 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		s.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)
		deleteSession(t, s)
		assertSessionHidden(t, s, watch)
		waitSessionRemoved(t, h, s.id)
	})

	t.Run("mirror failure and recovery", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake break", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "transcript mirror failure"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_BROKEN, pb.TurnOutcome_TURN_OUTCOME_ERROR)
		next := s.send("/fake error", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		_, err := api.RecoverSession(s.ctx, connect.NewRequest(&pb.RecoverSessionRequest{SessionId: s.id, AcceptTranscriptGap: true}))
		must(t, err)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		watch.expect(pb.SessionEvent_KIND_TRANSCRIPT_GAP_ACCEPTED)
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		watch.until(contains(pb.SessionEvent_KIND_USER, "conversation history is missing"))
		if e := watch.expect(pb.SessionEvent_KIND_USER); eventString(t, e, "uuid") != next.GetInputId() {
			t.Fatalf("input after recovery: %v", e)
		}
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "scripted worker error"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_ERROR)
		row, err := h.st.GetSession(s.ctx, s.id, time.Now().UnixMilli())
		must(t, err)
		if row.TranscriptGapTurnNo != 0 {
			t.Fatalf("gap mark left after ERROR: %d", row.TranscriptGapTurnNo)
		}
		s.send("after accepting the gap", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		if e := watch.expect(pb.SessionEvent_KIND_USER); strings.Contains(e.GetPayloadJson(), "conversation history is missing") {
			t.Fatalf("repeated gap reminder: %v", e)
		}
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "after accepting the gap"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})

	t.Run("background job", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake job sleep 0.2; printf bg", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.expect(pb.SessionEvent_KIND_INPUT_ACCEPTED)
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		watch.expect(pb.SessionEvent_KIND_USER)
		use := watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		task := watch.expect(pb.SessionEvent_KIND_BGTASK_STARTED) // The job is a background task.
		watch.expect(pb.SessionEvent_KIND_USER)                   // Bash returned the background job.
		watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		// The task's end comes before the turn that delivers its notice.
		if ended := watch.expect(pb.SessionEvent_KIND_BGTASK_ENDED); eventString(t, ended, "task_id") != eventString(t, task, "task_id") ||
			eventString(t, ended, "status") != "completed" {
			t.Fatalf("task end %v, start %v", ended, task)
		}
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		watch.expect(pb.SessionEvent_KIND_USER) // The job notice delivered to the model.
		notice := watch.expect(pb.SessionEvent_KIND_NOTIFICATION_DELIVERED)
		if eventString(t, notice, "job_id") == "" || eventString(t, notice, "call_id") == "" ||
			eventString(t, notice, "output_path") == "" || eventString(t, notice, "device") != "desk" ||
			eventString(t, notice, "tool_use_id") != toolUseID(t, use) || eventString(t, notice, "state") != "exited" {
			t.Fatalf("incomplete job notice: %v", notice)
		}
		var code struct {
			ExitCode *int `json:"exit_code"`
		}
		must(t, json.Unmarshal([]byte(notice.GetPayloadJson()), &code))
		if code.ExitCode == nil || *code.ExitCode != 0 {
			t.Fatalf("expected a successful job: %v", notice)
		}
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		if state := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 2 {
			t.Fatalf("missing job notification turn: %v", state)
		}
	})

	t.Run("background task stop", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake job for i in $(seq 1 3000); do echo tick-$i; sleep 0.1; done", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		started := watch.until(durableContains(pb.SessionEvent_KIND_BGTASK_STARTED, `"task_type":"local_bash"`))
		id := eventString(t, started, "task_id")
		watch.until(durableContains(pb.SessionEvent_KIND_USER, `"backgroundTaskId":"`+id+`"`))
		output := watch.until(func(e *pb.SessionEvent) bool {
			return e.GetEphemeral() && e.GetKind() == pb.SessionEvent_KIND_BGTASK_OUTPUT && strings.Contains(e.GetPayloadJson(), `"output":"tick-1\n`)
		})
		if eventString(t, output, "task_id") != id || eventString(t, output, "tool_use_id") != eventString(t, started, "tool_use_id") {
			t.Fatalf("output %v of task %v", output, started)
		}
		_, err := api.StopBackgroundTask(s.ctx, connect.NewRequest(&pb.StopBackgroundTaskRequest{SessionId: s.id, TaskId: id}))
		must(t, err)
		ended := watch.until(durableContains(pb.SessionEvent_KIND_BGTASK_ENDED, `"task_id":"`+id+`"`))
		var end struct {
			Status, Summary string
			Output          struct {
				Output string `json:"output"`
			} `json:"circus_output"`
		}
		must(t, json.Unmarshal([]byte(ended.GetPayloadJson()), &end))
		if end.Status != "stopped" || end.Summary != eventString(t, started, "description") ||
			!strings.HasPrefix(end.Output.Output, "tick-1\n") || !strings.HasSuffix(end.Output.Output, "\n[killed]\n") {
			t.Fatalf("task end %v", ended)
		}
		// The CLI's turn for the ended task carries the note that the user
		// stopped it, then the job's notice.
		watch.expect(pb.SessionEvent_KIND_TURN_STARTED)
		note := watch.expect(pb.SessionEvent_KIND_USER)
		var user struct {
			Note      string `json:"circus_note"`
			Synthetic bool   `json:"isSynthetic"`
			Message   struct{ Content string }
		}
		must(t, json.Unmarshal([]byte(note.GetPayloadJson()), &user))
		if user.Note != "bgtask_stopped" || !user.Synthetic || !strings.Contains(user.Message.Content, "background task "+id) ||
			!strings.Contains(user.Message.Content, "circus UI") {
			t.Fatalf("stop note %v", note)
		}
		watch.expect(pb.SessionEvent_KIND_USER)
		watch.until(contains(pb.SessionEvent_KIND_NOTIFICATION_DELIVERED, `"state":"killed"`))
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		// The request ended with the task.
		_, err = api.StopBackgroundTask(s.ctx, connect.NewRequest(&pb.StopBackgroundTaskRequest{SessionId: s.id, TaskId: id}))
		if connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("stop after the end: %v", err)
		}
	})

	t.Run("delete stops the device job", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake job echo $$ > deletion-job.pid; for i in $(seq 1 3000); do echo tick-$i; sleep 0.1; done", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(durableContains(pb.SessionEvent_KIND_BGTASK_STARTED, `"task_type":"local_bash"`))
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "started a background job"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		jobs, err := h.st.ListJobs(s.ctx, store.JobFilter{SessionID: s.id, States: []store.JobState{store.JobRunning}, Limit: 10})
		must(t, err)
		pidFile := filepath.Join(h.dir, "deletion-job.pid")
		waitFile(t, pidFile)
		pid, err := strconv.Atoi(strings.TrimSpace(readFile(t, pidFile)))
		must(t, err)
		if !processAlive(pid, "") {
			t.Fatal("device job process is missing before deletion")
		}
		if len(jobs) != 1 {
			t.Fatalf("running device jobs = %+v", jobs)
		}
		s.send("/fake slow 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		s.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		deleteSession(t, s)
		assertSessionHidden(t, s, watch)
		deadline := time.Now().Add(12 * time.Second)
		waitSessionRemoved(t, h, s.id)
		jobs, err = h.st.ListJobs(s.ctx, store.JobFilter{SessionID: s.id, Limit: 10})
		must(t, err)
		if len(jobs) != 0 {
			t.Fatalf("device job rows after removal = %+v", jobs)
		}
		wait(t, time.Until(deadline), func() bool { return !processAlive(pid, "") })
	})

	t.Run("release ends and stops a running background task", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake job while [ ! -e release-never ]; do sleep 0.05; done", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		started := watch.until(durableContains(pb.SessionEvent_KIND_BGTASK_STARTED, `"task_type":"local_bash"`))
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "started a background job"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		// A failed turn releases the lease with ERROR.
		s.send("/fake error", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		ended := watch.until(durableContains(pb.SessionEvent_KIND_BGTASK_ENDED, `"task_id":"`+eventString(t, started, "task_id")+`"`))
		if eventString(t, ended, "reason") != "session_released" {
			t.Fatalf("task end %v", ended)
		}
		// Like the CLI's close, the release killed the job, whose end is no
		// pending work: the session stays idle, its notice handled.
		testwait.For(t, func() bool {
			rows, err := h.st.ListJobs(s.ctx, store.JobFilter{SessionID: s.id, Limit: 1})
			must(t, err)
			return len(rows) == 1 && rows[0].State == store.JobKilled
		})
		if state := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_ERROR); state.GetTurnCount() != 2 {
			t.Fatalf("a turn after the release: %v", state)
		}
	})

	t.Run("job nudge survives interrupt", func(t *testing.T) {
		defer close(gate.release)
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake job while [ ! -e job-go ]; do sleep 0.02; done", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "started a background job"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		s.send("/fake slow 16", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		testwait.Recv(t, gate.entered)
		must(t, os.WriteFile(filepath.Join(h.dir, "job-go"), nil, 0o600))
		testwait.For(t, func() bool {
			rows, err := h.st.ListJobs(s.ctx, store.JobFilter{SessionID: s.id, Limit: 1})
			must(t, err)
			return len(rows) == 1 && rows[0].State == store.JobExited
		})
		_, err := api.Interrupt(s.ctx, connect.NewRequest(&pb.InterruptRequest{SessionId: s.id}))
		must(t, err)
		// Keep the actor paused while the link reader receives both hints.
		time.Sleep(100 * time.Millisecond)
		gate.release <- struct{}{}
		watch.until(contains(pb.SessionEvent_KIND_TURN_STOPPED, `"turn_no":"2"`))
		watch.until(contains(pb.SessionEvent_KIND_NOTIFICATION_DELIVERED, `"state":"exited"`))
		watch.expect(pb.SessionEvent_KIND_RESULT)
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		if state := s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED); state.GetTurnCount() != 3 {
			t.Fatalf("missing notification turn after interrupt: %v", state)
		}
	})

	t.Run("thinking and error", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake think", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		thinking := watch.until(func(e *pb.SessionEvent) bool {
			return !e.GetEphemeral() && e.GetKind() == pb.SessionEvent_KIND_ASSISTANT
		})
		if !strings.Contains(thinking.GetPayloadJson(), `"type":"thinking"`) {
			t.Fatalf("thinking block: %v", thinking)
		}
		text := watch.expect(pb.SessionEvent_KIND_ASSISTANT)
		if assistantID(t, thinking) != assistantID(t, text) {
			t.Fatalf("thinking and text used different API message IDs")
		}
		// The text block is durable before its stream ends.
		watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"message_delta"`))
		watch.until(contains(pb.SessionEvent_KIND_RESULT, "/fake think"))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		s.send("/fake error", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_RESULT, `"subtype":"error_during_execution"`))
		watch.expect(pb.SessionEvent_KIND_CONTEXT)
		s.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_ERROR)
	})
	t.Run("shutdown flushes and releases with capacity one", func(t *testing.T) {
		s := open(t)
		watch := s.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		s.send("/fake slow 12", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		watch.until(contains(pb.SessionEvent_KIND_ASSISTANT, `"type":"text_delta"`))
		queued := open(t)
		queued.send("waiting for capacity", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		queued.state(pb.Session_STATE_QUEUED, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)
		cancel()
		watch.expect(pb.SessionEvent_KIND_TURN_INTERRUPTED)
		lease, err := h.st.GetLease(s.ctx, s.id)
		must(t, err)
		if lease.WorkerID != "" {
			t.Fatalf("worker left a lease on shutdown: %+v", lease)
		}
	})

}

// interruptClock pauses one slow stream so JOB and INTERRUPT can both
// reach the actor's pending mailbox before it handles them.
type interruptClock struct {
	clock.Real
	entered chan struct{}
	release chan struct{}
}

func (c interruptClock) After(d time.Duration) <-chan time.Time {
	if d == 4*time.Second {
		select {
		case c.entered <- struct{}{}:
		default:
		}
		<-c.release
	}
	return c.Real.After(d)
}

func browserClients(t *testing.T, h *harness) (circusv1connect.ProjectServiceClient, circusv1connect.SessionServiceClient) {
	t.Helper()
	c := h.browser()
	return circusv1connect.NewProjectServiceClient(c, h.base), circusv1connect.NewSessionServiceClient(c, h.base)
}

// browserMachines is the Web user's MachineService.
func browserMachines(t *testing.T, h *harness) circusv1connect.MachineServiceClient {
	t.Helper()
	return circusv1connect.NewMachineServiceClient(h.browser(), h.base)
}

func browserSessionAPI(t *testing.T, h *harness) (circusv1connect.SessionServiceClient, string) {
	t.Helper()
	projects, sessions := browserClients(t, h)
	project, err := projects.CreateProject(testwait.Ctx(t), connect.NewRequest(&pb.CreateProjectRequest{
		Name: "Fake worker", Locations: []*pb.Project_Location{{Device: "desk", Path: h.dir}},
	}))
	must(t, err)
	return sessions, project.Msg.GetProject().GetProjectId()
}

type sessionBrowser struct {
	t   *testing.T
	ctx context.Context
	api circusv1connect.SessionServiceClient
	id  string
}

func (s *sessionBrowser) send(text string, priority pb.InputPriority) *pb.SendMessageResponse {
	s.t.Helper()
	reply, err := s.api.SendMessage(s.ctx, connect.NewRequest(&pb.SendMessageRequest{
		SessionId: s.id, ClientMsgId: uuid.NewString(), Text: text, Priority: priority,
	}))
	must(s.t, err)
	return reply.Msg
}

func (s *sessionBrowser) state(want pb.Session_State, outcome pb.TurnOutcome) *pb.Session {
	s.t.Helper()
	var state *pb.Session
	testwait.For(s.t, func() bool {
		resp, err := s.api.GetSession(s.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: s.id}))
		must(s.t, err)
		state = resp.Msg
		return state.GetState() == want && state.GetLastTurnOutcome() == outcome
	})
	return state
}

type sessionWatch struct {
	t       *testing.T
	session *sessionBrowser
	// atNextDurable runs, and is cleared, when the next durable event
	// arrives, with that event's index in all.
	atNextDurable []func(end int)
	stream        *connect.ServerStreamForClient[pb.SessionEvent]
	seq           uint64
	durable       []*pb.SessionEvent
	// all keeps every event received, ephemeral ones too.
	all []*pb.SessionEvent
	// expired is set when a bounded wait closed the stream (within).
	expired atomic.Bool
}

// within runs wait with the watch bounded to d: past it the stream is
// closed and the wait fails as a deadline instead of blocking until the
// session's context ends.
func (w *sessionWatch) within(d time.Duration, wait func()) {
	w.t.Helper()
	timer := time.AfterFunc(d, func() {
		w.expired.Store(true)
		_ = w.stream.Close()
	})
	defer timer.Stop()
	wait()
}

func (s *sessionBrowser) watch(after uint64) *sessionWatch {
	s.t.Helper()
	stream, err := s.api.WatchSession(s.ctx, connect.NewRequest(&pb.WatchSessionRequest{SessionId: s.id, AfterSeq: after}))
	must(s.t, err)
	s.t.Cleanup(func() { _ = stream.Close() })
	return &sessionWatch{t: s.t, session: s, stream: stream, seq: after}
}

func (w *sessionWatch) next() *pb.SessionEvent {
	w.t.Helper()
	if !w.stream.Receive() {
		if w.expired.Load() {
			w.t.Fatalf("no expected event within the deadline after seq %d", w.seq)
		}
		w.t.Fatalf("watch ended after seq %d: %v", w.seq, w.stream.Err())
	}
	e := w.stream.Msg()
	w.all = append(w.all, e)
	if e.GetEphemeral() {
		if e.GetSeq() != 0 {
			w.t.Fatalf("ephemeral event with durable sequence: %v", e)
		}
		return e
	}
	if e.GetSeq() != w.seq+1 {
		w.t.Fatalf("watch gap after seq %d: %v", w.seq, e)
	}
	w.seq = e.GetSeq()
	w.durable = append(w.durable, e)
	if e.GetKind() == pb.SessionEvent_KIND_CONTEXT {
		return e
	}
	pending := w.atNextDurable
	w.atNextDurable = nil
	for _, f := range pending {
		f(len(w.all) - 1)
	}
	return e
}

func (w *sessionWatch) expect(kind pb.SessionEvent_Kind) *pb.SessionEvent {
	w.t.Helper()
	for {
		e := w.next()
		if e.GetKind() == kind && (!e.GetEphemeral() || kind == pb.SessionEvent_KIND_UNSPECIFIED) {
			return e
		}
		if !e.GetEphemeral() {
			w.t.Fatalf("watch expected %s, got %v", kind, e)
		}
	}
}

func (w *sessionWatch) until(match func(*pb.SessionEvent) bool) *pb.SessionEvent {
	w.t.Helper()
	for {
		if e := w.next(); match(e) {
			return e
		}
	}
}

func contains(kind pb.SessionEvent_Kind, text string) func(*pb.SessionEvent) bool {
	return func(e *pb.SessionEvent) bool {
		return e.GetKind() == kind && strings.Contains(e.GetPayloadJson(), text)
	}
}

// durableContains is contains for durable events only: a tool use's
// streamed content_block_start also names its type.
func durableContains(kind pb.SessionEvent_Kind, text string) func(*pb.SessionEvent) bool {
	match := contains(kind, text)
	return func(e *pb.SessionEvent) bool { return !e.GetEphemeral() && match(e) }
}

func eventString(t *testing.T, e *pb.SessionEvent, field string) string {
	t.Helper()
	var payload map[string]json.RawMessage
	must(t, json.Unmarshal([]byte(e.GetPayloadJson()), &payload))
	var value string
	must(t, json.Unmarshal(payload[field], &value))
	return value
}

func checkToolPair(t *testing.T, use, result *pb.SessionEvent, tool string, isError bool, output ...string) {
	t.Helper()
	var used, returned struct {
		Message struct {
			Content []struct {
				Type, ID, Name string
				ToolUseID      string `json:"tool_use_id"`
				IsError        bool   `json:"is_error"`
			}
		}
	}
	must(t, json.Unmarshal([]byte(use.GetPayloadJson()), &used))
	must(t, json.Unmarshal([]byte(result.GetPayloadJson()), &returned))
	a, b := used.Message.Content, returned.Message.Content
	if len(a) != 1 || len(b) != 1 || a[0].Type != "tool_use" || a[0].ID == "" || a[0].Name != tool ||
		b[0].Type != "tool_result" || a[0].ID != b[0].ToolUseID || b[0].IsError != isError {
		t.Fatalf("invalid tool event pair\nuse %v\nresult %v", use, result)
	}
	for _, want := range output {
		if !strings.Contains(result.GetPayloadJson(), want) {
			t.Fatalf("tool result expected %q, got %s", want, result.GetPayloadJson())
		}
	}
}

func checkAbortedText(t *testing.T, delta, assistant *pb.SessionEvent) string {
	t.Helper()
	var partial struct {
		Event struct {
			Delta struct{ Text string }
		}
	}
	var saved struct {
		Aborted bool
		Message struct{ Content []struct{ Text string } }
	}
	must(t, json.Unmarshal([]byte(delta.GetPayloadJson()), &partial))
	must(t, json.Unmarshal([]byte(assistant.GetPayloadJson()), &saved))
	if !saved.Aborted || len(saved.Message.Content) != 1 || partial.Event.Delta.Text == "" ||
		!strings.HasPrefix(saved.Message.Content[0].Text, partial.Event.Delta.Text) {
		t.Fatalf("partial text was not retained: delta %v, assistant %v", delta, assistant)
	}
	return saved.Message.Content[0].Text
}

func checkAbortedResult(t *testing.T, event *pb.SessionEvent, subtype, reason string, isError bool) {
	t.Helper()
	var result struct {
		Subtype        string
		TerminalReason string  `json:"terminal_reason"`
		StopReason     *string `json:"stop_reason"`
		IsError        bool    `json:"is_error"`
	}
	must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &result))
	// The aborted response's stop reason: "tool_use" when a tool was running.
	stop := "<nil>"
	if result.StopReason != nil {
		stop = *result.StopReason
	}
	want := "<nil>"
	if reason == "aborted_tools" {
		want = "tool_use"
	}
	if result.Subtype != subtype || result.TerminalReason != reason || result.IsError != isError || stop != want {
		t.Fatalf("aborted result: %v", event)
	}
}

func toolUseID(t *testing.T, event *pb.SessionEvent) string {
	t.Helper()
	var payload struct {
		Message struct {
			Content []struct{ ID string }
		}
	}
	must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &payload))
	if len(payload.Message.Content) != 1 || payload.Message.Content[0].ID == "" {
		t.Fatalf("missing tool-use ID: %v", event)
	}
	return payload.Message.Content[0].ID
}

func assistantID(t *testing.T, event *pb.SessionEvent) string {
	t.Helper()
	var payload struct {
		Message struct{ ID string }
	}
	must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &payload))
	if payload.Message.ID == "" {
		t.Fatalf("missing assistant message ID: %v", event)
	}
	return payload.Message.ID
}

func resultCost(t *testing.T, event *pb.SessionEvent) float64 {
	t.Helper()
	var result struct {
		Cost   float64 `json:"total_cost_usd"`
		Models map[string]struct {
			Cost float64 `json:"costUSD"`
		} `json:"modelUsage"`
	}
	must(t, json.Unmarshal([]byte(event.GetPayloadJson()), &result))
	var cost float64
	for _, model := range result.Models {
		cost += model.Cost
	}
	if result.Cost <= 0 || result.Cost != cost {
		t.Fatalf("inconsistent result usage: %v", event)
	}
	return result.Cost
}

func TestWorkerFullReclaimsIdleLease(t *testing.T) {
	t.Run("oldest idle", func(t *testing.T) {
		h := newHarness(t)
		api, project := browserSessionAPI(t, h)
		startScriptedWorkerAtCapacity(t, h, nil, 2)
		old := openFakeSession(t, api, project)
		old.send("first", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		old.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		newer := openFakeSession(t, api, project)
		newer.send("second", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		newer.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)

		lease := func(s *sessionBrowser) store.Lease {
			t.Helper()
			l, err := h.st.GetLease(s.ctx, s.id)
			must(t, err)
			return l
		}
		oldLease, newerLease := lease(old), lease(newer)
		if oldLease.WorkerID == "" || newerLease.WorkerID != oldLease.WorkerID {
			t.Fatalf("expected both idle leases on one worker: %+v and %+v", oldLease, newerLease)
		}
		third := openFakeSession(t, api, project)
		third.send("third", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		third.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		if got := lease(old); got.WorkerID != "" || got.Epoch != oldLease.Epoch {
			t.Fatalf("old idle lease was not released: %+v", got)
		}
		if got := lease(newer); got.WorkerID != newerLease.WorkerID || got.Epoch != newerLease.Epoch {
			t.Fatalf("newer idle lease changed: %+v", got)
		}
	})

	t.Run("both running", func(t *testing.T) {
		h := newHarness(t)
		api, project := browserSessionAPI(t, h)
		firstTurn, secondTurn := make(chan time.Time), make(chan time.Time)
		finishFirst := sync.OnceFunc(func() { close(firstTurn) })
		finishSecond := sync.OnceFunc(func() { close(secondTurn) })
		startScriptedWorkerAtCapacity(t, h, capacityClock{firstTurn: firstTurn, secondTurn: secondTurn}, 2)
		defer finishFirst()
		defer finishSecond()

		first := openFakeSession(t, api, project)
		first.send("/fake slow 4", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		first.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)
		second := openFakeSession(t, api, project)
		second.send("/fake slow 8", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		second.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)

		third := openFakeSession(t, api, project)
		watch := third.watch(0)
		watch.expect(pb.SessionEvent_KIND_UNSPECIFIED)
		third.send("wait for a slot", pb.InputPriority_INPUT_PRIORITY_NORMAL)
		testwait.For(t, func() bool {
			got, err := api.GetSession(third.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: third.id}))
			must(t, err)
			return got.Msg.GetState() == pb.Session_STATE_QUEUED && got.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_WORKERS_FULL
		})
		queueEvent := func(reason string) func(*pb.SessionEvent) bool {
			return func(e *pb.SessionEvent) bool {
				return e.GetKind() == pb.SessionEvent_KIND_QUEUE && e.GetEphemeral() &&
					e.GetPayloadJson() == `{"queue_reason":"`+reason+`"}`
			}
		}
		watch.until(queueEvent("workers_full"))

		finishFirst()
		watch.until(queueEvent("unspecified"))
		first.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		third.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
		l, err := h.st.GetLease(first.ctx, first.id)
		must(t, err)
		if l.WorkerID != "" {
			t.Fatalf("first lease still held after the third session finished: %+v", l)
		}
		second.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_UNSPECIFIED)
		finishSecond()
		second.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	})
}

// capacityClock holds the two scripted stream delays independently, so
// both turns stay running until the test lets each one finish.
type capacityClock struct {
	clock.Real
	firstTurn, secondTurn <-chan time.Time
}

func (c capacityClock) After(d time.Duration) <-chan time.Time {
	switch d {
	case time.Second:
		return c.firstTurn
	case 2 * time.Second:
		return c.secondTurn
	default:
		return c.Real.After(d)
	}
}
