package webapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/tooltext"
	"github.com/EricWvi/circus/internal/store"
)

type agentReadCursor struct {
	Session string
	Turn    uint64
	Seq     int64
	Offset  int
}

func (a *AgentService) readSession(ctx context.Context, tx store.Ops, parent store.Session, read *pb.AgentRequest_Read, now int64) (*pb.AgentReply, error) {
	target, err := tx.GetProjectNamedSession(ctx, parent.ProjectID, read.GetName(), now)
	if errors.Is(err, store.ErrNotFound) || target.Deleting {
		return nil, agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf(tooltext.SessionMissing, read.GetName())}
	}
	if err != nil {
		return nil, err
	}
	if target.ParentSessionID == "" && target.ID != parent.ID {
		alive, err := tx.SessionCLIAlive(ctx, target.ID, now)
		if err != nil {
			return nil, err
		}
		if alive {
			return nil, agentRejection{pb.AgentReply_Rejected_CODE_SESSION_ALIVE,
				fmt.Sprintf(tooltext.SessionAlive, target.Name)}
		}
	}
	turn, turns := read.GetTurn(), uint64(target.TurnCount)
	if turn == 0 {
		turn = turns
	}
	if turn == 0 || turn > turns {
		return nil, agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf(tooltext.TurnMissing, target.Name, turn, turns)}
	}
	start, end, outcome, err := tx.AgentTurnRange(ctx, target.ID, int64(turn))
	if errors.Is(err, store.ErrNotFound) {
		return nil, agentRejection{pb.AgentReply_Rejected_CODE_NOT_FOUND, fmt.Sprintf(tooltext.TurnMissing, target.Name, turn, turns)}
	}
	if err != nil {
		return nil, err
	}
	cursor := agentReadCursor{Session: target.ID, Turn: turn, Seq: start}
	if token := read.GetPageToken(); token != "" {
		if len(token) > 512 {
			return nil, agentRejection{pb.AgentReply_Rejected_CODE_INVALID, fmt.Sprintf(tooltext.PageToken, target.Name, turn)}
		}
		decoded, err := base64.RawURLEncoding.DecodeString(token)
		if err != nil || json.Unmarshal(decoded, &cursor) != nil || cursor.Session != target.ID ||
			cursor.Turn != turn || cursor.Seq < start || cursor.Seq > end || cursor.Offset < 0 {
			return nil, agentRejection{pb.AgentReply_Rejected_CODE_INVALID, fmt.Sprintf(tooltext.PageToken, target.Name, turn)}
		}
	}
	const (
		pageSize         = 32 << 10
		maxScannedEvents = 2000
		maxScannedBytes  = 4 << 20
	)
	eventsLeft, bytesLeft := maxScannedEvents, int64(maxScannedBytes)
	var text strings.Builder
	var previous store.SessionEvent
	var codexErrors map[string]bool
	if target.Agent == store.AgentCodex {
		codexErrors = make(map[string]bool)
	}
	more := func(seq int64, offset int) (*pb.AgentReply, error) {
		cursor.Seq, cursor.Offset = seq, offset
		raw, err := json.Marshal(cursor)
		if err != nil {
			return nil, err
		}
		return transcriptReply(turn, turns, text.String(), base64.RawURLEncoding.EncodeToString(raw)), nil
	}
	for cursor.Seq < end {
		if eventsLeft == 0 || bytesLeft == 0 {
			return more(cursor.Seq, cursor.Offset)
		}
		batch, err := tx.ReadEvents(ctx, store.EventFilter{SessionID: target.ID, AfterSeq: cursor.Seq,
			ThroughSeq: end, Limit: min(32, eventsLeft), MaxBytes: bytesLeft, StrictBytes: true})
		if err != nil {
			return nil, err
		}
		for _, event := range batch.Events {
			eventsLeft--
			bytesLeft -= int64(len(event.Payload))
			var line string
			var filtered bool
			if target.Agent == store.AgentCodex && event.Kind == "RESULT" && !event.Truncated {
				line, filtered = codexResultText(event, previous, codexErrors)
			} else {
				line = agentEventText(event)
			}
			offset := cursor.Offset
			if offset > len(line) || (offset < len(line) && !utf8.RuneStart(line[offset])) {
				return nil, agentRejection{pb.AgentReply_Rejected_CODE_INVALID, fmt.Sprintf(tooltext.PageOffset, target.Name, turn)}
			}
			line = line[offset:]
			if space := pageSize - text.Len(); len(line) > space {
				// A filtered result would render differently on the next
				// page. Restart that event there with an unfiltered offset.
				if filtered {
					return more(cursor.Seq, 0)
				}
				part := clipAgentText(line, space)
				text.WriteString(part)
				return more(event.Seq-1, offset+len(part))
			}
			text.WriteString(line)
			if target.Agent == store.AgentCodex {
				// Context and review events describe the turn without adding
				// transcript text or breaking the final reply's adjacency.
				if event.Kind != "CONTEXT" && event.Kind != store.EventKindCodexReview {
					previous = event
				}
				if message := codexErrorMessage(event); message != "" {
					codexErrors[message] = true
				}
			}
			cursor.Seq, cursor.Offset = event.Seq, 0
		}
		if batch.ByteLimit {
			return more(cursor.Seq, cursor.Offset)
		}
		if len(batch.Events) == 0 {
			break
		}
	}
	if outcome != "" {
		line := fmt.Sprintf("[%s]\n", outcome)
		if text.Len()+len(line) > pageSize {
			return more(end, 0)
		}
		text.WriteString(line)
	}
	return transcriptReply(turn, turns, text.String(), ""), nil
}

