package fakeworker

import (
	"errors"
	"strconv"
	"time"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/google/uuid"
)

const contextWindow = 1_000_000

// memoryIndex asks the daemon for the index using the path from the lease,
// as a remote Claude worker does when it prepares to launch.
func (s *session) memoryIndex(t *turn) error {
	call := &pb.DeviceCall{CallId: uuid.NewString(), SessionId: s.id, Tool: &pb.DeviceCall_ProjectContext{
		ProjectContext: &pb.ProjectContextRequest{Cwd: s.root, MemoryDir: s.memoryPath},
	}}
	update, _, err := s.submit(t, &pb.SubmitCall{Device: s.device, Call: call, SessionEpoch: s.epoch, ToolUseId: uuid.NewString()})
	if err != nil {
		return err
	}
	index := update.GetResult().GetProjectContext().GetMemoryIndex()
	if index.GetOutcome() != pb.ProjectContextResult_MemoryIndex_OUTCOME_READ {
		return s.stream(t, "memory index read failed: "+update.String(), s.w.opts.StreamDelay, plainText)
	}
	return s.stream(t, "memory index: "+string(index.GetContent()), s.w.opts.StreamDelay, plainText)
}

func (s *session) publishContext(ephemeral bool) {
	if !ephemeral {
		s.contextKnown = true
	}
	s.events = append(s.events, &pb.PublishEvents_Event{Kind: pb.SessionEvent_KIND_CONTEXT, Ephemeral: ephemeral, Json: jsonString(object{
		"used_tokens": s.usedTokens, "max_tokens": contextWindow, "compact_at_tokens": 967_000, "model": s.model, "selected_model": s.totalUsage.Selection,
	})})
}

func (s *session) notice(subtype string, fields object, ephemeral bool) {
	fields["type"], fields["uuid"], fields["session_id"] = "system", uuid.NewString(), s.sdkID
	if subtype == "" {
		fields["type"] = "rate_limit_event"
	} else {
		fields["subtype"] = subtype
	}
	message := sdkMessage{pb.SessionEvent_KIND_SDK_NOTICE, fields}
	event := message.writtenAt(s.w.opts.Clock.Now()).event()
	event.Ephemeral = ephemeral
	s.events = append(s.events, event)
}

func (s *session) startCompact() error {
	s.notice("status", object{"status": "compacting"}, true)
	return s.flush()
}

func (s *session) finishCompact(t *turn) error {
	clk := s.w.opts.NoticeClock
	if err := s.waitTimer(t, clk.After(2*time.Second)); err != nil {
		return err
	}
	s.notice("status", object{"status": nil, "compact_result": "success"}, true)
	return s.flush()
}

func (s *session) compact(t *turn, auto bool) error {
	trigger := "manual"
	if auto {
		trigger = "auto"
		if err := s.stream(t, "Starting the reply.", s.w.opts.StreamDelay, plainText); err != nil {
			return err
		}
		if err := s.startCompact(); err != nil {
			return err
		}
		if err := s.finishCompact(t); err != nil {
			return err
		}
	}
	before := s.usedTokens
	s.usedTokens /= 5
	metadata := object{
		"trigger": trigger, "pre_tokens": before, "post_tokens": s.usedTokens,
		"cumulative_dropped_tokens": before - s.usedTokens, "duration_ms": int64(2000),
	}
	s.notice("compact_boundary", object{"logical_parent_uuid": s.parent, "compact_metadata": metadata}, false)
	s.publishContext(false)
	const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\nThe user and assistant exchanged messages."
	var content any = summary
	if auto {
		content = []object{textBlock(summary)}
	}
	m := sdkUserMessage(s.sdkID, uuid.NewString(), content, "", true)
	if !auto {
		m.payload["isReplay"] = false
	}
	if err := s.record(m); err != nil {
		return err
	}
	if auto {
		return s.stream(t, "Continuing the reply.", s.w.opts.StreamDelay, plainText)
	}
	stdout := sdkUser(s.sdkID, uuid.NewString(), "<local-command-stdout>Compacted </local-command-stdout>", "")
	stdout.payload["isReplay"] = true
	return s.record(stdout)
}

