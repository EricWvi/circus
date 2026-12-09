package ledgersnaps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/store"
)

func (m *Manager) syncSnapshot(ctx context.Context, sess store.Session, l store.SessionLedger) {
	if l.HasInstallPlan {
		m.resumeInstallation(ctx, l, maxRebaseAttempts)
		return
	}
	if l.CollectionDue() || !l.CollectionCurrent {
		result, err := m.collect(ctx, l)
		if err != nil {
			if !errors.Is(err, errOffline) {
				current, readErr := m.cfg.Store.GetSessionLedger(context.WithoutCancel(ctx), l.SessionID, l.Kind)
				if readErr == nil && current.Pending == store.SessionLedgerSync {
					m.later(ctx, l.SessionID, l.Kind, err)
				}
			}
			return
		}
		l = result.Ledger
		if l.Pending != store.SessionLedgerSync {
			if autoMergeCandidate(l, result.Check) {
				m.autoMerge(ctx, sess, l)
			}
			m.wake(l.SessionID)
			return
		}
	}
	if !l.Clean() {
		m.clearSync(ctx, l)
		return
	}
	var plan ledger.RebasePlan
	err := m.withSlot(ctx, l.UserID, func() (err error) {
		plan, err = m.repository(l.Kind).PlanSnapshotSync(ctx, l.ProjectID, l.BaseCommit, l.ViewCommit)
		return err
	})
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	if plan.Target == "" {
		m.clearSync(ctx, l)
		return
	}
	if next, ok := m.recordInstallation(ctx, l, plan, false); ok {
		m.installSnapshot(ctx, next, maxRebaseAttempts)
	}
}

func (m *Manager) clearSync(ctx context.Context, l store.SessionLedger) {
	_, ok, err := m.update(ctx, l.SessionID, l.Kind, eventCollected, func(x *store.SessionLedger) bool {
		if x.Pending != store.SessionLedgerSync || x.HasInstallPlan {
			return false
		}
		x.Pending, x.Attempts, x.RetryAt = "", 0, 0
		return true
	})
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	if ok {
		m.wake(l.SessionID)
	}
}

// recordInstallation persists all requests and note entries together before
// any device request can change the snapshot.
func (m *Manager) recordInstallation(ctx context.Context, l store.SessionLedger, plan ledger.RebasePlan, rollback bool) (store.SessionLedger, bool) {
	var inst ledger.SnapshotInstallation
	err := m.withSlot(ctx, l.UserID, func() (err error) {
		inst, err = m.repository(l.Kind).CheckpointInstallation(ctx, l.ProjectID, l.SessionID, l.BaseCommit,
			plan, m.cfg.rebaseEditLimit, m.cfg.rebaseByteLimit)
		return err
	})
	if err != nil {
		m.rejectInstallPlan(ctx, l, err)
		return l, false
	}
	inst.Rollback, inst.ObservedDueAt = rollback, l.DueAt
	next, ok, err := m.change(ctx, l.SessionID, l.Kind, eventCollected, func(ctx context.Context, tx store.Ops, x *store.SessionLedger) (bool, *note, error) {
		if x.Pending != l.Pending || x.PendingChangeset != l.PendingChangeset || x.HasInstallPlan != l.HasInstallPlan || x.BaseCommit != l.BaseCommit {
			return false, nil, nil
		}
		if err := saveInstallation(ctx, tx, l, inst); err != nil {
			return false, nil, err
		}
		x.HasInstallPlan = true
		return true, nil, nil
	})
	if err != nil {
		m.rejectInstallPlan(ctx, l, err)
	}
	return next, ok
}

func saveInstallation(ctx context.Context, tx store.Ops, l store.SessionLedger, inst ledger.SnapshotInstallation) error {
	data, err := json.Marshal(inst)
	if err != nil {
		return err
	}
	if len(data) > store.MaxSnapshotPlanBytes {
		return &ledger.LimitError{Message: "The snapshot installation exceeds the stored plan size limit."}
	}
	return tx.SaveSnapshotInstallation(ctx, l.SessionID, l.Kind, string(data))
}

