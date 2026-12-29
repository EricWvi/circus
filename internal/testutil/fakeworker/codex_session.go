package fakeworker

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/questions"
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
		s.queue(pb.SessionEvent_KIND_ERROR, errorPayload(errCodexThreadLost.Error(), errorScopeStart))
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

type codexTurnSettings struct {
	model, effort, permissionMode string
	speed                         string
}

func (s *session) runCodexTurn() error {
	if err := s.takeInputs(); err != nil {
		return err
	}
	if len(s.inputs) == 0 {
		return nil
	}
	in := s.popInput(max(s.nowInput(), 0))
	s.selectInput(in)
	settings := codexTurnSettings{s.model, s.effort, s.permissionMode, s.speed}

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
		if err := s.bindRetry(in); err != nil {
			return err
		}
		if err := s.deliverCodexInput(in); err != nil {
			return err
		}
		if remote {
			remote = false
			if err := s.exerciseCodexTunnel(); err != nil {
				if s.ctx.Err() != nil {
					return err
				}
				return s.finishCodexTurn(t, settings, pb.TurnOutcome_TURN_OUTCOME_INTERRUPTED, []string{err.Error()})
			}
		}
		t.inputTokens += tokens(in.GetText())
		command, arg := codexCommand(in)
		if command == "codex-error" {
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
			switch {
			case in.GetKind() == pb.SessionReply_Inputs_Input_KIND_APPROVAL:
				t.text, err = s.codexRetry(in.GetText(), t.no)
			case command == "approve" && settings.permissionMode == "ask":
				t.text, err = s.codexApproval(arg)
			case (command == "ask" || command == "ask-async") && !s.isAgent:
				t.text, err = s.codexQuestion(command == "ask-async")
			case command == "agent":
				t.text, err = s.agentScriptReply(arg)
			case command == "codex-settings":
				t.text = jsonString(object{"model": settings.model, "effort": settings.effort,
					"permission_mode": settings.permissionMode, "speed": settings.speed})
			default:
				t.text = quote(in.GetText())
			}
			if err != nil {
				return err
			}
			s.codexItems(turnID, t.text, settings.permissionMode == "auto-review")
			break
		}
		in = s.popInput(0)
	}
	return s.finishCodexTurn(t, settings, outcome, messages)
}

func codexCommand(in *input) (string, string) {
	if in.GetKind() != pb.SessionReply_Inputs_Input_KIND_USER {
		return "", ""
	}
	return fakeCommand(in.GetText())
}

const codexApprovalTool = "commandExecution"

func (s *session) codexApprovalDevice() string {
	if s.codexDeviceID != "" {
		return s.device
	}
	return ""
}

func (s *session) codexApproval(command string) (string, error) {
	if strings.TrimSpace(command) == "" {
		return "", errors.New("/fake approve requires a command")
	}
	s.rememberApproval(command)
	r, err := s.request(wc.Op(s.id, s.epoch, &pb.RequestApproval{
		Tool: codexApprovalTool, Device: s.codexApprovalDevice(), ToolUseId: uuid.NewString(),
		MatchKey: approvalKey(command), Display: approvalDisplay(command), Reason: "Scripted Codex approval required",
	}))
	if err != nil {
		return "", err
	}
	if r.GetApproval().GetApprovalId() == "" {
		return "", fmt.Errorf("Codex approval: %v", r)
	}
	return "I declined the command and asked the user for approval.", nil
}

func (s *session) codexRetry(text string, turnNo uint64) (string, error) {
	prefix := "The user approved this command once: "
	device := s.codexApprovalDevice()
	if device != "" {
		prefix = fmt.Sprintf("The user approved this command on device %q once: ", device)
	}
	display, ok := strings.CutPrefix(text, prefix)
	command, suffix := strings.CutSuffix(display, "\nRetry it now.")
	if !ok || !suffix {
		return quote(text), nil
	}
	if full := s.longApprovals[command]; full != "" {
		command = full
	}
	r, err := s.request(wc.Op(s.id, s.epoch, &pb.ConsumeGrant{
		TurnNo: turnNo, Tool: codexApprovalTool, Device: device, ToolUseId: uuid.NewString(), MatchKey: approvalKey(command),
	}))
	if err != nil {
		return "", err
	}
	if !r.GetGrant().GetAllowed() {
		return "The Codex command grant was unavailable.", nil
	}
	return "Ran the approved command: " + command, nil
}

