package fakeworker

import (
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

// Background tasks: a /fake job (a device background job) is published as
// the real worker publishes Claude Code's background Bash (task_id = the
// job id): BGTASK_STARTED before the Bash tool_result, BGTASK_OUTPUT about
// every two seconds while it runs and the session is idle, BGTASK_ENDED
// with circus_output before the turn that delivers the job notice, and a
// stop requested with StopBackgroundTask stops the job and tells the model
// with the real worker's bgtask_stopped note. The tasks are recorded with
// bgtasks_started and bgtasks_ended, and keep the session from an idle
// release while they run, as the real worker's do.

const (
	// bgTaskPollInterval is how often a running task's output is read.
	bgTaskPollInterval = 2 * time.Second
	// bgTaskOutputBytes is the tail Claude Code's get_task_output returns.
	bgTaskOutputBytes = 8 << 10
	// shellTask is the task_type of Claude Code's background Bash.
	shellTask = "local_bash"
)

type bgTask struct {
	id, toolUseID, description, outputPath string
	// runID stands in for the CLI's run_id of the task.
	runID string
	// last is the output last published; nil before the first.
	last *bgTaskOutput
	// unread: a read of its output failed; it is no longer polled.
	unread bool
	// stopRequested: the user asked to stop it and TaskStop was sent (reset
	// when it failed, for a retry); noted: its note was queued (a retry
	// queues none); stopped: the stop succeeded (the job may still have
	// exited by itself).
	stopRequested, noted, stopped bool
	// end is the job's end, once SECTION_JOBS listed it; its BGTASK_ENDED
	// is published before the next turn.
	end *pb.SessionState_Job
}

type bgTaskOutput struct {
	Output     string `json:"output"`
	TotalBytes int64  `json:"total_bytes"`
	Truncated  bool   `json:"truncated"`
}

// bgtaskStoppedText is the real worker's note for a task the user asked to
// stop (worker/src/runner/notes.ts).
func bgtaskStoppedText(taskID, description string) string {
	text := "The user asked to stop background task " + taskID
	if description != "" {
		text += ` ("` + description + `")`
	}
	return text + " from the circus UI. Do not start it again unless the user asks."
}

// bgtaskOutputPayload is KIND_BGTASK_OUTPUT's payload.
func bgtaskOutputPayload(taskID, toolUseID string, out bgTaskOutput) object {
	return object{"task_id": taskID, "tool_use_id": toolUseID, "output": out.Output, "total_bytes": out.TotalBytes, "truncated": out.Truncated}
}

// startBgTask publishes the task a background Bash call started and adds
// its record to patch, the call's PatchSessionState.
func (s *session) startBgTask(u toolCall, result *pb.BashResult, patch *pb.PatchSessionState) {
	description, _ := u.input["description"].(string)
	task := &bgTask{id: result.GetJobId(), toolUseID: u.id, description: description, outputPath: result.GetOutputPath(),
		runID: strconv.FormatInt(time.Now().UnixMilli(), 36) + "-" + uuid.NewString()[:8]}
	if s.bgTasks == nil {
		s.bgTasks = make(map[string]*bgTask)
	}
	if _, ok := s.bgTasks[task.id]; ok {
		return
	}
	// A job that ended before its Bash result arrived: SECTION_JOBS listed
	// its end already.
	if job := s.endedJobs[task.id]; job != nil {
		task.end = job
		delete(s.endedJobs, task.id)
	}
	s.bgTasks[task.id] = task
	s.bgOrder = append(s.bgOrder, task.id)
	s.events = append(s.events, sdkTaskStarted(s.sdkID, uuid.NewString(), task.id, task.toolUseID, description, shellTask, task.runID).event())
	patch.BgtasksStarted = append(patch.BgtasksStarted, &pb.PatchSessionState_BackgroundTask{
		TaskId: task.id, ToolUseId: task.toolUseID, Kind: shellTask, Description: description,
	})
	s.nextPoll = s.w.opts.Clock.Now().Add(bgTaskPollInterval)
}

// running reports whether a task is still running (its end not seen).
func (s *session) running() bool {
	for _, task := range s.bgTasks {
		if task.end == nil {
			return true
		}
	}
	return false
}

// noteJobEnds marks the tasks whose jobs SECTION_JOBS lists as ended (it
// lists running jobs too).
func (s *session) noteJobEnds(jobs []*pb.SessionState_Job) {
	for _, job := range jobs {
		switch job.GetState() {
		case pb.JobEvent_STATE_EXITED, pb.JobEvent_STATE_KILLED, pb.JobEvent_STATE_LOST:
			id := job.GetKey().GetJobId()
			if task := s.bgTasks[id]; task != nil {
				if task.end == nil {
					task.end = job
				}
			} else if !job.GetHanded() {
				// Its task may not have started yet (startBgTask).
				if s.endedJobs == nil {
					s.endedJobs = make(map[string]*pb.SessionState_Job)
				}
				if len(s.endedJobs) < 256 {
					s.endedJobs[id] = job
				}
			}
		}
	}
}

// pollBgTasks publishes the output of each running task that changed.
func (s *session) pollBgTasks() error {
	s.nextPoll = s.w.opts.Clock.Now().Add(bgTaskPollInterval)
	for _, id := range s.bgOrder {
		task := s.bgTasks[id]
		if task == nil || task.end != nil || task.unread {
			continue
		}
		out, err := s.readTaskOutput(task)
		if errors.Is(err, errUnread) {
			task.unread = true
			s.w.log.Warn("background task output unreadable; no longer polled", "session_id", s.id, "task_id", id, "error", err)
			continue
		}
		if err != nil {
			return err
		}
		if !outputChanged(task.last, out) {
			continue
		}
		task.last = &out
		s.events = append(s.events, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_BGTASK_OUTPUT,
			Json: jsonString(bgtaskOutputPayload(id, task.toolUseID, out)), Ephemeral: true})
	}
	return s.flush()
}

