package sqlite

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/prompts"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

var busyAgent = `s.state NOT IN ('read_only', 'broken') AND (s.state IN ('running', 'queued')
	OR EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id = s.session_id
		AND (i.state = 'taken' OR (i.state = 'pending' AND ` + startsTurn + `))))`

func (o *ops) checkAgentCapacity(ctx context.Context, parentID string) error {
	n, err := o.count(ctx, `SELECT COUNT(*) FROM sessions s WHERE s.parent_session_id = ?
		AND s.deleting = 0 AND (`+busyAgent+`)`, parentID)
	if err == nil && n >= store.MaxBusyAgents {
		return &store.LimitError{What: store.LimitBusyAgents, Max: store.MaxBusyAgents, Count: n}
	}
	return err
}

// agentSessionSQL reads an agent session by its parent and name.
var agentSessionSQL = fixedSQL(`SELECT ` + sessionCols + ` FROM sessions
	WHERE parent_session_id = ? AND name = ? AND deleting = 0`)

func (o *ops) GetAgentSession(ctx context.Context, parentID, name string, now int64) (store.Session, error) {
	return scanSession(o.q.QueryRow(ctx, agentSessionSQL, now, parentID, name))
}

// projectNamedSessionSQL reads a session by its project and name.
var projectNamedSessionSQL = fixedSQL(`SELECT ` + sessionCols + ` FROM sessions
	WHERE project_id = ?2 AND name = ?3 AND draft = 0`)

func (o *ops) GetProjectNamedSession(ctx context.Context, project, name string, now int64) (store.Session, error) {
	return scanSession(o.q.QueryRow(ctx, projectNamedSessionSQL, now, project, name))
}

func (o *ops) SendAgentInput(ctx context.Context, agent store.Session, sender string, in store.Input, first bool) (store.InputSubmitted, error) {
	if err := checkInput(in); err != nil {
		return store.InputSubmitted{}, err
	}
	var out store.InputSubmitted
	err := o.unit(ctx, func(tx *ops) error {
		current, err := tx.GetSession(ctx, agent.ID, in.CreatedAt)
		if err != nil {
			return err
		}
		if current.ParentSessionID == "" {
			return store.ErrInvalid
		}
		if current.State == store.SessionReadOnly {
			return store.ErrReadOnly
		}
		if !first && current.State == store.SessionIdle {
			var busy bool
			if err := tx.q.QueryRow(ctx, `SELECT `+busyAgent+` FROM sessions s WHERE s.session_id = ?`, current.ID).Scan(&busy); err != nil {
				return mapErr(err)
			}
			if !busy {
				if err := tx.checkAgentCapacity(ctx, current.ParentSessionID); err != nil {
					return err
				}
			}
		}
		if in.Priority == store.InputNow {
			if _, err := tx.exec(ctx, `UPDATE sessions SET agent_silent_turn = COALESCE((
				SELECT MAX(turn_no) FROM session_turns WHERE session_id = ?1 AND ended_at IS NULL), agent_silent_turn)
				WHERE session_id = ?1`, current.ID); err != nil {
				return err
			}
			if _, _, _, err := tx.InterruptSession(ctx, current.ID, in.CreatedAt); err != nil {
				return err
			}
		}
		out, err = tx.submitInput(ctx, in)
		if err != nil || !out.Created {
			return err
		}
		if _, err := tx.exec(ctx, `UPDATE sessions SET agent_start_failure_notified = 0 WHERE session_id = ?`, current.ID); err != nil {
			return err
		}
		payload, err := agentInputPayload(in, sender)
		if err != nil {
			return err
		}
		seqs, err := tx.storeEvents(ctx, current.ID, []store.EventInput{{
			Kind: store.EventKindInputAccepted, At: in.CreatedAt, Payload: payload,
		}}, store.DefaultMaxViewBytes)
		if err != nil {
			return err
		}
		out.Input.EventSeq = seqs[0]
		_, err = tx.exec(ctx, `UPDATE session_inputs SET event_seq = ? WHERE input_id = ?`, seqs[0], in.InputID)
		return err
	})
	return out, err
}

