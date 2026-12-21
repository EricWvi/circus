package sqlite

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/EricWvi/circus/internal/prompts"
	"github.com/EricWvi/circus/internal/store"
)

// Inputs.

const inputFields = `input_id, session_id, client_msg_id, kind, text, priority, state, taken_epoch,
	created_at, taken_at, persisted_at, event_seq, note, deferred, attachment_ids`

const inputCols = inputFields + `, model, effort, speed`
const deliveryCols = inputFields + `, coalesce(pending_model, model), coalesce(pending_effort, effort), speed`

func scanInput(s scanner) (store.Input, error) {
	var in store.Input
	var kind, priority, state, ids string
	err := s.Scan(&in.InputID, &in.SessionID, &in.ClientMsgID, &kind, nullStr{&in.Text}, &priority, &state,
		nullInt{&in.TakenEpoch}, &in.CreatedAt, nullInt{&in.TakenAt}, nullInt{&in.PersistedAt}, &in.EventSeq, &in.Note, &in.Deferred, &ids, &in.Model, &in.Effort, &in.Speed)
	if ids != "" {
		in.AttachmentIDs = strings.Split(ids, ",")
	}
	in.Kind, in.Priority, in.State = store.InputKind(kind), store.InputPriority(priority), store.InputState(state)
	return in, mapErr(err)
}

