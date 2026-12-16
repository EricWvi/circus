package bashtool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf16"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/daemon/jobs"
	"github.com/EricWvi/circus/internal/textutil"
)

// TaskStop stops a background Bash job owned by the calling session.
type TaskStop struct{ jobs *jobs.Manager }

// NewTaskStop returns a session-scoped background job stop tool.
func NewTaskStop(jobs *jobs.Manager) *TaskStop { return &TaskStop{jobs: jobs} }

// Name returns the device call tool name.
func (*TaskStop) Name() string { return "task_stop" }

// Run stops only jobs owned by the call's session and returns native JSON text.
func (t *TaskStop) Run(_ context.Context, call *circusv1.DeviceCall) (*circusv1.DeviceResult, error) {
	id := call.GetTaskStop().GetJobId()
	var command string
	var found bool
	var err error
	if t.jobs != nil {
		info, stopErr := t.jobs.StopOwned(call.SessionId, id)
		command, found, err = info.Command, stopErr == nil, stopErr
		if errors.Is(err, jobs.ErrNotFound) {
			err = nil
		}
	}
	if err != nil {
		return nil, err
	}
	r := result("", !found, nil)
	r.Detail = &circusv1.DeviceResult_TaskStop{TaskStop: &circusv1.TaskStopResult{}}
	if !found {
		r.Output.Content[0].Block = &circusv1.ContentBlock_Text{Text: textutil.NodeUTF8([]byte(fmt.Sprintf("<tool_use_error>No task found with ID: %s</tool_use_error>", id)))}
		return r, nil
	}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	err = encoder.Encode(struct {
		Message  string `json:"message"`
		TaskID   string `json:"task_id"`
		TaskType string `json:"task_type"`
		Command  string `json:"command"`
	}{clipCommand(fmt.Sprintf("Successfully stopped task: %s (%s)", id, command)), id, "local_bash", clipCommand(command)})
	if err != nil {
		return nil, err
	}
	r.Output.Content[0].Block = &circusv1.ContentBlock_Text{Text: textutil.NodeUTF8([]byte(strings.TrimSuffix(body.String(), "\n")))}
	return r, nil
}

// TaskStop applies the limit independently to the message and command.
func clipCommand(s string) string {
	if len(s) <= 1000 {
		return s
	}
	units := utf16.Encode([]rune(s))
	if len(units) <= 1000 {
		return s
	}
	head, tail := 500, len(units)-300
	if units[head-1] >= 0xd800 && units[head-1] <= 0xdbff {
		head--
	}
	if units[tail] >= 0xdc00 && units[tail] <= 0xdfff {
		tail++
	}
	return fmt.Sprintf("%s\n\n... [%d characters truncated] ...\n\n%s", string(utf16.Decode(units[:head])), tail-head, string(utf16.Decode(units[tail:])))
}