func transcriptReply(turn, turns uint64, text, token string) *pb.AgentReply {
	return &pb.AgentReply{Result: &pb.AgentReply_Transcript_{Transcript: &pb.AgentReply_Transcript{
		Turn: turn, Turns: turns, Text: text, NextPageToken: token,
	}}}
}

func agentEventText(event store.SessionEvent) string {
	if event.Truncated {
		return "[view event " + strconv.FormatInt(event.Seq, 10) + " truncated]\n"
	}
	switch event.Kind {
	case store.EventKindCodexItem:
		return codexItemText(event.Payload)
	case store.EventKindCodexError:
		if message := codexErrorMessage(event); message != "" {
			return "[error] " + clipAgentText(message, 1<<10) + "\n"
		}
		return ""
	}
	var payload struct {
		Result  string          `json:"result"`
		Message json.RawMessage `json:"message"`
	}
	if json.Unmarshal(event.Payload, &payload) != nil {
		return ""
	}
	switch event.Kind {
	case "RESULT":
		if payload.Result != "" {
			return payload.Result + "\n"
		}
	case "ERROR":
		var message string
		if json.Unmarshal(payload.Message, &message) == nil {
			return "[error] " + message + "\n"
		}
	case "USER", "ASSISTANT":
		return agentSDKMessage(event.Kind, payload.Message)
	}
	return ""
}

func agentSDKMessage(kind string, payload json.RawMessage) string {
	var message struct {
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(payload, &message) != nil {
		return ""
	}
	var text string
	if json.Unmarshal(message.Content, &text) == nil && text != "" {
		if kind == "USER" {
			return "User: " + text + "\n"
		}
		return text + "\n"
	}
	var blocks []struct {
		Type, Name, Text string
		Input, Content   json.RawMessage
	}
	if json.Unmarshal(message.Content, &blocks) != nil {
		return ""
	}
	var out strings.Builder
	for _, b := range blocks {
		switch b.Type {
		case "text":
			if kind == "USER" {
				out.WriteString("User: ")
			}
			out.WriteString(b.Text + "\n")
		case "tool_use":
			line := strings.NewReplacer("\r", " ", "\n", " ").Replace(string(b.Input))
			out.WriteString("[tool] " + clipAgentText(b.Name+" "+line, 256) + "\n")
		case "tool_result":
			result := string(b.Content)
			_ = json.Unmarshal(b.Content, &result)
			out.WriteString("[tool result] " + clipAgentText(result, 1<<10) + "\n")
		}
	}
	return out.String()
}