// validNote accepts an empty note or a note category.
func validNote(note string) bool {
	if len(note) > store.MaxInputNoteBytes {
		return false
	}
	for i := range len(note) {
		if c := note[i]; !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}

// approvalMsgPrefix prefixes the client message id of an approval's retry
// input.
const approvalMsgPrefix = "approval:"

func sameSelection[T comparable](a, b *T) bool {
	return a == b || a != nil && b != nil && *a == *b
}

func checkInput(in store.Input) error {
	if err := store.CheckID("input id", in.InputID); err != nil {
		return err
	}
	if err := store.CheckID("session id", in.SessionID); err != nil {
		return err
	}
	maxClient := store.MaxIDBytes
	if in.Kind == store.InputApproval || in.Kind == store.InputAnswer {
		maxClient += len(approvalMsgPrefix)
	}
	if err := store.CheckText("client message id", in.ClientMsgID, maxClient, false); err != nil {
		return err
	}
	if in.CreatedAt == 0 {
		return invalid("input needs a creation time")
	}
	if in.Kind != store.InputUser && in.Kind != store.InputApproval && in.Kind != store.InputNote && in.Kind != store.InputAnswer {
		return invalid("unknown input kind %q", in.Kind)
	}
	if (in.Kind == store.InputNote) != (in.Note != "") || !validNote(in.Note) {
		return invalid("a note input, and only a note input, names its category: 1..%d bytes of [a-z0-9_]", store.MaxInputNoteBytes)
	}
	if (in.Model != nil || in.Effort != nil || in.Speed != nil) && in.Kind != store.InputUser {
		return invalid("only user inputs may change session settings")
	}
	if in.Model != nil && !store.ValidModel(*in.Model) {
		return invalid("invalid input model")
	}
	if in.Deferred && in.Kind != store.InputNote {
		return invalid("only a note input may be deferred")
	}
	if in.Priority != store.InputNormal && in.Priority != store.InputNow {
		return invalid("unknown input priority %q", in.Priority)
	}
	limit := store.MaxInputTextBytes
	if in.Note == "peer_message" {
		limit = store.MaxPeerNoteBytes
		if in.Priority != store.InputNormal || in.Deferred {
			return invalid("a peer note must have normal priority and no stored deferral")
		}
	}
	if (in.Text == "" && len(in.AttachmentIDs) == 0) || len(in.Text) > limit {
		return invalid("input text must be 1..%d bytes", limit)
	}
	return nil
}

func (o *ops) SubmitInput(ctx context.Context, in store.Input) (store.InputSubmitted, error) {
	if err := checkInput(in); err != nil {
		return store.InputSubmitted{}, err
	}
	var out store.InputSubmitted
	err := o.unit(ctx, func(tx *ops) error {
		var err error
		out, err = tx.submitInput(ctx, in)
		return err
	})
	return out, err
}

// openInputsSQL counts a session's open inputs, and the ordinary ones.
var openInputsSQL = fixedSQL(`SELECT COUNT(*), COUNT(*) FILTER (WHERE kind <> 'note') FROM session_inputs
	WHERE session_id = ? AND state <> 'persisted' AND (deferred = 0 OR (kind <> 'note' AND state = 'taken'))
	AND note NOT IN ('agent_stopped', 'peer_message')`)

// checkInputCapacity keeps the last ordinary slot available to recover a
// model-blocked queue. While blocked, notes can still use their overflow.
func (o *ops) checkInputCapacity(ctx context.Context, s store.Session, in store.Input) error {
	// Count stopped messages again while in flight. Pending deferred
	// companions must leave room for the input that releases them.
	var open, ordinary int
	if err := o.q.QueryRow(ctx, openInputsSQL, s.ID).Scan(&open, &ordinary); err != nil {
		return mapErr(err)
	}
	if open < store.MaxOpenInputs-1 {
		return nil
	}
	limit := store.MaxOpenInputs
	if in.Kind == store.InputNote {
		limit += store.MaxNoteOverflow
	}
	if s.LeaseProviderID == "" {
		providers, err := o.ListProviders(ctx, s.UserID, in.CreatedAt)
		if err != nil {
			return err
		}
		offers := func(model string) bool {
			return slices.ContainsFunc(providers, func(p store.Provider) bool {
				workers := p.WorkerIDs
				if s.Agent != store.AgentCodex && s.PinnedWorkerID != "" {
					if !slices.Contains(workers, s.PinnedWorkerID) {
						return false
					}
					workers = []string{s.PinnedWorkerID}
				}
				return p.Kind == store.ProviderKind(s.Agent) &&
					p.OffersAny(model, workers)
			})
		}
		if in.Kind == store.InputUser {
			model := s.Model
			if in.Model != nil {
				model = *in.Model
			}
			if !offers(model) {
				return store.ErrModelQueueFull
			}
			if model != s.Model && !offers(s.Model) && ordinary < store.MaxOpenInputs {
				limit += store.MaxNoteOverflow
			}
		} else if !offers(s.Model) {
			limit--
		}
	}
	if open >= limit {
		return &store.LimitError{What: store.LimitPendingInputs, Max: limit, Count: open}
	}
	return nil
}

// Notification eligibility follows the session's current state.
func inputStartsTurn(in store.Input, s store.Session) bool {
	if in.Deferred {
		return false
	}
	switch in.Note {
	case "agent_stopped":
		return s.ArchivedAt == 0
	case "peer_message":
		return !peerNotesHeld(s)
	default:
		return true
	}
}

var peerTurnLimit = fmt.Sprint(store.MaxPeerTurns)

// startsTurn is the SQL equivalent of inputStartsTurn for scheduling queries.
var startsTurn = `(i.deferred = 0 AND CASE i.note
	WHEN 'agent_stopped' THEN s.archived_at = 0
	WHEN 'peer_message' THEN s.archived_at = 0 AND s.peer_turn_count < ` + peerTurnLimit + `
	ELSE 1 END)`

func (o *ops) checkLeaseInputSelection(ctx context.Context, s store.Session, in store.Input) error {
	codex := s.Agent == store.AgentCodex
	if s.LeaseProviderID == "" || (in.Model == nil && in.Effort == nil) {
		return nil
	}
	model, effort := s.Model, s.Effort
	if in.Model != nil {
		model = *in.Model
	}
	if in.Effort != nil {
		effort = *in.Effort
	}
	if (codex || in.Model == nil) && model == s.Model && effort == s.Effort {
		return nil
	}
	// A worker can change assignments while its lease still uses the old provider.
	p, err := o.GetProvider(ctx, s.UserID, s.LeaseProviderID, in.CreatedAt)
	if err != nil {
		return err
	}
	if !p.OffersOn(s.LeaseWorkerID, model, "") {
		return store.ErrModelNotOffered
	}
	if !p.OffersOn(s.LeaseWorkerID, model, effort) {
		return store.ErrEffortNotOffered
	}
	return nil
}

// inputByClientMsgSQL reads an input by its session and client message id.
var inputByClientMsgSQL = fixedSQL(`SELECT ` + inputCols + ` FROM session_inputs
	WHERE session_id = ? AND client_msg_id = ?`)

// insertInputSQL inserts a pending input.
var insertInputSQL = fixedSQL(`INSERT INTO session_inputs (input_id, session_id, client_msg_id, kind, text, priority,
	state, created_at, note, deferred, attachment_ids, model, effort, speed) VALUES (?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`)

// obsoleteKeepaliveSQL marks a session's keepalive attempt obsolete.
var obsoleteKeepaliveSQL = fixedSQL(`UPDATE sessions SET keepalive_attempt_obsolete = 1
	WHERE session_id = ? AND keepalive_attempt_id <> ''`)

// inputActivitySQL records a user input's activity and selections on its session.
var inputActivitySQL = fixedSQL(`UPDATE sessions SET last_activity_at = max(last_activity_at, ?),
	model = coalesce(?, model), effort = coalesce(?, effort) WHERE session_id = ?`)

// setTitleSQL sets an untitled session's title.
var setTitleSQL = fixedSQL(`UPDATE sessions SET title = ? WHERE session_id = ? AND title = ''`)

// inputByIDSQL reads an input by id.
var inputByIDSQL = fixedSQL(`SELECT ` + inputCols + ` FROM session_inputs WHERE input_id = ?`)

// submitInput is SubmitInput inside a unit; in is already checked.
func (o *ops) submitInput(ctx context.Context, in store.Input) (store.InputSubmitted, error) {
	var out store.InputSubmitted
	s, err := o.getSession(ctx, in.SessionID, in.CreatedAt)
	if err != nil {
		return out, err
	}
	if s.Deleting {
		return out, store.ErrNotFound
	}
	if s.State == store.SessionReadOnly {
		return out, store.ErrReadOnly
	}
	if in.Speed != nil && !store.ValidSpeed(s.Agent, *in.Speed) {
		return out, invalid("invalid input speed")
	}
	if in.Effort != nil && !store.ValidAgentEffort(s.Agent, *in.Effort) {
		return out, invalid("invalid input effort")
	}
	old, err := scanInput(o.q.QueryRow(ctx, inputByClientMsgSQL, in.SessionID, in.ClientMsgID))
	switch {
	case err == nil:
		// A persisted input no longer has its text to compare. After the
		// first take, a stop or lease loss can change the delivery hold.
		changedDeferral := old.Deferred != in.Deferred && (old.TakenAt == 0 || (s.Agent != store.AgentCodex && len(old.AttachmentIDs) == 0))
		if !sameSelection(old.Speed, in.Speed) || !sameSelection(old.Model, in.Model) || !sameSelection(old.Effort, in.Effort) ||
			!slices.Equal(old.AttachmentIDs, in.AttachmentIDs) || old.Kind != in.Kind || old.Note != in.Note || changedDeferral || old.Priority != in.Priority ||
			(old.State != store.InputPersisted && old.Text != in.Text) {
			return out, fmt.Errorf("%w: client message %q was submitted with other content", store.ErrExists, in.ClientMsgID)
		}
		out.Input = old
	case !isNotFound(err):
		return out, err
	default:
		// Deferred notes have their own bound (FoldDeferredNotes).
		if in.Note == "peer_message" {
			n, err := o.count(ctx, `SELECT COUNT(*) FROM session_inputs
				WHERE session_id = ? AND note = 'peer_message' AND state <> 'persisted'`, s.ID)
			if err != nil {
				return out, err
			}
			if n >= store.MaxPeerNotes {
				return out, &store.LimitError{What: store.LimitPeerMessages, Max: store.MaxPeerNotes, Count: n}
			}
		} else if !in.Deferred && in.Note != "agent_stopped" {
			if err := o.checkInputCapacity(ctx, s, in); err != nil {
				return out, err
			}
		}
		if err := o.checkLeaseInputSelection(ctx, s, in); err != nil {
			return out, err
		}
		if in.Model != nil || in.Effort != nil {
			if _, err := o.exec(ctx, `UPDATE session_inputs SET pending_model = coalesce(?, pending_model),
				pending_effort = coalesce(?, pending_effort)
				WHERE session_id = ? AND kind = 'user' AND state = 'pending' AND taken_at IS NULL`,
				in.Model, in.Effort, in.SessionID); err != nil {
				return out, err
			}
		}
		if err := o.bindAttachments(ctx, s, in); err != nil {
			return out, err
		}
		if _, err := o.exec(ctx, insertInputSQL, in.InputID, in.SessionID, in.ClientMsgID,
			string(in.Kind), in.Text, string(in.Priority), in.CreatedAt, in.Note, in.Deferred, strings.Join(in.AttachmentIDs, ","), in.Model, in.Effort, in.Speed); err != nil {
			return out, err
		}
		out.Created = true
		if inputStartsTurn(in, s) {
			if _, err := o.exec(ctx, obsoleteKeepaliveSQL, in.SessionID); err != nil {
				return out, err
			}
		}
		// The user's answers are the user's activity too.
		if in.Kind == store.InputUser || in.Kind == store.InputAnswer {
			if _, err := o.exec(ctx, inputActivitySQL,
				in.CreatedAt, in.Model, in.Effort, in.SessionID); err != nil {
				return out, err
			}
		}
		if in.Kind == store.InputUser && s.Title == "" {
			if title := store.DeriveSessionTitle(in.Text); title != "" {
				if _, err := o.exec(ctx, setTitleSQL, title, in.SessionID); err != nil {
					return out, err
				}
			}
		}
		if out.Input, err = scanInput(o.q.QueryRow(ctx, inputByIDSQL, in.InputID)); err != nil {
			return out, err
		}
	}
	if out.Lease, err = o.getLease(ctx, in.SessionID); err != nil {
		return out, err
	}
	if out.Created && inputStartsTurn(in, s) && s.State == store.SessionIdle && (!out.Lease.Live(in.CreatedAt) || s.ParentSessionID != "") {
		if err := o.setState(ctx, in.SessionID, store.SessionQueued, in.CreatedAt); err != nil {
			return out, err
		}
	}
	out.Session, err = o.getSession(ctx, in.SessionID, in.CreatedAt)
	return out, err
}

func (o *ops) FoldDeferredNotes(ctx context.Context, in store.Input) (int, error) {
	if err := checkInput(in); err != nil {
		return 0, err
	}
	if !in.Deferred {
		return 0, invalid("the replacement of deferred notes is a deferred note")
	}
	var n int
	err := o.unit(ctx, func(tx *ops) error {
		s, err := tx.getSession(ctx, in.SessionID, in.CreatedAt)
		if err != nil {
			return err
		}
		if s.Deleting {
			return store.ErrNotFound
		}
		if s.State == store.SessionReadOnly {
			return fmt.Errorf("%w: session %q", store.ErrReadOnly, in.SessionID)
		}
		var oldest int64
		if err := tx.q.QueryRow(ctx, `SELECT COUNT(*), COALESCE(MIN(created_at), 0) FROM session_inputs
			WHERE session_id = ? AND state = 'pending' AND kind = 'note' AND deferred = 1 AND note NOT IN ('agent_stopped', 'peer_message', 'codex_environment_disconnected')
			AND NOT EXISTS (SELECT 1 FROM snapshot_notes n WHERE n.input_id = session_inputs.input_id)`, in.SessionID).Scan(&n, &oldest); err != nil {
			return mapErr(err)
		}
		if n < store.MaxDeferredNotes {
			n = 0
			return nil
		}
		if _, err := tx.exec(ctx, `DELETE FROM session_inputs WHERE session_id = ? AND state = 'pending' AND kind = 'note' AND deferred = 1 AND note NOT IN ('agent_stopped', 'peer_message', 'codex_environment_disconnected')
			AND NOT EXISTS (SELECT 1 FROM snapshot_notes n WHERE n.input_id = session_inputs.input_id)`, in.SessionID); err != nil {
			return err
		}
		in.CreatedAt = oldest
		_, err = tx.submitInput(ctx, in)
		return err
	})
	return n, err
}

func (o *ops) SetInputEventSeq(ctx context.Context, sessionID, inputID string, seq int64) error {
	if err := store.CheckID("session id", sessionID); err != nil {
		return err
	}
	if err := store.CheckID("input id", inputID); err != nil {
		return err
	}
	if seq < 0 {
		return invalid("event seq must not be negative")
	}
	n, err := o.exec(ctx, `UPDATE session_inputs SET event_seq = ? WHERE session_id = ? AND input_id = ?`, seq, sessionID, inputID)
	if err != nil {
		return err
	}
	if n == 0 {
		return fmt.Errorf("%w: input %q of session %q", store.ErrNotFound, inputID, sessionID)
	}
	return nil
}

func (o *ops) PendingSessionInputs(ctx context.Context, id string) (bool, error) {
	var pending bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_inputs i JOIN sessions s USING (session_id)
		WHERE i.session_id = ? AND i.state <> 'persisted' AND i.state = 'pending' AND `+startsTurn+`
		AND s.deleting = 0 AND s.state NOT IN ('read_only', 'broken'))`, id).Scan(&pending)
	return pending, mapErr(err)
}

func (o *ops) TakeInputs(ctx context.Context, f store.Fence) ([]store.Input, error) {
	if err := checkFence(f); err != nil {
		return nil, err
	}
	var out []store.Input
	err := o.unit(ctx, func(tx *ops) error {
		lease, err := tx.fence(ctx, f)
		if err != nil {
			return err
		}
		s, err := tx.getSession(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if s.Deleting {
			return store.ErrDeleting
		}
		switch s.State {
		case store.SessionReadOnly:
			return fmt.Errorf("%w: session %q", store.ErrReadOnly, f.SessionID)
		case store.SessionBroken:
			return nil // inputs wait for the repair
		}
		if s.WorkspaceBlocked {
			return nil // inputs wait for the hold to end
		}
		if err := tx.takePendingInputs(ctx, f, s); err != nil {
			return err
		}
		rows, err := tx.q.QueryContext(ctx, `SELECT `+deliveryCols+` FROM session_inputs
			WHERE session_id = ? AND state = 'taken' AND taken_epoch = ?
			ORDER BY take_order, (kind = 'note') DESC, created_at, input_id`, f.SessionID, f.Epoch)
		if err != nil {
			return mapErr(err)
		}
		out, err = collect(rows, scanInput)
		if err != nil {
			return err
		}
		for i := range out {
			for _, id := range out[i].AttachmentIDs {
				var v store.LibraryItem
				if err := tx.attachment(ctx, s.UserID, s.ID, id, 1, &v); err != nil {
					return err
				}
				out[i].Attachments = append(out[i].Attachments, v)
			}
		}
		if len(out) == 0 || !lease.KeepaliveOnly {
			return err
		}
		p, err := tx.GetProvider(ctx, s.UserID, lease.ProviderID, f.Now)
		if err != nil {
			return err
		}
		if p.MaxSessions > 0 && p.LeasedSessions >= p.MaxSessions {
			return store.ErrProviderFull
		}
		_, err = tx.exec(ctx, `UPDATE session_leases SET keepalive_only = 0, work_epoch = epoch WHERE session_id = ?`, f.SessionID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func peerNotesHeld(s store.Session) bool {
	return s.ArchivedAt != 0 || s.PeerTurnCount >= store.MaxPeerTurns
}

// PeerInputBacklog checks for a pending starter or insufficient room in
// the reply for the wrapped peer note. Deferred and held notes can ride
// with a starter.
func (o *ops) PeerInputBacklog(ctx context.Context, id string, noteBytes int) (bool, error) {
	var backlog bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM session_inputs i JOIN sessions s USING (session_id)
		WHERE i.session_id = ?1 AND i.state = 'pending' AND `+startsTurn+`
	) OR (SELECT COUNT(*) >= ?2 OR COALESCE(SUM(length(CAST(text AS BLOB))), 0) + ?3 > ?4
		FROM session_inputs WHERE session_id = ?1 AND state = 'taken')`,
		id, store.MaxOpenInputs, noteBytes, inputReplyTextBytes).Scan(&backlog)
	return backlog, mapErr(err)
}

