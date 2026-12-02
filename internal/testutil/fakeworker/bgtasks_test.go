package fakeworker_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/testutil/providertest"
	"github.com/google/uuid"
)

// open creates a session and records its stream.
func (env *stack) open(t *testing.T) *liveSession {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	created, err := env.api.CreateSession(ctx, connect.NewRequest(&pb.CreateSessionRequest{ProjectId: env.project, ClientRequestId: uuid.NewString(), Config: providertest.Config()}))
	if err != nil {
		t.Fatal(err)
	}
	s := &liveSession{t: t, env: env, api: env.api, ctx: ctx, id: created.Msg.GetSession().GetSessionId(), more: make(chan struct{}, 1)}
	stream, err := env.api.WatchSession(ctx, connect.NewRequest(&pb.WatchSessionRequest{SessionId: s.id}))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for stream.Receive() {
			s.mu.Lock()
			s.events = append(s.events, stream.Msg())
			s.mu.Unlock()
			select {
			case s.more <- struct{}{}:
			default:
			}
		}
	}()
	s.await(func(e []*pb.SessionEvent) bool { return len(e) > 0 })
	return s
}

func (s *liveSession) snapshot() []*pb.SessionEvent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.events)
}

func payload(t *testing.T, e *pb.SessionEvent) map[string]any {
	t.Helper()
	var p map[string]any
	if err := json.Unmarshal([]byte(e.GetPayloadJson()), &p); err != nil {
		t.Fatal(err)
	}
	return p
}

// index is the position of the first durable event of kind whose payload
// contains text, or -1.
func index(events []*pb.SessionEvent, kind pb.SessionEvent_Kind, text string) int {
	return slices.IndexFunc(events, func(e *pb.SessionEvent) bool {
		return e.GetKind() == kind && !e.GetEphemeral() && strings.Contains(e.GetPayloadJson(), text)
	})
}

// eventOf is the first durable event of kind whose payload contains text.
func eventOf(t *testing.T, events []*pb.SessionEvent, kind pb.SessionEvent_Kind, text string) *pb.SessionEvent {
	t.Helper()
	i := index(events, kind, text)
	if i < 0 {
		t.Fatalf("no %v event with %q in %v", kind, text, events)
	}
	return events[i]
}