// outputChanged reports whether out is news after last (nil: none yet): its
// size or its text changed.
func outputChanged(last *bgTaskOutput, out bgTaskOutput) bool {
	return last == nil || last.TotalBytes != out.TotalBytes || last.Output != out.Output
}

// finishBgTasks publishes BGTASK_ENDED for each task whose job ended, with
// its last output as Claude Code reports it, and ends its record.
func (s *session) finishBgTasks() error {
	var ended []string
	for _, id := range s.bgOrder {
		task := s.bgTasks[id]
		if task == nil || task.end == nil {
			continue
		}
		job := task.end
		// Claude Code's summaries quote the description verbatim.
		command := `Background command "` + task.description + `"`
		status, summary, marker := "failed", command+" failed", ""
		switch job.GetState() {
		case pb.JobEvent_STATE_EXITED:
			code := job.GetExitCode()
			marker = fmt.Sprintf("\n[exited with code %d]\n", code)
			if code == 0 {
				status, summary = "completed", command+" completed (exit code 0)"
			} else {
				summary = fmt.Sprintf("%s failed with exit code %d", command, code)
			}
		case pb.JobEvent_STATE_KILLED:
			status, marker = "stopped", "\n[killed]\n"
			summary = command + " was stopped"
			if task.stopped {
				// The device's stop killed it: stopTask's notice names the
				// task by its description alone. A job that exited on its
				// own meanwhile keeps its exit status (above).
				summary = task.description
			}
		}
		message := sdkTaskNotification(s.sdkID, uuid.NewString(), id, task.toolUseID, status, summary, task.outputPath, task.runID)
		out, err := s.readTaskOutput(task)
		switch {
		case err == nil:
			message.payload["circus_output"] = withMarker(out, marker)
		case !errors.Is(err, errUnread):
			return err
		}
		s.events = append(s.events, message.event())
		ended = append(ended, id)
	}
	if len(ended) == 0 {
		return nil
	}
	for _, id := range ended {
		delete(s.bgTasks, id)
	}
	s.bgOrder = slices.DeleteFunc(s.bgOrder, func(id string) bool { return s.bgTasks[id] == nil })
	if err := s.flush(); err != nil {
		return err
	}
	_, err := s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{BgtasksEnded: ended}))
	return err
}

