//go:build e2e && linux

package e2e

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"connectrpc.com/connect"
	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/testutil/fakemodel"
)

func remoteFIFO(t *testing.T, dir, name string) *os.File {
	t.Helper()
	fifo := filepath.Join(dir, name+".fifo")
	must(t, syscall.Mkfifo(fifo, 0o600))
	gate, err := os.OpenFile(fifo, os.O_RDWR, 0)
	must(t, err)
	t.Cleanup(func() { _ = gate.Close() })
	return gate
}

// remoteGate holds a device Bash command in a timed read until the test
// writes to its FIFO. The PID is published atomically before entering read.
func remoteGate(t *testing.T, dir, name string) (*os.File, string) {
	t.Helper()
	gate := remoteFIFO(t, dir, name)
	command := fmt.Sprintf(`
		printf '%%s\n' "$$" > %[1]s.pid.tmp &&
		mv %[1]s.pid.tmp %[1]s.pid &&
		printf '%[1]s-running\n' &&
		read -r -t 60 line < %[1]s.fifo &&
		printf '%[1]s-%%s\n' "$line"
	`, name)
	return gate, command
}

func remotePID(t *testing.T, dir, name string) (int, string) {
	t.Helper()
	path := filepath.Join(dir, name+".pid")
	waitFile(t, path)
	pid, err := strconv.Atoi(strings.TrimSpace(readFile(t, path)))
	must(t, err)
	fields := processFields(pid)
	if len(fields) <= 19 || !processAlive(pid, fields[19]) {
		t.Fatalf("device process %d for %s is not running", pid, name)
	}
	return pid, fields[19]
}

func remoteEvent(t *testing.T, w *sessionWatch, kind pb.SessionEvent_Kind, field, value string) *pb.SessionEvent {
	t.Helper()
	match := func(e *pb.SessionEvent) bool {
		return e.GetKind() == kind && eventString(t, e, field) == value
	}
	for _, e := range w.all {
		if match(e) {
			return e
		}
	}
	var found *pb.SessionEvent
	w.within(eventWait, func() { found = w.until(match) })
	return found
}

func remoteNotification(r *fakemodel.Request, useID, contents string) bool {
	for _, notice := range r.Notifications() {
		if strings.Contains(notice, "<tool-use-id>"+useID+"</tool-use-id>") && strings.Contains(notice, contents) {
			return true
		}
	}
	return false
}

func TestClaudeRemoteBackgroundJob(t *testing.T) {
	var finish, stop string
	var log scriptLog
	const finishInput = "Start the device job that will finish."
	const startStopInput = "Start the device job that will be stopped."
	const stopInput = "Stop the running device task."
	main := func(r *fakemodel.Request) *fakemodel.Response {
		if strings.Contains(r.Last().Text(), "<task-notification>") {
			if !strings.Contains(r.Last().Text(), "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n") ||
				!strings.Contains(r.Last().Text(), "</task-notification>\n</system-reminder>") {
				return log.fail("unexpected notification wrapper: %.900q", r.Last().Text())
			}
			return fakemodel.Text("Device job notification received.")
		}
		use := remoteBash("toolu_finish_job", finish, true)
		switch {
		case r.Contains(stopInput):
			started, _ := r.ToolResult("toolu_stop_job")
			_, suffix, found := strings.Cut(started.ResultText(), "Command running in background with ID: ")
			id, _, separated := strings.Cut(suffix, ".")
			if !found || !separated || id == "" {
				return log.fail("background result lacks a task ID: %+v", started)
			}
			use = fakemodel.Use("toolu_task_stop", "mcp__device__task_stop", map[string]any{"task_id": id})
		case r.Contains(startStopInput):
			use = remoteBash("toolu_stop_job", stop, true)
		case !r.Contains(finishInput):
			return log.fail("unexpected background job request: %.500q", r.Last().Text())
		}
		result, ok := r.ToolResult(use.ID)
		if !ok {
			return fakemodel.Tools(use)
		}
		if result.IsError {
			return log.fail("%s: %s", use.ID, result.ResultText())
		}
		return fakemodel.Text("Device job tool completed.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	gate, finishCommand := remoteGate(t, s.dir, "finish")
	finish = finishCommand
	_, stop = remoteGate(t, s.dir, "stop")
	s.startWorker()
	sess := s.openRemote("bypassPermissions")
	w := remoteWatch(t, sess)
	sess.send(finishInput, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	started := remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_STARTED, "tool_use_id", "toolu_finish_job")
	id := eventString(t, started, "task_id")
	remoteDone(t, w)
	out := remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_OUTPUT, "task_id", id)
	if !out.GetEphemeral() || !strings.Contains(eventString(t, out, "output"), "finish-running") {
		t.Fatalf("background output: %v", out)
	}
	_, err := gate.WriteString("done\n")
	must(t, err)
	ended := remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_ENDED, "task_id", id)
	if eventString(t, ended, "status") != "completed" || !strings.Contains(ended.GetPayloadJson(), "finish-done") {
		t.Fatalf("completed job view: %v", ended)
	}
	remoteDone(t, w)
	s.waitFake(func(r *fakemodel.Request) bool {
		return remoteNotification(r, "toolu_finish_job", "<status>completed</status>")
	})

	sess.send(startStopInput, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	started = remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_STARTED, "tool_use_id", "toolu_stop_job")
	id = eventString(t, started, "task_id")
	remoteDone(t, w)
	pid, start := remotePID(t, s.dir, "stop")
	sess.send(stopInput, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	ended = remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_ENDED, "task_id", id)
	if eventString(t, ended, "status") != "stopped" {
		t.Fatalf("stopped job view: %v", ended)
	}
	remoteDone(t, w)
	wait(t, eventWait, func() bool { return !processAlive(pid, start) })
}

