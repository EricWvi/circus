package fakeworker

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/google/uuid"
)

const codexRolloutSubpath = "codex-rollout"

var errCodexThreadLost = errors.New("The Codex rollout is missing from the worker and transcript store.")

type codexRolloutKey struct{ provider, thread string }

type codexRolloutLine struct {
	ThreadID string `json:"thread_id"`
	Sequence uint64 `json:"sequence"`
	Type     string `json:"type"`
	Text     string `json:"text"`
}

func (s *session) startCodexThread(id string) error {
	s.codexThreadID = id
	if id == "" {
		s.codexThreadID = uuid.NewString()
		if _, err := s.request(wc.Patch(s.id, s.epoch, &pb.PatchSessionState{CodexThreadId: &s.codexThreadID})); err != nil {
			return err
		}
	} else if err := s.loadCodexRollout(); err != nil {
		return err
	}
	s.saveLocalCodexRollout()
	return nil
}

func (s *session) saveLocalCodexRollout() {
	s.w.mu.Lock()
	s.w.codexRollouts[codexRolloutKey{s.providerID, s.codexThreadID}] = s.codexRollout
	s.w.mu.Unlock()
}

func (s *session) loadCodexRollout() error {
	s.w.mu.Lock()
	local, exists := s.w.codexRollouts[codexRolloutKey{s.providerID, s.codexThreadID}]
	s.w.mu.Unlock()

	var after uint64
	for {
		r, err := s.request(wc.Load(s.id, s.epoch, codexRolloutSubpath, after, 1<<20))
		if err != nil {
			return err
		}
		page := r.GetTranscriptPage()
		if page == nil {
			return fmt.Errorf("load Codex rollout: %v", r)
		}
		for _, entry := range page.GetEntries() {
			var line codexRolloutLine
			if err := json.Unmarshal([]byte(entry.GetJson()), &line); err != nil {
				return fmt.Errorf("load Codex rollout line: %w", err)
			}
			if line.ThreadID != s.codexThreadID || line.Sequence != uint64(len(s.codexRollout)+1) {
				return fmt.Errorf("unexpected Codex rollout thread or sequence: %v", line)
			}
			s.codexRollout = append(s.codexRollout, entry.GetJson())
			if observe := s.w.opts.TranscriptLoaded; observe != nil {
				observe(s.id, entry)
			}
		}
		if page.GetDone() {
			break
		}
		after = page.GetNextSeq()
	}
	if !exists && len(s.codexRollout) == 0 {
		s.queue(pb.SessionEvent_KIND_ERROR, errorPayload(errCodexThreadLost.Error()))
		return errCodexThreadLost
	}
	// Mirror any local lines the transcript store is missing before adding
	// new ones. A returning worker can also have less history than the store.
	for _, line := range local[min(len(local), len(s.codexRollout)):] {
		if err := s.appendCodexRolloutLine(line); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) appendCodexRollout(kind, content string) error {
	line := codexRolloutLine{ThreadID: s.codexThreadID, Sequence: uint64(len(s.codexRollout) + 1), Type: kind, Text: content}
	if err := s.appendCodexRolloutLine(jsonString(line)); err != nil {
		return err
	}
	s.saveLocalCodexRollout()
	return nil
}

func (s *session) appendCodexRolloutLine(line string) error {
	r, err := s.request(wc.Append(s.id, s.epoch, codexRolloutSubpath, s.appendSeq+1, &pb.TranscriptEntry{Json: line}))
	if err != nil {
		return err
	}
	if r.GetOk() == nil {
		return fmt.Errorf("append Codex rollout: %v", r)
	}
	s.appendSeq++
	s.codexRollout = append(s.codexRollout, line)
	return nil
}

func (s *session) runCodexTurn() error {
	if err := s.takeInputs(); err != nil {
		return err
	}
	if len(s.inputs) == 0 {
		return nil
	}
	in := s.popInput(max(s.nowInput(), 0))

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
	if err := s.appendCodexRollout("input", in.GetText()); err != nil {
		return err
	}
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
	if err := s.appendCodexRollout("result", t.text); err != nil {
		return err
	}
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
		for _, model := range codexModels {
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