func (s *session) retries(t *turn, arg string) error {
	n := 3
	if arg != "" {
		var err error
		n, err = strconv.Atoi(arg)
		if err != nil || n < 1 || n > 10 {
			return errors.New("/fake retry takes 1 to 10 attempts")
		}
	}
	for i := 1; i <= n; i++ {
		s.notice("api_retry", object{"attempt": i, "max_retries": 10, "error_status": 529, "error": "overloaded", "retry_delay_ms": 1000}, true)
		if err := s.flush(); err != nil {
			return err
		}
		if err := s.waitTimer(t, s.w.opts.NoticeClock.After(time.Second)); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) syntheticError(t *turn, code, stop, text string) error {
	m := sdkAssistant(s.sdkID, uuid.NewString(), "msg_"+uuid.NewString(), "<synthetic>", textBlock(text))
	m.payload["error"] = code
	msg := m.payload["message"].(object)
	msg["stop_reason"], msg["usage"] = stop, messageUsage(0, 0)
	t.errorStop, t.text = stop, text
	return s.record(m)
}

func (s *session) limit(t *turn, warning bool) error {
	name, status, u := "five_hour", "rejected", 1.0
	if warning {
		name, status, u = "seven_day", "allowed_warning", 0.9
	}
	resets := s.w.opts.NoticeClock.Now().Add(time.Hour).Unix()
	info := object{"status": status, "rateLimitType": name, "resetsAt": resets, "isUsingOverage": false,
		"unifiedWindows": object{name: object{"status": status, "utilization": u, "resetsAt": resets}}}
	if warning {
		info["surpassedThreshold"], info["utilization"] = u, u
	}
	s.notice("", object{"rate_limit_info": info}, false)
	windowStatus := pb.ProviderUsage_Window_STATUS_REJECTED
	if warning {
		windowStatus = pb.ProviderUsage_Window_STATUS_ALLOWED_WARNING
	}
	t.usage = &pb.ProviderUsage{Windows: []*pb.ProviderUsage_Window{{Name: name, Status: windowStatus, Utilization: u, ResetsAtUnixMs: resets * 1000}}}
	if warning {
		return s.stream(t, "Continuing the reply.", s.w.opts.StreamDelay, plainText)
	}
	return s.syntheticError(t, "rate_limit", "stop_sequence", "You've hit your 5-hour limit")
}

func (s *session) refusal(t *turn, mode string) error {
	partial := func() error {
		return s.stream(t, "I started to answer", s.w.opts.StreamDelay, plainText)
	}
	if err := partial(); err != nil {
		return err
	}
	s.notice("informational", object{"level": "notice", "content": s.model + "'s safeguards stopped the response above."}, false)
	note := sdkUserMessage(s.sdkID, uuid.NewString(), []object{textBlock("Your response above was stopped by a safety classifier. The rest of it was withheld.")}, "", true)
	note.payload["refused_message_id"] = t.messageIDs[len(t.messageIDs)-1]
	if err := s.record(note); err != nil {
		return err
	}
	if mode != "" {
		if err := partial(); err != nil {
			return err
		}
		fields := object{
			"original_model": s.model, "request_id": "req_" + uuid.NewString(),
			"api_refusal_category": "cyber", "api_refusal_explanation": "scripted refusal",
			"refused_user_message_uuid": t.userMessageID, "content": "",
		}
		if mode == "fallback" {
			for _, target := range s.offeredModels {
				if target.ModelId == s.model {
					continue
				}
				fields["trigger"], fields["direction"], fields["scope"] = "refusal", "retry", "session"
				fields["fallback_model"], fields["retracted_message_uuids"] = target.ModelId, []string{s.parent}
				fields["content"] = s.model + " declined this request. Continuing with " + target.ModelId + "."
				s.notice("model_refusal_fallback", fields, false)
				s.model = target.ModelId
				return s.stream(t, "Continuing the reply.", s.w.opts.StreamDelay, plainText)
			}
		}
		s.notice("model_refusal_no_fallback", fields, false)
		return s.syntheticError(t, "invalid_request", "refusal", s.model+" declined this request.")
	}
	return s.stream(t, "Continuing the reply.", s.w.opts.StreamDelay, plainText)
}