func agentInputPayload(in store.Input, sender string) ([]byte, error) {
	event := struct {
		InputID       string              `json:"input_id"`
		ClientMsgID   string              `json:"client_msg_id"`
		Priority      store.InputPriority `json:"priority"`
		Text          string              `json:"text"`
		Sender        string              `json:"sender"`
		TextTruncated bool                `json:"text_truncated,omitempty"`
	}{InputID: in.InputID, Priority: in.Priority, Text: in.Text, Sender: sender}
	payload, err := json.Marshal(event)
	if err != nil || len(payload) <= store.MaxEventPayloadBytes {
		return payload, err
	}
	const marker = "\n[truncated]"
	event.Text, event.TextTruncated = marker, true
	payload, err = json.Marshal(event)
	if err != nil {
		return nil, err
	}
	budget := store.MaxEventPayloadBytes - len(payload)
	// Encoding a longer prefix never reduces its JSON size. Align the final
	// cut to a rune boundary, including when escaping consumes the budget.
	text := strings.ToValidUTF8(in.Text, "�")
	lo, hi := 0, len(text)
	for lo < hi {
		mid := lo + (hi-lo+1)/2
		cut := mid
		for cut < len(text) && !utf8.RuneStart(text[cut]) {
			cut--
		}
		encoded, err := json.Marshal(text[:cut])
		if err != nil {
			return nil, err
		}
		if len(encoded)-2 > budget {
			hi = mid - 1
		} else {
			lo = mid
		}
	}
	for lo < len(text) && !utf8.RuneStart(text[lo]) {
		lo--
	}
	event.Text = text[:lo] + marker
	return json.Marshal(event)
}

func (o *ops) ShutdownAgent(ctx context.Context, agent store.Session, now int64) (int64, error) {
	var seq int64
	err := o.unit(ctx, func(tx *ops) error {
		n, err := tx.exec(ctx, `UPDATE sessions SET state = 'read_only', agent_shutdown_at = ?1, updated_at = ?1,
			interrupt_turn_no = MAX(interrupt_turn_no, turn_count)
			WHERE session_id = ?2 AND parent_session_id IS NOT NULL AND agent_shutdown_at = 0 AND deleting = 0`, now, agent.ID)
		if err != nil || n == 0 {
			return err
		}
		if _, err := tx.exec(ctx, `DELETE FROM session_inputs WHERE session_id = ? AND state <> 'persisted'`, agent.ID); err != nil {
			return err
		}
		seqs, err := tx.storeEvents(ctx, agent.ID, []store.EventInput{{
			Kind: "SESSION_STATE", At: now, Boundary: true, Payload: []byte(`{"state":"read_only","reason":"shutdown"}`),
		}}, store.DefaultMaxViewBytes)
		if err == nil {
			seq = seqs[0]
		}
		return err
	})
	return seq, err
}

// RecordAgentStartFailure claims one notification across lease retries.
// A new agent input or a started turn clears the claim. Negative epochs
// distinguish launch notifications from normal turn IDs.
func (o *ops) RecordAgentStartFailure(ctx context.Context, agent store.Session, epoch, now int64) (bool, error) {
	if agent.Deleting || agent.AgentInfo.ShutdownAt != 0 {
		return false, nil
	}
	var inserted bool
	err := o.unit(ctx, func(tx *ops) error {
		var problem string
		err := mapErr(tx.q.QueryRow(ctx, `UPDATE sessions SET agent_start_failure_notified = 1
			WHERE session_id = ?1 AND parent_session_id IS NOT NULL AND deleting = 0 AND agent_shutdown_at = 0
			AND agent_start_failure_notified = 0 AND agent_turn_error <> ''
			AND NOT EXISTS (SELECT 1 FROM session_turns WHERE session_id = ?1 AND epoch = ?2)
			RETURNING agent_turn_error`, agent.ID, epoch).Scan(&problem))
		if isNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		inserted, err = tx.agentNote(ctx, agent, "start_failed", problem, nil, -epoch, now)
		return err
	})
	return inserted, err
}