func (s *session) codexQuestion(async bool) (string, error) {
	const display = "Which color should the button be?"
	tool, itemID := questions.CodexTool, uuid.NewString()
	if async {
		tool = questions.CodexAsyncTool
	}
	id := func(index int, name string) string {
		if async {
			return jsonString([]any{tool, itemID, index})
		}
		return name
	}
	input := jsonString(object{"questions": []object{
		{"id": id(0, "color"), "header": "Color", "question": display, "isOther": true, "isSecret": false,
			"options": []object{{"label": "Red", "description": "A warm color"}, {"label": "Blue", "description": "A cool color"}}},
		{"id": id(1, "title"), "header": "Title", "question": "What title should appear?", "isOther": async, "isSecret": false, "options": nil},
	}})
	r, err := s.request(wc.Op(s.id, s.epoch, &pb.RequestApproval{
		Kind: pb.ApprovalKind_APPROVAL_KIND_QUESTION, Tool: tool, ToolUseId: itemID,
		Display: display, InputJson: input,
	}))
	if err != nil {
		return "", err
	}
	if r.GetApproval().GetApprovalId() == "" {
		return "", fmt.Errorf("Codex question: %v", r)
	}
	return "I asked the user two questions.", nil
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

func (s *session) codexItems(turnID, reply string, autoReview bool) {
	const command = "pwd"
	commandID := uuid.NewString()
	if autoReview {
		s.codexReview(turnID, commandID, command)
	}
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

func (s *session) codexReview(turnID, itemID, command string) {
	reviewID := uuid.NewString()
	now := s.w.opts.Clock.Now().UnixMilli()
	for _, status := range []string{"inProgress", "approved"} {
		params := object{
			"threadId": s.codexThreadID, "turnId": turnID, "reviewId": reviewID, "targetItemId": itemID,
			"startedAtMs": now, "action": object{"type": "command", "source": "shell", "command": command, "cwd": s.cwd},
		}
		review := object{"status": status, "riskLevel": nil, "userAuthorization": nil, "rationale": nil}
		params["review"] = review
		method := "item/autoApprovalReview/started"
		if status == "approved" {
			method = "item/autoApprovalReview/completed"
			params["completedAtMs"], params["decisionSource"] = now, "agent"
			review["riskLevel"], review["userAuthorization"], review["rationale"] = "low", "high", "Scripted approval"
		}
		s.queue(pb.SessionEvent_KIND_CODEX_REVIEW, object{"method": method, "params": params})
	}
}

func (s *session) codexDelta(method, turnID, itemID, delta string) {
	s.events = append(s.events, &pb.PublishEvents_Event{
		Kind: pb.SessionEvent_KIND_CODEX_DELTA, Ephemeral: true,
		Json: jsonString(object{"method": method, "params": object{
			"threadId": s.codexThreadID, "turnId": turnID, "itemId": itemID, "delta": delta,
		}}),
	})
}

func (s *session) finishCodexTurn(t *turn, settings codexTurnSettings, outcome pb.TurnOutcome, messages []string) error {
	if err := s.appendCodexRollout("result", t.text); err != nil {
		return err
	}
	duration := s.w.opts.Clock.Now().Sub(t.started).Milliseconds()
	usage := object{"input_tokens": t.inputTokens, "output_tokens": tokens(t.text),
		"cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
	s.queue(pb.SessionEvent_KIND_CONTEXT, object{
		"used_tokens": t.inputTokens + tokens(t.text), "max_tokens": contextWindow,
		"model": settings.model, "selected_model": settings.model,
	})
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
	if s.isAgent && settings.speed != "standard" {
		report.Speed = &pb.FastState{State: "standard", Reason: "model_unsupported"}
		for _, model := range codexModels {
			if outcome != pb.TurnOutcome_TURN_OUTCOME_ERROR && model.GetModelId() == settings.model && slices.Contains(model.GetSupportedSpeeds(), settings.speed) {
				report.Speed = &pb.FastState{State: settings.speed}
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