func (m *Manager) rejectInstallPlan(ctx context.Context, l store.SessionLedger, err error) {
	if l.Pending == store.SessionLedgerSync {
		m.later(ctx, l.SessionID, l.Kind, err)
	} else if p, ok := asProblem(err); ok {
		m.pendingProblems(ctx, l, []store.LedgerProblem{p})
	} else {
		m.later(ctx, l.SessionID, l.Kind, err)
	}
}

func (m *Manager) readInstallation(ctx context.Context, l store.SessionLedger) (ledger.SnapshotInstallation, error) {
	var inst ledger.SnapshotInstallation
	data, err := m.cfg.Store.ReadSnapshotInstallation(ctx, l.SessionID, l.Kind)
	if err != nil {
		return inst, err
	}
	err = json.Unmarshal([]byte(data), &inst)
	return inst, err
}

// resumeInstallation checks the manifest before retrying a request whose
// reply may have been lost. A completed final step still uses the saved note.
func (m *Manager) resumeInstallation(ctx context.Context, l store.SessionLedger, attempts int) {
	inst, err := m.readInstallation(ctx, l)
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	known := l.Known
	c, got, o, err := m.collectDevice(ctx, l, known)
	if err != nil {
		m.collectFailed(ctx, l, got, o, err)
		return
	}
	switch {
	case c.base != l.BaseCommit && c.base == inst.Target:
		if inst.Rollback {
			m.recollectAfterInstall(ctx, l, c.base)
		} else {
			m.finishInstall(ctx, l, inst, c.tooLarge || len(c.changes) != 0 || len(c.problems) != 0)
		}
	case c.base == l.BaseCommit:
		if inst.Recovering {
			m.recoverInstall(ctx, l, inst, attempts)
		} else {
			m.installSnapshot(ctx, l, attempts)
		}
	default:
		for _, step := range inst.Steps {
			if step.Base == l.BaseCommit && step.Target == c.base {
				// Repeat the confirmed checkpoint to recover its write receipt.
				m.installSnapshot(ctx, l, attempts)
				return
			}
		}
		m.later(ctx, l.SessionID, l.Kind, errors.New("manifest base is outside the installation plan"))
	}
}

func (m *Manager) installSnapshot(ctx context.Context, l store.SessionLedger, attempts int) {
	inst, err := m.readInstallation(ctx, l)
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	started := false
	for i, step := range inst.Steps {
		if !started && step.Base != l.BaseCommit {
			continue
		}
		started = true
		answer, applied, staleCause := m.sendRebase(ctx, l, step)
		if len(applied) > 0 {
			written := append(inst.Steps[i].Written, applied...)
			slices.Sort(written)
			inst.Steps[i].Written = slices.Compact(written)
		}
		switch answer {
		case stopped:
			if len(applied) != 0 {
				inst.Recovering = true
				m.logError("record partial installation", l.SessionID, saveInstallation(context.WithoutCancel(ctx), m.cfg.Store, l, inst))
			}
			return
		case stale:
			m.startInstallRecovery(ctx, l, inst, attempts, staleCause)
			return
		case alreadyOn, rebasedTo:
			if step.Target == inst.Target {
				if inst.Rollback {
					m.recollectAfterInstall(ctx, l, step.Target)
				} else {
					m.finishInstall(ctx, l, inst, answer == alreadyOn)
				}
				return
			}
		}
		next, ok := m.advanceCheckpoint(ctx, l, inst, step)
		if !ok {
			return
		}
		l = next
		if answer == alreadyOn {
			m.startInstallRecovery(ctx, l, inst, attempts, nil)
			return
		}
	}
	if !started {
		m.later(ctx, l.SessionID, l.Kind, fmt.Errorf("snapshot base %q is outside its installation", l.BaseCommit))
	}
}

func (m *Manager) advanceCheckpoint(ctx context.Context, l store.SessionLedger, inst ledger.SnapshotInstallation, step ledger.SnapshotCheckpoint) (store.SessionLedger, bool) {
	next, ok, err := m.change(ctx, l.SessionID, l.Kind, eventCollected, func(ctx context.Context, tx store.Ops, x *store.SessionLedger) (bool, *note, error) {
		if !x.HasInstallPlan || x.Pending != l.Pending || x.BaseCommit != step.Base {
			return false, nil, nil
		}
		if err := saveInstallation(ctx, tx, l, inst); err != nil {
			return false, nil, err
		}
		x.BaseCommit, x.Known = step.Target, nil
		return true, nil, nil
	})
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
	}
	return next, ok
}

