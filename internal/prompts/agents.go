package prompts

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// AgentResult bounds an agent's result text before it is put in a
// notification.
func AgentResult(result string) string {
	const resultLimit = 8 << 10
	result = strings.ToValidUTF8(result, "�")
	if len(result) > resultLimit {
		cut := resultLimit
		for !utf8.RuneStart(result[cut]) {
			cut--
		}
		result = fmt.Sprintf("%s\n[truncated: %d more bytes; session_read shows the whole turn]", result[:cut], len(result)-cut)
	}
	return result
}

// AgentNotification tells the main session how an agent's turn or setup
// ended. Include speed and reason only when the actual tier differs.
func AgentNotification(name, status, result, speed, speedReason string) string {
	var line string
	if speed != "" {
		if speedReason != "" {
			speed += " (" + speedReason + ")"
		}
		line = "<speed>" + speed + "</speed>\n"
	}
	return fmt.Sprintf("<agent-notification>\n<name>%s</name>\n<status>%s</status>\n%s<result>%s</result>\n</agent-notification>", name, status, line, result)
}

// AgentsDroppedPrefix starts the note that replaces agent notifications
// past their bound, one line per dropped notification.
const AgentsDroppedPrefix = "Older agent notifications were dropped:\n"

// AgentsDroppedOmitted is the first line of AgentsDropped when even its
// lines had to be cut.
const AgentsDroppedOmitted = "[earlier notifications omitted]"

// AgentDroppedLine is the line AgentsDropped shows for notification, a
// text AgentNotification made: the agent's name and status.
func AgentDroppedLine(notification string) string {
	_, tags, _ := strings.Cut(notification, "<name>")
	name, tags, _ := strings.Cut(tags, "</name>\n<status>")
	outcome, _, _ := strings.Cut(tags, "</status>")
	return name + ": " + outcome
}

// AgentsDropped is the note listing lines of dropped notifications.
func AgentsDropped(lines []string) string {
	return AgentsDroppedPrefix + strings.Join(lines, "\n")
}