const inputReplyTextBytes = 2 << 20

type inputBatchSize struct{ count, bytes int }

func (s inputBatchSize) fits() bool {
	return s.count <= store.MaxOpenInputs && (s.bytes <= inputReplyTextBytes || s.count == 1)
}

type pendingInput struct {
	store.Input
	bytes     int
	firstTake bool
}

// takePendingInputs reserves space for the turn starters that accompany
// deferred inputs and persists the resulting delivery order in the same unit.
func (o *ops) takePendingInputs(ctx context.Context, f store.Fence, s store.Session) error {
	var size inputBatchSize
	if err := o.q.QueryRow(ctx, `SELECT COUNT(*), COALESCE(SUM(length(CAST(text AS BLOB))), 0)
		FROM session_inputs WHERE session_id = ? AND state = 'taken' AND taken_epoch = ?`,
		f.SessionID, f.Epoch).Scan(&size.count, &size.bytes); err != nil {
		return mapErr(err)
	}
	if size.count >= store.MaxOpenInputs {
		return nil
	}
	rows, err := o.q.QueryContext(ctx, `SELECT input_id, kind, note, priority, deferred, created_at,
		length(CAST(text AS BLOB)), taken_at IS NULL FROM session_inputs WHERE session_id = ? AND state = 'pending'
		ORDER BY (note = 'agent_stopped'), created_at, input_id`, f.SessionID)
	if err != nil {
		return mapErr(err)
	}
	pending, err := collect(rows, func(row scanner) (in pendingInput, err error) {
		err = mapErr(row.Scan(&in.InputID, &in.Kind, &in.Note, &in.Priority, &in.Deferred, &in.CreatedAt, &in.bytes, &in.firstTake))
		return
	})
	if err != nil {
		return err
	}
	selected := selectPendingInputs(pending, s, size)
	if len(selected) == 0 {
		return nil
	}

	// Peer notes follow queue order with regular inputs. Other notes go
	// first so the worker can feed them to the model with a starter.
	slices.SortFunc(selected, func(a, b pendingInput) int {
		aFirst := a.Kind == store.InputNote && a.Note != "peer_message"
		bFirst := b.Kind == store.InputNote && b.Note != "peer_message"
		if aFirst != bFirst {
			if aFirst {
				return -1
			}
			return 1
		}
		// Stopped steers precede their starter even if the timestamps tie.
		if a.Deferred != b.Deferred && !aFirst {
			if a.Deferred {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.CreatedAt, b.CreatedAt), cmp.Compare(a.InputID, b.InputID))
	})
	var previous int64
	if err := o.q.QueryRow(ctx, `SELECT COALESCE(MAX(take_order), 0) FROM session_inputs
		WHERE session_id = ? AND take_order > 0`, f.SessionID).Scan(&previous); err != nil {
		return mapErr(err)
	}
	batch := previous + 1
	var user, firstPeer bool
	for i, in := range selected {
		if _, err := o.exec(ctx, `UPDATE session_inputs SET state = 'taken', taken_epoch = ?, taken_at = ?, take_order = ?, take_batch = ?
			WHERE input_id = ?`, f.Epoch, f.Now, batch+int64(i), batch, in.InputID); err != nil {
			return err
		}
		user = user || in.Kind == store.InputUser
		firstPeer = firstPeer || (in.Note == "peer_message" && in.firstTake)
	}
	switch {
	case user && s.PeerTurnCount != 0:
		_, err = o.exec(ctx, `UPDATE sessions SET peer_turn_count = 0 WHERE session_id = ?`, s.ID)
	case !user && firstPeer && s.State != store.SessionRunning:
		_, err = o.exec(ctx, `UPDATE sessions SET peer_turn_count = peer_turn_count + 1 WHERE session_id = ?`, s.ID)
	}
	return err
}

