package sqlite

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"

	"github.com/EricWvi/circus/internal/store"
)

// savepoints numbers the savepoints unit opens; names only need to be
// unique within one connection's open transaction.
var savepoints atomic.Uint64

// unit runs fn all or nothing: in a new transaction when o is the pool, in
// a savepoint when o is already a transaction, so a session method that
// fails half way leaves nothing behind even when the caller's fn ignores
// the error and commits. The rollback runs without the caller's
// cancellation, so a cancelled ctx cannot leave the method's partial
// writes in the outer transaction.
func (o *ops) unit(ctx context.Context, fn func(*ops) error) error {
	if o.db != nil {
		return o.atomic(ctx, fn)
	}
	name := fmt.Sprintf("sp%d", savepoints.Add(1))
	if _, err := o.q.ExecContext(ctx, "SAVEPOINT "+name); err != nil {
		return mapErr(err)
	}
	if err := fn(o); err != nil {
		bg := context.WithoutCancel(ctx)
		_, _ = o.q.ExecContext(bg, "ROLLBACK TO "+name)
		_, _ = o.q.ExecContext(bg, "RELEASE "+name)
		return err
	}
	_, err := o.q.ExecContext(ctx, "RELEASE "+name)
	return mapErr(err)
}

// activeCallStates are the call states that may still execute.
const activeCallStates = `('accepted', 'dispatched', 'running', 'unknown')`

// Sessions.

// workspaceBlocked holds a session's turns while its transcript is cold,
// until its workspace is ready,
// and while its ledger snapshot, when it has one, holds them
// (store.SessionLedger.HoldsTurns): waiting for its device, prepared, or
// with a merge or discard still to apply that no problem stops.
const workspaceBlocked = `(sessions.storage_stage <> 'active' OR (sessions.workspace = 1 AND NOT EXISTS (SELECT 1 FROM workspaces w
	WHERE w.project_id = sessions.project_id AND w.device_id = sessions.device_id AND w.state = 'ready'))
	OR EXISTS (SELECT 1 FROM session_ledgers sl WHERE sl.session_id = sessions.session_id
		AND (sl.state IN ('pending', 'preparing') OR (sl.state = 'ready' AND sl.pending <> '' AND sl.problem_count = 0)))
	OR EXISTS (SELECT 1 FROM ledger_changesets c WHERE c.session_id = sessions.session_id
		AND c.session_id <> '' AND c.state = 'open' AND c.merge_commit <> ''))`

const pendingApprovals = `SELECT COUNT(*) FROM session_approvals a WHERE a.session_id = sessions.session_id
	AND a.state = 'pending'`

const asyncQuestion = `(a.kind = 'question' AND a.tool = '` + store.CodexAsyncQuestionTool + `')`

const sessionCols = `draft, orchestrator, issues, name, parent_session_id, agent_path, agent_shutdown_at, speed, agent_speed, agent_speed_reason,
	effective_permission_mode, effective_speed, start_directory, session_id, user_id, claude_session_id, codex_thread_id, codex_thread_lost, state, device_id, model, permission_mode,
	pinned_worker_id, turn_count, last_turn_outcome, interrupt_turn_no, previous_turn_interrupted, transcript_gap_turn_no, input_tokens, output_tokens,
	cache_read_tokens, cache_create_tokens, cost_micro_usd, duration_ms, transcript_bytes, attachment_bytes, view_bytes,
	view_truncated, last_event_seq, dropped_event_batches, created_at, updated_at, deleting, deletion_deadline,
	project_id, client_request_id, location_index, title, last_activity_at, workspace, local, effort, agent, ` + workspaceBlocked + `,
	(` + pendingApprovals + ` AND NOT ` + asyncQuestion + `),
	(` + pendingApprovals + ` AND ` + asyncQuestion + `),
	COALESCE((SELECT l.provider_id FROM session_leases l WHERE l.session_id = sessions.session_id
		AND l.holder_worker_id IS NOT NULL AND l.expires_at > ?1), ''),
	COALESCE((SELECT l.holder_worker_id FROM session_leases l WHERE l.session_id = sessions.session_id
		AND l.provider_id <> '' AND l.expires_at > ?1), ''),
	COALESCE((SELECT COALESCE(l.provider_id, l.released_provider_id) FROM session_leases l WHERE l.session_id = sessions.session_id AND sessions.agent = 'codex'), ''),
	COALESCE((SELECT COALESCE(l.holder_worker_id, l.released_worker_id) FROM session_leases l WHERE l.session_id = sessions.session_id AND sessions.agent = 'codex'), ''),
	initial_model, initial_effort, initial_permission_mode, initial_speed, archived_at, unarchived_at, storage_stage, transcript_pack, unread, read_seq, peer_turn_count, ` + cacheCols

func scanSession(s scanner) (store.Session, error) {
	var x store.Session
	var state, outcome string
	var truncated int64
	var speedState sql.Null[string]
	var speedReason string
	c, a := &x.Cache, &x.Cache.Attempt
	aInfo := &x.AgentInfo
	err := s.Scan(&x.Draft, &x.Orchestrator, &x.Issues, &x.Name, nullStr{&x.ParentSessionID}, &aInfo.Path, &aInfo.ShutdownAt, &x.Speed, &speedState, nullStr{&speedReason},
		&x.EffectivePermissionMode, &x.EffectiveSpeed, &x.StartDirectory, &x.ID, &x.UserID, &x.ClaudeSessionID, &x.CodexThreadID, &aInfo.CodexThreadLost, &state, &x.DeviceID, nullStr{&x.Model},
		nullStr{&x.PermissionMode}, nullStr{&x.PinnedWorkerID}, &x.TurnCount, nullStr{&outcome}, &x.InterruptTurnNo, &x.PreviousTurnInterrupted, &x.TranscriptGapTurnNo,
		&x.Usage.InputTokens, &x.Usage.OutputTokens, &x.Usage.CacheReadInputTokens,
		&x.Usage.CacheCreationInputTokens, &x.Usage.CostMicroUSD, &x.Usage.DurationMs,
		&x.TranscriptBytes, &x.AttachmentBytes, &x.ViewBytes, &truncated, &x.LastEventSeq, &x.DroppedEventBatches,
		&x.CreatedAt, &x.UpdatedAt, &x.Deleting, nullInt{&x.DeletionDeadline},
		&x.ProjectID, nullStr{&x.ClientRequestID}, &x.LocationIndex, &x.Title, &x.LastActivityAt, &x.Workspace, &x.Local, &x.Effort, &x.Agent, &x.WorkspaceBlocked,
		&x.PendingApprovalCount, &x.PendingAsyncQuestionCount,
		&x.LeaseProviderID, &x.LeaseWorkerID, &x.LastLeaseProviderID, &x.LastLeaseWorkerID,
		&x.InitialModel, &x.InitialEffort, &x.InitialPermissionMode, &x.InitialSpeed, &x.ArchivedAt, &x.UnarchivedAt, &x.StorageStage, &x.TranscriptPack, &x.Unread, &x.ReadSeq, &x.PeerTurnCount,
		&x.Keepalive, &c.ExpiresAt, &c.TTL, &c.PrefixStable, &c.ContextTokens, &c.ProviderID, &c.State, &c.StopReason,
		&c.NextAt, &c.Until, &c.OnAt, &c.TurnEndedAt, &c.CheckAt, &c.HadWorker, &c.Eager, &c.ReportedEpoch,
		&a.ID, &a.Epoch, &a.ConnID, &a.At, &a.TTL, &a.ContextTokens, &a.Obsolete,
		&c.StartedAt, &c.Model, &c.Attempts, &c.RetryAt, &a.Deadline, &a.CancelPending)
	if x.ParentSessionID != "" {
		x.EffectivePermissionMode, x.EffectiveSpeed = nil, nil
	} else if x.LeaseWorkerID == "" {
		mode, speed := x.PermissionMode, x.Speed
		x.EffectivePermissionMode, x.EffectiveSpeed = &mode, &speed
	}
	x.State = store.SessionState(state)
	x.LastTurnOutcome = store.TurnOutcome(outcome)
	x.ViewTruncated = truncated != 0
	if speedState.Valid {
		aInfo.Speed = &store.FastState{State: speedState.V, Reason: speedReason}
	}
	return x, mapErr(err)
}

// getSessionSQL reads a session by id.
var getSessionSQL = fixedSQL(`SELECT ` + sessionCols + ` FROM sessions WHERE session_id = ?`)

func (o *ops) getSession(ctx context.Context, id string, now int64) (store.Session, error) {
	s, err := o.sessionRow(ctx, id, now)
	if err == nil && s.Draft {
		return store.Session{}, store.ErrNotFound
	}
	return s, err
}

func (o *ops) sessionRow(ctx context.Context, id string, now int64) (store.Session, error) {
	return scanSession(o.q.QueryRow(ctx, getSessionSQL, now, id))
}

// setStateSQL sets a session's state.
var setStateSQL = fixedSQL(`UPDATE sessions SET state = ?, updated_at = ? WHERE session_id = ?`)

func (o *ops) setState(ctx context.Context, id string, state store.SessionState, now int64) error {
	_, err := o.exec(ctx, setStateSQL, string(state), now, id)
	return err
}

var sessionByClientRequestIDQuery = fixedSQL(`SELECT ` + sessionCols + ` FROM sessions
	WHERE project_id = ? AND client_request_id = ? AND deleting = 0 AND draft = 0`)

func (o *ops) GetSessionByClientRequestID(ctx context.Context, projectID, clientRequestID string, now int64) (store.Session, error) {
	if err := store.CheckID("project id", projectID); err != nil {
		return store.Session{}, err
	}
	if err := store.CheckID("client request id", clientRequestID); err != nil {
		return store.Session{}, err
	}
	if now == 0 {
		return store.Session{}, invalid("GetSessionByClientRequestID needs a time")
	}
	return scanSession(o.q.QueryRow(ctx, sessionByClientRequestIDQuery, now, projectID, clientRequestID))
}

