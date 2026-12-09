package fakeworker

import (
	"errors"
	"fmt"
	"slices"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

var errCodexThreadLost = errors.New("The local Codex thread history is missing.")

func (s *session) startCodexThread(id string) error {
	s.codexThreadID = id
	if id != "" {
		return nil
	}
	s.codexThreadID = uuid.NewString()
	_, err := s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{CodexThreadId: &s.codexThreadID}))
	return err
}

func (s *session) runCodexTurn() error {
	if err := s.takeInputs(); err != nil {
		return err
	}
	if len(s.inputs) == 0 {
		return nil
	}
	in := s.popInput(max(s.nowInput(), 0))
	if codexCommand(in) == "codex-thread-lost" {
		s.queue(pb.SessionEvent_KIND_ERROR, errorPayload(errCodexThreadLost.Error()))
		return errCodexThreadLost
	}

	s.localSeq++
	r, err := s.request(wc.Started(s.id, s.epoch, s.localSeq, pb.TurnOrigin_TURN_ORIGIN_INPUT))
	if err != nil {
		return err
	}
	t := &turn{no: r.GetTurn().GetTurnNo(), started: s.w.opts.Clock.Now()}
	if t.no == 0 {
		return fmt.Errorf("Codex STARTED: %v", r)
	}
	s.turnRunning = true
	defer func() { s.turnRunning = false }()
	s.queue(pb.SessionEvent_KIND_TURN_STARTED, turnStartedPayload(t.no, "input"))

	turnID := uuid.NewString()
	outcome := pb.TurnOutcome_TURN_OUTCOME_COMPLETED
	messages := []string{}
	remote := s.codexDeviceID != ""

	for {
		if err := s.deliverCodexInput(in); err != nil {
			return err
		}
		if remote {
			remote = false
			if err := s.exerciseCodexTunnel(); err != nil {
				if s.ctx.Err() != nil {
					return err
				}
				return s.finishCodexTurn(t, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED, []string{err.Error()})
			}
		}
		t.inputTokens += tokens(in.GetText())
		if codexCommand(in) == "codex-error" {
			const failure = "scripted Codex error"
			s.queue(pb.SessionEvent_KIND_CODEX_ERROR, object{
				"threadId": s.codexThreadID, "turnId": turnID, "willRetry": false,
				"error": object{"message": failure, "codexErrorInfo": nil, "additionalDetails": nil},
			})
			outcome, messages = pb.TurnOutcome_TURN_OUTCOME_ERROR, []string{failure}
			break
		}
		if err := s.wait(t, s.w.opts.StreamDelay); err != nil {
			if !isAbort(err) {
				return err
			}
			outcome = pb.TurnOutcome_TURN_OUTCOME_STOPPED
			break
		}
		if len(s.inputs) == 0 {
			t.text = quote(in.GetText())
			s.codexItems(turnID, t.text)
			break
		}
		in = s.popInput(0)
	}
	return s.finishCodexTurn(t, outcome, messages)
}

func codexCommand(in *input) string {
	if in.GetKind() == pb.SessionReply_Inputs_Input_KIND_NOTE {
		return ""
	}
	command, _ := fakeCommand(in.GetText())
	return command
}

func (s *session) deliverCodexInput(in *input) error {
	s.selectInput(in)
	id := in.GetInputId()
	note, synthetic := inputNote(in)
	event := s.stamp(sdkUserMessage(s.id, id, in.GetText(), note, synthetic)).event()
	s.events = append(s.events, event)
	if err := s.flush(); err != nil {
		return err
	}
	// The fake's userMessage item has completed once its view is published.
	_, err := s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{
		Persisted: &pb.ReportTurn_Persisted{InputIds: []string{id}},
	}))
	if err == nil {
		delete(s.seen, id)
		delete(s.silent, id)
	}
	return err
}

func (s *session) codexItems(turnID, reply string) {
	const command = "pwd"
	commandID := uuid.NewString()
	s.codexDelta("item/commandExecution/outputDelta", turnID, commandID, s.cwd+"\n")
	s.queue(pb.SessionEvent_KIND_CODEX_ITEM, object{
		"type": "commandExecution", "id": commandID, "command": command, "cwd": s.cwd,
		"pluginId": nil, "scriptPath": nil, "processId": nil, "source": "agent", "status": "completed",
		"commandActions":   []object{{"type": "unknown", "command": command}},
		"aggregatedOutput": s.cwd + "\n", "exitCode": 0, "durationMs": 1,
	})
	s.queue(pb.SessionEvent_KIND_CODEX_ITEM, object{
		"type": "fileChange", "id": uuid.NewString(), "status": "completed",
		"changes": []object{{"path": "codex.txt", "kind": object{"type": "add"}, "diff": "+hello from Codex\n"}},
	})
	messageID := uuid.NewString()
	s.codexDelta("item/agentMessage/delta", turnID, messageID, reply)
	s.queue(pb.SessionEvent_KIND_CODEX_ITEM, object{
		"type": "agentMessage", "id": messageID, "text": reply, "phase": "final_answer",
		"moderation": nil, "memoryCitation": nil, "delivery": nil, "questions": nil,
	})
}

func (s *session) codexDelta(method, turnID, itemID, delta string) {
	s.events = append(s.events, &pb.PublishEvents_Event{
		Kind: pb.SessionEvent_KIND_CODEX_DELTA, Ephemeral: true,
		Json: jsonString(object{"method": method, "params": object{
			"threadId": s.codexThreadID, "turnId": turnID, "itemId": itemID, "delta": delta,
		}}),
	})
}

func (s *session) finishCodexTurn(t *turn, outcome pb.TurnOutcome, messages []string) error {
	duration := s.w.opts.Clock.Now().Sub(t.started).Milliseconds()
	usage := object{"input_tokens": t.inputTokens, "output_tokens": tokens(t.text),
		"cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
	s.queue(pb.SessionEvent_KIND_RESULT, object{
		"result": t.text, "is_error": outcome == pb.TurnOutcome_TURN_OUTCOME_ERROR,
		"errors": messages, "duration_ms": duration, "usage": usage,
	})
	if err := s.flush(); err != nil {
		return err
	}

	req := wc.Ended(s.id, s.epoch, s.localSeq, outcome, nil)
	report := req.GetReportTurn()
	report.CodexEnvironmentDisconnected = s.codexDeviceID != "" && outcome == pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED
	usage["duration_ms"] = duration
	report.UsageJson = jsonString(usage)
	if s.fast {
		report.Fast = &pb.FastState{State: pb.FastState_STATE_OFF, Reason: "model_unsupported"}
		for _, model := range codexModels.GetModels() {
			if model.GetModelId() == s.model && slices.Contains(model.GetServiceTiers(), "priority") {
				report.Fast = &pb.FastState{State: pb.FastState_STATE_ON}
				break
			}
		}
	}
	r, err := s.request(req)
	if err != nil {
		return err
	}
	if r.GetTurn().GetTurnNo() != t.no {
		return fmt.Errorf("Codex ENDED: %v", r)
	}
	if s.storageFull {
		return errStorageFull
	}
	return nil
}