// daemonMarker is the exit line the daemon appends to a background job's
// output file; Claude Code's own replaces it.
var daemonMarker = regexp.MustCompile(`\n\[exited with code -?\d+\]\n$`)

// withMarker ends out with Claude Code's end line instead of the daemon's,
// keeping the last bgTaskOutputBytes.
func withMarker(out bgTaskOutput, marker string) bgTaskOutput {
	text := out.Output
	if m := daemonMarker.FindString(text); m != "" {
		text = strings.TrimSuffix(text, m)
		out.TotalBytes -= int64(len(m))
	}
	text += marker
	out.TotalBytes += int64(len(marker))
	output := tailUTF8(text, bgTaskOutputBytes)
	out.Truncated = out.Truncated || len(output) < len(text)
	out.Output = output
	return out
}

var errUnread = errors.New("background task output unreadable")

// readTaskOutput reads the end of a task's output file on the device with
// one Bash call: its size, then the last bgTaskOutputBytes before that size
// in base64 (the Bash result's text is trimmed, so the bytes travel
// encoded). The tail is read from the offset the size gives, so both
// describe one snapshot of a file that only grows; pipefail makes a failed
// read fail the call.
func (s *session) readTaskOutput(task *bgTask) (bgTaskOutput, error) {
	if task.outputPath == "" {
		return bgTaskOutput{}, fmt.Errorf("%w: no output path", errUnread)
	}
	command := fmt.Sprintf(`set -o pipefail; f=%s; n=$(wc -c < "$f") && echo "$n" && `+
		`tail -c +$(( n > %d ? n - %d + 1 : 1 )) "$f" | head -c $(( n < %d ? n : %d )) | base64 | tr -d '\n'`,
		shellQuote(task.outputPath), bgTaskOutputBytes, bgTaskOutputBytes, bgTaskOutputBytes, bgTaskOutputBytes)
	update, err := s.deviceCall(&pb.DeviceCall{Tool: &pb.DeviceCall_Bash{Bash: &pb.BashRequest{
		Command: command, Cwd: s.cwd, WorkingDirs: []string{s.root}, Description: "Read background task output",
	}}})
	if err != nil {
		return bgTaskOutput{}, err
	}
	blocks, failed := callOutput(update)
	text, _ := resultContent(blocks).(string)
	if failed {
		return bgTaskOutput{}, fmt.Errorf("%w: %s", errUnread, clipUTF8(text, 256))
	}
	size, encoded, _ := strings.Cut(strings.TrimSpace(text), "\n")
	total, err := strconv.ParseInt(strings.TrimSpace(size), 10, 64)
	if err != nil {
		return bgTaskOutput{}, fmt.Errorf("%w: size %q", errUnread, clipUTF8(size, 64))
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil {
		return bgTaskOutput{}, fmt.Errorf("%w: %v", errUnread, err)
	}
	return taskOutput(raw, total), nil
}

// taskOutput is a tail of raw bytes from an output of total bytes as
// get_task_output answers it: valid UTF-8 (invalid bytes replaced), at most
// bgTaskOutputBytes, truncated when it holds less than the whole output.
func taskOutput(raw []byte, total int64) bgTaskOutput {
	whole := int64(len(raw)) >= total
	// tail may cut a character: start at the next one.
	for len(raw) > 0 && !utf8.RuneStart(raw[0]) {
		raw = raw[1:]
		whole = false
	}
	valid := strings.ToValidUTF8(string(raw), "\uFFFD")
	output := tailUTF8(valid, bgTaskOutputBytes)
	if len(output) < len(valid) {
		whole = false
	}
	return bgTaskOutput{Output: output, TotalBytes: max(total, int64(len(raw))), Truncated: !whole}
}

// stopBgTasks serves Nudge BGTASK_STOP: SECTION_BGTASK_STOPS lists the
// requests; a running task of this session not stopped yet is stopped
// (TaskStop on its device) and its note queued for the next turn, which the
// job's end starts; a listed task this worker does not run is ended with
// the control plane, telling the model nothing, unless its loss notice is
// still owed (its delivery ends it).
func (s *session) stopBgTasks() error {
	r, err := s.request(wc.State(s.id, s.epoch, pb.GetSessionState_SECTION_BGTASK_STOPS))
	if err != nil {
		return err
	}
	state := r.GetState().GetState()
	if state.GetStopped() {
		return errStopped
	}
	var unknown []string
	for _, id := range state.GetBgtaskStopIds() {
		task := s.bgTasks[id]
		switch {
		case task != nil && (task.stopRequested || task.end != nil):
		case task != nil:
			// As the real worker: the note first, true even if the stop fails.
			if !task.noted {
				task.noted = true
				s.stopNotes = append(s.stopNotes, bgtaskStoppedText(id, task.description))
			}
			task.stopRequested = true
			update, err := s.deviceCall(&pb.DeviceCall{Tool: &pb.DeviceCall_TaskStop{TaskStop: &pb.TaskStopRequest{JobId: id}}})
			if err != nil {
				return err
			}
			if _, failed := callOutput(update); failed {
				// A later request retries the stop.
				task.stopRequested = false
				s.w.log.Warn("stopping a background job failed", "session_id", s.id, "task_id", id)
				continue
			}
			task.stopped = true
		case s.lostTaskOwed(id):
		default:
			unknown = append(unknown, id)
		}
	}
	if len(unknown) == 0 {
		return nil
	}
	_, err = s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{BgtasksEnded: unknown}))
	return err
}