// TestBackgroundJobTask: /fake job publishes the shapes the real worker
// publishes for Claude Code's background Bash, the job id as the task id:
// BGTASK_STARTED before the tool_result naming the task, the output while
// it runs, and BGTASK_ENDED with the output as Claude Code reports it,
// before the turn that delivers the job notice. A stop request for a task
// it never had is NOT_FOUND.
func TestBackgroundJobTask(t *testing.T) {
	if testing.Short() {
		t.Skip("runs live sessions with a daemon")
	}
	env := startStack(t)

	t.Run("completed", func(t *testing.T) {
		s := env.open(t)
		// The job writes a line, waits until its output was published,
		// then ends.
		s.send("/fake job printf 'one\\n'; while [ ! -e go ]; do sleep 0.05; done; printf 'two\\n'")
		s.await(func(e []*pb.SessionEvent) bool {
			return slices.ContainsFunc(e, func(e *pb.SessionEvent) bool {
				return e.GetKind() == pb.SessionEvent_KIND_BGTASK_OUTPUT && strings.Contains(e.GetPayloadJson(), `"output":"one\n"`)
			})
		})
		events := s.snapshot()
		started := eventOf(t, events, pb.SessionEvent_KIND_BGTASK_STARTED, "")
		task := payload(t, started)
		id, _ := task["task_id"].(string)
		if task["subtype"] != "task_started" || task["task_type"] != "local_bash" || task["is_backgrounded"] != true || id == "" ||
			task["description"] != "Run printf in the background" || task["tool_use_id"] == "" || task["run_id"] == nil {
			t.Fatalf("task_started %v", task)
		}
		result := index(events, pb.SessionEvent_KIND_USER, `"backgroundTaskId":"`+id+`"`)
		if result < 0 || index(events, pb.SessionEvent_KIND_BGTASK_STARTED, "") > result ||
			!strings.Contains(events[result].GetPayloadJson(), "Command running in background with ID: "+id+". Output is being written to: ") ||
			!strings.Contains(events[result].GetPayloadJson(), `"stdout":""`) {
			t.Fatalf("the tool_result does not name the task after its start: %v", events)
		}
		output := events[slices.IndexFunc(events, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_BGTASK_OUTPUT })]
		if p := payload(t, output); !output.GetEphemeral() || p["task_id"] != id || p["tool_use_id"] != task["tool_use_id"] ||
			p["total_bytes"] != float64(4) || p["truncated"] != false {
			t.Fatalf("output %v", output)
		}
		s.call(func(ctx context.Context) error {
			_, err := s.api.StopBackgroundTask(ctx, connect.NewRequest(&pb.StopBackgroundTaskRequest{SessionId: s.id, TaskId: "never"}))
			if connect.CodeOf(err) != connect.CodeNotFound {
				t.Errorf("stop of an unknown task: %v", err)
			}
			return nil
		})
		s.call(func(ctx context.Context) error { return touch(env, "go") })
		s.await(count(pb.SessionEvent_KIND_NOTIFICATION_DELIVERED, 1))
		s.await(count(kindResult, 2))
		events = s.snapshot()
		ended := index(events, pb.SessionEvent_KIND_BGTASK_ENDED, "")
		turn := index(events, pb.SessionEvent_KIND_TURN_STARTED, `"turn_no":"2"`)
		if ended < 0 || ended > turn {
			t.Fatalf("BGTASK_ENDED not before the notice's turn: %v", events)
		}
		end := payload(t, events[ended])
		want := map[string]any{"output": "one\ntwo\n\n[exited with code 0]\n", "total_bytes": float64(30), "truncated": false}
		if end["task_id"] != id || end["status"] != "completed" || end["tool_use_id"] != task["tool_use_id"] || end["run_id"] != task["run_id"] ||
			end["summary"] != `Background command "Run printf in the background" completed (exit code 0)` ||
			!jsonEqual(end["circus_output"], want) {
			t.Fatalf("task_notification %v", end)
		}
		_, err := s.api.StopBackgroundTask(s.ctx, connect.NewRequest(&pb.StopBackgroundTaskRequest{SessionId: s.id, TaskId: id}))
		if connect.CodeOf(err) != connect.CodeNotFound {
			t.Fatalf("stop of an ended task: %v", err)
		}
	})

	t.Run("released with the session", func(t *testing.T) {
		s := env.open(t)
		// The job runs until a file appears, which nobody creates.
		s.send("/fake job printf 'one\\n'; while [ ! -e never ]; do sleep 0.05; done")
		s.await(func(e []*pb.SessionEvent) bool {
			return slices.ContainsFunc(e, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_BGTASK_OUTPUT })
		})
		// A turn that fails releases the lease with ERROR: the task ends in the view.
		s.send("/fake error")
		s.await(func(e []*pb.SessionEvent) bool { return index(e, pb.SessionEvent_KIND_BGTASK_ENDED, "") >= 0 })
		events := s.snapshot()
		task := payload(t, eventOf(t, events, pb.SessionEvent_KIND_BGTASK_STARTED, ""))
		end := payload(t, eventOf(t, events, pb.SessionEvent_KIND_BGTASK_ENDED, ""))
		want := map[string]any{"output": "one\n", "total_bytes": float64(4), "truncated": false}
		if end["task_id"] != task["task_id"] || end["status"] != "stopped" || end["reason"] != "session_released" || end["run_id"] != task["run_id"] ||
			end["summary"] != `Background command "Run printf in the background" was stopped` || end["output_file"] == "" ||
			!jsonEqual(end["circus_output"], want) {
			t.Fatalf("task_notification %v", end)
		}
		s.call(func(ctx context.Context) error {
			_, err := s.api.DeleteSession(ctx, connect.NewRequest(&pb.DeleteSessionRequest{SessionId: s.id}))
			return err
		})
	})

	t.Run("failed", func(t *testing.T) {
		s := env.open(t)
		s.send("/fake job sh -c 'echo bad; exit 3'")
		s.await(count(pb.SessionEvent_KIND_NOTIFICATION_DELIVERED, 1))
		events := s.snapshot()
		end := payload(t, eventOf(t, events, pb.SessionEvent_KIND_BGTASK_ENDED, ""))
		want := map[string]any{"output": "bad\n\n[exited with code 3]\n", "total_bytes": float64(26), "truncated": false}
		if end["status"] != "failed" || end["summary"] != `Background command "Run sh in the background" failed with exit code 3` ||
			!jsonEqual(end["circus_output"], want) {
			t.Fatalf("task_notification %v", end)
		}
	})
}

func touch(env *stack, name string) error {
	return os.WriteFile(filepath.Join(env.work, name), nil, 0o600)
}

func jsonEqual(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}
