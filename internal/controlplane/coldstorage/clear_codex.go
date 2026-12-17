package coldstorage

import (
	"bytes"
	"encoding/json"

	"github.com/EricWvi/circus/internal/store"
)

const codexRolloutSubpath = "codex-rollout"

type codexFields map[string]json.RawMessage

var (
	clearedFunctionOutput = json.RawMessage(`[{"type":"input_text","text":"` + Placeholder + `"}]`)
	clearedMCPContent     = json.RawMessage(`[{"type":"text","text":"` + Placeholder + `"}]`)
	clearedDynamicContent = json.RawMessage(`[{"type":"inputText","text":"` + Placeholder + `"}]`)
	clearedSearchResults  = json.RawMessage(`["` + Placeholder + `"]`)
	emptyToolDefinitions  = json.RawMessage(`[]`)
)

// Codex reads response items, item_completed events and compaction
// history back from the rollout. Keep each record's tags, IDs and typed
// fields intact so it can still resume with the shortened history.
func clearCodexRollout(raw []byte) ([]byte, bool) {
	return rewriteCodexJSON(raw, func(line codexFields) bool {
		switch string(line["type"]) {
		case `"response_item"`:
			return line.object("payload", clearCodexResponseItem)
		case `"event_msg"`:
			return line.object("payload", clearCodexRolloutEvent)
		case `"compacted"`:
			return line.object("payload", func(payload codexFields) bool {
				replacement := payload.array("replacement_history", clearCodexResponseItem)
				return payload.array("guardian_history", clearCodexResponseItem) || replacement
			})
		default:
			return false
		}
	})
}

func clearCodexResponseItem(item codexFields) bool {
	switch string(item["type"]) {
	case `"message"`:
		if string(item["role"]) != `"user"` {
			return false
		}
		return item.array("content", clearCodexInputImage)
	case `"function_call_output"`, `"custom_tool_call_output"`:
		return item.functionOutput()
	case `"tool_search_output"`:
		// Codex reuses these as tool definitions. An empty list is a valid
		// search result, while a text placeholder is not a tool definition.
		return item.replace("tools", emptyToolDefinitions)
	case `"image_generation_call"`:
		// Codex sends this field back as base64. Its context normalizer
		// uses an empty string when stripping generated images.
		return item.replace("result", json.RawMessage(`""`))
	default:
		return false
	}
}

func clearCodexRolloutEvent(event codexFields) bool {
	switch string(event["type"]) {
	case `"user_message"`:
		// Older rollouts also store data URLs outside the typed content array.
		var images []json.RawMessage
		if json.Unmarshal(event["images"], &images) != nil || len(images) == 0 {
			return false
		}
		var message string
		_ = json.Unmarshal(event["message"], &message)
		event["message"] = marshalCleared(message + "\n" + Placeholder)
		event["images"] = json.RawMessage(`[]`)
		return true
	case `"item_started"`, `"item_completed"`:
		return event.object("item", clearCodexItem)
	case `"exec_command_end"`:
		return event.text("stdout", "stderr", "aggregated_output")
	case `"patch_apply_end"`:
		output := event.text("stdout", "stderr")
		return event.object("changes", clearCodexPatchChanges) || output
	case `"mcp_tool_call_end"`:
		// The legacy event wraps MCP's result in Rust's Result<T, String>.
		return event.object("result", func(result codexFields) bool {
			output := result.object("Ok", clearCodexMCPResult)
			return result.text("Err") || output
		})
	case `"dynamic_tool_call_response"`:
		output := event.replace("content_items", clearedDynamicContent)
		return event.text("error") || output
	case `"web_search_end"`:
		return event.replace("results", clearedSearchResults)
	case `"image_generation_end"`:
		return event.text("result")
	default:
		return false
	}
}

func clearCodexView(raw []byte, kind string) ([]byte, bool) {
	if kind == userEvent {
		return clearJSON(raw, kind)
	}
	if kind != store.EventKindCodexItem {
		// Guardian review notifications describe the proposed action and
		// the review outcome. They contain no execution result.
		return raw, false
	}
	return rewriteCodexJSON(raw, clearCodexItem)
}

