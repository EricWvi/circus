package webapi

import (
	"encoding/json"
	"strings"

	"github.com/EricWvi/circus/internal/store"
)

func codexItemText(payload []byte) string {
	var item struct {
		Type, Text, Command, AggregatedOutput, Server, Tool, Query string
		Summary, Content                                           []string
		Arguments, Result, Error                                   json.RawMessage
		Changes                                                    []struct {
			Path, Diff string
			Kind       struct{ Type string }
		}
	}
	if json.Unmarshal(payload, &item) != nil {
		return ""
	}
	var out strings.Builder
	tool := func(name, input string) {
		line := strings.NewReplacer("\r", " ", "\n", " ").Replace(strings.TrimSpace(name + " " + input))
		out.WriteString("[tool] " + clipAgentText(line, 256) + "\n")
	}
	result := func(text string) {
		if text != "" && text != "null" {
			out.WriteString("[tool result] " + clipAgentText(text, 1<<10) + "\n")
		}
	}
	switch item.Type {
	case "agentMessage":
		out.WriteString(item.Text + "\n")
	case "reasoning":
		for _, text := range append(item.Summary, item.Content...) {
			out.WriteString("[reasoning] " + text + "\n")
		}
	case "commandExecution":
		tool("command", item.Command)
		result(item.AggregatedOutput)
	case "fileChange":
		for _, change := range item.Changes {
			tool("file change", strings.TrimSpace(change.Kind.Type+" "+change.Path))
			result(change.Diff)
		}
	case "mcpToolCall":
		tool(item.Server+"/"+item.Tool, string(item.Arguments))
		result(string(item.Result))
		result(string(item.Error))
	case "webSearch":
		tool("search", item.Query)
	case "plan":
		out.WriteString("[plan] " + item.Text + "\n")
	case "contextCompaction":
		out.WriteString("[context compacted]\n")
	}
	return out.String()
}

func codexErrorMessage(event store.SessionEvent) string {
	if event.Kind != store.EventKindCodexError || event.Truncated {
		return ""
	}
	var e struct{ Error struct{ Message string } }
	if json.Unmarshal(event.Payload, &e) != nil {
		return ""
	}
	return e.Error.Message
}

func codexResultText(event, previous store.SessionEvent, pageErrors map[string]bool) (string, bool) {
	var result struct {
		Result string
		Errors []string
	}
	if json.Unmarshal(event.Payload, &result) != nil {
		return "", false
	}
	var text strings.Builder
	filtered := false
	if result.Result != "" {
		var item struct{ Type, Text string }
		if previous.Kind == store.EventKindCodexItem && !previous.Truncated &&
			json.Unmarshal(previous.Payload, &item) == nil && item.Type == "agentMessage" && item.Text == result.Result {
			filtered = true
		} else {
			text.WriteString(result.Result + "\n")
		}
	}
	shown := make(map[string]bool, len(result.Errors))
	for _, message := range result.Errors {
		if message == "" || shown[message] {
			continue
		}
		shown[message] = true
		if pageErrors[message] {
			filtered = true
			continue
		}
		text.WriteString("[error] " + clipAgentText(message, 1<<10) + "\n")
	}
	return text.String(), filtered
}