func (m *Manager) holdForDispatch(ctx context.Context, l store.SessionLedger) (bool, bool) {
	var ok, wasDispatched bool
	err := m.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		x, err := tx.GetSessionLedger(ctx, l.SessionID, l.Kind)
		if err != nil || !x.HasInstallPlan || x.Pending != l.Pending || x.BaseCommit != l.BaseCommit {
			return err
		}
		ok, err = tx.SnapshotTurnIdle(ctx, x.SessionID)
		if err != nil || !ok {
			return err
		}
		wasDispatched = x.InstallDispatched
		if !wasDispatched {
			// Hold across the handoff even if the device disconnects or
			// the control plane stops before receiving its reply.
			if err := tx.SetSnapshotInstallationDispatched(ctx, l.SessionID, l.Kind, true); err != nil {
				return err
			}
		}
		if x.ProblemCount == 0 || x.Pending == store.SessionLedgerSync {
			return nil
		}
		// Re-establish a merge hold previously released for problems.
		prev := x.UpdatedAt
		x.Problems, x.ProblemCount, x.UpdatedAt = nil, 0, max(prev+1, m.now())
		ok, err = tx.UpdateSessionLedger(ctx, x, prev)
		return err
	})
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
	}
	return err == nil && ok, wasDispatched
}

func (m *Manager) startInstallRecovery(ctx context.Context, l store.SessionLedger, inst ledger.SnapshotInstallation, attempts int, staleCause error) {
	inst.Recovering = true
	if err := saveInstallation(ctx, m.cfg.Store, l, inst); err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	if staleCause != nil && l.Pending == store.SessionLedgerSync {
		if l.Attempts+1 >= maxDeviceFailures {
			step, _ := inst.CheckpointFrom(l.BaseCommit)
			if !l.InstallDispatched && len(step.Written) == 0 {
				// This was the first request and it refused before writing.
				if _, ok := m.clearInstallation(ctx, l, l.BaseCommit); !ok {
					return
				}
			}
			m.later(ctx, l.SessionID, l.Kind, staleCause)
			return
		}
		next, ok, err := m.update(ctx, l.SessionID, l.Kind, eventCollected, func(x *store.SessionLedger) bool {
			if x.Pending != l.Pending || !x.HasInstallPlan {
				return false
			}
			x.Attempts++
			return true
		})
		if err != nil {
			m.later(ctx, l.SessionID, l.Kind, err)
			return
		}
		if !ok {
			return
		}
		l = next
	}
	m.recoverInstall(ctx, l, inst, attempts)
}

func (m *Manager) recoverInstall(ctx context.Context, l store.SessionLedger, inst ledger.SnapshotInstallation, attempts int) {
	known := inst.RecoveryKnown(l.BaseCommit)
	c, got, o, err := m.collectDevice(ctx, l, known)
	if err != nil {
		m.collectFailed(ctx, l, got, o, err)
		return
	}
	if c.base != l.BaseCommit && c.base == inst.Target {
		if inst.Rollback {
			m.recollectAfterInstall(ctx, l, inst.Target)
		} else {
			m.finishInstall(ctx, l, inst, true)
		}
		return
	}
	if c.tooLarge || len(c.problems) != 0 {
		if l.Pending == store.SessionLedgerSync {
			m.later(ctx, l.SessionID, l.Kind, errors.New("cannot recollect the snapshot after a stale sync"))
		} else {
			m.pendingProblems(ctx, l, c.problems)
		}
		return
	}
	if c.base != l.BaseCommit {
		m.later(ctx, l.SessionID, l.Kind, errors.New("unexpected base during snapshot installation"))
		return
	}
	var plan ledger.RebasePlan
	for {
		err = m.withSlot(ctx, l.UserID, func() (err error) {
			plan, err = m.repository(l.Kind).RecoverSnapshotInstallation(ctx, l.ProjectID, l.SessionID, c.base, inst, c.changes)
			return err
		})
		if !errors.Is(err, ledger.ErrKnownChanged) || len(known) == 0 {
			break
		}
		known = nil
		c, got, o, err = m.collectDevice(ctx, l, nil)
		if err != nil {
			m.collectFailed(ctx, l, got, o, err)
			return
		}
		if c.base != l.BaseCommit || c.tooLarge || len(c.problems) != 0 {
			m.later(ctx, l.SessionID, l.Kind, errors.New("snapshot changed during recovery collection"))
			return
		}
	}
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
		return
	}
	if plan.Target != "" {
		if _, ok := m.recordInstallation(ctx, l, plan, true); ok {
			m.Kick(l.SessionID)
		}
		return
	}
	next, ok := m.clearInstallation(ctx, l, c.base)
	if !ok {
		return
	}
	if l.Pending == store.SessionLedgerSync {
		m.Kick(l.SessionID)
	} else if attempts > 1 {
		m.planMergeInstall(ctx, next, attempts-1)
	} else {
		m.failedStep(ctx, next, rebaseFailure(l.PendingChangeset, "the snapshot kept changing during installation"))
	}
}