func TestClaudeRemoteRecovery(t *testing.T) {
	const (
		startInput = "Start the device call before the crash."
		resume     = "Check the running device call after the crash."
		received   = "Recovered device result received."
	)
	var recoverCommand, interruptCommand string
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		last := r.Last().Text()
		switch {
		case strings.Contains(last, "<task-notification>"):
			if !strings.Contains(last, "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n") ||
				!strings.Contains(last, "</task-notification>\n</system-reminder>") {
				return log.fail("unexpected notification wrapper: %.900q", last)
			}
			return fakemodel.Text(received)
		case r.Contains("Start the interruptible device call."):
			return fakemodel.Tools(remoteBash("toolu_interrupt", interruptCommand, false))
		case r.Contains(resume):
			if !r.Contains(previousTurnNote) || !r.Contains("is still running as background task") || r.Count(startInput) != 1 {
				return log.fail("resumed request is missing recovery context or replayed the input: %.3000s", r.Text())
			}
			return fakemodel.Text("The device call is being recovered.")
		case r.Contains(startInput) && r.Assistants() == 0:
			return fakemodel.Tools(remoteBash("toolu_recover", recoverCommand, false))
		}
		return log.fail("unexpected recovery request: %.500q", last)
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	gate, command := remoteGate(t, s.dir, "recover")
	recoverCommand = command
	_, interruptCommand = remoteGate(t, s.dir, "interrupt")
	first := s.startWorker()
	sess := s.openRemote("bypassPermissions")
	w := remoteWatch(t, sess)
	input := sess.send(startInput, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	pid, start := remotePID(t, s.dir, "recover")
	// Wait for the input to persist so lease loss does not requeue it.
	s.waitTranscript(sess.id, func(e transcriptEntry) bool { return e.UUID == input.GetInputId() })
	rows, err := s.h.st.ListCalls(s.ctx, store.CallFilter{SessionID: sess.id, Recovery: true, Limit: 2})
	must(t, err)
	if len(rows) != 1 || rows[0].ToolUseID != "toolu_recover" {
		t.Fatalf("want one recoverable Bash call before the crash, got %+v", rows)
	}
	callID := rows[0].CallID
	s.h.state(callID, store.CallRunning)
	before, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	first.signal(t, syscall.SIGKILL)
	if err := first.wait(t, eventWait); err == nil {
		t.Fatal("killed worker exited cleanly")
	}
	s.startWorker()
	// Recovery records alone do not schedule a lease. Queue a fresh input
	// after the interrupted turn is settled.
	durableUntil(t, w, func(e *pb.SessionEvent) bool { return e.GetKind() == pb.SessionEvent_KIND_TURN_INTERRUPTED })
	sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED)
	sess.send(resume, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	recovered := remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_STARTED, "tool_use_id", "toolu_recover")
	if got := eventString(t, recovered, "task_id"); got != callID {
		t.Fatalf("recovered task ID %q, want original device call %q", got, callID)
	}
	after, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	if after.Epoch <= before.Epoch || after.BootID == before.BootID || !processAlive(pid, start) {
		t.Fatalf("device process %d or replacement lease missing: before %+v, after %+v", pid, before, after)
	}
	remoteDone(t, w)
	_, err = gate.WriteString("done\n")
	must(t, err)
	remoteEvent(t, w, pb.SessionEvent_KIND_BGTASK_ENDED, "task_id", callID)
	remoteEvent(t, w, pb.SessionEvent_KIND_RESULT, "result", received)
	sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	s.waitFake(func(r *fakemodel.Request) bool { return remoteNotification(r, "toolu_recover", "recover-done") })

	sess.send("Start the interruptible device call.", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	pid, start = remotePID(t, s.dir, "interrupt")
	// The device can start before the worker reports this turn. Interrupt
	// only targets a turn already open on the control plane.
	sess.state(pb.Session_STATE_RUNNING, pb.TurnOutcome_TURN_OUTCOME_COMPLETED)
	_, err = sess.api.Interrupt(sess.ctx, connect.NewRequest(&pb.InterruptRequest{SessionId: sess.id}))
	must(t, err)
	wait(t, eventWait, func() bool { return !processAlive(pid, start) })
	sess.state(pb.Session_STATE_IDLE, pb.TurnOutcome_TURN_OUTCOME_STOPPED)
}

func TestClaudeRemoteDeviceOffline(t *testing.T) {
	const marker = "Run once the device is back online."
	s := newClaudeStack(t, fakemodel.Options{Main: func(r *fakemodel.Request) *fakemodel.Response {
		return fakemodel.Text("The device is back.")
	}})
	s.enrollRemoteWorker()
	s.startWorker()
	sess := s.openRemote("default")
	w := remoteWatch(t, sess)
	s.h.stopDaemon()
	sess.send(marker, pb.InputPriority_INPUT_PRIORITY_NORMAL)
	wait(t, eventWait, func() bool {
		res, err := sess.api.GetSession(sess.ctx, connect.NewRequest(&pb.GetSessionRequest{SessionId: sess.id}))
		must(t, err)
		return res.Msg.GetState() == pb.Session_STATE_QUEUED && res.Msg.GetQueueReason() == pb.QueueReason_QUEUE_REASON_DEVICE_OFFLINE
	})
	lease, err := s.h.st.GetLease(s.ctx, sess.id)
	must(t, err)
	if lease.WorkerID != "" {
		t.Fatalf("offline session has a worker lease: %+v", lease)
	}
	for _, r := range s.fake.Requests() {
		if r.Contains(marker) {
			t.Fatal("the queued message reached the model with the device offline")
		}
	}
	s.h.restartDaemon()
	remoteDone(t, w)
	s.waitFake(func(r *fakemodel.Request) bool { return r.Main && r.Contains(marker) })
}

func TestClaudeRemoteForegroundOutput(t *testing.T) {
	const id = "toolu_live_bash"
	var log scriptLog
	main := func(r *fakemodel.Request) *fakemodel.Response {
		result, ok := r.ToolResult(id)
		if !ok {
			return fakemodel.Tools(remoteBash(id, `
				echo first && read -r -t 60 line < live.fifo &&
				sleep 1 && echo second >&2 && read -r -t 60 line < live.fifo &&
				sleep 1 && echo third && echo done
			`, false))
		}
		if result.IsError || result.ResultText() != "first\nsecond\nthird\ndone" {
			return log.fail("unexpected final result: %+v", result)
		}
		return fakemodel.Text("Command completed.")
	}
	s := newClaudeStack(t, fakemodel.Options{Main: main})
	t.Cleanup(func() { log.check(t) })
	s.enrollRemoteWorker()
	s.startWorker()
	sess := s.openRemote("bypassPermissions")
	w := remoteWatch(t, sess)
	gate := remoteFIFO(t, s.dir, "live")
	sess.send("Run the foreground command.", pb.InputPriority_INPUT_PRIORITY_NORMAL)
	// Hold the command open until each required preview reaches the watch.
	// The final lines may or may not get a preview before the result.
	for _, output := range []string{"first\n", "first\nsecond\n"} {
		remoteEvent(t, w, pb.SessionEvent_KIND_TOOL_OUTPUT, "output", output)
		_, err := gate.WriteString("continue\n")
		must(t, err)
	}
	remoteDone(t, w)
	var last string
	count, returned := 0, false
	for _, e := range w.all {
		if e.GetKind() == pb.SessionEvent_KIND_USER && strings.Contains(e.PayloadJson, `"tool_use_id":"`+id+`"`) {
			returned = true
		}
		if e.GetKind() != pb.SessionEvent_KIND_TOOL_OUTPUT {
			continue
		}
		out := eventString(t, e, "output")
		if returned || !e.Ephemeral || e.Seq != 0 || eventString(t, e, "tool_use_id") != id ||
			!strings.HasPrefix(out, last) || out == last || eventString(t, e, "total_bytes") != strconv.Itoa(len(out)) {
			t.Fatalf("unexpected live output after %q: %v", last, e)
		}
		last = out
		count++
	}
	if count < 2 || !returned || !strings.Contains(last, "first\nsecond\n") {
		t.Fatalf("got %d snapshots ending with %q, tool result %t", count, last, returned)
	}
	page, err := s.h.st.ReadEvents(s.ctx, store.EventFilter{SessionID: sess.id, Limit: store.MaxPageSize, MaxBytes: 8 << 20})
	must(t, err)
	for _, e := range page.Events {
		if e.Kind == "TOOL_OUTPUT" {
			t.Fatal("stored a live output event")
		}
	}
}