// selectPendingInputs reserves slots for deferred inputs with their starter,
// then for interrupts. The other inputs keep their queue order.
func selectPendingInputs(pending []pendingInput, s store.Session, size inputBatchSize) []pendingInput {
	const (
		deferredFirst = iota
		interruptNext
		queueOrder
	)
	priority := func(in pendingInput) int {
		switch {
		case in.Deferred && in.Note != "agent_stopped":
			return deferredFirst
		case in.Priority == store.InputNow && inputStartsTurn(in.Input, s):
			return interruptNext
		default:
			return queueOrder
		}
	}
	slices.SortStableFunc(pending, func(a, b pendingInput) int {
		return cmp.Compare(priority(a), priority(b))
	})
	starters := make([]inputBatchSize, len(pending)+1)
	firstStarter, firstUser, firstNow := -1, -1, -1
	for i, in := range pending {
		n := starters[i]
		if inputStartsTurn(in.Input, s) {
			n.count++
			n.bytes += in.bytes
			if firstStarter == -1 {
				firstStarter = i
			}
			if firstUser == -1 && in.Kind == store.InputUser {
				firstUser = i
			}
			if firstNow == -1 && in.Priority == store.InputNow {
				firstNow = i
			}
		}
		starters[i+1] = n
	}
	const (
		anyStarter = iota
		userStarter
		nowStarter
	)
	companions := [...]int{firstStarter, firstUser, firstNow}
	var overflow [len(companions)]bool
	replayed := size
	var selected []pendingInput
	reservedThrough := -1
	for i, in := range pending {
		next := inputBatchSize{size.count + 1, size.bytes + in.bytes}
		if !inputStartsTurn(in.Input, s) {
			kind := anyStarter
			switch {
			case in.Note == "codex_environment_disconnected" && s.State == store.SessionRunning:
				continue
			case in.Note == "peer_message":
				kind = userStarter
			case in.Note == "agent_stopped" && s.State == store.SessionRunning:
				kind = nowStarter
			}
			companion := companions[kind]
			if companion == -1 || overflow[kind] {
				continue
			}
			through := max(reservedThrough, companion)
			if through > i {
				reserved := inputBatchSize{
					next.count + starters[through+1].count - starters[i+1].count,
					next.bytes + starters[through+1].bytes - starters[i+1].bytes,
				}
				urgentStarter := priority(pending[companion]) == interruptNext
				if priority(in) == deferredFirst && urgentStarter {
					// Save the slot for the interrupt. Its text can
					// exceed the budget after the deferred notes fit.
					reserved.bytes -= pending[companion].bytes
				}
				if !reserved.fits() {
					fresh := inputBatchSize{reserved.count - replayed.count, reserved.bytes - replayed.bytes}
					if priority(in) == deferredFirst && !urgentStarter && fresh.fits() {
						// Let earlier deliveries clear before taking
						// the starter and the notes it can carry.
						return nil
					}
					overflow[kind] = true
					continue
				}
			}
			reservedThrough = through
		}
		// An interrupt needs a slot even when the reply has spent its
		// text budget. Only a NOW input that can start a turn gets it.
		if next.count > store.MaxOpenInputs || (!next.fits() && priority(in) != interruptNext) {
			break
		}
		selected = append(selected, in)
		size = next
	}
	return selected
}