func agentNoteID(agentID string, turn int64) string {
	return uuid.NewSHA1(uuid.NameSpaceOID, fmt.Appendf(nil, "agent-note-%s-%d", agentID, turn)).String()
}

func (o *ops) agentNote(ctx context.Context, agent store.Session, status, result string, fast *store.FastState, turn, at int64) (bool, error) {
	parent, err := o.getSession(ctx, agent.ParentSessionID, at)
	if isNotFound(err) || (err == nil && (parent.Deleting || parent.State == store.SessionReadOnly)) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	id := agentNoteID(agent.ID, turn)
	submitted, err := o.submitInput(ctx, store.Input{InputID: id, ClientMsgID: id, SessionID: parent.ID, CreatedAt: at,
		Kind: store.InputNote, Note: "agent_stopped", Text: agentNotification(agent.Name, status, result, agent.Speed, fast),
		Priority: store.InputNormal})
	if err != nil || !submitted.Created {
		return false, err
	}
	return parent.ArchivedAt == 0, o.foldAgentNotes(ctx, parent.ID, id)
}

// agentNotification is the agent_stopped note of a turn or launch outcome.
func agentNotification(name, status, result, requested string, actual *store.FastState) string {
	if actual != nil && actual.State != requested {
		return prompts.AgentNotification(name, status, result, actual.State, actual.Reason)
	}
	return prompts.AgentNotification(name, status, result, "", "")
}

func (o *ops) foldAgentNotes(ctx context.Context, parentID, newID string) error {
	var excess int
	if err := o.q.QueryRow(ctx, `SELECT MAX(0, COUNT(*) - 256) FROM session_inputs
		WHERE session_id = ? AND note = 'agent_stopped' AND state = 'pending'`, parentID).Scan(&excess); err != nil {
		return mapErr(err)
	}
	if excess == 0 {
		return nil
	}
	type note struct{ id, text string }
	rows, err := o.q.QueryContext(ctx, `SELECT input_id, text FROM session_inputs
		WHERE session_id = ? AND note = 'agent_stopped' AND state = 'pending' AND input_id <> ?
		ORDER BY (substr(text, 1, ?) = ?) DESC, created_at, input_id LIMIT ?`,
		parentID, newID, len(prompts.AgentsDroppedPrefix), prompts.AgentsDroppedPrefix, excess+1)
	if err != nil {
		return mapErr(err)
	}
	notes, err := collect(rows, func(s scanner) (note, error) {
		var n note
		err := s.Scan(&n.id, &n.text)
		return n, mapErr(err)
	})
	if err != nil || len(notes) == 0 {
		return err
	}
	var lines []string
	for _, n := range notes {
		if summary, ok := strings.CutPrefix(n.text, prompts.AgentsDroppedPrefix); ok {
			lines = append(lines, strings.Split(strings.TrimSuffix(summary, "\n"), "\n")...)
		} else {
			lines = append(lines, prompts.AgentDroppedLine(n.text))
		}
	}
	// Keep the latest dropped names and outcomes if even the summary fills.
	if len(lines) > 128 {
		lines = append([]string{prompts.AgentsDroppedOmitted}, lines[len(lines)-127:]...)
	}
	if _, err := o.exec(ctx, `UPDATE session_inputs SET text = ? WHERE input_id = ?`,
		prompts.AgentsDropped(lines), notes[0].id); err != nil {
		return err
	}
	for _, n := range notes[1:] {
		if _, err := o.exec(ctx, `DELETE FROM session_inputs WHERE input_id = ?`, n.id); err != nil {
			return err
		}
	}
	return nil
}

