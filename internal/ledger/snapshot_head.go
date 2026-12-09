package ledger

import (
	"context"
	"errors"
	"time"

	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/sys/unix"
)

// recordSnapshotHead runs under the publication lock.
func (m *Manager) recordSnapshotHead(ctx context.Context, id, head string) error {
	if err := m.st.SetSnapshotMainHead(ctx, id, m.kind, head); err != nil {
		return err
	}
	m.mu.Lock()
	advanced := m.mainLineAdvanced
	m.mu.Unlock()
	if advanced != nil {
		advanced(ctx, id, m.kind, head)
	}
	return nil
}

func (m *Manager) scheduleSnapshotHeadRepair(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.headRepairs[id] {
		return
	}
	if m.headRepairs == nil {
		m.headRepairs = make(map[string]bool)
	}
	m.headRepairs[id] = true
	m.checks.Add(1)
	go m.retrySnapshotHead(id)
}

func (m *Manager) retrySnapshotHead(id string) {
	defer m.checks.Done()
	for delay := minProjectRetry; ; delay = min(2*delay, maxProjectRetry) {
		ctx, cancel := context.WithTimeout(m.checkCtx, m.retryBudget)
		err := m.repairSnapshotHead(ctx, id)
		cancel()
		if err == nil {
			return
		}
		m.logger.WarnContext(m.checkCtx, "repair snapshot main-line head", "project_id", id, "error", err)
		timer := time.NewTimer(delay)
		select {
		case <-m.checkCtx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (m *Manager) repairSnapshotHead(ctx context.Context, id string) error {
	release, err := m.acquire(ctx, id)
	if err != nil {
		return err
	}
	defer release()
	if err := m.readAndRecordSnapshotHead(ctx, id); err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	// A publisher can queue another repair as soon as this lock is released.
	m.mu.Lock()
	delete(m.headRepairs, id)
	m.mu.Unlock()
	return nil
}

func (m *Manager) readAndRecordSnapshotHead(ctx context.Context, id string) error {
	unlockRoot, err := m.lockRoot(unix.LOCK_SH)
	if err != nil {
		return err
	}
	l := &locked{m: m, projectID: id, release: unlockRoot}
	defer l.close()
	if _, exists, err := m.st.LedgerProjectName(ctx, id); err != nil || !exists {
		return cmpErr(err, store.ErrNotFound)
	}
	if err := l.openRepository(); err != nil {
		return err
	}
	head := ""
	if l.r != nil {
		ref, err := l.r.head()
		if err != nil {
			return err
		}
		head = commitID(ref)
	}
	return m.recordSnapshotHead(ctx, id, head)
}