// Turns.

const turnCols = `session_id, turn_no, epoch, local_seq, origin, started_at, ended_at, outcome, input_tokens,
	output_tokens, cache_read_tokens, cache_create_tokens, cost_micro_usd, duration_ms`

func scanTurn(s scanner) (store.Turn, error) {
	var t store.Turn
	var origin, outcome string
	err := s.Scan(&t.SessionID, &t.TurnNo, &t.Epoch, &t.LocalSeq, &origin, nullInt{&t.StartedAt}, nullInt{&t.EndedAt},
		nullStr{&outcome}, &t.Usage.InputTokens, &t.Usage.OutputTokens, &t.Usage.CacheReadInputTokens,
		&t.Usage.CacheCreationInputTokens, &t.Usage.CostMicroUSD, &t.Usage.DurationMs)
	t.Origin, t.Outcome = store.TurnOrigin(origin), store.TurnOutcome(outcome)
	return t, mapErr(err)
}

func checkTurnReport(r store.TurnReport) error {
	if ids := r.ApprovalInputIDs; len(ids) > 0 {
		if r.Phase != store.TurnStarted || len(ids) > store.MaxOpenInputs {
			return invalid("approval inputs require STARTED and at most %d IDs", store.MaxOpenInputs)
		}
		if err := store.CheckIDs("approval input id", ids); err != nil {
			return err
		}
	}
	if ids := r.DeferredInputIDs; len(ids) > 0 {
		if r.Phase != store.TurnEnded || r.Outcome != store.TurnStopped || r.TranscriptIncomplete || len(ids) > store.MaxOpenInputs {
			return invalid("deferred inputs require a stopped turn end with at most %d IDs", store.MaxOpenInputs)
		}
		if err := store.CheckIDs("deferred input id", ids); err != nil {
			return err
		}
		for _, id := range r.Persisted.InputIDs {
			if slices.Contains(ids, id) {
				return invalid("cannot defer a persisted input")
			}
		}
	}
	if r.CodexEnvironmentDisconnected && (r.Phase != store.TurnEnded || r.Outcome != store.TurnInterrupted) {
		return invalid("environment loss requires an interrupted turn end")
	}
	if r.LocalSeq < 1 || r.At == 0 {
		return invalid("turn report needs a local sequence of at least 1 and a time")
	}
	if r.Origin != "" && !r.Origin.Valid() {
		return invalid("unknown turn origin %q", r.Origin)
	}
	u := r.Usage
	if u.InputTokens < 0 || u.OutputTokens < 0 || u.CacheReadInputTokens < 0 || u.CacheCreationInputTokens < 0 ||
		u.CostMicroUSD < 0 || u.DurationMs < 0 {
		return invalid("negative usage")
	}
	if err := r.Persisted.Check(); err != nil {
		return err
	}
	switch r.Phase {
	case store.TurnStarted:
		if !r.Origin.Valid() {
			return invalid("STARTED needs an origin")
		}
		if !r.Persisted.Empty() || r.TranscriptIncomplete {
			return invalid("STARTED carries no persisted set and no transcript state")
		}
	case store.TurnEnded:
		if !r.Outcome.Valid() {
			return invalid("unknown turn outcome %q", r.Outcome)
		}
		if r.TranscriptIncomplete && !r.Persisted.Empty() {
			return invalid("a turn whose transcript is incomplete proves nothing persisted")
		}
	default:
		return invalid("unknown turn phase %q", r.Phase)
	}
	return nil
}

