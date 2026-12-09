package ledgersnaps

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/EricWvi/circus/internal/ledger"
	"github.com/EricWvi/circus/internal/store"
)

// Types of a Refusal: the google.rpc.PreconditionFailure types of
// MergeSessionLedger and DeleteSession.
const (
	RefuseTurnRunning      = "TURN_RUNNING"
	RefuseNotFastForward   = "NOT_FAST_FORWARD"
	RefuseDeviceOffline    = "DEVICE_OFFLINE"
	RefuseProblems         = "PROBLEMS"
	RefuseNoChanges        = "NO_CHANGES"
	RefuseChangesetChanged = "CHANGESET_CHANGED"
	RefuseLedgerChanges    = "LEDGER_CHANGES"
)

// Refusal refuses a session operation for a precondition.
type Refusal struct {
	Type, Subject, Description string
}

func (r *Refusal) Error() string { return "ledgersnaps: " + r.Type + ": " + r.Description }

// SessionDeleted is the discard reason of a deleted session's changeset.
const SessionDeleted = "session deleted"

// NewSessionLedger is the snapshot row of a new session: waiting to be
// prepared from head, the main line's head (empty for an empty ledger).
func NewSessionLedger(sess store.Session, head string, kind ...store.RepositoryKind) store.SessionLedger {
	return store.SessionLedger{Kind: store.RepositoryKindOrLedger(kind...), SessionID: sess.ID, UserID: sess.UserID, ProjectID: sess.ProjectID, DeviceID: sess.DefaultDeviceID,
		State: store.SessionLedgerPending, BaseCommit: head, ViewCommit: head, CreatedAt: sess.CreatedAt, UpdatedAt: sess.CreatedAt}
}

// forced is a forced collection: of the device when it answered, else the
// last one with a warning.
type forced struct {
	Ledger  store.SessionLedger
	Check   *ledger.SessionCheckResult
	Offline bool
}

// offlineWarning says that a check used an older collection.
func offlineWarning(l store.SessionLedger) string {
	if l.CollectedAt == 0 {
		return "the session's device is offline, or could not collect its snapshot, and the snapshot was never collected; the changeset is as it was opened"
	}
	return "the session's device is offline, or could not collect its snapshot; using the snapshot as collected at " +
		time.UnixMilli(l.CollectedAt).UTC().Format("2006-01-02 15:04:05 UTC")
}

// force collects the session's snapshot now, with the session's lock held.
func (m *Manager) force(ctx context.Context, sessionID string, kind store.RepositoryKind) (forced, error) {
	l, err := m.cfg.Store.GetSessionLedger(ctx, sessionID, kind)
	if err != nil {
		return forced{}, err
	}
	if l.State != store.SessionLedgerReady || l.Pending != "" && !l.HasInstallPlan {
		return forced{Ledger: l, Offline: true}, nil
	}
	release, err := m.waitDevice(ctx, l.DeviceID)
	if err != nil {
		return forced{}, err
	}
	defer release()
	if l.HasInstallPlan {
		l, err = m.recoverBeforeCollection(ctx, l)
		if err != nil {
			return forced{}, err
		}
	}
	c, err := m.collect(ctx, l)
	switch {
	case err == nil:
		return forced{Ledger: c.Ledger, Check: c.Check}, nil
	case ctx.Err() != nil:
		return forced{}, ctx.Err()
	}
	// The device is offline, or could not collect (the collection is
	// retried in the background): the last collection stands.
	if !errors.Is(err, errOffline) {
		m.logError("forced collection", sessionID, err)
	}
	if l, err = m.cfg.Store.GetSessionLedger(ctx, sessionID, kind); err != nil {
		return forced{}, err
	}
	return forced{Ledger: l, Offline: true}, nil
}

