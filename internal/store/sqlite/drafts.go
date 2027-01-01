package sqlite

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) GetSessionIncludingDraft(ctx context.Context, id string, now int64) (store.Session, error) {
	if now == 0 {
		return store.Session{}, invalid("GetSessionIncludingDraft needs a time")
	}
	s, err := o.sessionRow(ctx, id, now)
	if err == nil && s.Deleting {
		return store.Session{}, store.ErrNotFound
	}
	return s, err
}

func (o *ops) GetDraftSession(ctx context.Context, userID, projectID string, now int64) (store.Session, error) {
	if now == 0 {
		return store.Session{}, invalid("GetDraftSession needs a time")
	}
	return scanSession(o.q.QueryRow(ctx, `SELECT `+sessionCols+` FROM sessions WHERE user_id = ? AND project_id = ? AND draft = 1 AND deleting = 0`, now, userID, projectID))
}

func (o *ops) rewriteDraft(ctx context.Context, s store.Session, initialMode string) error {
	n, err := o.exec(ctx, `UPDATE sessions SET draft = 0, client_request_id = ?, location_index = ?, local = ?,
		model = ?, agent = ?, effort = ?, speed = ?, permission_mode = ?, pinned_worker_id = ?, orchestrator = ?, issues = ?,
		initial_model = ?, initial_effort = ?, initial_speed = ?, initial_permission_mode = ?,
		effective_speed = ?, effective_permission_mode = ?, created_at = ?, updated_at = ?, last_activity_at = ?
		WHERE session_id = ? AND user_id = ? AND project_id = ? AND draft = 1 AND deleting = 0
		AND device_id = ? AND workspace = ? AND start_directory = ?`,
		s.ClientRequestID, s.LocationIndex, s.Local, nstr(s.Model), s.Agent, s.Effort, s.Speed, nstr(s.PermissionMode), nstr(s.PinnedWorkerID), s.Orchestrator, s.Issues,
		s.Model, s.Effort, s.Speed, initialMode, s.Speed, s.PermissionMode, s.CreatedAt, s.CreatedAt, s.CreatedAt,
		s.ID, s.UserID, s.ProjectID, s.DeviceID, s.Workspace, s.StartDirectory)
	if err == nil && n == 0 {
		return store.ErrNotFound
	}
	return err
}

func (o *ops) TouchDraftSession(ctx context.Context, id string, now int64) error {
	_, err := o.exec(ctx, `UPDATE sessions SET last_activity_at = max(last_activity_at, ?)
		WHERE session_id = ? AND draft = 1 AND deleting = 0`, now, id)
	return err
}

func (o *ops) MoveDraftSession(ctx context.Context, s store.Session, now int64) (store.Session, error) {
	if now == 0 {
		return store.Session{}, invalid("MoveDraftSession needs a time")
	}
	if err := checkCwd(store.SessionCwd{Cwd: s.StartDirectory}); err != nil {
		return store.Session{}, err
	}
	var out store.Session
	err := o.unit(ctx, func(tx *ops) error {
		n, err := tx.exec(ctx, `UPDATE sessions SET device_id = ?, location_index = ?, workspace = ?, start_directory = ?, local = ?, updated_at = ?,
		last_activity_at = max(last_activity_at, ?)
		WHERE session_id = ? AND user_id = ? AND project_id = ? AND draft = 1 AND deleting = 0`,
			s.DeviceID, s.LocationIndex, s.Workspace, s.StartDirectory, s.Local, now, now, s.ID, s.UserID, s.ProjectID)
		if err != nil {
			return err
		}
		if n == 0 {
			return store.ErrNotFound
		}
		if _, err := tx.exec(ctx, `INSERT INTO session_cwds (session_id,agent_id,cwd,updated_at) VALUES (?,'',?,?)
		ON CONFLICT(session_id,agent_id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at`, s.ID, s.StartDirectory, now); err != nil {
			return err
		}
		out, err = tx.GetSessionIncludingDraft(ctx, s.ID, now)
		return err
	})
	return out, err
}