func (o *ops) ReportTurn(ctx context.Context, f store.Fence, r store.TurnReport) (store.TurnReported, error) {
	if err := checkTurnReport(r); err != nil {
		return store.TurnReported{}, err
	}
	var out store.TurnReported
	err := o.fenced(ctx, f, func(tx *ops) error {
		s, err := tx.getSession(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if r.CodexEnvironmentDisconnected && (s.Agent != store.AgentCodex || s.Local) {
			return invalid("environment loss requires remote Codex")
		}
		t, err := scanTurn(tx.q.QueryRow(ctx, `SELECT `+turnCols+` FROM session_turns
			WHERE session_id = ? AND epoch = ? AND local_seq = ?`, f.SessionID, f.Epoch, r.LocalSeq))
		found := err == nil
		if err != nil && !isNotFound(err) {
			return err
		}
		var reported bool
		if found {
			if err := tx.q.QueryRow(ctx, `SELECT ended_reported FROM session_turns WHERE session_id = ? AND turn_no = ?`,
				f.SessionID, t.TurnNo).Scan(&reported); err != nil {
				return mapErr(err)
			}
		}
		switch {
		case r.Phase == store.TurnStarted && found:
			out.Duplicate = true
		case r.Phase == store.TurnStarted:
			if err := tx.startTurn(ctx, f, r, s, &out.AgentNoteInserted); err != nil {
				return err
			}
		case !found:
			return invalid("ENDED for local_seq %d, never STARTED in this epoch", r.LocalSeq)
		case reported:
			// A repeat: only the marks again, which are idempotent.
			out.Duplicate = true
			if err := tx.markPersisted(ctx, f, r.Persisted, r.At); err != nil {
				return err
			}
		default:
			// The first ENDED: of an open turn, or late for a turn its
			// successor closed as interrupted, whose outcome and end time stay.
			if s.ParentSessionID == "" || s.InitialSpeed == store.StandardSpeed {
				r.Speed = nil
			} else if s.Speed == store.StandardSpeed {
				// The lease already disabled the unsupported tier, so the worker
				// running at standard speed has no opt-in state to report.
				r.Speed = &store.FastState{State: store.StandardSpeed, Reason: "model_unsupported"}
			}
			if fast := r.Speed; fast != nil {
				if !store.ValidSpeed(s.Agent, fast.State) {
					return invalid("invalid speed.state")
				}
				if len(fast.Reason) > store.MaxFastReasonBytes || !utf8.ValidString(fast.Reason) {
					return invalid("speed.reason must be valid UTF-8 and at most %d bytes", store.MaxFastReasonBytes)
				}
			}
			if t.EndedAt == 0 {
				if err := tx.endTurn(ctx, f, r, &out.AgentNoteInserted); err != nil {
					return err
				}
			} else if err := tx.addLateUsage(ctx, f, r); err != nil {
				return err
			}
			if _, err := tx.exec(ctx, `UPDATE session_turns SET ended_reported = 1 WHERE session_id = ? AND epoch = ? AND local_seq = ?`,
				f.SessionID, f.Epoch, r.LocalSeq); err != nil {
				return err
			}
			if r.TranscriptIncomplete {
				if _, err := tx.exec(ctx, `UPDATE sessions SET
					unread = CASE WHEN parent_session_id IS NOT NULL THEN 0 WHEN state IN ('read_only', 'broken') THEN unread ELSE 1 END,
					state = CASE state WHEN 'read_only' THEN state ELSE 'broken' END,
					broken_turn_no = CASE state WHEN 'read_only' THEN broken_turn_no WHEN 'broken' THEN broken_turn_no
						ELSE ?2 END
					WHERE session_id = ?1`, f.SessionID, t.TurnNo); err != nil {
					return err
				}
			}
			if err := tx.markPersisted(ctx, f, r.Persisted, r.At); err != nil {
				return err
			}
			if len(r.DeferredInputIDs) > 0 && t.EndedAt == 0 {
				// Re-select the entire outstanding batch. In particular NOW may
				// already be taken, and a deferred input needs a pending starter.
				ids := idArgs(r.DeferredInputIDs)
				if s.Agent != store.AgentCodex {
					n, err := tx.count(ctx, `SELECT count(*) FROM session_inputs WHERE session_id=? AND state='taken' AND taken_epoch=? AND attachment_ids<>'' AND input_id IN (`+placeholders(len(ids))+`)`, append([]any{f.SessionID, f.Epoch}, ids...)...)
					if err != nil {
						return err
					}
					if n != len(ids) {
						return invalid("only attachment deliveries can be deferred by Claude")
					}
				}
				if _, err := tx.exec(ctx, `UPDATE session_inputs SET state = 'pending', taken_epoch = NULL,
					deferred = deferred OR input_id IN (`+placeholders(len(ids))+`)
					WHERE session_id = ? AND state = 'taken' AND taken_epoch = ?`, append(ids, f.SessionID, f.Epoch)...); err != nil {
					return err
				}
			}
			if r.CodexEnvironmentDisconnected && t.EndedAt == 0 {
				if err := tx.noteCodexEnvironmentLost(ctx, f.SessionID, t.TurnNo, r.At); err != nil {
					return err
				}
			}
			if out.LedgerDue, err = tx.ledgerDue(ctx, f.SessionID, r.At); err != nil {
				return err
			}
		}
		// A repeated STARTED can announce retries that joined the open turn.
		if ids := r.ApprovalInputIDs; len(ids) > 0 {
			_, err := tx.exec(ctx, `UPDATE session_grants SET turn_no = (
				SELECT turn_no FROM session_turns WHERE session_id = ?1 AND epoch = ?2 AND local_seq = ?3 AND ended_at IS NULL)
				WHERE session_id = ?1 AND turn_no IS NULL AND input_id IN (
					SELECT input_id FROM session_inputs WHERE session_id = ?1 AND state = 'taken' AND taken_epoch = ?2
					AND input_id IN (`+placeholders(len(ids))+`))`, append([]any{f.SessionID, f.Epoch, r.LocalSeq}, idArgs(ids)...)...)
			if err != nil {
				return err
			}
		}
		if err := tx.trimHistory(ctx, f.SessionID); err != nil {
			return err
		}
		if out.Turn, err = scanTurn(tx.q.QueryRow(ctx, `SELECT `+turnCols+` FROM session_turns
			WHERE session_id = ? AND epoch = ? AND local_seq = ?`, f.SessionID, f.Epoch, r.LocalSeq)); err != nil {
			return err
		}
		out.Session, err = tx.getSession(ctx, f.SessionID, f.Now)
		if err != nil || r.Phase != store.TurnEnded || out.Session.Refusal() != nil {
			return err
		}
		out.PendingInputs, err = tx.PendingSessionInputs(ctx, f.SessionID)
		return err
	})
	if err != nil {
		return store.TurnReported{}, err
	}
	return out, nil
}

// startTurn records a new turn: it must take the epoch's next local_seq,
// and closes a predecessor that never ENDED as interrupted.
func (o *ops) startTurn(ctx context.Context, f store.Fence, r store.TurnReport, s store.Session, noteInserted *bool) error {
	var last int64
	if err := o.q.QueryRow(ctx, `SELECT COALESCE(MAX(local_seq), 0) FROM session_turns WHERE session_id = ? AND epoch = ?`,
		f.SessionID, f.Epoch).Scan(&last); err != nil {
		return mapErr(err)
	}
	if r.LocalSeq != last+1 {
		return invalid("STARTED with local_seq %d, the next is %d", r.LocalSeq, last+1)
	}
	closed, err := o.interruptOpenTurns(ctx, f.SessionID, r.At, noteInserted, false)
	if err != nil {
		return err
	}
	if closed > 0 {
		if _, err := o.exec(ctx, `UPDATE sessions SET last_turn_outcome = 'interrupted' WHERE session_id = ?`, f.SessionID); err != nil {
			return err
		}
	}
	if _, err := o.exec(ctx, `INSERT INTO session_turns (session_id, turn_no, epoch, local_seq, origin, started_at, agent_first_event_seq)
		VALUES (?,?,?,?,?,?,?)`, f.SessionID, s.TurnCount+1, f.Epoch, r.LocalSeq, string(r.Origin), r.At, s.LastEventSeq); err != nil {
		return err
	}
	// A turn has started: nothing was closed without ENDED since.
	_, err = o.exec(ctx, `UPDATE sessions SET turn_count = turn_count + 1, updated_at = ?, previous_turn_interrupted = 0, agent_turn_result = '', agent_turn_error = '',
		agent_start_failure_notified = 0,
		state = CASE WHEN state IN ('idle', 'queued') THEN 'running' ELSE state END
		WHERE session_id = ?`, r.At, f.SessionID)
	return err
}

// endTurn records the end of the reported turn, adds its usage to the
// session and leaves running once no turn is open.
func (o *ops) endTurn(ctx context.Context, f store.Fence, r store.TurnReport, noteInserted *bool) error {
	if fast := r.Speed; fast != nil {
		if _, err := o.exec(ctx, `UPDATE sessions SET agent_speed = ?, agent_speed_reason = ? WHERE session_id = ?`,
			fast.State, fast.Reason, f.SessionID); err != nil {
			return err
		}
	}
	u := r.Usage
	if _, err := o.exec(ctx, `UPDATE session_turns SET ended_at = ?, outcome = ?, input_tokens = ?, output_tokens = ?,
		cache_read_tokens = ?, cache_create_tokens = ?, cost_micro_usd = ?, duration_ms = ?,
		agent_last_event_seq = (SELECT last_event_seq FROM sessions WHERE session_id = ?9)
		WHERE session_id = ?9 AND epoch = ?10 AND local_seq = ?11`, r.At, string(r.Outcome), u.InputTokens, u.OutputTokens,
		u.CacheReadInputTokens, u.CacheCreationInputTokens, u.CostMicroUSD, u.DurationMs,
		f.SessionID, f.Epoch, r.LocalSeq); err != nil {
		return err
	}
	var turnNo int64
	if err := o.q.QueryRow(ctx, `SELECT turn_no FROM session_turns WHERE session_id = ? AND epoch = ? AND local_seq = ?`,
		f.SessionID, f.Epoch, r.LocalSeq).Scan(&turnNo); err != nil {
		return mapErr(err)
	}
	inserted, err := o.noteAgentTurn(ctx, f.SessionID, turnNo, r.At, r.Outcome, r.Speed)
	if err != nil {
		return err
	}
	*noteInserted = inserted
	if r.Outcome == store.TurnStopped || r.Outcome == store.TurnInterrupted {
		if err := o.turnBoundary(ctx, f.SessionID, turnNo, r.At, r.Outcome); err != nil {
			return err
		}
	}
	_, err = o.exec(ctx, `UPDATE sessions SET last_turn_outcome = ?, updated_at = ?, unread = (parent_session_id IS NULL), cache_turn_ended_at = ?2,
		input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
		cache_create_tokens = cache_create_tokens + ?, cost_micro_usd = cost_micro_usd + ?, duration_ms = duration_ms + ?,
		state = CASE WHEN state = 'running' AND NOT EXISTS (
			SELECT 1 FROM session_turns WHERE session_id = ?9 AND ended_at IS NULL) THEN 'idle' ELSE state END
		WHERE session_id = ?9`, string(r.Outcome), r.At, u.InputTokens, u.OutputTokens, u.CacheReadInputTokens,
		u.CacheCreationInputTokens, u.CostMicroUSD, u.DurationMs, f.SessionID)
	return err
}

// interruptOpenTurns closes every open turn and records its boundary before
// returning. The caller owns the transaction and updates the session snapshot.
func (o *ops) interruptOpenTurns(ctx context.Context, sessionID string, at int64, noteInserted *bool, leaseLost bool) (int, error) {
	if leaseLost {
		var startedAt int64
		err := o.q.QueryRow(ctx, `SELECT t.started_at FROM session_turns t JOIN sessions s USING (session_id)
            WHERE t.session_id = ? AND t.ended_at IS NULL AND s.agent = 'codex'
            AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id = t.session_id
                AND e.seq > t.agent_first_event_seq AND e.kind = 'RESULT')`, sessionID).Scan(&startedAt)
		if err == nil {
			if _, err := o.storeEvents(ctx, sessionID, []store.EventInput{{
				Kind: "RESULT", Format: "codex", At: at, Boundary: true,
				Payload: fmt.Appendf(nil, `{"result":"","is_error":false,"errors":[],"duration_ms":%d,"usage":{}}`, max(0, at-startedAt)),
			}}, store.ViewBudget(ctx)); err != nil {
				return 0, err
			}
		} else if !isNotFound(mapErr(err)) {
			return 0, mapErr(err)
		}
	}
	rows, err := o.q.QueryContext(ctx, `UPDATE session_turns SET ended_at = ?1, outcome = 'interrupted',
		agent_last_event_seq = (SELECT last_event_seq FROM sessions WHERE session_id = ?2)
		WHERE session_id = ?2 AND ended_at IS NULL RETURNING turn_no, codex_environment_lost`, at, sessionID)
	if err != nil {
		return 0, mapErr(err)
	}
	type interruptedTurn struct {
		no              int64
		environmentLost bool
	}
	turns, err := collect(rows, func(s scanner) (turn interruptedTurn, err error) {
		err = mapErr(s.Scan(&turn.no, &turn.environmentLost))
		return
	})
	if err != nil {
		return 0, err
	}
	for _, turn := range turns {
		if leaseLost && turn.environmentLost {
			if err := o.noteCodexEnvironmentLost(ctx, sessionID, turn.no, at); err != nil {
				return 0, err
			}
		}
		inserted, err := o.noteAgentTurn(ctx, sessionID, turn.no, at, store.TurnInterrupted, nil)
		if err != nil {
			return 0, err
		}
		*noteInserted = *noteInserted || inserted
		if err := o.turnBoundary(ctx, sessionID, turn.no, at, store.TurnInterrupted); err != nil {
			return 0, err
		}
	}
	if len(turns) > 0 {
		if _, err := o.exec(ctx, `UPDATE sessions SET unread = (parent_session_id IS NULL), cache_turn_ended_at = ?1,
            keepalive_check_at = CASE WHEN keepalive THEN ?1 ELSE keepalive_check_at END
            WHERE session_id = ?2`, at, sessionID); err != nil {
			return 0, err
		}
		// An interrupted turn may have changed the ledger snapshot too.
		if _, err := o.ledgerDue(ctx, sessionID, at); err != nil {
			return 0, err
		}
	}
	return len(turns), nil
}

func (o *ops) noteCodexEnvironmentLost(ctx context.Context, session string, turn, at int64) error {
	const note = "codex_environment_disconnected"
	id := uuid.NewSHA1(uuid.NameSpaceOID, fmt.Appendf(nil, "%s/%s/%d", note, session, turn)).String()
	_, err := o.exec(ctx, `INSERT INTO session_inputs (input_id, session_id, client_msg_id, kind, text, priority, state, created_at, note, deferred)
		SELECT ?1, session_id, ?1, 'note', ?2, 'normal', 'pending', ?3, ?4, 1 FROM sessions
		WHERE session_id = ?5 AND state <> 'read_only' AND deleting = 0
		AND NOT EXISTS (SELECT 1 FROM session_inputs WHERE session_id = ?5 AND note = ?4 AND state <> 'persisted')`,
		id, prompts.CodexEnvironmentLost, at, note, session)
	return err
}

// ledgerDue records that a turn of the session ended at, so a ready
// ledger snapshot is due for a collection, and reports whether it has one.
func (o *ops) ledgerDue(ctx context.Context, sessionID string, at int64) (bool, error) {
	n, err := o.exec(ctx, `UPDATE session_ledgers SET due_at = MAX(due_at, ?), updated_at = MAX(?, updated_at + 1)
		WHERE session_id = ? AND state = 'ready'`, max(at, 1), at, sessionID)
	return n > 0, err
}

// addLateUsage records the usage of a late ENDED, for a turn its
// successor closed: on the turn and in the session's totals. The turn's
// outcome and end time stay.
func (o *ops) addLateUsage(ctx context.Context, f store.Fence, r store.TurnReport) error {
	u := r.Usage
	if _, err := o.exec(ctx, `UPDATE session_turns SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
		cache_create_tokens = ?, cost_micro_usd = ?, duration_ms = ? WHERE session_id = ? AND epoch = ? AND local_seq = ?`,
		u.InputTokens, u.OutputTokens, u.CacheReadInputTokens, u.CacheCreationInputTokens, u.CostMicroUSD, u.DurationMs,
		f.SessionID, f.Epoch, r.LocalSeq); err != nil {
		return err
	}
	_, err := o.exec(ctx, `UPDATE sessions SET updated_at = ?,
		input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
		cache_create_tokens = cache_create_tokens + ?, cost_micro_usd = cost_micro_usd + ?, duration_ms = duration_ms + ?
		WHERE session_id = ?`, r.At, u.InputTokens, u.OutputTokens, u.CacheReadInputTokens,
		u.CacheCreationInputTokens, u.CostMicroUSD, u.DurationMs, f.SessionID)
	return err
}

// markPersisted applies a turn's persisted set.
func (o *ops) markPersisted(ctx context.Context, f store.Fence, p store.TurnPersisted, at int64) error {
	type mark struct {
		ids   []string
		query string
		pre   []any
	}
	for _, m := range []mark{
		{p.InputIDs, `UPDATE session_inputs SET state = 'persisted', text = NULL, persisted_at = ?
			WHERE session_id = ? AND state = 'taken' AND taken_epoch = ? AND input_id IN `, []any{at, f.SessionID, f.Epoch}},
		{p.CallIDs, `UPDATE calls SET persisted_at = COALESCE(persisted_at, ?), returned_at = COALESCE(returned_at, ?)
			WHERE session_id = ? AND ` + callMatchesSessionOwner + ` AND call_id IN `, []any{at, at, f.SessionID}},
		{p.JobCallIDs, `UPDATE session_jobs SET notice = 'persisted', notice_at = ?
			WHERE session_id = ? AND ` + sessionJobDeviceMatchesOwner + ` AND notice <> 'persisted' AND call_id IN `, []any{at, f.SessionID}},
		{p.BgTaskIDs, `DELETE FROM session_bgtasks WHERE session_id = ? AND task_id IN `, []any{f.SessionID}},
		{p.LateCallIDs, `UPDATE calls SET notice_owed = 0 WHERE session_id = ? AND ` + callMatchesSessionOwner + ` AND call_id IN `, []any{f.SessionID}},
	} {
		if len(m.ids) == 0 {
			continue
		}
		ids := idArgs(m.ids)
		if _, err := o.exec(ctx, m.query+`(`+placeholders(len(ids))+`)`, append(m.pre, ids...)...); err != nil {
			return err
		}
	}
	if p.GapNoticeTurnNo > 0 {
		// Only the reminder for the gap still marked clears it: a later gap
		// keeps its own mark.
		if _, err := o.exec(ctx, `UPDATE sessions SET transcript_gap_turn_no = 0
			WHERE session_id = ? AND transcript_gap_turn_no = ?`, f.SessionID, p.GapNoticeTurnNo); err != nil {
			return err
		}
	}
	return nil
}

// trimHistory keeps the newest KeptTurns turns and KeptInputs persisted
// inputs.
func (o *ops) trimHistory(ctx context.Context, sessionID string) error {
	if _, err := o.exec(ctx, `DELETE FROM session_turns WHERE session_id = ?1
		AND turn_no <= (SELECT turn_count FROM sessions WHERE session_id = ?1) - ?2`, sessionID, store.KeptTurns); err != nil {
		return err
	}
	_, err := o.exec(ctx, `DELETE FROM session_inputs WHERE input_id IN (
		SELECT input_id FROM session_inputs WHERE session_id = ? AND state = 'persisted'
		ORDER BY persisted_at DESC, input_id DESC LIMIT -1 OFFSET ?)`, sessionID, store.KeptInputs)
	return err
}

func (o *ops) ListTurns(ctx context.Context, f store.TurnFilter) ([]store.Turn, error) {
	if err := store.CheckLimit(f.Limit); err != nil {
		return nil, err
	}
	if err := store.CheckID("session id", f.SessionID); err != nil {
		return nil, err
	}
	rows, err := o.q.QueryContext(ctx, `SELECT `+turnCols+` FROM session_turns WHERE session_id = ? AND turn_no > ?
		ORDER BY turn_no LIMIT ?`, f.SessionID, f.AfterTurnNo, f.Limit)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanTurn)
}
