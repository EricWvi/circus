package coldstorage

import (
	"bytes"
	"encoding/json"

	"github.com/EricWvi/circus/internal/store"
)

const Placeholder = "[Tool result removed after 30 days]"

const (
	userEvent        = "USER"
	permissionDenied = "PERMISSION_DENIED"
	bgTaskEnded      = "BGTASK_ENDED"
)

var replacement = json.RawMessage(`"` + Placeholder + `"`)

// ClearEntry replaces user images and tool output in a Claude Code transcript entry.
// The second result reports invalid JSON.
func ClearEntry(raw []byte) ([]byte, bool) {
	return clearJSON(raw, "")
}

// clearJSON redacts these stored view fields:
//   - USER: image blocks, message.content[].content on tool_result blocks and tool_use_result
//     output fields (see clearUseResult). tool_result_meta carries decisions.
//   - PERMISSION_DENIED: message, which repeats the denied tool result.
//   - BGTASK_ENDED: circus_output.output and MCP resource_links.
//   - BGTASK_OUTPUT: output, if present in a stored view. Workers emit it live.
func clearJSON(raw []byte, kind string) ([]byte, bool) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return raw, !json.Valid(raw)
	}
	var changed bool
	switch kind {
	case "":
		switch string(bytes.TrimSpace(fields["type"])) {
		case `"attachment"`:
			// Claude stores inputs merged into a running turn as queued
			// commands. Preserve their delivery and parent identifiers.
			fields["attachment"], changed = clearBlocks(fields["attachment"], "prompt")
		case `"user"`:
			if message := fields["message"]; len(message) > 0 {
				fields["message"], changed = clearBlocks(message, "content")
			}
			changed = replaceField(fields, "toolUseResult") || changed
		}
	case userEvent:
		if message := fields["message"]; len(message) > 0 {
			fields["message"], changed = clearBlocks(message, "content")
		}
		if result, ok := fields["tool_use_result"]; ok {
			cleared := clearUseResult(result)
			fields["tool_use_result"] = cleared
			changed = changed || !bytes.Equal(result, cleared)
		}
	case permissionDenied:
		changed = replaceField(fields, "message")
	case store.EventKindBgTaskOutput:
		changed = replaceField(fields, "output")
	case bgTaskEnded:
		changed = replaceField(fields, "resource_links")
		var output map[string]json.RawMessage
		if json.Unmarshal(fields["circus_output"], &output) == nil && replaceField(output, "output") {
			fields["circus_output"] = marshalCleared(output)
			changed = true
		}
	}
	if !changed {
		return raw, false
	}
	return marshalCleared(fields), false
}

func replaceField(fields map[string]json.RawMessage, key string) bool {
	if raw, ok := fields[key]; !ok || bytes.Equal(raw, replacement) {
		return false
	}
	fields[key] = replacement
	return true
}

func clearUseResult(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte(`null`)) {
		return raw
	}
	if trimmed[0] == '"' || trimmed[0] == '[' {
		return replacement
	}
	var result map[string]any
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	decoder.UseNumber()
	if decoder.Decode(&result) != nil || !clearResultFields(result) {
		return raw
	}
	return marshalCleared(result)
}

const maxShortToolResultBytes = 64

// Unknown fields can carry tool output. Keep metadata strings explicit and
// apply the size limit to all other strings at every level.
func clearResultFields(fields map[string]any) bool {
	var changed bool
	for key, value := range fields {
		switch v := value.(type) {
		case []any:
			fields[key] = Placeholder
			changed = true
		case map[string]any:
			changed = clearResultFields(v) || changed
		case string:
			if v != Placeholder && redactResultString(key, v) {
				fields[key] = Placeholder
				changed = true
			}
		}
	}
	return changed
}

func redactResultString(key, value string) bool {
	switch key {
	case "id", "uuid", "backgroundTaskId", "taskId", "task_id", "agentId", "agent_id",
		"toolUseId", "tool_use_id", "filePath", "file_path", "type", "kind", "mode",
		"status", "non_execution_kind", "returnCodeInterpretation":
		return false
	case "stdout", "stderr", "content", "text", "output", "result", "data", "diff", "patch",
		"originalFile", "oldString", "newString", "structuredContent", "resourceLinks", "resource_links":
		// These fields are tool output even when the value is short.
		return true
	default:
		return len(value) > maxShortToolResultBytes
	}
}

func clearBlocks(raw json.RawMessage, key string) (json.RawMessage, bool) {
	var message map[string]json.RawMessage
	var blocks []json.RawMessage
	if json.Unmarshal(raw, &message) != nil ||
		(key == "prompt" && string(bytes.TrimSpace(message["type"])) != `"queued_command"`) ||
		json.Unmarshal(message[key], &blocks) != nil {
		return raw, false
	}
	var changed bool
	for i, rawBlock := range blocks {
		var block map[string]json.RawMessage
		if json.Unmarshal(rawBlock, &block) != nil {
			continue
		}
		switch string(bytes.TrimSpace(block["type"])) {
		case `"image"`:
			blocks[i] = json.RawMessage(`{"type":"text","text":"` + Placeholder + `"}`)
			changed = true
		case `"tool_result"`:
			if key == "content" {
				block["content"] = replacement
				blocks[i] = marshalCleared(block)
				changed = true
			}
		}
	}
	if !changed {
		return raw, false
	}
	message[key] = marshalCleared(blocks)
	return marshalCleared(message), true
}

func marshalCleared(v any) []byte {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v) // Only decoded JSON and the replacement string are written.
	return bytes.TrimSuffix(out.Bytes(), []byte("\n"))
}