func (m *Manager) recollectAfterInstall(ctx context.Context, l store.SessionLedger, base string) {
	if _, ok := m.clearInstallation(ctx, l, base); ok {
		m.Kick(l.SessionID)
	}
}

func (m *Manager) clearInstallation(ctx context.Context, l store.SessionLedger, base string) (store.SessionLedger, bool) {
	next, ok, err := m.change(ctx, l.SessionID, l.Kind, eventCollected, func(ctx context.Context, tx store.Ops, x *store.SessionLedger) (bool, *note, error) {
		if !x.HasInstallPlan || x.Pending != l.Pending {
			return false, nil, nil
		}
		if err := tx.DeleteSnapshotInstallation(ctx, x.SessionID, x.Kind); err != nil {
			return false, nil, err
		}
		x.BaseCommit, x.Known, x.HasInstallPlan, x.InstallDispatched = base, nil, false, false
		x.DueAt = max(x.DueAt, m.now())
		return true, nil, nil
	})
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
	}
	return next, ok
}

func (m *Manager) finishInstall(ctx context.Context, l store.SessionLedger, inst ledger.SnapshotInstallation, changed bool) {
	next, ok, err := m.change(ctx, l.SessionID, l.Kind, eventCollected, func(ctx context.Context, tx store.Ops, x *store.SessionLedger) (bool, *note, error) {
		if !x.HasInstallPlan || x.Pending != l.Pending {
			return false, nil, nil
		}
		if err := tx.DeleteSnapshotInstallation(ctx, x.SessionID, x.Kind); err != nil {
			return false, nil, err
		}
		var n *note
		if len(inst.Changes.Files) != 0 {
			category := noteMerged
			if x.Pending == store.SessionLedgerSync {
				category = "ledger_synced"
				if x.Kind == store.MemoryKind {
					category = "memory_synced"
				}
			}
			n = &note{category: category, deferred: true, changes: &inst.Changes}
		}
		x.BaseCommit, x.ViewCommit, x.Known, x.Problems, x.Warnings, x.ChangeCount, x.ProblemCount = inst.Target, inst.View, nil, nil, nil, 0, 0
		x.Pending, x.PendingChangeset, x.PendingReason, x.NotedHash, x.Attempts, x.RetryAt = "", "", "", "", 0, 0
		x.HasInstallPlan, x.InstallDispatched, x.CollectionCurrent = false, false, false
		if changed || inst.Target != inst.View {
			x.DueAt = max(x.DueAt, m.now())
		} else if x.DueAt <= inst.ObservedDueAt {
			x.DueAt = 0
		}
		return true, n, nil
	})
	if err != nil {
		m.later(ctx, l.SessionID, l.Kind, err)
	}
	if ok {
		if next.CollectionDue() {
			m.Kick(l.SessionID)
		} else {
			m.syncIfBehind(ctx, next)
		}
		m.wake(l.SessionID)
	}
}
