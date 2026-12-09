package ledgersnaps

import (
	"context"
	"errors"

	"github.com/EricWvi/circus/internal/store"
)

// MainLineAdvanced schedules idle snapshots of a project after publication.
// The repository calls this for merges and memory imports. It supplies the
// published head while holding the project's publication lock.
func (m *Manager) MainLineAdvanced(ctx context.Context, projectID string, kind store.RepositoryKind, head string) {
	ctx = context.WithoutCancel(ctx)
	for after := ""; ; {
		rows, err := m.cfg.Store.ListSessionLedgers(ctx, store.SessionLedgerFilter{
			ProjectID: projectID, Kind: kind, After: after, Limit: store.MaxPageSize,
		})
		if err != nil {
			m.logError("schedule project sync", "", err)
			return
		}
		for _, l := range rows {
			if l.Pending != store.SessionLedgerNoWork || l.ChangesetID != "" || !needsSync(l, head) && !l.HasInstallPlan {
				continue
			}
			if l.RetryAt > m.now() {
				m.retryAt(l.SessionID, l.RetryAt)
				continue
			}
			row, ok, err := m.requestSync(ctx, l, head)
			if err != nil {
				m.logError("schedule snapshot sync", l.SessionID, err)
			}
			if ok {
				m.publish(row, eventCollected)
				m.Kick(l.SessionID)
			}
		}
		if len(rows) < store.MaxPageSize {
			return
		}
		after = rows[len(rows)-1].SessionID
	}
}

func needsSync(l store.SessionLedger, head string) bool {
	return l.State == store.SessionLedgerReady && l.ViewCommit != head && l.ChangesetID == "" &&
		(l.Clean() || l.CollectionDue() || !l.CollectionCurrent || l.Attempts > 0)
}

func (m *Manager) requestSync(ctx context.Context, l store.SessionLedger, head string) (store.SessionLedger, bool, error) {
	var out store.SessionLedger
	var requested bool
	err := m.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		out, err = tx.GetSessionLedger(ctx, l.SessionID, l.Kind)
		if err != nil {
			return err
		}
		if out.Pending != store.SessionLedgerNoWork || out.ChangesetID != "" || out.RetryAt > m.now() ||
			!needsSync(out, head) && !out.HasInstallPlan {
			return nil
		}
		idle, err := tx.SnapshotTurnIdle(ctx, l.SessionID)
		if err != nil || !idle {
			return err
		}
		requested, err = m.markSync(ctx, tx, &out)
		return err
	})
	return out, requested, err
}

func (m *Manager) markSync(ctx context.Context, tx store.Ops, l *store.SessionLedger) (bool, error) {
	expected := l.UpdatedAt
	l.Pending = store.SessionLedgerSync
	l.Attempts = min(l.Attempts, maxDeviceFailures-1)
	l.UpdatedAt = max(m.now(), expected+1)
	return tx.UpdateSessionLedger(ctx, *l, expected)
}

// HoldTurn uses only SQLite state in the input-taking transaction. A
// publication that lands after this check is equivalent to one just
// after turn start: the next changeset can go to an integrator if it no
// longer fast-forwards.
func (m *Manager) HoldTurn(ctx context.Context, tx store.Ops, sessionID string) ([]store.SessionLedger, bool, error) {
	var marked []store.SessionLedger
	pending, err := tx.SnapshotTurnInputPending(ctx, sessionID)
	if err != nil || !pending {
		return nil, false, err
	}
	idle, err := tx.SnapshotTurnIdle(ctx, sessionID)
	if err != nil || !idle {
		return nil, false, err
	}
	hold := false
	for _, kind := range m.kinds() {
		l, err := tx.SnapshotTurnCandidate(ctx, sessionID, kind)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, false, err
		}
		if l.InstallDispatched {
			hold = true
			continue
		}
		if m.cfg.Online == nil || !m.cfg.Online(l.DeviceID) || l.RetryAt > m.now() {
			continue
		}
		switch l.Pending {
		case store.SessionLedgerSync:
			hold = true
		case store.SessionLedgerNoWork:
			head, err := tx.GetSnapshotMainHead(ctx, l.ProjectID, kind)
			if err != nil {
				return nil, false, err
			}
			if !needsSync(l, head) && !l.HasInstallPlan {
				continue
			}
			l, err = tx.GetSessionLedger(ctx, sessionID, kind)
			if err != nil {
				return nil, false, err
			}
			ok, err := m.markSync(ctx, tx, &l)
			if err != nil {
				return nil, false, err
			}
			if !ok {
				return nil, false, store.ErrBusy
			}
			marked = append(marked, l)
			hold = true
		}
	}
	return marked, hold, nil
}

func (m *Manager) SyncHeld(sessionID string, marked []store.SessionLedger) {
	for _, l := range marked {
		m.publish(l, eventCollected)
	}
	m.Kick(sessionID)
}

func (m *Manager) syncIfBehind(ctx context.Context, l store.SessionLedger) {
	if l.Pending != store.SessionLedgerNoWork || l.State != store.SessionLedgerReady || l.ChangesetID != "" {
		return
	}
	head, err := m.cfg.Store.GetSnapshotMainHead(ctx, l.ProjectID, l.Kind)
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	if !needsSync(l, head) && !l.HasInstallPlan {
		return
	}
	l, ok, err := m.requestSync(ctx, l, head)
	if err != nil {
		m.logError("schedule snapshot sync", l.SessionID, err)
	}
	if ok {
		m.publish(l, eventCollected)
		m.Kick(l.SessionID)
	}
}