// captureAgentResult keeps the last bounded result separately from the
// disposable view payload so a full view cannot erase the stop notification.
// An ERROR of a step (something failed inside a turn that went on) is not
// the turn's problem: the notification never names it.
func (o *ops) captureAgentResult(ctx context.Context, sessionID string, events []store.EventInput) error {
	var result, problem *string
	for _, event := range events {
		switch event.Kind {
		case "RESULT", "ERROR":
		default:
			continue
		}
		var data struct {
			Result  string   `json:"result"`
			Message string   `json:"message"`
			Scope   string   `json:"scope"`
			Errors  []string `json:"errors"`
		}
		if json.Unmarshal(event.Payload, &data) != nil || event.Kind == "ERROR" && data.Scope == "step" {
			continue
		}
		if event.Kind == "RESULT" {
			if data.Result != "" {
				result = new(prompts.AgentResult(data.Result))
			}
			if message := strings.Join(data.Errors, "\n"); message != "" {
				problem = new(prompts.AgentResult(message))
			}
		} else if data.Message != "" {
			problem = new(prompts.AgentResult(data.Message))
		}
	}
	if result == nil && problem == nil {
		return nil
	}
	_, err := o.exec(ctx, `UPDATE sessions SET agent_turn_result = COALESCE(?, agent_turn_result),
		agent_turn_error = COALESCE(?, agent_turn_error)
		WHERE session_id = ? AND parent_session_id IS NOT NULL`, result, problem, sessionID)
	return err
}

func (o *ops) noteAgentTurn(ctx context.Context, sessionID string, turn, at int64, outcome store.TurnOutcome, fast *store.FastState) (bool, error) {
	var agent store.Session
	var silentTurn int64
	var result, problem string
	err := o.q.QueryRow(ctx, `SELECT name, COALESCE(parent_session_id, ''), agent_silent_turn, agent_shutdown_at,
		initial_speed, agent_turn_result, agent_turn_error FROM sessions WHERE session_id = ?`,
		sessionID).Scan(&agent.Name, &agent.ParentSessionID, &silentTurn, &agent.AgentInfo.ShutdownAt, &agent.Speed, &result, &problem)
	if err != nil || agent.ParentSessionID == "" ||
		(silentTurn == turn && (outcome == store.TurnStopped || outcome == store.TurnInterrupted)) || agent.AgentInfo.ShutdownAt != 0 {
		return false, mapErr(err)
	}
	agent.ID = sessionID
	if outcome == store.TurnError && problem != "" {
		result = problem
	}
	return o.agentNote(ctx, agent, string(outcome), result, fast, turn, at)
}

func (o *ops) AgentTurnRange(ctx context.Context, sessionID string, turn int64) (int64, int64, store.TurnOutcome, error) {
	var start, end int64
	var outcome string
	err := o.q.QueryRow(ctx, `SELECT t.agent_first_event_seq,
		CASE WHEN t.ended_at IS NULL THEN s.last_event_seq ELSE t.agent_last_event_seq END,
		COALESCE(t.outcome, '')
		FROM sessions s JOIN session_turns t ON t.session_id = s.session_id
		WHERE s.session_id = ? AND t.turn_no = ? AND s.deleting = 0`,
		sessionID, turn).Scan(&start, &end, &outcome)
	err = mapErr(err)
	if isNotFound(err) || (err == nil && end == 0) {
		// Detailed turn records have a shorter retention window than the view.
		// Older main turns may also predate the recorded sequence range.
		viewErr := mapErr(o.q.QueryRow(ctx, `WITH boundaries AS (
			SELECT seq, CAST(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.turn_no') END AS INTEGER) AS no
			FROM session_events WHERE session_id = ?1 AND kind = 'TURN_STARTED'
		) SELECT b.seq - 1, COALESCE((SELECT MIN(seq) - 1 FROM boundaries WHERE no > ?2), s.last_event_seq)
		FROM boundaries b JOIN sessions s ON s.session_id = ?1 WHERE b.no = ?2 AND s.deleting = 0`, sessionID, turn).
			Scan(&start, &end))
		if err != nil || !isNotFound(viewErr) {
			err = viewErr
		}
	}
	return start, end, store.TurnOutcome(outcome), err
}
