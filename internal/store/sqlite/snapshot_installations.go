package sqlite

import (
	"context"
	"errors"

	"github.com/EricWvi/circus/internal/store"
)

func (o *ops) GetSnapshotMainHead(ctx context.Context, projectID string, kind store.RepositoryKind) (string, error) {
	var head string
	err := mapErr(o.q.QueryRow(ctx, `SELECT head FROM snapshot_main_heads WHERE project_id = ? AND kind = ?`, projectID, kind).Scan(&head))
	if errors.Is(err, store.ErrNotFound) {
		return "", nil
	}
	return head, err
}

func (o *ops) SetSnapshotMainHead(ctx context.Context, projectID string, kind store.RepositoryKind, head string) error {
	if !kind.Valid() || head != "" && !store.IsLedgerCommitID(head) {
		return invalid("invalid snapshot main-line head")
	}
	_, err := o.exec(ctx, `INSERT INTO snapshot_main_heads (project_id, kind, head) VALUES (?, ?, ?)
		ON CONFLICT (project_id, kind) DO UPDATE SET head = excluded.head`, projectID, kind, head)
	return err
}

func (o *ops) ReadSnapshotInstallation(ctx context.Context, sessionID string, kind store.RepositoryKind) (string, error) {
	var plan string
	err := mapErr(o.q.QueryRow(ctx, `SELECT plan FROM snapshot_installations WHERE session_id = ? AND kind = ?`, sessionID, kind).Scan(&plan))
	return plan, err
}

func (o *ops) SaveSnapshotInstallation(ctx context.Context, sessionID string, kind store.RepositoryKind, plan string) error {
	if len(plan) == 0 || len(plan) > store.MaxSnapshotPlanBytes {
		return invalid("invalid snapshot installation size")
	}
	_, err := o.exec(ctx, `INSERT INTO snapshot_installations (session_id, kind, plan) VALUES (?, ?, ?)
		ON CONFLICT (session_id, kind) DO UPDATE SET plan = excluded.plan`, sessionID, kind, plan)
	return err
}

func (o *ops) DeleteSnapshotInstallation(ctx context.Context, sessionID string, kind store.RepositoryKind) error {
	_, err := o.exec(ctx, `DELETE FROM snapshot_installations WHERE session_id = ? AND kind = ?`, sessionID, kind)
	return err
}

func (o *ops) SnapshotTurnInputPending(ctx context.Context, sessionID string) (bool, error) {
	var yes bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM session_inputs i JOIN sessions s USING (session_id)
		WHERE i.session_id = ? AND i.state <> 'persisted' AND i.state = 'pending'
		AND `+startsTurn+`)`, sessionID).Scan(&yes)
	return yes, mapErr(err)
}

// SnapshotTurnCandidate reads only the fields needed to decide whether a
// ready snapshot may hold the input. Large collections stay off this path.
func (o *ops) SnapshotTurnCandidate(ctx context.Context, sessionID string, kind store.RepositoryKind) (store.SessionLedger, error) {
	l := store.SessionLedger{SessionID: sessionID, Kind: kind, State: store.SessionLedgerReady}
	err := o.q.QueryRow(ctx, `SELECT l.project_id, l.device_id, l.view_commit, l.retry_at, l.due_at, l.collection_current,
		l.change_count, l.problem_count, l.attempts, CASE WHEN l.sync_requested = 1 THEN 'sync' ELSE l.pending END,
		EXISTS (SELECT 1 FROM snapshot_installations p WHERE p.session_id = l.session_id AND p.kind = l.kind),
		COALESCE((SELECT p.dispatched FROM snapshot_installations p WHERE p.session_id = l.session_id AND p.kind = l.kind), 0)
		FROM session_ledgers l WHERE l.session_id = ? AND l.kind = ? AND l.state = 'ready'
		AND NOT EXISTS (SELECT 1 FROM ledger_changesets c
			WHERE c.session_id = l.session_id AND c.session_id <> '' AND c.kind = l.kind AND c.state = 'open')`,
		sessionID, kind).Scan(&l.ProjectID, &l.DeviceID, &l.ViewCommit, &l.RetryAt, &l.DueAt, &l.CollectionCurrent,
		&l.ChangeCount, &l.ProblemCount, &l.Attempts, &l.Pending, &l.HasInstallPlan, &l.InstallDispatched)
	return l, mapErr(err)
}

func (o *ops) SetSnapshotInstallationDispatched(ctx context.Context, sessionID string, kind store.RepositoryKind, dispatched bool) error {
	_, err := o.exec(ctx, `UPDATE snapshot_installations SET dispatched = ? WHERE session_id = ? AND kind = ?`, dispatched, sessionID, kind)
	return err
}
