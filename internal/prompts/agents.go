package prompts

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// The fast mode an agent notification reports, when it is not on.
const (
	FastModeOff      = "off"
	FastModeCooldown = "cooldown"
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
// ended. fast is FastModeOff, FastModeCooldown or "" for none to report;
// fastReason qualifies it.
func AgentNotification(name, status, result, fast, fastReason string) string {
	var line string
	if fast != "" {
		if fastReason != "" {
			fast += " (" + fastReason + ")"
		}
		line = "<fast>" + fast + "</fast>\n"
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