// insertSessionSQL inserts an idle session.
var insertSessionSQL = fixedSQL(`INSERT INTO sessions (session_id, user_id, claude_session_id, state, device_id,
	model, permission_mode, pinned_worker_id, created_at, updated_at, project_id, last_activity_at,
	client_request_id, location_index, workspace, local, effort, agent, initial_model, initial_effort,
	name, parent_session_id, agent_path, start_directory, speed, initial_permission_mode, initial_speed, orchestrator, issues, effective_permission_mode, effective_speed, draft)
	VALUES (?,?,?,'idle',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)

func (o *ops) CreateSession(ctx context.Context, s store.Session, maxSessions int) (store.SessionCreated, error) {
	return o.createSession(ctx, s, maxSessions, false)
}

func (o *ops) PromoteDraftSession(ctx context.Context, s store.Session) (store.SessionCreated, error) {
	return o.createSession(ctx, s, 0, true)
}

func (o *ops) createSession(ctx context.Context, s store.Session, maxSessions int, promote bool) (store.SessionCreated, error) {
	var out store.SessionCreated
	if promote && (s.Draft || s.ParentSessionID != "") || s.Draft && (s.ParentSessionID != "" || s.Orchestrator || s.PinnedWorkerID != "") {
		return out, store.ErrInvalid
	}
	for _, c := range []struct{ what, v string }{
		{"session id", s.ID}, {"user id", s.UserID}, {"project id", s.ProjectID}, {"claude session id", s.ClaudeSessionID}, {"device id", s.DeviceID},
	} {
		if err := store.CheckID(c.what, c.v); err != nil {
			return out, err
		}
	}
	for _, c := range []struct{ what, v string }{
		{"permission mode", s.PermissionMode}, {"client request id", s.ClientRequestID}, {"pinned worker id", s.PinnedWorkerID},
	} {
		if err := store.CheckOptionalID(c.what, c.v); err != nil {
			return out, err
		}
	}
	if s.ParentSessionID == "" {
		if (s.ClientRequestID == "") != s.Draft || s.Name != "" || s.AgentInfo != (store.AgentInfo{}) {
			return out, store.ErrInvalid
		}
	} else {
		if err := store.CheckID("parent session id", s.ParentSessionID); err != nil {
			return out, err
		}
		if err := store.CheckSessionName(s.Name); err != nil {
			return out, err
		}
		s.AgentInfo.Path = s.StartDirectory
		if s.Orchestrator || s.StartDirectory == "" || s.ClientRequestID != "" {
			return out, store.ErrInvalid
		}
	}
	if s.CreatedAt == 0 {
		return out, invalid("session needs a creation time")
	}
	s.Speed = store.DefaultSpeed(s.Speed)
	if !store.ValidSpeed(s.Agent, s.Speed) {
		return out, invalid("invalid speed")
	}
	if s.Effort == "" && s.Agent != store.AgentCodex {
		s.Effort = store.FallbackEffort
	}
	if !store.ValidAgentEffort(s.Agent, s.Effort) {
		return out, invalid("unknown effort %q", s.Effort)
	}
	if s.Model != "" && !store.ValidModel(s.Model) {
		return out, invalid("invalid model")
	}
	if s.Agent == "" {
		s.Agent = store.AgentClaudeCode
	}
	if s.Agent == store.AgentCodex {
		if s.PinnedWorkerID != "" || s.Keepalive ||
			(s.ParentSessionID != "" && s.PermissionMode != "") || !store.ValidCodexPermissionMode(s.PermissionMode) {
			return out, invalid("invalid Codex permission mode, worker pin or keepalive")
		}
		s.PermissionMode = store.CanonicalCodexPermissionMode(s.PermissionMode)
	}
	if !s.Agent.Valid() {
		return out, invalid("unknown agent %q", s.Agent)
	}
	if s.State != "" && s.State != store.SessionIdle {
		return out, invalid("a new session starts idle, not %q", s.State)
	}
	if !promote && maxSessions < 1 {
		return out, invalid("maxSessions must be positive")
	}
	if s.StartDirectory != "" {
		if err := checkCwd(store.SessionCwd{Cwd: s.StartDirectory}); err != nil {
			return out, err
		}
	}
	err := o.unit(ctx, func(tx *ops) error {
		if err := tx.q.QueryRow(ctx, `SELECT ledger_and_issues FROM projects WHERE id = ? AND user_id = ? AND deleting = 0`, s.ProjectID, s.UserID).Scan(&s.Issues); err != nil {
			return mapErr(err)
		}
		if s.ParentSessionID != "" {
			parent, err := tx.GetSession(ctx, s.ParentSessionID, s.CreatedAt)
			if err != nil {
				return err
			}
			if parent.ProjectID != s.ProjectID || parent.DeviceID != s.DeviceID || parent.ParentSessionID != "" || parent.State == store.SessionReadOnly {
				return store.ErrInvalid
			}
			s.Issues = parent.Issues
			if err := tx.checkAgentCapacity(ctx, s.ParentSessionID); err != nil {
				return err
			}
		} else if s.Draft {
			old, err := tx.GetDraftSession(ctx, s.UserID, s.ProjectID, s.CreatedAt)
			if err == nil {
				out.Session = old
				return nil
			}
			if !isNotFound(err) {
				return err
			}
		} else {
			old, err := tx.GetSessionByClientRequestID(ctx, s.ProjectID, s.ClientRequestID, s.CreatedAt)
			switch {
			case err == nil:
				if (promote && old.ID != s.ID) || !old.MatchesCreate(&s.LocationIndex, s.PinnedWorkerID, s.Model, s.Effort, s.PermissionMode, s.Speed) || old.Agent != s.Agent || old.Orchestrator != s.Orchestrator {
					return fmt.Errorf("%w: client request %q was used for a different session", store.ErrExists, s.ClientRequestID)
				}
				out.Session = old
				return nil
			case !isNotFound(err):
				return err
			}
		}
		initialMode := s.PermissionMode
		if s.Agent == store.AgentClaudeCode {
			initialMode = cmp.Or(initialMode, "auto")
		}
		if promote {
			if err := tx.rewriteDraft(ctx, s, initialMode); err != nil {
				return err
			}
			var err error
			out.Session, err = tx.GetSession(ctx, s.ID, s.CreatedAt)
			out.Created = err == nil
			return err
		}
		if _, err := tx.DeletedSessionOwner(ctx, s.ID); err == nil {
			return fmt.Errorf("%w: session ID belongs to a recently deleted session", store.ErrExists)
		} else if !isNotFound(err) {
			return err
		}
		var n int
		if err := tx.q.QueryRow(ctx, `SELECT COUNT(*) FROM sessions WHERE user_id = ?`, s.UserID).Scan(&n); err != nil {
			return mapErr(err)
		}
		if n >= maxSessions {
			return &store.LimitError{What: store.LimitSessions, Max: maxSessions, Count: n}
		}
		name, err := reserveSessionName(ctx, tx.q, s.ProjectID, s.Name)
		if err != nil {
			return err
		}

		if _, err := tx.exec(ctx, insertSessionSQL,
			s.ID, s.UserID, s.ClaudeSessionID, s.DeviceID, nstr(s.Model), nstr(s.PermissionMode),
			nstr(s.PinnedWorkerID), s.CreatedAt, s.CreatedAt, s.ProjectID, s.CreatedAt, nstr(s.ClientRequestID), s.LocationIndex, b2i(s.Workspace),
			b2i(s.Local), s.Effort, string(s.Agent), s.Model, s.Effort,
			name, nstr(s.ParentSessionID), s.AgentInfo.Path, s.StartDirectory, s.Speed, initialMode, s.Speed, s.Orchestrator, s.Issues, s.PermissionMode, s.Speed, s.Draft); err != nil {
			return err
		}
		if _, err := tx.exec(ctx, `INSERT INTO session_leases (session_id) VALUES (?)`, s.ID); err != nil {
			return err
		}
		if s.StartDirectory != "" {
			if _, err := tx.exec(ctx, `INSERT INTO session_cwds (session_id, agent_id, cwd, updated_at) VALUES (?, '', ?, ?)`, s.ID, s.StartDirectory, s.CreatedAt); err != nil {
				return err
			}
		}
		out.Session, err = tx.GetSessionIncludingDraft(ctx, s.ID, s.CreatedAt)
		out.Created = err == nil
		return err
	})
	if err != nil {
		return store.SessionCreated{}, err
	}
	return out, nil
}

func checkCwd(c store.SessionCwd) error {
	if err := store.CheckOptionalID("agent id", c.AgentID); err != nil {
		return err
	}
	return store.CheckText("working directory", c.Cwd, store.MaxPathBytes, false)
}

func (o *ops) GetSession(ctx context.Context, sessionID string, now int64) (store.Session, error) {
	s, err := o.GetSessionIncludingDeleting(ctx, sessionID, now)
	if err == nil && s.Deleting {
		return store.Session{}, store.ErrNotFound
	}
	return s, err
}

func (o *ops) GetSessions(ctx context.Context, sessionIDs []string, now int64) ([]store.Session, error) {
	if now == 0 {
		return nil, invalid("GetSessions needs a time")
	}
	if len(sessionIDs) == 0 || len(sessionIDs) > store.MaxSessionBatch {
		return nil, invalid("session batch needs 1..%d session ids", store.MaxSessionBatch)
	}
	if err := store.CheckIDs("session id", sessionIDs); err != nil {
		return nil, err
	}
	query := `SELECT ` + sessionCols + ` FROM sessions WHERE session_id IN (` + placeholders(len(sessionIDs)) + `) AND deleting = 0 AND draft = 0`
	rows, err := o.q.QueryContext(ctx, query, append([]any{now}, anys(sessionIDs)...)...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanSession)
}

func (o *ops) GetSessionIncludingDeleting(ctx context.Context, sessionID string, now int64) (store.Session, error) {
	if now == 0 {
		return store.Session{}, invalid("GetSession needs a time")
	}
	return o.getSession(ctx, sessionID, now)
}

func (o *ops) UserTranscriptBytes(ctx context.Context, userID string) (int64, error) {
	var n int64
	err := o.q.QueryRow(ctx, `SELECT transcript_bytes FROM users WHERE id = ?`, userID).Scan(&n)
	return n, mapErr(err)
}

func (o *ops) ApplyModelFallback(ctx context.Context, s store.Session, model store.OfferedModel) error {
	if s.Model != model.ModelID {
		return store.ErrInvalid
	}
	return o.unit(ctx, func(tx *ops) error {
		if !model.SupportsSpeed(s.Speed) {
			if _, err := tx.exec(ctx, `UPDATE sessions SET speed = 'standard', effective_speed = 'standard' WHERE session_id = ?`, s.ID); err != nil {
				return err
			}
		}
		if model.SupportsEffort(s.Effort) {
			return nil
		}
		effort := model.StartEffort()
		if _, err := tx.exec(ctx, `UPDATE sessions SET effort = ? WHERE session_id = ?`, effort, s.ID); err != nil {
			return err
		}
		// Keep the original request for retries. Redelivery must not restore
		// the obsolete effort over the repaired lease configuration.
		_, err := tx.exec(ctx, `UPDATE session_inputs SET pending_effort = ?
 WHERE session_id = ? AND kind = 'user' AND state <> 'persisted'
 AND coalesce(pending_model, model, ?) = ?`, effort, s.ID, s.Model, s.Model)
		return err
	})
}

func (o *ops) ApplySelectionReport(ctx context.Context, f store.Fence, setting, applied, effective string) (bool, error) {
	var changed bool
	err := o.fenced(ctx, f, func(tx *ops) error {
		s, err := tx.getSession(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if s.ParentSessionID != "" {
			return store.ErrInvalid
		}
		switch setting {
		case "model":
			if !store.ValidModel(applied) || !store.ValidModel(effective) {
				return store.ErrInvalid
			}
			if applied != s.Model || applied == effective {
				return nil
			}
			// As in checkLeaseInputSelection, use the lease's provider even
			// if the worker has since been assigned to another account.
			p, err := tx.GetProvider(ctx, s.UserID, s.LeaseProviderID, f.Now)
			if err != nil {
				return err
			}
			row, ok := p.ModelOn(f.WorkerID, effective)
			if !ok {
				return store.ErrInvalid
			}
			if _, err := tx.exec(ctx, `UPDATE sessions SET model = ? WHERE session_id = ?`, effective, s.ID); err != nil {
				return err
			}
			s.Model = effective
			if err := tx.ApplyModelFallback(ctx, s, row); err != nil {
				return err
			}
		case "effort":
			if !store.ValidAgentEffort(s.Agent, applied) || !store.ValidAgentEffort(s.Agent, effective) {
				return store.ErrInvalid
			}
			if applied != s.Effort || applied == effective {
				return nil
			}
			if _, err := tx.exec(ctx, `UPDATE sessions SET effort = ? WHERE session_id = ?`, effective, s.ID); err != nil {
				return err
			}
		default:
			return store.ErrInvalid
		}
		changed = true
		return nil
	})
	return changed && err == nil, err
}

func (o *ops) SaveSettings(ctx context.Context, s store.Session) error {
	if s.ParentSessionID != "" || !store.ValidSpeed(s.Agent, s.Speed) || s.EffectiveSpeed != nil && !store.ValidSpeed(s.Agent, *s.EffectiveSpeed) {
		return store.ErrInvalid
	}
	n, err := o.exec(ctx, `UPDATE sessions SET permission_mode = ?, speed = ?,
  effective_permission_mode = ?, effective_speed = ? WHERE session_id = ? AND parent_session_id IS NULL AND draft = 0`,
		nstr(s.PermissionMode), s.Speed, s.EffectivePermissionMode, s.EffectiveSpeed, s.ID)
	if err == nil && n == 0 {
		return store.ErrInvalid
	}
	return err
}

func (o *ops) SetSessionTitle(ctx context.Context, sessionID, title string) error {
	if err := store.CheckID("session id", sessionID); err != nil {
		return err
	}
	if title == "" || len(title) > store.MaxSessionTitleBytes {
		return invalid("title must be 1..%d bytes", store.MaxSessionTitleBytes)
	}
	n, err := o.exec(ctx, `UPDATE sessions SET title = ? WHERE session_id = ? AND deleting = 0 AND draft = 0`, title, sessionID)
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

func (o *ops) SetSessionsArchived(ctx context.Context, webUserID string, sessionIDs []string, archived bool, at int64) error {
	if at == 0 {
		return invalid("SetSessionsArchived needs a time")
	}
	return o.updateOwnedSessions(ctx, webUserID, sessionIDs, func(tx *ops, scope string, args []any) error {
		count, err := tx.count(ctx, `SELECT COUNT(*) FROM sessions`+scope+" AND parent_session_id IS NOT NULL", args...)
		if err != nil {
			return err
		}
		if count != 0 {
			return invalid("agents cannot be archived")
		}
		update, condition := "archived_at = ?, "+clearKeepalive, "archived_at = 0"
		if !archived {
			update, condition = `archived_at = 0, unarchived_at = ?1,
				state = CASE WHEN state = 'idle' AND EXISTS (
					SELECT 1 FROM session_inputs i WHERE i.session_id = sessions.session_id AND i.state = 'pending' AND i.deferred = 0 AND (i.note = 'agent_stopped' OR (i.note = 'peer_message' AND sessions.peer_turn_count < `+peerTurnLimit+`))
				) AND NOT EXISTS (
					SELECT 1 FROM session_leases l WHERE l.session_id = sessions.session_id AND l.holder_worker_id IS NOT NULL AND l.expires_at > ?1
				) THEN 'queued' ELSE state END`, "archived_at <> 0"
		}
		if archived {
			if err := tx.idleArchivedNoteQueue(ctx, scope+" AND archived_at = 0", args, at); err != nil {
				return err
			}
			if _, err := tx.exec(ctx, `UPDATE sessions SET updated_at = ?, interrupt_turn_no = turn_count
				WHERE state = 'running' AND deleting = 0 AND parent_session_id IN (SELECT session_id FROM sessions`+scope+
				` AND archived_at = 0) AND interrupt_turn_no < turn_count`, append([]any{at}, args...)...); err != nil {
				return err
			}
		}
		_, err = tx.exec(ctx, `UPDATE sessions SET `+update+scope+" AND "+condition, append([]any{at}, args...)...)
		return err
	})
}

func (o *ops) idleArchivedNoteQueue(ctx context.Context, scope string, args []any, at int64) error {
	// A queued session that only had notifications to deliver no longer
	// needs a worker. A live lease retains its state until normal release.
	_, err := o.exec(ctx, `UPDATE sessions SET state = 'idle'`+scope+` AND state = 'queued'
		AND EXISTS (SELECT 1 FROM session_inputs WHERE session_id = sessions.session_id AND note IN ('agent_stopped', 'peer_message') AND state = 'pending')
		AND NOT EXISTS (SELECT 1 FROM session_leases WHERE session_id = sessions.session_id AND holder_worker_id IS NOT NULL AND expires_at > ?)
		AND NOT EXISTS (SELECT 1 FROM session_inputs WHERE session_id = sessions.session_id AND state = 'pending' AND deferred = 0 AND note NOT IN ('agent_stopped', 'peer_message'))
		AND NOT EXISTS (SELECT 1 FROM session_jobs sj JOIN jobs j USING (device_id, boot_id, job_id)
			WHERE sj.session_id = sessions.session_id AND sj.notice = 'no' AND j.state <> 'running')`, append(args, at)...)
	return err
}

func (o *ops) SetSessionsRead(ctx context.Context, webUserID string, sessionIDs []string, read bool) error {
	return o.updateOwnedSessions(ctx, webUserID, sessionIDs, func(tx *ops, scope string, args []any) error {
		if read {
			_, err := tx.exec(ctx, `UPDATE sessions SET unread = 0, read_seq = last_event_seq`+scope, args...)
			return err
		}
		_, err := tx.exec(ctx, `UPDATE sessions SET unread = 1, read_seq = COALESCE((
			SELECT seq - 1 FROM session_events INDEXED BY session_events_turn_started
			WHERE session_id = sessions.session_id AND kind = 'TURN_STARTED' ORDER BY seq DESC LIMIT 1
		), 0)`+scope+` AND unread = 0 AND parent_session_id IS NULL`, args...)
		return err
	})
}

func (o *ops) updateOwnedSessions(ctx context.Context, webUserID string, sessionIDs []string, update func(*ops, string, []any) error) error {
	if err := store.CheckID("web user id", webUserID); err != nil {
		return err
	}
	if len(sessionIDs) == 0 || len(sessionIDs) > store.MaxSessionBatch {
		return invalid("session batch needs 1..%d session ids", store.MaxSessionBatch)
	}
	seen := make(map[string]struct{}, len(sessionIDs))
	for _, id := range sessionIDs {
		if err := store.CheckID("session id", id); err != nil {
			return err
		}
		if _, exists := seen[id]; exists {
			return invalid("session batch contains duplicate session ids")
		}
		seen[id] = struct{}{}
	}
	scope := ` WHERE session_id IN (` + placeholders(len(sessionIDs)) + `) AND deleting = 0
		AND project_id IN (SELECT id FROM projects WHERE user_id = ? AND deleting = 0)`
	args := append(anys(sessionIDs), webUserID)
	return o.atomic(ctx, func(tx *ops) error {
		var count, drafts int
		if err := tx.q.QueryRow(ctx, `SELECT COUNT(*), coalesce(sum(draft),0) FROM sessions`+scope, args...).Scan(&count, &drafts); err != nil {
			return mapErr(err)
		}
		if count != len(sessionIDs) {
			return store.ErrNotFound
		}
		if drafts > 0 {
			return store.ErrDraft
		}
		return update(tx, scope, args)
	})
}

func (o *ops) ListSessions(ctx context.Context, f store.SessionFilter) ([]store.Session, error) {
	if err := store.CheckLimit(f.Limit); err != nil {
		return nil, err
	}
	if err := store.CheckOptionalID("user id", f.UserID); err != nil {
		return nil, err
	}
	if err := store.CheckOptionalID("project id", f.ProjectID); err != nil {
		return nil, err
	}
	if err := store.CheckOptionalID("web user id", f.WebUserID); err != nil {
		return nil, err
	}
	if f.DraftsOnly && (f.Runnable || f.IncludeDrafts) {
		return nil, invalid("conflicting draft session filters")
	}
	if f.Now == 0 {
		return nil, invalid("ListSessions needs a time")
	}
	if len(f.ParentSessionIDs) > store.MaxSessionBatch {
		return nil, invalid("at most %d parent session ids", store.MaxSessionBatch)
	}
	if len(f.ParentSessionIDs) > 0 && f.ParentSessionID != "" {
		return nil, invalid("cannot combine a parent session id with a list of parent session ids")
	}
	if len(f.States) > 5 {
		return nil, invalid("too many session states")
	}
	for _, st := range f.States {
		if !st.Valid() {
			return nil, invalid("unknown session state %q", st)
		}
	}
	query, args := listSessionsQuery(f)
	rows, err := o.q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanSession)
}

func listSessionsQuery(f store.SessionFilter) (string, []any) {
	var where []string
	if f.DraftsOnly {
		where = append(where, "draft = 1")
	} else if !f.IncludeDrafts || f.Runnable {
		where = append(where, "draft = 0")
	}
	if !f.IncludeDeleting {
		where = append(where, "deleting = 0")
	}
	if f.Archived != nil {
		if *f.Archived {
			where = append(where, "archived_at <> 0")
		} else {
			where = append(where, "archived_at = 0")
		}
	}
	args := []any{f.Now}
	if f.MainOnly {
		where = append(where, "parent_session_id IS NULL")
	}
	if f.ParentSessionID != "" {
		where, args = append(where, "parent_session_id = ?"), append(args, f.ParentSessionID)
	}
	if len(f.ParentSessionIDs) > 0 {
		where = append(where, "parent_session_id IN ("+placeholders(len(f.ParentSessionIDs))+")")
		args = append(args, anys(f.ParentSessionIDs)...)
	}
	if f.UserID != "" {
		where, args = append(where, "user_id = ?"), append(args, f.UserID)
	}
	if f.ProjectID != "" {
		where, args = append(where, "project_id = ?"), append(args, f.ProjectID)
	}
	if f.WebUserID != "" {
		// Session creation stores the project owner's ID on the session.
		// Use it for the user-wide keyset scan and confirm project ownership.
		where = append(where, `user_id = ? AND EXISTS (SELECT 1 FROM projects p
			WHERE p.id = sessions.project_id AND p.user_id = sessions.user_id)`)
		args = append(args, f.WebUserID)
	}
	if f.Runnable {
		where = append(where, "NOT "+workspaceBlocked)
	}
	order, compare := "DESC", "<"
	if f.Oldest {
		order, compare = "ASC", ">"
	}
	if f.After != nil {
		column := "last_activity_at"
		if f.NewestCreated {
			column = "created_at"
		}
		where = append(where, "("+column+", session_id) "+compare+" (?, ?)")
		args = append(args, f.After.LastActivityAt, f.After.ID)
	}
	if len(f.States) > 0 {
		where, args = append(where, "state IN ("+placeholders(len(f.States))+")"), append(args, anys(f.States)...)
	}
	q := `SELECT ` + sessionCols + ` FROM sessions`
	if len(where) != 0 {
		q += ` WHERE ` + strings.Join(where, " AND ")
	}
	if f.NewestCreated {
		return q + ` ORDER BY created_at DESC, session_id DESC LIMIT ?`, append(args, f.Limit)
	}
	return q + ` ORDER BY last_activity_at ` + order + `, session_id ` + order + ` LIMIT ?`, append(args, f.Limit)
}

func (o *ops) GetSessionCwd(ctx context.Context, sessionID string) (store.SessionCwd, error) {
	if err := store.CheckID("session id", sessionID); err != nil {
		return store.SessionCwd{}, err
	}
	return scanCwd(o.q.QueryRow(ctx, `SELECT '', COALESCE(c.cwd, ''), COALESCE(c.updated_at, 0)
		FROM sessions s LEFT JOIN session_cwds c ON c.session_id = s.session_id AND c.agent_id = ''
		WHERE s.session_id = ? AND s.deleting = 0`, sessionID))
}

func (o *ops) MarkSessionDeleting(ctx context.Context, sessionID string, at int64) error {
	if err := store.CheckID("session id", sessionID); err != nil {
		return err
	}
	if at == 0 {
		return invalid("MarkSessionDeleting needs a time")
	}
	return o.unit(ctx, func(tx *ops) error {
		n, err := tx.exec(ctx, `UPDATE sessions SET deleting = 1, deletion_deadline = ?, `+clearKeepalive+`
			WHERE (session_id = ?2 OR parent_session_id = ?2) AND deleting = 0`, at+store.DeletingLeaseGraceMs, sessionID)
		if err != nil {
			return err
		}
		if n == 0 {
			return store.ErrNotFound
		}
		if _, err := tx.exec(ctx, `UPDATE session_leases SET expires_at = MIN(expires_at, ?)
			WHERE session_id IN (SELECT session_id FROM sessions WHERE session_id = ?2 OR parent_session_id = ?2)
			AND holder_worker_id IS NOT NULL`, at+store.DeletingLeaseGraceMs, sessionID); err != nil {
			return err
		}
		return tx.endDeletingApprovals(ctx, "session_id = ?1 OR parent_session_id = ?1", sessionID, at)
	})
}

func (o *ops) DeletedSessionOwner(ctx context.Context, sessionID string) (string, error) {
	var userID string
	err := o.q.QueryRow(ctx, `SELECT user_id FROM deleted_sessions WHERE session_id = ?`, sessionID).Scan(&userID)
	return userID, mapErr(err)
}

func (o *ops) PruneDeletedSessions(ctx context.Context, before int64, limit int) (int, error) {
	if err := store.CheckLimit(limit); err != nil {
		return 0, err
	}
	return o.exec(ctx, `DELETE FROM deleted_sessions WHERE session_id IN (
		SELECT session_id FROM deleted_sessions WHERE deleted_at < ? ORDER BY deleted_at, session_id LIMIT ?)`, before, limit)
}

func (o *ops) ListDeletingSessions(ctx context.Context, after string, now int64, limit int) ([]store.Session, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	rows, err := o.q.QueryContext(ctx, `SELECT `+sessionCols+` FROM sessions
		WHERE deleting = 1 AND session_id > ?
		AND NOT EXISTS (SELECT 1 FROM sessions child WHERE child.parent_session_id = sessions.session_id)
		ORDER BY session_id LIMIT ?`, now, after, limit)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, scanSession)
}

func (o *ops) InterruptSession(ctx context.Context, sessionID string, at int64) (store.Session, store.Lease, bool, error) {
	if err := store.CheckID("session id", sessionID); err != nil {
		return store.Session{}, store.Lease{}, false, err
	}
	if at == 0 {
		return store.Session{}, store.Lease{}, false, invalid("InterruptSession needs a time")
	}
	var s store.Session
	var l store.Lease
	var changed bool
	err := o.unit(ctx, func(tx *ops) error {
		n, err := tx.exec(ctx, `UPDATE sessions SET updated_at = ?2, interrupt_turn_no = (
				SELECT MAX(turn_no) FROM session_turns WHERE session_id = ?1 AND ended_at IS NULL)
			WHERE session_id = ?1 AND deleting = 0 AND state <> 'read_only' AND (SELECT MAX(turn_no) FROM session_turns WHERE session_id = ?1 AND ended_at IS NULL)
				> interrupt_turn_no`, sessionID, at)
		if err != nil {
			return err
		}
		changed = n > 0
		if s, err = tx.GetSession(ctx, sessionID, at); err != nil {
			return err
		}
		l, err = tx.getLease(ctx, sessionID)
		return err
	})
	return s, l, changed, err
}

func (o *ops) RequestBgTaskStop(ctx context.Context, sessionID, taskID string, at int64) (bool, error) {
	if err := store.CheckID("session id", sessionID); err != nil {
		return false, err
	}
	if err := store.CheckID("task id", taskID); err != nil {
		return false, err
	}
	if at == 0 {
		return false, invalid("RequestBgTaskStop needs a time")
	}
	var changed bool
	err := o.unit(ctx, func(tx *ops) error {
		// Only tasks recorded under the live lease of a writable session
		// can receive a stop request.
		var requested *int64
		err := tx.q.QueryRow(ctx, `SELECT b.stop_requested_at FROM session_bgtasks b
			JOIN session_leases l ON l.session_id = b.session_id
			JOIN sessions s ON s.session_id = b.session_id
			WHERE b.session_id = ? AND b.task_id = ? AND b.epoch = l.epoch AND l.holder_worker_id IS NOT NULL
				AND l.expires_at > ? AND s.state <> 'read_only' AND s.deleting = 0`,
			sessionID, taskID, at).Scan(&requested)
		if err != nil {
			return mapErr(err)
		}
		if requested != nil {
			return nil
		}
		changed = true
		_, err = tx.exec(ctx, `UPDATE session_bgtasks SET stop_requested_at = ? WHERE session_id = ? AND task_id = ?`, at, sessionID, taskID)
		return err
	})
	return changed, err
}

func (o *ops) DeleteSession(ctx context.Context, sessionID string, now int64) error {
	if err := store.CheckID("session id", sessionID); err != nil {
		return err
	}
	if now == 0 {
		return invalid("DeleteSession needs a time")
	}
	if o.db == nil {
		return invalid("DeleteSession runs its own transactions; call it on the store, not inside a Tx")
	}
	for {
		var child string
		err := o.q.QueryRow(ctx, `SELECT session_id FROM sessions WHERE parent_session_id = ? LIMIT 1`, sessionID).Scan(&child)
		if err != nil && !isNotFound(mapErr(err)) {
			return mapErr(err)
		}
		if child != "" {
			if err := o.DeleteSession(ctx, child, now); err != nil && !isNotFound(err) {
				return err
			}
			continue
		}
		done := false
		err = o.unit(ctx, func(tx *ops) error {
			s, err := tx.deletable(ctx, sessionID, now)
			if err != nil {
				return err
			}
			// Transcript entries first, a chunk at a time, keeping every
			// byte counter in step.
			rows, err := tx.q.QueryContext(ctx, `DELETE FROM transcript_entries WHERE rowid IN (
				SELECT rowid FROM transcript_entries WHERE session_id = ? LIMIT ?) RETURNING subpath, bytes`,
				sessionID, store.DeleteChunkRows)
			if err != nil {
				return mapErr(err)
			}
			type gone struct {
				subpath string
				bytes   int64
			}
			removed, err := collect(rows, func(sc scanner) (gone, error) {
				var g gone
				return g, mapErr(sc.Scan(&g.subpath, &g.bytes))
			})
			if err != nil {
				return err
			}
			if len(removed) > 0 {
				if s.StorageStage.Cold() {
					return nil // The pack still accounts for the entire transcript.
				}
				per := map[string]int64{}
				var total int64
				for _, g := range removed {
					per[g.subpath] += g.bytes
					total += g.bytes
				}
				for sub, b := range per {
					if _, err := tx.exec(ctx, `UPDATE transcript_subpaths SET bytes = bytes - ? WHERE session_id = ? AND subpath = ?`,
						b, sessionID, sub); err != nil {
						return err
					}
				}
				return tx.chargeTranscript(ctx, sessionID, s.UserID, -total)
			}
			n, err := tx.exec(ctx, `DELETE FROM calls WHERE rowid IN (
				SELECT rowid FROM calls WHERE session_id = ? AND user_id = ? LIMIT ?)`, sessionID, s.UserID, store.DeleteChunkRows)
			if err != nil || n > 0 {
				return err
			}
			// The bounded rest: every other table hangs off the session.
			if _, err := tx.exec(ctx, `DELETE FROM jobs WHERE session_id = ? AND user_id = ?`, sessionID, s.UserID); err != nil {
				return err
			}
			if drained, err := tx.deleteAttachmentBatch(ctx, sessionID, s.UserID, now); err != nil || !drained {
				return err
			}
			if err := tx.chargeTranscript(ctx, sessionID, s.UserID, -s.TranscriptBytes); err != nil {
				return err
			}
			if s.TranscriptPack != "" {
				if err := tx.dropPackRef(ctx, sessionID, s.UserID, now); err != nil {
					return err
				}
			}
			// The snapshot on the device outlives the row: it is removed
			// later, when the device can be reached.
			if err := tx.removeSessionLedger(ctx, sessionID, now); err != nil {
				return err
			}
			if _, err := tx.exec(ctx, `INSERT INTO deleted_sessions (session_id, user_id, deleted_at) VALUES (?, ?, ?)`,
				sessionID, s.UserID, now); err != nil {
				return err
			}
			_, err = tx.exec(ctx, `DELETE FROM sessions WHERE session_id = ?`, sessionID)
			done = err == nil
			return err
		})
		if err != nil || done {
			return err
		}
		if hook := o.db.afterDeleteChunk; hook != nil {
			if err := hook(); err != nil {
				return err
			}
		}
	}
}

// deletable returns the session when DeleteSession's preconditions hold.
func (o *ops) deletable(ctx context.Context, sessionID string, now int64) (store.Session, error) {
	s, err := o.sessionRow(ctx, sessionID, now)
	if err != nil {
		return s, err
	}
	if !s.Deleting {
		return s, fmt.Errorf("%w: session %q is not deleting", store.ErrSessionActive, sessionID)
	}
	l, err := o.getLease(ctx, sessionID)
	if err != nil {
		return s, err
	}
	if l.Live(now) {
		return s, fmt.Errorf("%w: worker %q holds the lease", store.ErrSessionActive, l.WorkerID)
	}
	var active int
	if err := o.q.QueryRow(ctx, `SELECT COUNT(*) FROM calls WHERE session_id = ? AND user_id = ? AND state IN `+activeCallStates,
		sessionID, s.UserID).Scan(&active); err != nil {
		return s, mapErr(err)
	}
	if active > 0 {
		return s, fmt.Errorf("%w: %d calls have no outcome yet", store.ErrSessionActive, active)
	}
	return s, nil
}

// chargeTranscript adds delta to the session's and the user's transcript
// charge.
func (o *ops) chargeTranscript(ctx context.Context, sessionID, userID string, delta int64) error {
	if delta == 0 {
		return nil
	}
	if _, err := o.exec(ctx, `UPDATE sessions SET transcript_bytes = transcript_bytes + ? WHERE session_id = ?`, delta, sessionID); err != nil {
		return err
	}
	_, err := o.exec(ctx, `UPDATE users SET transcript_bytes = transcript_bytes + ? WHERE id = ?`, delta, userID)
	return err
}

func (o *ops) TranscriptRepaired(ctx context.Context, f store.Fence) (store.Session, bool, error) {
	var s store.Session
	var repaired bool
	err := o.fenced(ctx, f, func(tx *ops) error {
		n, err := tx.exec(ctx, `UPDATE sessions SET state = 'idle', broken_turn_no = 0, updated_at = ? WHERE session_id = ? AND state = 'broken'`,
			f.Now, f.SessionID)
		if err != nil {
			return err
		}
		repaired = n > 0
		s, err = tx.getSession(ctx, f.SessionID, f.Now)
		return err
	})
	return s, repaired, err
}

func (o *ops) SettleSession(ctx context.Context, sessionID string, now int64) (store.SessionSettled, error) {
	if err := store.CheckID("session id", sessionID); err != nil {
		return store.SessionSettled{}, err
	}
	if now == 0 {
		return store.SessionSettled{}, invalid("SettleSession needs a time")
	}
	var out store.SessionSettled
	err := o.unit(ctx, func(tx *ops) error {
		l, err := tx.getLease(ctx, sessionID)
		if err != nil {
			return err
		}
		if l.WorkerID != "" && l.ExpiresAt <= now {
			loss, err := tx.loseLease(ctx, l, now)
			if err != nil {
				return err
			}
			out.Loss = &loss
			if l, err = tx.getLease(ctx, sessionID); err != nil {
				return err
			}
		}
		s, err := tx.getSession(ctx, sessionID, now)
		if err != nil {
			return err
		}
		if s.State == store.SessionIdle && !l.Live(now) {
			work, err := tx.pendingWork(ctx, sessionID)
			if err != nil {
				return err
			}
			if work {
				if err := tx.setState(ctx, sessionID, store.SessionQueued, now); err != nil {
					return err
				}
				if s, err = tx.getSession(ctx, sessionID, now); err != nil {
					return err
				}
			}
		}
		out.Session, out.Lease = s, l
		return nil
	})
	return out, err
}

// pendingWork reports whether the session has work for a worker: a
// pending input that is not deferred, or a job that ended and whose
// notification was not handed.
func (o *ops) pendingWork(ctx context.Context, sessionID string) (bool, error) {
	var work bool
	err := o.q.QueryRow(ctx, `SELECT
		EXISTS (SELECT 1 FROM session_inputs i JOIN sessions s USING (session_id)
			WHERE i.session_id = ?1 AND i.state = 'pending' AND `+startsTurn+`)
		OR EXISTS (SELECT 1 FROM session_jobs sj JOIN jobs j
			ON j.device_id = sj.device_id AND j.boot_id = sj.boot_id AND j.job_id = sj.job_id
			WHERE sj.session_id = ?1 AND sj.notice = 'no' AND j.state <> 'running'
			AND j.user_id = (SELECT user_id FROM sessions WHERE session_id = ?1))`, sessionID).Scan(&work)
	return work, mapErr(err)
}

// Leases.

const leaseCols = `session_id, epoch, holder_worker_id, holder_boot_id, holder_conn_id, acquired_at, expires_at, provider_id, provider_credential_version, keepalive_only, user_display_name, ledger_path, memory_path`

func scanLease(s scanner) (store.Lease, error) {
	var l store.Lease
	err := s.Scan(&l.SessionID, &l.Epoch, nullStr{&l.WorkerID}, nullStr{&l.BootID}, nullStr{&l.ConnID},
		nullInt{&l.AcquiredAt}, nullInt{&l.ExpiresAt}, nullStr{&l.ProviderID}, &l.ProviderCredentialVersion, &l.KeepaliveOnly, &l.UserDisplayName, &l.LedgerPath, &l.MemoryPath)
	return l, mapErr(err)
}

// getLeaseSQL reads a session's lease.
var getLeaseSQL = fixedSQL(`SELECT ` + leaseCols + ` FROM session_leases WHERE session_id = ?`)

func (o *ops) getLease(ctx context.Context, sessionID string) (store.Lease, error) {
	return scanLease(o.q.QueryRow(ctx, getLeaseSQL, sessionID))
}

// checkHolder validates the ids that name a holder's connection.
func checkHolder(worker, boot, conn string) error {
	for _, c := range []struct{ what, v string }{{"worker id", worker}, {"boot id", boot}, {"connection id", conn}} {
		if err := store.CheckID(c.what, c.v); err != nil {
			return err
		}
	}
	return nil
}

func checkFence(f store.Fence) error {
	if err := store.CheckID("session id", f.SessionID); err != nil {
		return err
	}
	if err := checkHolder(f.WorkerID, f.BootID, f.ConnID); err != nil {
		return err
	}
	if f.Epoch < 1 || f.Now == 0 {
		return invalid("fence needs an epoch of at least 1 and a time")
	}
	return nil
}

// fence returns the lease when f matches it, else *FencedError.
func (o *ops) fence(ctx context.Context, f store.Fence) (store.Lease, error) {
	l, err := o.getLease(ctx, f.SessionID)
	if err != nil {
		return l, err
	}
	if l.Epoch != f.Epoch || l.WorkerID != f.WorkerID || l.BootID != f.BootID || l.ConnID != f.ConnID || l.ExpiresAt <= f.Now {
		return l, &store.FencedError{Epoch: l.Epoch}
	}
	return l, nil
}

// inputInTranscript holds for a session_inputs row whose input the CLI
// got: the transcript has an entry with the input's id (a message that
// started a turn), or a queued_command attachment naming it (a message
// absorbed into a running turn, store.QueuedCommandSource).
const inputInTranscript = `(EXISTS (SELECT 1 FROM transcript_entries t
		WHERE t.session_id = session_inputs.session_id AND t.uuid = session_inputs.input_id)
	OR EXISTS (SELECT 1 FROM transcript_entries t
		WHERE t.session_id = session_inputs.session_id AND t.source_uuid = session_inputs.input_id))`

// loseLease clears l's holder and applies the lease-loss rule at now.
func (o *ops) loseLease(ctx context.Context, l store.Lease, now int64) (store.LeaseLoss, error) {
	loss := store.LeaseLoss{Released: l}
	if _, err := o.exec(ctx, `UPDATE session_leases SET holder_worker_id = NULL, holder_boot_id = NULL,
		holder_conn_id = NULL, acquired_at = NULL, expires_at = NULL, released_provider_id = provider_id,
		provider_id = NULL, provider_credential_version = 0, keepalive_only = 0, released_worker_id = ?, released_boot_id = ?
		WHERE session_id = ?`, l.WorkerID, l.BootID, l.SessionID); err != nil {
		return loss, err
	}
	if _, err := o.exec(ctx, `UPDATE sessions SET effective_permission_mode = coalesce(permission_mode, ''),
  effective_speed = speed WHERE session_id = ? AND parent_session_id IS NULL`, l.SessionID); err != nil {
		return loss, err
	}
	n, err := o.interruptOpenTurns(ctx, l.SessionID, now, &loss.AgentNoteInserted, true)
	if err != nil {
		return loss, err
	}
	loss.Interrupted = n > 0
	if loss.Interrupted {
		if _, err := o.exec(ctx, `UPDATE sessions SET last_turn_outcome = 'interrupted', previous_turn_interrupted = 1
			WHERE session_id = ?`, l.SessionID); err != nil {
			return loss, err
		}
	}
	// Taken inputs: the transcript decides whether the CLI got them.
	if _, err := o.exec(ctx, `UPDATE session_inputs SET state = 'persisted', text = NULL, persisted_at = ?2
		WHERE session_id = ?1 AND state = 'taken' AND `+inputInTranscript, l.SessionID, now); err != nil {
		return loss, err
	}
	// Snapshot change notes always wait for a starter. Other deferred
	// notes that missed their original starter go as soon as possible
	// when the CLI received that starter.
	if _, err := o.exec(ctx, `UPDATE session_inputs SET deferred = 0
		WHERE session_id = ?1 AND state = 'taken' AND kind = 'note' AND deferred = 1 AND note NOT IN ('codex_environment_disconnected', 'agent_stopped', 'peer_message')
		AND NOT EXISTS (SELECT 1 FROM snapshot_notes n WHERE n.input_id = session_inputs.input_id)
		AND EXISTS (SELECT 1 FROM session_inputs p
			WHERE p.session_id = ?1 AND p.state = 'persisted' AND p.deferred = 0
			AND p.taken_epoch = session_inputs.taken_epoch AND p.take_batch = session_inputs.take_batch
			AND (p.take_batch <> 0 OR p.taken_at = session_inputs.taken_at))`, l.SessionID); err != nil {
		return loss, err
	}
	// Keep taken_at so a later selection cannot change an input on redelivery.
	if _, err := o.exec(ctx, `UPDATE session_inputs SET state = 'pending', taken_epoch = NULL
		WHERE session_id = ?1 AND state = 'taken'`, l.SessionID); err != nil {
		return loss, err
	}
	if _, err := o.exec(ctx, `UPDATE session_jobs SET notice = 'no', notice_at = NULL
		WHERE session_id = ? AND notice = 'handed'`, l.SessionID); err != nil {
		return loss, err
	}
	s, err := o.getSession(ctx, l.SessionID, now)
	if err != nil {
		return loss, err
	}
	if s.Refusal() == nil {
		work, err := o.pendingWork(ctx, l.SessionID)
		if err != nil {
			return loss, err
		}
		next := store.SessionIdle
		if work {
			next = store.SessionQueued
		}
		if !l.KeepaliveOnly || s.State != next {
			if err := o.setState(ctx, l.SessionID, next, now); err != nil {
				return loss, err
			}
		}
	} else if _, err := o.exec(ctx, `UPDATE sessions SET updated_at = ? WHERE session_id = ?`, now, l.SessionID); err != nil {
		return loss, err
	}
	loss.Session, err = o.getSession(ctx, l.SessionID, now)
	return loss, err
}

// unqueueSessionSQL turns a queued session idle as its lease is acquired.
var unqueueSessionSQL = fixedSQL(`UPDATE sessions SET agent_turn_error = '', state = CASE state WHEN 'queued' THEN 'idle' ELSE state END,
	updated_at = ? WHERE session_id = ?`)

func (o *ops) AcquireLease(ctx context.Context, r store.LeaseRequest) (store.LeaseAcquired, error) {
	if err := store.CheckID("session id", r.SessionID); err != nil {
		return store.LeaseAcquired{}, err
	}
	if err := checkHolder(r.WorkerID, r.BootID, r.ConnID); err != nil {
		return store.LeaseAcquired{}, err
	}
	if r.Now == 0 || r.ExpiresAt <= r.Now {
		return store.LeaseAcquired{}, invalid("AcquireLease needs a time and a later expiry")
	}
	var out store.LeaseAcquired
	err := o.unit(ctx, func(tx *ops) error {
		s, err := tx.getSession(ctx, r.SessionID, r.Now)
		if err != nil {
			return err
		}
		var owner string
		if err := tx.q.QueryRow(ctx, `SELECT user_id FROM workers WHERE id = ? AND deleted_at IS NULL`, r.WorkerID).
			Scan(&owner); err != nil || owner != s.UserID {
			if err == nil || isNotFound(mapErr(err)) {
				return fmt.Errorf("%w: worker %q of the session's user", store.ErrNotFound, r.WorkerID)
			}
			return mapErr(err)
		}
		if s.StorageStage.Cold() || (s.WorkspaceBlocked && !s.Deleting && s.State != store.SessionReadOnly) {
			return fmt.Errorf("%w: transcript, workspace or ledger snapshot is not ready", store.ErrLeaseHeld)
		}
		l, err := tx.getLease(ctx, r.SessionID)
		if err != nil {
			return err
		}
		own := l.Live(r.Now) && l.WorkerID == r.WorkerID && l.BootID == r.BootID
		if own && !r.Fresh {
			// The holder again: same epoch, now on this connection.
			expiresAt := r.ExpiresAt
			if s.Deleting {
				expiresAt = min(expiresAt, s.DeletionDeadline)
			}
			if _, err := tx.exec(ctx, `UPDATE session_leases SET holder_conn_id = ?, expires_at = ? WHERE session_id = ?`,
				r.ConnID, expiresAt, r.SessionID); err != nil {
				return err
			}
			l.ConnID, l.ExpiresAt = r.ConnID, expiresAt
			out = store.LeaseAcquired{Lease: l, Session: s, Reattached: true}
			return nil
		}
		if err := s.Refusal(); err != nil {
			if own {
				// A fresh holder of a session that takes no new holder has
				// lost the state it needs to release: release for it, so the
				// lease cannot be left behind. The release commits; the
				// refusal is a result.
				loss, err := tx.loseLease(ctx, l, r.Now)
				if err != nil {
					return err
				}
				out = store.LeaseAcquired{Lease: loss.Released, Session: loss.Session, Loss: &loss,
					Released: true, Refusal: fmt.Errorf("%w: session %q", s.Refusal(), r.SessionID)}
				return nil
			}
			return fmt.Errorf("%w: session %q", err, r.SessionID)
		}
		if own {
			r.KeepaliveOnly = l.KeepaliveOnly
		}
		if !own && r.KeepaliveOnly && (s.Agent == store.AgentCodex || !s.Keepalive || s.ArchivedAt != 0 || s.State != store.SessionIdle ||
			s.Cache.State != store.CacheScheduled || s.Cache.Attempt.ID != "" || s.Cache.NextAt > r.Now ||
			s.Cache.ExpiresAt <= r.Now || s.Cache.Until <= r.Now) {
			return store.ErrLeaseHeld
		}
		if !own && r.KeepaliveOnly {
			pending, err := tx.KeepaliveHasInputs(ctx, s.ID)
			if err != nil {
				return err
			}
			if pending {
				return store.ErrLeaseHeld
			}
		}
		if s.PinnedWorkerID != "" && s.PinnedWorkerID != r.WorkerID {
			return fmt.Errorf("%w: session is pinned to another worker", store.ErrLeaseHeld)
		}
		if s.Local && !r.Local {
			return fmt.Errorf("%w: worker %q, device %q", store.ErrNotLocal, r.WorkerID, s.DeviceID)
		}
		if l.Live(r.Now) && !own {
			return fmt.Errorf("%w: epoch %d", store.ErrLeaseHeld, l.Epoch)
		}
		provider, credentialVersion := l.ProviderID, l.ProviderCredentialVersion
		if !own || !r.KeepaliveOnly {
			provider, credentialVersion, err = tx.gateProvider(ctx, s, r, own)
			if err != nil {
				return err
			}
		}
		if l.WorkerID != "" {
			loss, err := tx.loseLease(ctx, l, r.Now)
			if err != nil {
				return err
			}
			out.Loss = &loss
		}
		if _, err := tx.exec(ctx, `UPDATE session_leases SET epoch = epoch + 1, holder_worker_id = ?, holder_boot_id = ?,
			holder_conn_id = ?, acquired_at = ?, expires_at = ?, provider_id = ?, provider_credential_version = ?, keepalive_only = ?, ledger_path = '', memory_path = '',
            work_epoch = CASE WHEN ? THEN work_epoch ELSE epoch + 1 END,
			user_display_name = (SELECT display_name FROM users WHERE id = ?) WHERE session_id = ?`,
			r.WorkerID, r.BootID, r.ConnID, r.Now, r.ExpiresAt, provider, credentialVersion, r.KeepaliveOnly, r.KeepaliveOnly, s.UserID, r.SessionID); err != nil {
			return err
		}
		if !r.KeepaliveOnly {
			if _, err := tx.exec(ctx, unqueueSessionSQL, r.Now, r.SessionID); err != nil {
				return err
			}
		}
		if out.Lease, err = tx.getLease(ctx, r.SessionID); err != nil {
			return err
		}
		out.Session, err = tx.getSession(ctx, r.SessionID, r.Now)
		return err
	})
	if err != nil {
		return store.LeaseAcquired{}, err
	}
	return out, nil
}

// providerByIDSQL reads a provider by id, with its live lease count at ?1.
var providerByIDSQL = fixedSQL(providerQuery + ` AND p.id = ?3`)

// gateProvider checks a new holder of session s against the provider r's
// worker chose for the session's agent and returns that provider:
// ErrProviderUnavailable when none is chosen or it does not offer the
// session's model (a keepalive-only holder: the cache's model),
// ErrProviderExhausted when its quota excludes the model,
// ErrProviderFull when MaxSessions other sessions hold
// live leases under it.
func (o *ops) gateProvider(ctx context.Context, s store.Session, r store.LeaseRequest, own bool) (string, int64, error) {
	id, err := o.chosenProvider(ctx, s, r.WorkerID)
	if err != nil {
		return "", 0, err
	}
	if id == "" {
		return "", 0, fmt.Errorf("%w: worker %q, agent %s", store.ErrNoProvider, r.WorkerID, s.Agent)
	}
	p, err := scanProvider(o.q.QueryRow(ctx, providerByIDSQL, r.Now, s.UserID, id))
	if isNotFound(err) {
		return "", 0, fmt.Errorf("%w: provider %q is gone", store.ErrNoProvider, id)
	}
	if err != nil {
		return "", 0, err
	}
	if p.Kind != store.ProviderKind(s.Agent) || r.KeepaliveOnly && s.Cache.ProviderID != id {
		return "", 0, store.ErrProviderUnavailable
	}
	if s.Agent == store.AgentCodex && p.Credential == store.ProviderCredentialCodexChatGPT && (p.CodexWorkerID != r.WorkerID ||
		p.CodexAccount.State != store.CodexLoggedIn || p.CodexAccountConnID != r.ConnID) {
		return "", 0, store.ErrProviderUnavailable
	}
	// A keepalive-only holder forks the cache, which keeps the model it
	// was written with.
	model := s.Model
	if r.KeepaliveOnly {
		model = s.Cache.Model
	}
	speed := s.Speed
	if r.KeepaliveOnly {
		speed = store.StandardSpeed
	}
	if !p.OffersSelectionOn(r.WorkerID, model, s.Effort, speed) {
		return "", 0, fmt.Errorf("%w: provider %q", store.ErrModelNotOffered, id)
	}
	if r.KeepaliveOnly {
		if !own && store.QuotaOf(p.Usage, s.Cache.Model, r.Now).Excluded {
			return "", 0, store.ErrProviderExhausted
		}
		return id, p.CredentialVersion, nil
	}
	if !own && store.QuotaOf(p.Usage, s.Model, r.Now).Excluded {
		return "", 0, store.ErrProviderExhausted
	}
	if p.MaxSessions == 0 {
		return id, p.CredentialVersion, nil
	}
	held, err := o.count(ctx, `SELECT COUNT(*) FROM session_leases WHERE provider_id = ? AND holder_worker_id IS NOT NULL
		AND keepalive_only = 0 AND expires_at > ? AND session_id <> ?`, id, r.Now, s.ID)
	if err != nil {
		return "", 0, err
	}
	if held >= p.MaxSessions {
		return "", 0, fmt.Errorf("%w: %d of %d", store.ErrProviderFull, held, p.MaxSessions)
	}
	return id, p.CredentialVersion, nil
}

func (o *ops) HasLiveLease(ctx context.Context, workerID, bootID string, now int64) (bool, error) {
	if err := store.CheckID("worker id", workerID); err != nil {
		return false, err
	}
	if err := store.CheckID("boot id", bootID); err != nil {
		return false, err
	}
	var live bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_leases
		WHERE holder_worker_id = ? AND holder_boot_id = ? AND expires_at > ?)`, workerID, bootID, now).Scan(&live)
	return live, mapErr(err)
}

