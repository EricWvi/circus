package coldstorage

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/EricWvi/circus/internal/store"
)

func TestClearStoredBackgroundOutput(t *testing.T) {
	payload, invalid := clearJSON([]byte(`{"task_id":"task","tool_use_id":"tool","output":"sensitive\n","total_bytes":10,"truncated":false}`), store.EventKindBgTaskOutput)
	var got struct {
		TaskID     string `json:"task_id"`
		ToolID     string `json:"tool_use_id"`
		Output     string `json:"output"`
		TotalBytes int    `json:"total_bytes"`
		Truncated  bool   `json:"truncated"`
	}
	if err := json.Unmarshal(payload, &got); invalid || err != nil || got.Output != Placeholder ||
		got.TaskID != "task" || got.ToolID != "tool" || got.TotalBytes != 10 || got.Truncated {
		t.Fatalf("cleared background output = %s, invalid=%v, err=%v", payload, invalid, err)
	}
}

func TestClearViewToolMetadata(t *testing.T) {
	// The Web fixture drives its stopped-call presentation test.
	fixture, err := os.ReadFile("../../../web/src/lib/session-events/fake-worker.fixture.json")
	requireOK(t, err)
	var fixtureEvents map[string]struct {
		Events []struct {
			Kind    string          `json:"kind"`
			Payload json.RawMessage `json:"payload"`
		} `json:"events"`
	}
	requireOK(t, json.Unmarshal(fixture, &fixtureEvents))
	var stopped json.RawMessage
	for _, e := range fixtureEvents["interrupt_tool"].Events {
		if e.Kind == "KIND_USER" && strings.Contains(string(e.Payload), "user-rejected") {
			stopped, _ = clearJSON(e.Payload, "USER")
			break
		}
	}
	if !strings.Contains(string(stopped), `"non_execution_kind":"user-rejected"`) ||
		!strings.Contains(string(stopped), `"is_error":true`) || !strings.Contains(string(stopped), Placeholder) {
		t.Errorf("cleared stopped call lost its result or metadata: %s", stopped)
	}

	// This is the toolResult payload in web/src/lib/session-events/bgtasks.test.ts,
	// with Bash status flags and an additional nested Read-style file result.
	input := []byte(`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"bash","content":"Command running in background with ID: b1."}]},"tool_use_result":{"stdout":"old output","stderr":"old errors","backgroundTaskId":"b1","interrupted":false,"status":"running","file":{"filePath":"/tmp/example","content":"old file","numLines":1}}}`)
	got, invalid := clearJSON(input, "USER")
	out := string(got)
	for _, want := range []string{`"backgroundTaskId":"b1"`, `"interrupted":false`,
		`"status":"running"`, `"tool_use_id":"bash"`, `"filePath":"/tmp/example"`, `"numLines":1`} {
		if invalid || !strings.Contains(out, want) {
			t.Errorf("cleared tool result lost %s: %s", want, out)
		}
	}
	if strings.Contains(out, "old ") || strings.Count(out, Placeholder) != 4 {
		t.Fatalf("cleared tool result still has output: %s", out)
	}
}

func TestClearViewRepeatedOutput(t *testing.T) {
	for _, row := range []struct{ kind, input, kept string }{
		{"PERMISSION_DENIED", `{"type":"system","subtype":"permission_denied","decision_reason_type":"classifier","tool_use_id":"bash","message":"denied result text"}`, `"decision_reason_type":"classifier"`},
		{"BGTASK_ENDED", `{"subtype":"task_notification","task_id":"mcp","tool_use_id":"tool","status":"completed","resource_links":[{"uri":"file:///result","name":"Result"}]}`, `"task_id":"mcp"`},
	} {
		got, invalid := clearJSON([]byte(row.input), row.kind)
		if invalid || !strings.Contains(string(got), row.kept) || !strings.Contains(string(got), Placeholder) ||
			strings.Contains(string(got), "denied result text") || strings.Contains(string(got), "file:///result") {
			t.Errorf("%s kept repeated output or lost its identifiers: %s", row.kind, got)
		}
	}
}

func TestClearViewStructuredToolResults(t *testing.T) {
	// The result shapes follow the worker SDK's sdk-tools.d.ts.
	const longOutput = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ01234"
	cases := []struct {
		tool, result, want string
	}{
		{"Edit",
			`{"filePath":"/work/a","replaceAll":false,"structuredPatch":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["-secret","+new"]}]}`,
			`{"filePath":"/work/a","replaceAll":false,"structuredPatch":"[Tool result removed after 30 days]"}`},
		{"Write",
			`{"type":"update","filePath":"/work/b","structuredPatch":[{"oldStart":1,"oldLines":0,"newStart":1,"newLines":1,"lines":["+private"]}],"originalFile":null}`,
			`{"type":"update","filePath":"/work/b","structuredPatch":"[Tool result removed after 30 days]","originalFile":null}`},
		{"Glob", `{"durationMs":9,"numFiles":1,"filenames":["private.txt"],"truncated":false}`,
			`{"durationMs":9,"numFiles":1,"filenames":"[Tool result removed after 30 days]","truncated":false}`},
		{"Grep", `{"mode":"files_with_matches","numFiles":1,"filenames":["secret.txt"]}`,
			`{"mode":"files_with_matches","numFiles":1,"filenames":"[Tool result removed after 30 days]"}`},
		{"WebSearch", `{"query":"local weather","results":[{"tool_use_id":"t","content":[{"title":"Result","url":"https://example.test/result"}]}]}`,
			`{"query":"local weather","results":"[Tool result removed after 30 days]"}`},
		{"Read image", `{"type":"image","file":{"type":"image/png","base64":"` + longOutput + `","originalSize":50,"dimensions":{"originalWidth":20}}}`,
			`{"type":"image","file":{"type":"image/png","base64":"[Tool result removed after 30 days]","originalSize":50,"dimensions":{"originalWidth":20}}}`},
		{"Bash", `{"stdout":"short output","stderr":"short error","interrupted":true,"isImage":false,"extensionText":"` + longOutput + `","exitCode":1}`,
			`{"stdout":"[Tool result removed after 30 days]","stderr":"[Tool result removed after 30 days]","interrupted":true,"isImage":false,"extensionText":"[Tool result removed after 30 days]","exitCode":1}`},
		{"Background Bash", `{"backgroundTaskId":"` + longOutput + `","stdout":"","stderr":"","backgroundedByUser":true,"status":"running","backgroundCwdHint":"` + longOutput + `"}`,
			`{"backgroundTaskId":"` + longOutput + `","stdout":"[Tool result removed after 30 days]","stderr":"[Tool result removed after 30 days]","backgroundedByUser":true,"status":"running","backgroundCwdHint":"[Tool result removed after 30 days]"}`},
	}
	for _, tc := range cases {
		t.Run(tc.tool, func(t *testing.T) {
			raw, invalid := clearJSON([]byte(`{"type":"user","tool_use_result":`+tc.result+`}`), userEvent)
			var got struct {
				Result any `json:"tool_use_result"`
			}
			var want any
			requireOK(t, json.Unmarshal(raw, &got))
			requireOK(t, json.Unmarshal([]byte(tc.want), &want))
			if invalid || !reflect.DeepEqual(got.Result, want) {
				t.Fatalf("structured tool result = %s, want %s", raw, tc.want)
			}
		})
	}
}
