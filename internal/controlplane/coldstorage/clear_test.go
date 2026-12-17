package coldstorage

import (
	"bytes"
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

func TestClearCodexRollout(t *testing.T) {
	fixture, err := os.ReadFile("testdata/codex-rollout.jsonl")
	requireOK(t, err)
	lines := strings.Split(strings.TrimSpace(string(fixture)), "\n")
	for _, line := range lines {
		got := checkCodexClear(t, []byte(line), clearCodexRollout)
		var before, after struct {
			Timestamp string
			Type      string
			Ordinal   int
			Payload   map[string]json.RawMessage
		}
		requireOK(t, json.Unmarshal([]byte(line), &before))
		requireOK(t, json.Unmarshal(got, &after))
		if before.Timestamp != after.Timestamp || before.Type != after.Type || before.Ordinal != after.Ordinal {
			t.Fatalf("lost rollout record metadata: %s", got)
		}
		for _, key := range []string{"type", "call_id", "id", "status", "command", "cwd", "query"} {
			if string(after.Payload[key]) != string(before.Payload[key]) {
				t.Fatalf("changed rollout payload %q: %s", key, got)
			}
		}
		if bytes.HasPrefix(before.Payload["output"], []byte("[")) && !bytes.Equal(after.Payload["output"], clearedFunctionOutput) {
			t.Fatalf("structured tool output lost its array shape: %s", got)
		}
		if string(before.Payload["type"]) == `"image_generation_call"` && string(after.Payload["result"]) != `""` {
			t.Fatalf("the replayed image result still has a body: %s", got)
		}
		if string(before.Payload["type"]) == `"patch_apply_end"` {
			var changes map[string]struct{ Type, Content string }
			requireOK(t, json.Unmarshal(after.Payload["changes"], &changes))
			if deleted := changes["/work/deleted.txt"]; deleted.Type != "delete" || deleted.Content != Placeholder {
				t.Fatalf("cleared delete change lost its path, type or placeholder: %s", got)
			}
		}
		if string(before.Payload["type"]) == `"tool_search_output"` && string(after.Payload["tools"]) != "[]" {
			t.Fatalf("tool search did not keep a typed tools array: %s", got)
		}
	}
	if _, invalid := clearCodexRollout([]byte(`{"type":`)); !invalid {
		t.Fatal("malformed rollout line was not flagged")
	}
}

func TestClearCodexView(t *testing.T) {
	fixture, err := os.ReadFile("testdata/codex-view.jsonl")
	requireOK(t, err)
	for _, line := range strings.Split(strings.TrimSpace(string(fixture)), "\n") {
		var row struct {
			Kind    string
			Payload json.RawMessage
		}
		requireOK(t, json.Unmarshal([]byte(line), &row))
		got := checkCodexClear(t, row.Payload, func(payload []byte) ([]byte, bool) {
			return clearCodexView(payload, row.Kind)
		})
		var before, after map[string]json.RawMessage
		requireOK(t, json.Unmarshal(row.Payload, &before))
		requireOK(t, json.Unmarshal(got, &after))
		for _, key := range []string{"id", "status", "command", "arguments", "query", "action"} {
			if string(after[key]) != string(before[key]) {
				t.Fatalf("changed view metadata %q: %s", key, got)
			}
		}
		switch string(after["type"]) {
		case `"mcpToolCall"`:
			if string(before["result"]) != "null" && !strings.Contains(string(after["result"]), string(clearedMCPContent)) {
				t.Fatalf("MCP content lost its text block shape: %s", got)
			}
			if string(before["error"]) != "null" && string(after["error"]) != `{"message":"`+Placeholder+`"}` {
				t.Fatalf("MCP error lost its object shape: %s", got)
			}
		case `"fileChange"`:
			if !strings.Contains(string(after["changes"]), `"movePath":"/work/moved"`) {
				t.Fatalf("lost patch path: %s", got)
			}
		}
	}
}

func checkCodexClear(t *testing.T, raw []byte, clear func([]byte) ([]byte, bool)) []byte {
	t.Helper()
	got, invalid := clear(raw)
	switch {
	case invalid || !json.Valid(got):
		t.Fatalf("clear produced invalid JSON: %s", got)
	case strings.Contains(string(got), "SENSITIVE_"):
		t.Fatalf("tool output survived: %s", got)
	case !strings.Contains(string(raw), "SENSITIVE_") && string(got) != string(raw):
		t.Fatalf("changed a record without tool output: %s", got)
	case strings.Contains(string(raw), "SENSITIVE_") && !strings.Contains(string(got), Placeholder) &&
		!strings.Contains(string(got), `"tools":[]`) && !strings.Contains(string(got), `"result":""`):
		t.Fatalf("cleared output without a placeholder: %s", got)
	}
	if again, invalid := clear(got); invalid || string(again) != string(got) {
		t.Fatalf("second clear changed %s to %s", got, again)
	}
	return got
}

func TestClearInlineUserImages(t *testing.T) {
	for _, tc := range []struct {
		name, raw string
		clear     func([]byte) ([]byte, bool)
	}{
		{"Claude", `{"type":"user","message":{"content":[{"type":"image","source":{"data":"SECRET"}},{"type":"text","text":"keep"}]}}`, ClearEntry},
		{"Claude queued", `{"type":"attachment","attachment":{"type":"queued_command","prompt":[{"type":"image","source":{"data":"SECRET"}},{"type":"text","text":"keep"}]}}`, ClearEntry},
		{"Claude view", `{"message":{"content":[{"type":"image","source":{"data":"SECRET"}}]},"uuid":"keep"}`, func(raw []byte) ([]byte, bool) { return clearJSON(raw, userEvent) }},
		{"Codex input", `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"keep"},{"type":"input_image","image_url":"SECRET"}]}}`, clearCodexRollout},
		{"Codex history", `{"type":"compacted","payload":{"replacement_history":[{"type":"message","role":"user","id":"keep","content":[{"type":"input_image","image_url":"SECRET"}]}]}}`, clearCodexRollout},
		{"Codex event", `{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","client_id":"keep","content":[{"type":"image","url":"SECRET"}]}}}`, clearCodexRollout},
		{"Codex legacy", `{"type":"event_msg","payload":{"type":"user_message","message":"keep","images":["SECRET"]}}`, clearCodexRollout},
		{"Codex view", `{"type":"userMessage","id":"keep","content":[{"type":"image","url":"SECRET"}]}`, func(raw []byte) ([]byte, bool) { return clearCodexView(raw, store.EventKindCodexItem) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, bad := tc.clear([]byte(tc.raw))
			again, _ := tc.clear(got)
			if bad || !json.Valid(got) || strings.Contains(string(got), "SECRET") || !strings.Contains(string(got), "keep") || !strings.Contains(string(got), Placeholder) || !bytes.Equal(got, again) {
				t.Fatalf("cleared = %s", got)
			}
		})
	}
}