// recoverBeforeCollection uses the installer before allowing files from its
// checkpoints to be interpreted as session edits.
func (m *Manager) recoverBeforeCollection(ctx context.Context, l store.SessionLedger) (store.SessionLedger, error) {
	if l.Pending == store.SessionLedgerNoWork {
		err := m.cfg.Store.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
			idle, err := tx.SnapshotTurnIdle(ctx, l.SessionID)
			if err != nil {
				return err
			}
			if !idle {
				return turnRunningError(l.SessionID)
			}
			ok, err := m.markSync(ctx, tx, &l)
			if err == nil && !ok {
				return store.ErrBusy
			}
			return err
		})
		if err != nil {
			return l, err
		}
	}
	for range maxRebaseAttempts + 1 {
		if !l.HasInstallPlan {
			if l.Pending == store.SessionLedgerSync {
				m.clearSync(ctx, l)
				var err error
				l, err = m.cfg.Store.GetSessionLedger(ctx, l.SessionID, l.Kind)
				if err != nil {
					return l, err
				}
			}
			if l.State == store.SessionLedgerReady && l.Pending == store.SessionLedgerNoWork {
				return l, nil
			}
			break
		}
		idle, err := m.cfg.Store.SnapshotTurnIdle(ctx, l.SessionID)
		if err != nil {
			return l, err
		}
		if !idle {
			return l, turnRunningError(l.SessionID)
		}
		m.resumeInstallation(ctx, l, maxRebaseAttempts)
		next, err := m.cfg.Store.GetSessionLedger(ctx, l.SessionID, l.Kind)
		if err != nil {
			return l, err
		}
		if next.HasInstallPlan && (next.UpdatedAt == l.UpdatedAt || next.RetryAt > l.RetryAt) {
			break
		}
		l = next
	}
	return l, &ledger.PreconditionError{Violations: []ledger.Violation{{Type: RefuseDeviceOffline, Subject: l.SessionID,
		Description: "the snapshot installation could not finish. Retry after circus recovers the snapshot"}}}
}

// recheck checks changeset c with the session's last collection, read
// again now. It refuses when c is no longer the session's open changeset
// (merged or discarded, the snapshot owing its rebase or reset): the last
// collection is not c's then.
func (m *Manager) recheck(ctx context.Context, sessionID string, c store.LedgerChangeset) (ledger.SessionCheckResult, error) {
	l, err := m.cfg.Store.GetSessionLedger(ctx, sessionID, c.Kind)
	if err != nil {
		return ledger.SessionCheckResult{}, err
	}
	if l.ChangesetID != c.ID {
		return ledger.SessionCheckResult{}, changesetChanged(c.ID)
	}
	changes := make([]ledger.SnapshotChange, 0, len(l.Known))
	for _, k := range l.Known {
		changes = append(changes, ledger.SnapshotChange{Path: k.Path, Deleted: k.Deleted, Known: !k.Deleted, SHA256: k.SHA256})
	}
	return m.checkSession(ctx, l, changes)
}

