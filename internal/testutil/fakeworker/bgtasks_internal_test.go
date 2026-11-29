package fakeworker

import (
	"strings"
	"testing"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/clock"
)

// The fake polls a running task's output every two seconds, as the real
// worker does.
func TestBgTaskPollInterval(t *testing.T) {
	if bgTaskPollInterval != 2*time.Second || bgTaskOutputBytes != 8<<10 {
		t.Fatalf("interval %v, tail %d", bgTaskPollInterval, bgTaskOutputBytes)
	}
}

// A job that ended before the Bash result that starts its task arrived
// still ends its task.
func TestJobEndBeforeTaskStart(t *testing.T) {
	s := &session{w: &worker{opts: Options{Clock: clock.Real{}}}}
	ended := &pb.SessionState_Job{Key: &pb.JobKey{JobId: "j1"}, State: pb.JobEvent_STATE_EXITED}
	s.noteJobEnds([]*pb.SessionState_Job{ended, {Key: &pb.JobKey{JobId: "j2"}, State: pb.JobEvent_STATE_RUNNING}})
	patch := &pb.PatchSessionState{}
	use := toolCall{id: "toolu_1", name: "Bash", input: object{"description": "Run x in the background"}}
	s.startBgTask(use, &pb.BashResult{JobId: "j1", OutputPath: "/tmp/j1"}, patch)
	s.startBgTask(toolCall{id: "toolu_2", input: object{}}, &pb.BashResult{JobId: "j2"}, patch)
	if s.bgTasks["j1"].end != ended || s.bgTasks["j2"].end != nil || len(s.endedJobs) != 0 {
		t.Fatalf("j1 end %v, j2 end %v, left %v", s.bgTasks["j1"].end, s.bgTasks["j2"].end, s.endedJobs)
	}
	if len(patch.GetBgtasksStarted()) != 2 || !s.running() {
		t.Fatalf("patch %v", patch)
	}
}

// A poll publishes a change of size or of text, and nothing else.
func TestOutputChanged(t *testing.T) {
	last := &bgTaskOutput{Output: "ab\n", TotalBytes: 3}
	for _, c := range []struct {
		out  bgTaskOutput
		want bool
	}{
		{bgTaskOutput{Output: "ab\n", TotalBytes: 3}, false},
		{bgTaskOutput{Output: "cd\n", TotalBytes: 3}, true},
		{bgTaskOutput{Output: "ab\n", TotalBytes: 9000, Truncated: true}, true},
	} {
		if got := outputChanged(last, c.out); got != c.want {
			t.Errorf("%+v: changed %v", c.out, got)
		}
	}
	if !outputChanged(nil, bgTaskOutput{}) {
		t.Error("a first output is news")
	}
}

// The tail of the raw bytes is valid UTF-8 of at most 8 KiB, truncated
// exactly when it does not hold the whole output.
func TestTaskOutputBounds(t *testing.T) {
	// Invalid bytes each become a three-byte U+FFFD: 8 KiB of raw bytes
	// would grow to 16 KiB.
	raw := []byte(strings.Repeat("\xffa", bgTaskOutputBytes/2))
	out := taskOutput(raw, int64(len(raw)))
	if len(out.Output) > bgTaskOutputBytes || !strings.HasSuffix(out.Output, "�a") || !out.Truncated || out.TotalBytes != int64(len(raw)) {
		t.Fatalf("invalid bytes: %d bytes, truncated %v, total %d", len(out.Output), out.Truncated, out.TotalBytes)
	}
	if got := taskOutput([]byte("whole\n"), 6); got != (bgTaskOutput{Output: "whole\n", TotalBytes: 6}) {
		t.Fatalf("whole output %+v", got)
	}
	// A tail of a longer output, cut in a character: starts at the next one.
	got := taskOutput([]byte("\xa9b\n"), 9000)
	if got != (bgTaskOutput{Output: "b\n", TotalBytes: 9000, Truncated: true}) {
		t.Fatalf("tail %+v", got)
	}
	// A whole output starting inside a character (a stray byte): the byte
	// is left out, so the output no longer holds all of it.
	if got := taskOutput([]byte("\xa9b\n"), 3); got != (bgTaskOutput{Output: "b\n", TotalBytes: 3, Truncated: true}) {
		t.Fatalf("stray byte %+v", got)
	}
	// Claude Code's end line keeps the last 8 KiB.
	long := withMarker(bgTaskOutput{Output: strings.Repeat("x", bgTaskOutputBytes), TotalBytes: bgTaskOutputBytes}, "\n[killed]\n")
	if len(long.Output) != bgTaskOutputBytes || !strings.HasSuffix(long.Output, "\n[killed]\n") || !long.Truncated ||
		long.TotalBytes != bgTaskOutputBytes+10 {
		t.Fatalf("marker %d bytes, truncated %v, total %d", len(long.Output), long.Truncated, long.TotalBytes)
	}
	short := withMarker(bgTaskOutput{Output: "a\n\n[exited with code 143]\n", TotalBytes: 26}, "")
	if short != (bgTaskOutput{Output: "a\n", TotalBytes: 2}) {
		t.Fatalf("daemon line %+v", short)
	}
}

// The fake's own device calls cut off before they were marked never reach
// the model on recovery: they are only marked persisted.
func TestRecoverySkipsInternalCalls(t *testing.T) {
	s := &session{recovery: &pb.Recovery{Calls: []*pb.SessionState_Call{{CallId: "c1", ToolUseId: internalToolUse + "x", Returned: true}}}}
	tr := &turn{}
	if err := s.recoverCalls(tr); err != nil {
		t.Fatal(err)
	}
	if len(tr.marks.GetCallIds()) != 1 || tr.marks.GetCallIds()[0] != "c1" || len(s.events) != 0 {
		t.Fatalf("marks %v, events %v", tr.marks.GetCallIds(), s.events)
	}
}