func (s *session) lostTaskOwed(id string) bool {
	for _, task := range s.recovery.GetLostBgtasks() {
		if task.GetTaskId() == id {
			return true
		}
	}
	return false
}

// deliverStopNotes records the notes of the tasks the user stopped, as the
// real worker's synthetic bgtask_stopped messages.
func (s *session) deliverStopNotes() error {
	for _, text := range s.stopNotes {
		if err := s.record(sdkUser(s.sdkID, uuid.NewString(), text, noteBgtaskStopped)); err != nil {
			return err
		}
	}
	s.stopNotes = nil
	return nil
}

// internalToolUse prefixes the tool_use_id of the fake's own device calls.
const internalToolUse = "circus_"

// deviceCall runs a call of the worker's own (not the model's) on the
// session's device and marks it persisted at once: nothing of it goes to
// the transcript, so recovery never lists it.
func (s *session) deviceCall(call *pb.DeviceCall) (*pb.CallUpdate, error) {
	call.CallId, call.SessionId = uuid.NewString(), s.id
	req := &pb.SubmitCall{Device: s.device, Call: call, SessionEpoch: s.epoch, ToolUseId: internalToolUse + uuid.NewString()}
	update, submitted, err := s.submit(nil, req)
	if err != nil {
		return nil, err
	}
	switch update.GetRejected().GetCode() {
	case pb.CallUpdate_Rejected_CODE_SESSION_FENCED:
		return nil, errFenced
	case pb.CallUpdate_Rejected_CODE_SESSION_STOPPED:
		r, err := s.request(wc.State(s.id, s.epoch, pb.GetSessionState_SECTION_NONE))
		if err != nil {
			return nil, err
		}
		if r.GetState().GetState().GetStopped() {
			return nil, errStopped
		}
		return nil, errBroken
	}
	if submitted {
		if _, err := s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{
			Persisted: &pb.ReportTurn_Persisted{CallIds: []string{call.GetCallId()}},
		})); err != nil {
			return nil, err
		}
	}
	return update, nil
}

// tailUTF8 is the end of text in at most limit bytes, at a character start.
func tailUTF8(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	start := len(text) - limit
	for start < len(text) && !utf8.RuneStart(text[start]) {
		start++
	}
	return text[start:]
}