func (o *ops) GetLease(ctx context.Context, sessionID string) (store.Lease, error) {
	return o.getLease(ctx, sessionID)
}

func (o *ops) GetRecovery(ctx context.Context, f store.Fence) (store.Recovery, error) {
	var out store.Recovery
	err := o.fenced(ctx, f, func(tx *ops) error {
		s, err := tx.getSession(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		out.LastTurnInterrupted = s.PreviousTurnInterrupted
		rows, err := tx.q.QueryContext(ctx, `SELECT `+deliveryCols+` FROM session_inputs
			WHERE session_id = ? AND state = 'taken' ORDER BY created_at, input_id`, f.SessionID)
		if err != nil {
			return mapErr(err)
		}
		if out.Inputs, err = collect(rows, scanInput); err != nil {
			return err
		}
		rows, err = tx.q.QueryContext(ctx, sessionJobQuery+` AND sj.notice = 'handed' ORDER BY sj.call_id`, f.SessionID)
		if err != nil {
			return mapErr(err)
		}
		if out.Jobs, err = collect(rows, scanSessionJob); err != nil {
			return err
		}
		rows, err = tx.q.QueryContext(ctx, `SELECT `+bgTaskCols+` FROM session_bgtasks
			WHERE session_id = ? AND epoch < ? ORDER BY task_id`, f.SessionID, f.Epoch)
		if err != nil {
			return mapErr(err)
		}
		if out.LostBgTasks, err = collect(rows, scanBgTask); err != nil {
			return err
		}
		rows, err = tx.q.QueryContext(ctx, `SELECT `+callCols+` FROM calls
			WHERE session_id = ? AND user_id = ? AND `+modelCallFilter+` AND (persisted_at IS NULL OR notice_owed = 1)
			ORDER BY submitted_at, call_id LIMIT ?`, f.SessionID, s.UserID, store.MaxRecoveryCalls+1)
		if err != nil {
			return mapErr(err)
		}
		if out.Calls, err = collect(rows, scanCall); err != nil {
			return err
		}
		if len(out.Calls) > store.MaxRecoveryCalls {
			out.Calls, out.CallsTruncated = out.Calls[:store.MaxRecoveryCalls], true
		}
		return nil
	})
	if err != nil {
		return store.Recovery{}, err
	}
	return out, nil
}

func (o *ops) ExtendLeases(ctx context.Context, keys []store.LeaseKey, now, expiresAt int64) ([]store.LeaseKey, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	if len(keys) > store.MaxPageSize || now == 0 || expiresAt <= now {
		return nil, invalid("ExtendLeases takes 1..%d keys, a time and a later expiry", store.MaxPageSize)
	}
	args := []any{expiresAt, now}
	values := make([]string, len(keys))
	for i, k := range keys {
		if err := store.CheckID("session id", k.SessionID); err != nil {
			return nil, err
		}
		if err := checkHolder(k.WorkerID, k.BootID, k.ConnID); err != nil {
			return nil, err
		}
		if k.Epoch < 1 {
			return nil, invalid("lease key needs an epoch")
		}
		values[i] = "(?,?,?,?,?)"
		args = append(args, k.SessionID, k.Epoch, k.WorkerID, k.BootID, k.ConnID)
	}
	// Never backwards: an extension computed earlier (a delivery's) that
	// commits after a later one keeps the later expiry.
	rows, err := o.q.QueryContext(ctx, `UPDATE session_leases SET expires_at = MIN(MAX(expires_at, ?),
			COALESCE((SELECT deletion_deadline FROM sessions WHERE session_id = session_leases.session_id), 9223372036854775807))
		WHERE expires_at > ? AND (session_id, epoch, holder_worker_id, holder_boot_id, holder_conn_id) IN (VALUES `+
		strings.Join(values, ",")+`) RETURNING session_id, epoch, holder_worker_id, holder_boot_id, holder_conn_id`, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	done, err := collect(rows, func(s scanner) (store.LeaseKey, error) {
		var k store.LeaseKey
		return k, mapErr(s.Scan(&k.SessionID, &k.Epoch, &k.WorkerID, &k.BootID, &k.ConnID))
	})
	if err != nil {
		return nil, err
	}
	extended := make(map[store.LeaseKey]bool, len(done))
	for _, k := range done {
		extended[k] = true
	}
	var lost []store.LeaseKey
	for _, k := range keys {
		if !extended[k] {
			lost = append(lost, k)
		}
	}
	return lost, nil
}

func (o *ops) ReleaseLease(ctx context.Context, f store.Fence) (store.LeaseLoss, error) {
	return o.releaseLease(ctx, f, false)
}

func (o *ops) ReleaseCodexThreadLost(ctx context.Context, f store.Fence) (store.LeaseLoss, error) {
	return o.releaseLease(ctx, f, true)
}

func (o *ops) releaseLease(ctx context.Context, f store.Fence, threadLost bool) (store.LeaseLoss, error) {
	if err := checkFence(f); err != nil {
		return store.LeaseLoss{}, err
	}
	var loss store.LeaseLoss
	err := o.unit(ctx, func(tx *ops) error {
		var l store.Lease
		var releasedWorker, releasedBoot string
		if err := tx.q.QueryRow(ctx, `SELECT `+leaseCols+`, released_worker_id, released_boot_id FROM session_leases
			WHERE session_id = ?`, f.SessionID).Scan(&l.SessionID, &l.Epoch, nullStr{&l.WorkerID}, nullStr{&l.BootID},
			nullStr{&l.ConnID}, nullInt{&l.AcquiredAt}, nullInt{&l.ExpiresAt}, nullStr{&l.ProviderID}, &l.ProviderCredentialVersion, &l.KeepaliveOnly, &l.UserDisplayName, &l.LedgerPath, &l.MemoryPath, nullStr{&releasedWorker}, nullStr{&releasedBoot}); err != nil {
			return mapErr(err)
		}
		if l.WorkerID == "" && l.Epoch == f.Epoch && releasedWorker == f.WorkerID && releasedBoot == f.BootID {
			// A resent release: the lease is already gone.
			loss.Released, loss.Repeated = l, true
			var err error
			loss.Session, err = tx.getSession(ctx, f.SessionID, f.Now)
			return err
		}
		var err error
		if l, err = tx.fence(ctx, f); err != nil {
			return err
		}
		if threadLost {
			n, err := tx.exec(ctx, `UPDATE sessions SET state = 'read_only', codex_thread_lost = 1
                WHERE session_id = ? AND agent = 'codex' AND codex_thread_id <> ''`, f.SessionID)
			if err != nil {
				return err
			}
			if n == 0 {
				return invalid("thread-lost release requires a stored Codex thread id")
			}
			if err := tx.endApprovals(ctx, f.SessionID, f.Now); err != nil {
				return err
			}
		}
		loss, err = tx.loseLease(ctx, l, f.Now)
		if err != nil || !threadLost {
			return err
		}
		seqs, err := tx.storeEvents(ctx, f.SessionID, []store.EventInput{{
			Kind: "SESSION_STATE", At: f.Now, Boundary: true,
			Payload: []byte(`{"state":"read_only","reason":"codex_thread_lost"}`),
		}}, store.ViewBudget(ctx))
		if err == nil {
			loss.Session.LastEventSeq = seqs[0]
			loss.StateChanged = true
		}
		return err
	})
	return loss, err
}

// loseMany applies the lease-loss rule to every lease the query selects.
func (o *ops) loseMany(ctx context.Context, now int64, query string, args ...any) ([]store.LeaseLoss, error) {
	var out []store.LeaseLoss
	err := o.unit(ctx, func(tx *ops) error {
		rows, err := tx.q.QueryContext(ctx, `SELECT `+leaseCols+` FROM session_leases `+query, args...)
		if err != nil {
			return mapErr(err)
		}
		leases, err := collect(rows, scanLease)
		if err != nil {
			return err
		}
		for _, l := range leases {
			loss, err := tx.loseLease(ctx, l, now)
			if err != nil {
				return err
			}
			out = append(out, loss)
		}
		return nil
	})
	return out, err
}

func (o *ops) ExtendLeasesAfterRestart(ctx context.Context, now, expiresAt int64, after *store.RestartCursor, limit int) (int, *store.RestartCursor, error) {
	if err := store.CheckLimit(limit); err != nil {
		return 0, nil, err
	}
	if now == 0 || expiresAt <= now {
		return 0, nil, invalid("ExtendLeasesAfterRestart needs a time and a later expiry")
	}
	var n int
	var next *store.RestartCursor
	err := o.unit(ctx, func(tx *ops) error {
		var c store.RestartCursor
		if after != nil {
			c = *after
		}
		n, next = 0, nil
		if !c.Providers {
			// Unexpired leases and expired ones without a provider, in
			// session order from the cursor.
			rows, err := tx.q.QueryContext(ctx, `UPDATE session_leases SET expires_at = MIN(?1,
				COALESCE((SELECT deletion_deadline FROM sessions WHERE session_id = session_leases.session_id), ?1)) WHERE session_id IN (
				SELECT session_id FROM session_leases WHERE session_id > ?3 AND holder_worker_id IS NOT NULL
					AND expires_at < ?1 AND (expires_at > ?2 OR provider_id IS NULL)
					AND session_id NOT IN (SELECT session_id FROM sessions WHERE deleting = 1 AND deletion_deadline <= ?2)
				ORDER BY session_id LIMIT ?4) RETURNING session_id`, expiresAt, now, c.SessionID, limit)
			if err != nil {
				return mapErr(err)
			}
			ids, err := collect(rows, func(s scanner) (string, error) {
				var id string
				return id, mapErr(s.Scan(&id))
			})
			if err != nil {
				return err
			}
			n = len(ids)
			if n == limit {
				c.SessionID = slices.Max(ids)
				next = &c
				return nil
			}
			c = store.RestartCursor{Providers: true}
		}
		// Expired leases under a provider that still exists: of each
		// provider's, the oldest acquisitions that fit under its cap next
		// to its live leases (all of them without a cap). A provider is
		// taken up once its earlier ones are done; the leases a page
		// extends count as live for the next, so pages extend the same
		// leases as one pass. A full or deleted provider is passed over in
		// one step.
		for n < limit {
			if !c.Within {
				var p string
				err := tx.q.QueryRow(ctx, `SELECT provider_id FROM session_leases WHERE provider_id > ?
					AND holder_worker_id IS NOT NULL AND expires_at <= ? ORDER BY provider_id LIMIT 1`, c.ProviderID, now).Scan(&p)
				if errors.Is(err, sql.ErrNoRows) {
					return nil // the run is done
				}
				if err != nil {
					return mapErr(err)
				}
				c = store.RestartCursor{Providers: true, ProviderID: p}
			}
			room := limit - n
			var capacity int
			err := tx.q.QueryRow(ctx, `SELECT max_sessions FROM providers WHERE id = ?`, c.ProviderID).Scan(&capacity)
			if errors.Is(err, sql.ErrNoRows) {
				c.Within = false // deleted: left to ExpireLeases
				continue
			}
			if err != nil {
				return mapErr(err)
			}
			if capacity > 0 {
				live, err := tx.count(ctx, `SELECT COUNT(*) FROM session_leases WHERE provider_id = ?
					AND holder_worker_id IS NOT NULL AND expires_at > ?`, c.ProviderID, now)
				if err != nil {
					return err
				}
				if room = min(room, capacity-live); room <= 0 {
					c.Within = false
					continue
				}
			}
			// Within a provider the page seeks past the leases it already
			// passed, in the index's order, rather than reading them again.
			from := ""
			if c.Within {
				from = "AND (acquired_at, session_id) > (?5, ?6)"
			}
			rows, err := tx.q.QueryContext(ctx, `UPDATE session_leases SET expires_at = MIN(?1,
				COALESCE((SELECT deletion_deadline FROM sessions WHERE session_id = session_leases.session_id), ?1)) WHERE session_id IN (
				SELECT session_id FROM session_leases INDEXED BY session_leases_provider_age
				WHERE provider_id = ?3 AND holder_worker_id IS NOT NULL AND expires_at <= ?2
					AND session_id NOT IN (SELECT session_id FROM sessions WHERE deleting = 1 AND deletion_deadline <= ?2) `+from+`
				ORDER BY acquired_at, session_id LIMIT ?4) RETURNING acquired_at, session_id`,
				expiresAt, now, c.ProviderID, room, c.AcquiredAt, c.SessionID)
			if err != nil {
				return mapErr(err)
			}
			type key struct {
				at int64
				id string
			}
			keys, err := collect(rows, func(s scanner) (key, error) {
				var k key
				return k, mapErr(s.Scan(&k.at, &k.id))
			})
			if err != nil {
				return err
			}
			n += len(keys)
			if len(keys) < room {
				c.Within = false // the provider's expired leases are done
				continue
			}
			last := slices.MaxFunc(keys, func(a, b key) int {
				if a.at != b.at {
					return cmp.Compare(a.at, b.at)
				}
				return strings.Compare(a.id, b.id)
			})
			c.Within, c.AcquiredAt, c.SessionID = true, last.at, last.id
		}
		next = &c
		return nil
	})
	if err != nil {
		return 0, nil, err
	}
	return n, next, nil
}

func (o *ops) RecoverSession(ctx context.Context, sessionID string, accept bool, at int64, maxViewBytes int64) (store.SessionRecovered, error) {
	if err := store.CheckID("session id", sessionID); err != nil {
		return store.SessionRecovered{}, err
	}
	if !accept {
		return store.SessionRecovered{}, invalid("RecoverSession needs the transcript gap accepted")
	}
	if at == 0 || maxViewBytes < 1 {
		return store.SessionRecovered{}, invalid("RecoverSession needs a time and a positive view cap")
	}
	var out store.SessionRecovered
	err := o.unit(ctx, func(tx *ops) error {
		s, err := tx.getSession(ctx, sessionID, at)
		if err != nil {
			return err
		}
		if s.State != store.SessionBroken {
			return fmt.Errorf("%w: session %q is %s", store.ErrNotBroken, sessionID, s.State)
		}
		l, err := tx.getLease(ctx, sessionID)
		if err != nil {
			return err
		}
		if l.WorkerID != "" {
			loss, err := tx.loseLease(store.WithViewBudget(ctx, maxViewBytes), l, at)
			if err != nil {
				return err
			}
			out.Loss = &loss
		}
		work, err := tx.pendingWork(ctx, sessionID)
		if err != nil {
			return err
		}
		next := store.SessionIdle
		if work {
			next = store.SessionQueued
		}
		if err := tx.discardCorruptPack(ctx, s, at); err != nil {
			return err
		}
		// The accepted gap is the turn that broke; the model learns of it
		// from the next holder's reminder, which acknowledges the mark.
		if _, err := tx.exec(ctx, `UPDATE sessions SET state = ?, transcript_gap_turn_no = broken_turn_no,
			broken_turn_no = 0, updated_at = ? WHERE session_id = ?`, string(next), at, sessionID); err != nil {
			return err
		}
		seqs, err := tx.storeEvents(ctx, sessionID, []store.EventInput{{Kind: store.EventKindTranscriptGapAccepted, At: at, Boundary: true}}, maxViewBytes)
		if err != nil {
			return err
		}
		out.EventSeq = seqs[0]
		out.Session, err = tx.getSession(ctx, sessionID, at)
		if err == nil {
			out.BytesFreed = s.TranscriptBytes - out.Session.TranscriptBytes
		}
		if out.Loss != nil {
			out.Loss.Session = out.Session
		}
		return err
	})
	if err != nil {
		return store.SessionRecovered{}, err
	}
	return out, nil
}

func (o *ops) ReleaseWorkerLeases(ctx context.Context, workerID, keepBootID string, now int64, limit int) ([]store.LeaseLoss, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	if err := store.CheckID("worker id", workerID); err != nil {
		return nil, err
	}
	if err := store.CheckID("boot id", keepBootID); err != nil {
		return nil, err
	}
	if now == 0 {
		return nil, invalid("ReleaseWorkerLeases needs a time")
	}
	return o.loseMany(ctx, now, `WHERE holder_worker_id = ? AND holder_boot_id <> ?
		ORDER BY acquired_at, session_id LIMIT ?`, workerID, keepBootID, limit)
}

func (o *ops) ExpireLeases(ctx context.Context, now int64, limit int) ([]store.LeaseLoss, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	if now == 0 {
		return nil, invalid("ExpireLeases needs a time")
	}
	return o.loseMany(ctx, now, `WHERE holder_worker_id IS NOT NULL AND expires_at <= ?
		ORDER BY expires_at, session_id LIMIT ?`, now, limit)
}

func (o *ops) ListIdleLeases(ctx context.Context, providerID string, now int64, after *store.SessionCursor, limit int) ([]store.IdleLease, error) {
	if err := store.CheckID("provider id", providerID); err != nil {
		return nil, err
	}
	return o.listIdleLeases(ctx, "l.provider_id", providerID, now, after, limit)
}

func (o *ops) ListUserIdleLeases(ctx context.Context, userID string, now int64, after *store.SessionCursor, limit int) ([]store.IdleLease, error) {
	if err := store.CheckID("user id", userID); err != nil {
		return nil, err
	}
	return o.listIdleLeases(ctx, "s.user_id", userID, now, after, limit)
}

func (o *ops) listIdleLeases(ctx context.Context, column, id string, now int64, after *store.SessionCursor, limit int) ([]store.IdleLease, error) {
	if err := store.CheckLimit(limit); err != nil {
		return nil, err
	}
	if now == 0 {
		return nil, invalid("ListIdleLeases needs a time")
	}
	cursor, args := "", []any{id, now, limit}
	if after != nil {
		cursor, args = " AND (s.last_activity_at, l.session_id) > (?4, ?5)", append(args, after.LastActivityAt, after.ID)
	}
	rows, err := o.q.QueryContext(ctx, `SELECT l.session_id, l.epoch, l.holder_worker_id, l.holder_boot_id, l.holder_conn_id,
		l.acquired_at, l.expires_at, l.provider_id, s.last_activity_at, (s.keepalive AND s.keepalive_state <> 'stopped')
		FROM session_leases l JOIN sessions s ON s.session_id = l.session_id
		WHERE `+column+` = ?1 AND l.holder_worker_id IS NOT NULL AND l.expires_at > ?2 AND l.keepalive_only = 0 AND s.state = 'idle'
		AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id = l.session_id
			AND (i.state = 'taken' OR (i.state = 'pending' AND `+startsTurn+`)))
		AND NOT EXISTS (SELECT 1 FROM session_jobs sj WHERE sj.session_id = l.session_id AND (sj.notice = 'handed'
			OR (sj.notice = 'no' AND EXISTS (SELECT 1 FROM jobs j WHERE j.device_id = sj.device_id AND j.boot_id = sj.boot_id
				AND j.job_id = sj.job_id AND j.state <> 'running' AND j.user_id = s.user_id))))
		AND NOT EXISTS (SELECT 1 FROM session_bgtasks b WHERE b.session_id = l.session_id AND b.epoch = l.epoch)
		AND NOT EXISTS (SELECT 1 FROM session_ledgers sl WHERE sl.session_id = l.session_id
			AND sl.state = 'ready' AND sl.pending <> '' AND sl.problem_count = 0)`+cursor+`
		ORDER BY s.last_activity_at, l.session_id LIMIT ?3`, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	return collect(rows, func(sc scanner) (store.IdleLease, error) {
		var x store.IdleLease
		err := sc.Scan(&x.SessionID, &x.Epoch, nullStr{&x.WorkerID}, nullStr{&x.BootID}, nullStr{&x.ConnID},
			nullInt{&x.AcquiredAt}, nullInt{&x.ExpiresAt}, nullStr{&x.ProviderID}, &x.LastActivityAt, &x.KeepaliveHold)
		return x, mapErr(err)
	})
}

func (o *ops) ResumeLeases(ctx context.Context, workerID, bootID, connID string, keys []store.SessionEpoch, now, expiresAt int64) ([]store.LeaseResumed, error) {
	if err := checkHolder(workerID, bootID, connID); err != nil {
		return nil, err
	}
	if now == 0 || expiresAt <= now || len(keys) > store.MaxResumeLeases {
		return nil, invalid("ResumeLeases needs a time, a later expiry and at most %d keys", store.MaxResumeLeases)
	}
	for _, k := range keys {
		if err := store.CheckID("session id", k.SessionID); err != nil {
			return nil, err
		}
		if k.Epoch < 1 {
			return nil, invalid("resume key needs an epoch")
		}
	}
	out := make([]store.LeaseResumed, len(keys))
	err := o.unit(ctx, func(tx *ops) error {
		for i, k := range keys {
			out[i].SessionID = k.SessionID
			l, err := tx.getLease(ctx, k.SessionID)
			if isNotFound(err) {
				out[i].Err = err
				continue
			}
			if err != nil {
				return err
			}
			// Any connection of the boot may resume; the lease then
			// answers this one.
			if l.Epoch != k.Epoch || l.WorkerID != workerID || l.BootID != bootID || l.ExpiresAt <= now {
				out[i].Err = &store.FencedError{Epoch: l.Epoch}
				continue
			}
			s, err := tx.getSession(ctx, k.SessionID, now)
			if err != nil {
				return err
			}
			expiry := expiresAt
			if s.Deleting {
				expiry = min(expiry, s.DeletionDeadline)
			}
			if _, err := tx.exec(ctx, `UPDATE session_leases SET holder_conn_id = ?, expires_at = ? WHERE session_id = ?`,
				connID, expiry, k.SessionID); err != nil {
				return err
			}
			out[i].ConnectionChanged = l.ConnID != connID
			l.ConnID, l.ExpiresAt = connID, expiry
			out[i].Lease, out[i].ReadOnly, out[i].Deleting = l, s.State == store.SessionReadOnly, s.Deleting
			stops, err := tx.count(ctx, `SELECT COUNT(*) FROM session_bgtasks WHERE session_id = ? AND stop_requested_at IS NOT NULL`, k.SessionID)
			if err != nil {
				return err
			}
			out[i].BgTaskStops = stops > 0
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (o *ops) CheckFence(ctx context.Context, f store.Fence) (store.Lease, error) {
	if err := checkFence(f); err != nil {
		return store.Lease{}, err
	}
	return o.fence(ctx, f)
}

func (o *ops) BindLeaseSnapshotPaths(ctx context.Context, f store.Fence, ledgerPath *string, memoryPath string) error {
	return o.fenced(ctx, f, func(tx *ops) error {
		_, err := tx.exec(ctx, "UPDATE session_leases SET ledger_path = COALESCE(?, ledger_path), memory_path = ? WHERE session_id = ?",
			ledgerPath, memoryPath, f.SessionID)
		return err
	})
}

func (o *ops) AdmitSessionCall(ctx context.Context, f store.Fence, callID string, maxActive int, unmetered bool) error {
	if err := store.CheckID("call id", callID); err != nil {
		return err
	}
	if maxActive < 1 {
		return invalid("maxActive must be positive")
	}
	return o.fenced(ctx, f, func(tx *ops) error {
		s, err := tx.getSession(ctx, f.SessionID, f.Now)
		if err != nil {
			return err
		}
		if err := s.Refusal(); err != nil {
			return fmt.Errorf("%w: session %q", err, f.SessionID)
		}
		var sessionID, userID string
		err = mapErr(tx.q.QueryRow(ctx, `SELECT session_id, user_id FROM calls WHERE call_id = ?`, callID).Scan(&sessionID, &userID))
		switch {
		case err == nil && (sessionID != f.SessionID || userID != s.UserID):
			return fmt.Errorf("%w: call %q of this session", store.ErrNotFound, callID)
		case err != nil && !isNotFound(err):
			return err
		}
		var active int
		if err := tx.q.QueryRow(ctx, `SELECT COUNT(*) FROM calls WHERE session_id = ? AND user_id = ? AND call_id <> ? AND state IN `+
			activeCallStates, f.SessionID, s.UserID, callID).Scan(&active); err != nil {
			return mapErr(err)
		}
		if active >= maxActive {
			return fmt.Errorf("%w: %d of %d", store.ErrTooManyCalls, active, maxActive)
		}
		if unmetered {
			return nil
		}
		var unpersisted int
		if err := tx.q.QueryRow(ctx, `SELECT COUNT(*) FROM calls
			WHERE session_id = ? AND user_id = ? AND call_id <> ? AND persisted_at IS NULL AND `+modelCallFilter,
			f.SessionID, s.UserID, callID).Scan(&unpersisted); err != nil {
			return mapErr(err)
		}
		if unpersisted >= store.MaxUnpersistedSessionCalls {
			return fmt.Errorf("%w: %d calls not yet persisted", store.ErrTooManyCalls, unpersisted)
		}
		return nil
	})
}

// fenced runs fn in a unit after checking f.
func (o *ops) fenced(ctx context.Context, f store.Fence, fn func(tx *ops) error) error {
	if err := checkFence(f); err != nil {
		return err
	}
	return o.unit(ctx, func(tx *ops) error {
		if _, err := tx.fence(ctx, f); err != nil {
			return err
		}
		return fn(tx)
	})
}

// idArgs returns ids as query arguments; they are already checked.
func idArgs(ids []string) []any {
	out := make([]any, len(ids))
	for i, id := range ids {
		out[i] = id
	}
	return out
}

func isNotFound(err error) bool { return errors.Is(err, store.ErrNotFound) }

func (o *ops) chosenProvider(ctx context.Context, s store.Session, workerID string) (string, error) {
	var id string
	err := mapErr(o.q.QueryRow(ctx, `SELECT COALESCE(provider_id, '') FROM worker_agents WHERE worker_id = ? AND agent = ?`,
		workerID, string(s.Agent)).Scan(&id))
	if isNotFound(err) {
		err = nil
	}
	return id, err
}