// In rollouts TurnItem uses PascalCase variants and some snake_case fields.
// In view events the app-server ThreadItem uses camelCase and patch arrays.
func clearCodexItem(item codexFields) bool {
	switch string(item["type"]) {
	case `"UserMessage"`, `"userMessage"`:
		return item.array("content", clearCodexInputImage)
	case `"CommandExecution"`, `"commandExecution"`:
		return item.text("aggregated_output", "aggregatedOutput")
	case `"McpToolCall"`, `"mcpToolCall"`:
		output := item.object("result", clearCodexMCPResult)
		if bytes.HasPrefix(bytes.TrimSpace(item["error"]), []byte(`"`)) {
			return item.text("error") || output
		}
		return item.object("error", func(err codexFields) bool { return err.text("message") }) || output
	case `"FileChange"`:
		output := item.text("stdout", "stderr")
		return item.object("changes", clearCodexPatchChanges) || output
	case `"fileChange"`:
		return item.array("changes", func(change codexFields) bool { return change.text("diff") })
	case `"FunctionCallOutput"`, `"functionCallOutput"`:
		return item.functionOutput()
	case `"DynamicToolCall"`, `"dynamicToolCall"`:
		core := item.replace("content_items", clearedDynamicContent)
		wire := item.replace("contentItems", clearedDynamicContent)
		return item.text("error") || wire || core
	case `"WebSearch"`, `"webSearch"`:
		return item.replace("results", clearedSearchResults)
	case `"ImageGeneration"`, `"imageGeneration"`:
		return item.text("result")
	case `"Extension"`:
		switch string(item["kind"]) {
		case `"web.search"`:
			return item.replace("results", clearedSearchResults)
		case `"image_gen.generation"`:
			return item.text("result")
		}
	}
	return false
}

func clearCodexInputImage(block codexFields) bool {
	switch string(block["type"]) {
	case `"input_image"`:
		clear(block)
		block["type"] = json.RawMessage(`"input_text"`)
	case `"image"`:
		clear(block)
		block["type"] = json.RawMessage(`"text"`)
		block["text_elements"] = json.RawMessage(`[]`)
	default:
		return false
	}
	block["text"] = replacement
	return true
}

func clearCodexPatchChanges(changes codexFields) bool {
	var changed bool
	for path := range changes {
		changed = changes.object(path, func(change codexFields) bool {
			return change.text("content", "unified_diff")
		}) || changed
	}
	return changed
}

func clearCodexMCPResult(result codexFields) bool {
	output := result.replace("content", clearedMCPContent)
	structured := result.replace("structuredContent", replacement)
	return result.replace("_meta", replacement) || structured || output
}

func rewriteCodexJSON(raw []byte, rewrite func(codexFields) bool) ([]byte, bool) {
	var fields codexFields
	if err := json.Unmarshal(raw, &fields); err != nil {
		return raw, !json.Valid(raw)
	}
	if rewrite(fields) {
		return marshalCleared(fields), false
	}
	return raw, false
}

func (f codexFields) object(key string, rewrite func(codexFields) bool) bool {
	value, _ := rewriteCodexJSON(f[key], rewrite)
	if bytes.Equal(value, f[key]) {
		return false
	}
	f[key] = value
	return true
}

func (f codexFields) array(key string, rewrite func(codexFields) bool) bool {
	var items []json.RawMessage
	if json.Unmarshal(f[key], &items) != nil {
		return false
	}
	var changed bool
	for i, item := range items {
		value, _ := rewriteCodexJSON(item, rewrite)
		if !bytes.Equal(value, item) {
			items[i] = value
			changed = true
		}
	}
	if changed {
		f[key] = marshalCleared(items)
	}
	return changed
}

// FunctionCallOutputBody accepts both text and structured content items.
func (f codexFields) functionOutput() bool {
	if bytes.HasPrefix(bytes.TrimSpace(f["output"]), []byte("[")) {
		return f.replace("output", clearedFunctionOutput)
	}
	return f.text("output")
}

func (f codexFields) text(keys ...string) bool {
	var changed bool
	for _, key := range keys {
		changed = f.replace(key, replacement) || changed
	}
	return changed
}

func (f codexFields) replace(key string, replacement json.RawMessage) bool {
	value := bytes.TrimSpace(f[key])
	if len(value) == 0 || bytes.Equal(value, []byte("null")) || bytes.Equal(value, replacement) {
		return false
	}
	f[key] = replacement
	return true
}