// enter takes the session's lock, then an in-flight token: RPCs waiting
// for a session's lock hold no token, which other sessions' work needs.
func (m *Manager) enter(ctx context.Context, sessionID string) (func(), error) {
	unlock, err := m.lock(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	release, err := m.takeFlight(ctx)
	if err != nil {
		unlock()
		return nil, err
	}
	return func() {
		unlock()
		release()
		// Work the session's lock held back runs now.
		m.Kick(sessionID)
	}, nil
}

// ChangesetCheck is CheckChangeset of a session's changeset.
type ChangesetCheck struct {
	ledger.CheckResult
	// Problems are the last collection's: validation and what the device
	// could not collect.
	Problems []store.LedgerProblem
	Warning  string
}

func changesetChanged(id string) error {
	return &ledger.PreconditionError{Violations: []ledger.Violation{{Type: ledger.ViolationChangesetChanged, Subject: id,
		Description: "the session's open changeset changed while it was collected; list the session's changesets again"}}}
}

// CheckChangeset collects the snapshot of the session of changeset c (or,
// with its device offline, takes the last collection) and checks c with
// it, for an integrator. The caller holds no write slot.
func (m *Manager) CheckChangeset(ctx context.Context, c store.LedgerChangeset) (ChangesetCheck, error) {
	leave, err := m.enter(ctx, c.SessionID)
	if err != nil {
		return ChangesetCheck{}, err
	}
	defer leave()
	f, err := m.force(ctx, c.SessionID, c.Kind)
	if err != nil {
		return ChangesetCheck{}, err
	}
	out := ChangesetCheck{Problems: f.Ledger.Problems}
	check := f.Check
	if check == nil {
		if f.Offline {
			out.Warning = offlineWarning(f.Ledger)
		}
		res, err := m.recheck(ctx, c.SessionID, c)
		if err != nil {
			return ChangesetCheck{}, err
		}
		check = &res
	}
	if check.Changeset.ID != c.ID {
		return ChangesetCheck{}, changesetChanged(c.ID)
	}
	out.CheckResult = check.CheckResult
	return out, nil
}

// MergeChangeset collects the snapshot of the session of changeset c (or
// takes the last collection) and merges c for an integrator. The rebase of
// the snapshot follows in the background. The caller holds no write slot.
//
// It is refused (TURN_RUNNING) while a turn of the session runs, so the
// merge's collection, the hold on the session's turns and the rebase
// follow one another with no agent work in between; the refusal is
// checked again under the ledger's lock right before the merge.
func (m *Manager) MergeChangeset(ctx context.Context, userID string, c store.LedgerChangeset, o ledger.MergeOptions) (store.LedgerChangeset, error) {
	leave, err := m.enter(ctx, c.SessionID)
	if err != nil {
		return store.LedgerChangeset{}, err
	}
	defer leave()
	if err := m.turnRunning(ctx, c.SessionID); err != nil {
		return store.LedgerChangeset{}, err
	}
	authorize := o.Authorize
	o.Authorize = func(ctx context.Context, fastForward bool) error {
		if err := m.turnRunning(ctx, c.SessionID); err != nil {
			return err
		}
		if authorize == nil {
			return nil
		}
		return authorize(ctx, fastForward)
	}
	if c.State == store.LedgerChangesetOpen {
		f, err := m.force(ctx, c.SessionID, c.Kind)
		if err != nil {
			return store.LedgerChangeset{}, err
		}
		if f.Ledger.ChangesetID != c.ID {
			return store.LedgerChangeset{}, changesetChanged(c.ID)
		}
		if f.Ledger.ProblemCount > 0 {
			return store.LedgerChangeset{}, problemsError(f.Ledger.Problems)
		}
	}
	return m.merge(ctx, c.ID, c.SessionID, userID, c.Kind, o)
}

func problemsError(problems []store.LedgerProblem) error {
	var out []ledger.Violation
	for _, p := range problems {
		if len(out) == ledger.MaxViolations {
			break
		}
		out = append(out, ledger.Violation{Type: ledger.ViolationProblem, Subject: p.Path,
			Description: p.Message})
	}
	return &ledger.PreconditionError{Violations: out}
}

var errNotFastForward = errors.New("ledgersnaps: the changeset does not fast-forward")

// merge merges a session's changeset through a write slot of userID and
// announces it.
func (m *Manager) merge(ctx context.Context, id, sessionID, userID string, kind store.RepositoryKind, o ledger.MergeOptions) (store.LedgerChangeset, error) {
	if err := m.cfg.Slots.Take(ctx, userID); err != nil {
		return store.LedgerChangeset{}, err
	}
	merged, err := m.repository(kind).MergeChangeset(ctx, id, o)
	m.cfg.Slots.Release(userID)
	if err == nil {
		if kind == store.LedgerKind {
			m.publishDurable(context.WithoutCancel(ctx), sessionID)
		}
		m.holdStarts(sessionID)
	}
	return merged, asTurnRunning(err, sessionID)
}

// holdStarts tells the session service that the session's turns are held
// now (a rebase or a reset is owed), so its holder is not nudged to start
// one meanwhile.
func (m *Manager) holdStarts(sessionID string) {
	if m.cfg.Waker != nil {
		m.cfg.Waker.Wake(sessionID)
	}
}

// turnRunning refuses (TURN_RUNNING) an integrator's merge or discard of a
// session's changeset while a turn of the session runs.
func (m *Manager) turnRunning(ctx context.Context, sessionID string) error {
	sess, err := m.cfg.Store.GetSession(ctx, sessionID, m.now())
	if err != nil {
		return err
	}
	if sess.State != store.SessionRunning {
		return nil
	}
	return turnRunningError(sessionID)
}

const turnRunningText = "a turn of the session is running or about to start; merge or discard its changeset after the turn ends"

func turnRunningError(sessionID string) error {
	return &ledger.PreconditionError{Violations: []ledger.Violation{{Type: RefuseTurnRunning, Subject: sessionID, Description: turnRunningText}}}
}

// asTurnRunning maps the store's refusal of a merge or a discard while a
// turn runs or is about to start (inputs taken for it), checked in the
// transaction that records the merge or the discard.
func asTurnRunning(err error, sessionID string) error {
	if errors.Is(err, store.ErrTurnRunning) {
		return turnRunningError(sessionID)
	}
	return err
}

// DiscardChangeset discards a session's changeset; the snapshot is
// written again in the background and the agent told. It is refused
// (TURN_RUNNING) while a turn of the session runs, as MergeChangeset is.
func (m *Manager) DiscardChangeset(ctx context.Context, c store.LedgerChangeset, reason, author string) (store.LedgerChangeset, error) {
	unlock, err := m.lock(ctx, c.SessionID)
	if err != nil {
		return store.LedgerChangeset{}, err
	}
	defer func() {
		unlock()
		m.Kick(c.SessionID)
	}()
	if err := m.turnRunning(ctx, c.SessionID); err != nil {
		return store.LedgerChangeset{}, err
	}
	discarded, err := m.repository(c.Kind).DiscardChangeset(ctx, c.ID, reason, author)
	if err == nil {
		if c.Kind == store.LedgerKind {
			m.publishDurable(context.WithoutCancel(ctx), c.SessionID)
		}
		m.holdStarts(c.SessionID)
	}
	return discarded, asTurnRunning(err, c.SessionID)
}

// MergeSession merges the session's open changeset when it fast-forwards,
// for the project's owner (MergeSessionLedger). It collects the snapshot
// first. A precondition that fails is a *Refusal.
func (m *Manager) MergeSession(ctx context.Context, sessionID, expected string) (store.LedgerChangeset, error) {
	leave, err := m.enter(ctx, sessionID)
	if err != nil {
		return store.LedgerChangeset{}, err
	}
	defer leave()
	l, err := m.cfg.Store.GetSessionLedger(ctx, sessionID)
	if errors.Is(err, store.ErrNotFound) {
		return store.LedgerChangeset{}, &Refusal{Type: RefuseNoChanges, Subject: sessionID, Description: "the session has no ledger snapshot"}
	}
	if err != nil {
		return store.LedgerChangeset{}, err
	}
	running := func() error {
		sess, err := m.cfg.Store.GetSession(ctx, sessionID, m.now())
		if err != nil {
			return err
		}
		if sess.State == store.SessionRunning {
			return &Refusal{Type: RefuseTurnRunning, Subject: sessionID, Description: "a turn is running; merge after it ends"}
		}
		return nil
	}
	if err := running(); err != nil {
		return store.LedgerChangeset{}, err
	}
	f, err := m.force(ctx, sessionID, store.LedgerKind)
	var recovery *ledger.PreconditionError
	if errors.As(err, &recovery) && len(recovery.Violations) == 1 {
		v := recovery.Violations[0]
		return store.LedgerChangeset{}, &Refusal{Type: v.Type, Subject: v.Subject, Description: v.Description}
	}
	if err != nil {
		return store.LedgerChangeset{}, err
	}
	l = f.Ledger
	switch {
	case f.Offline && l.State == store.SessionLedgerReady && l.Pending == "" && l.CollectionDue():
		return store.LedgerChangeset{}, &Refusal{Type: RefuseDeviceOffline, Subject: sessionID,
			Description: "the device is offline (or could not collect the snapshot) and a turn ended after the last collection, so its changes are not known yet"}
	case l.ChangesetID == "" || l.ChangeCount == 0:
		return store.LedgerChangeset{}, &Refusal{Type: RefuseNoChanges, Subject: sessionID, Description: "the session has no open changeset with changes"}
	case expected != l.ChangesetID:
		return store.LedgerChangeset{}, &Refusal{Type: RefuseChangesetChanged, Subject: l.ChangesetID,
			Description: "the session's open changeset is not the one expected"}
	case l.ProblemCount > 0:
		return store.LedgerChangeset{}, &Refusal{Type: RefuseProblems, Subject: l.ChangesetID,
			Description: fmt.Sprintf("the changeset has %d problems", l.ProblemCount)}
	}
	if err := running(); err != nil {
		return store.LedgerChangeset{}, err
	}
	merged, err := m.merge(ctx, l.ChangesetID, sessionID, l.UserID, l.Kind, ledger.MergeOptions{Author: ledger.SessionAuthor(sessionID),
		Authorize: func(_ context.Context, fastForward bool) error {
			if !fastForward {
				return errNotFastForward
			}
			return nil
		}})
	var precondition *ledger.PreconditionError
	switch {
	case errors.As(err, &precondition) && len(precondition.Violations) == 1 && precondition.Violations[0].Type == RefuseTurnRunning:
		return store.LedgerChangeset{}, &Refusal{Type: RefuseTurnRunning, Subject: sessionID, Description: turnRunningText}
	case errors.Is(err, errNotFastForward):
		return store.LedgerChangeset{}, &Refusal{Type: RefuseNotFastForward, Subject: l.ChangesetID,
			Description: "the changeset's base differs from the main line's head; an integrator merges it with `circus ledger merge`"}
	case errors.As(err, &precondition):
		var parts []string
		for _, v := range precondition.Violations {
			parts = append(parts, strings.TrimSpace(v.Subject+" "+v.Description))
		}
		return store.LedgerChangeset{}, &Refusal{Type: RefuseProblems, Subject: l.ChangesetID, Description: strings.Join(parts, "; ")}
	}
	return merged, err
}

// MarkSessionDeleting checks the snapshot and marks the session while
// holding its snapshot lock. Device snapshot removal follows row removal.
func (m *Manager) MarkSessionDeleting(ctx context.Context, id string, discard bool, mark func(context.Context) error) error {
	leave, err := m.enter(ctx, id)
	if err != nil {
		return err
	}
	defer leave()
	if !discard {
		if err := CheckRecordedDeletion(ctx, m.cfg.Store, id, m.now()); err != nil {
			return err
		}
	}
	return mark(ctx)
}

// CheckRecordedDeletion checks the persisted snapshot and lease state. The
// caller repeats it in the transaction that marks a session deleting.
func CheckRecordedDeletion(ctx context.Context, tx store.Ops, id string, now int64) error {
	for _, kind := range []store.RepositoryKind{store.LedgerKind, store.MemoryKind} {
		if err := checkSnapshotDeletion(ctx, tx, id, now, kind); err != nil {
			return err
		}
	}
	return nil
}

func checkSnapshotDeletion(ctx context.Context, tx store.Ops, id string, now int64, kind store.RepositoryKind) error {
	l, err := tx.GetSessionLedger(ctx, id, kind)
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	changes := l.ChangesetID != "" && l.ChangeCount > 0 ||
		kind == store.LedgerKind && l.CollectionDue()
	if kind == store.LedgerKind && !changes && l.State == store.SessionLedgerReady {
		sess, err := tx.GetSession(ctx, id, now)
		if err != nil {
			return err
		}
		if sess.State == store.SessionRunning {
			changes = true
		} else {
			lease, err := tx.GetLease(ctx, id)
			if err != nil {
				return err
			}
			changes = lease.Live(now)
		}
	}
	if changes {
		return &Refusal{Type: RefuseLedgerChanges, Subject: l.SessionID,
			Description: deletionRefusalText(kind)}
	}
	return nil
}

func deletionRefusalText(kind store.RepositoryKind) string {
	if kind == store.MemoryKind {
		return "the session has unmerged memory changes. Use discard_ledger_changes to delete it anyway."
	}
	return "the session may have unmerged Ledger changes. Use discard_ledger_changes to delete it anyway."
}

// sweep processes one page per queue. The cursor lets other sessions make
// progress when a changeset discard or a Git ref removal needs a retry.
func (m *Manager) sweep(ctx context.Context) {
	orphans, err := m.cfg.Store.ListOrphanSessionChangesets(ctx, m.sweepAfter, sweepPage)
	if err != nil {
		m.logError("list orphaned changesets", "", err)
	} else {
		for _, c := range orphans {
			_, err := m.repository(c.Kind).DiscardChangeset(ctx, c.ID, SessionDeleted, ledger.SessionAuthor(c.SessionID))
			m.logError("discard deleted session's changeset", c.SessionID, err)
		}
		m.sweepAfter = ""
		if len(orphans) == sweepPage {
			m.sweepAfter = orphans[len(orphans)-1].ID
		}
	}

	for _, kind := range m.kinds() {
		refs, err := m.cfg.Store.ListLedgerSessionRefRemovals(ctx, m.refRemovalAfter[kind], sweepPage, kind)
		if err != nil {
			m.logError("list session Git ref removals", "", err)
			continue
		}
		for _, ref := range refs {
			err := m.repository(kind).RemoveSession(ctx, ref.ProjectID, ref.SessionID)
			if err == nil {
				err = m.cfg.Store.DeleteLedgerSessionRefRemoval(ctx, ref.SessionID, kind)
			}
			m.logError("remove session Git ref", ref.SessionID, err)
		}
		m.refRemovalAfter[kind] = ""
		if len(refs) == sweepPage {
			m.refRemovalAfter[kind] = refs[len(refs)-1].SessionID
		}
	}
}

// RemoveSnapshots asks for the removals of deleted sessions' snapshots to
// run, as after a session or project deletion.
func (m *Manager) RemoveSnapshots() {
	select {
	case m.removalHint <- struct{}{}:
	default:
	}
}