// serveBgTasks runs between turns: a requested stop, the ends of jobs
// (before the turn that delivers their notices) and, when due, a poll.
func (s *session) serveBgTasks() error {
	if s.broken {
		return nil
	}
	if s.stopsWanted {
		s.stopsWanted = false
		if err := s.stopBgTasks(); err != nil {
			return err
		}
	}
	if err := s.finishBgTasks(); err != nil {
		return err
	}
	if s.running() && !s.w.opts.Clock.Now().Before(s.nextPoll) {
		return s.pollBgTasks()
	}
	return nil
}

// closeBgTasks runs as the lease is released: the real worker's CLI closes
// and takes its background tasks with it. On a release (not a stop, whose
// jobs the control plane stops) the fake stops its device jobs too and
// marks their notices persisted, so a job has no effect after the release
// and its end starts no turn: the next lease tells the model only of the
// task's loss, as the real worker's does (its record stays). Each task
// still recorded is published ended (reason session_stopped or
// session_released) with its last output: read within a short budget, else
// the last one polled. The device work is bounded; a stopped session's
// device calls are refused, and during shutdown none is made.
func (s *session) closeBgTasks(stopped bool) {
	reason := "session_released"
	if stopped {
		reason = "session_stopped"
	}
	live := s.ctx.Err() == nil && !s.broken && !stopped
	if live && s.running() {
		s.bounded(releaseStopBudget, s.stopJobsForRelease)
	}
	// The last outputs, read within one budget for all tasks; the last
	// ones polled stand in for the others.
	outs := map[string]bgTaskOutput{}
	for id, task := range s.bgTasks {
		if task.last != nil {
			outs[id] = *task.last
		}
	}
	if live {
		s.bounded(releaseReadBudget, func() {
			for _, id := range s.bgOrder {
				if task := s.bgTasks[id]; task != nil && s.boundCtx.Err() == nil {
					if read, err := s.readTaskOutput(task); err == nil {
						// The daemon's exit line of a job just stopped is not Claude Code's.
						outs[id] = withMarker(read, "")
					}
				}
			}
		})
	}
	for _, id := range s.bgOrder {
		task := s.bgTasks[id]
		if task == nil {
			continue
		}
		payload := endedTaskPayload(s.sdkID, uuid.NewString(), &pb.PatchSessionState_BackgroundTask{TaskId: id, ToolUseId: task.toolUseID},
			closedTaskSummary(id, shellTask, task.description), reason, knownTask{outputFile: task.outputPath, runID: task.runID})
		if out, ok := outs[id]; ok {
			payload["circus_output"] = out
		}
		s.events = append(s.events, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_BGTASK_ENDED, Json: jsonString(payload)})
	}
	s.bgTasks, s.bgOrder = nil, nil
}

// Release-time device work: the reads of the last outputs, and the stops.
const (
	releaseReadBudget = 250 * time.Millisecond
	releaseStopBudget = 3 * time.Second
)

// stopJobsForRelease stops the device jobs of the running tasks and marks
// their notices persisted (their keys from SECTION_JOBS).
func (s *session) stopJobsForRelease() {
	r, err := s.request(wc.State(s.id, s.epoch, pb.GetSessionState_SECTION_JOBS))
	if err != nil {
		return
	}
	keys := map[string]*pb.JobKey{}
	for _, job := range r.GetState().GetState().GetJobs() {
		keys[job.GetKey().GetJobId()] = job.GetKey()
	}
	var handled []*pb.JobKey
	for _, id := range s.bgOrder {
		if task := s.bgTasks[id]; task == nil || task.end != nil {
			continue
		}
		if _, err := s.deviceCall(&pb.DeviceCall{Tool: &pb.DeviceCall_TaskStop{TaskStop: &pb.TaskStopRequest{JobId: id}}}); err != nil {
			s.w.log.Warn("stopping a background job at release failed", "session_id", s.id, "task_id", id, "error", err)
		}
		if key := keys[id]; key != nil {
			handled = append(handled, key)
		}
	}
	if len(handled) != 0 {
		if _, err := s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{Persisted: &pb.ReportTurn_Persisted{Jobs: handled}})); err != nil {
			s.w.log.Warn("background job notices not marked at release", "session_id", s.id, "error", err)
		}
	}
}
