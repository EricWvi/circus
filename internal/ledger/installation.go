package ledger

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"

	snapshotfiles "github.com/EricWvi/circus/internal/ledger/snapshot"
	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5/plumbing"
)

// SnapshotInstallation is the durable plan. It references Git objects so
// a multi-request installation need not copy whole trees into SQLite.
type SnapshotInstallation struct {
	View, Target  string
	ObservedDueAt int64
	Steps         []SnapshotCheckpoint
	Changes       store.SnapshotChanges
	Rollback      bool
	Recovering    bool
}

type SnapshotCheckpoint struct {
	Base, Target string
	Known        []store.LedgerKnownChange
	Edits        []SnapshotFileEdit
	Written      []int // Confirmed writes in request order.
}

type SnapshotFileEdit struct {
	Path, Before, After, ExpectedSHA256, TargetSHA256 string
	Bytes                                             int
}

func (r *repository) snapshotEdits(before, after map[string]plumbing.Hash, collected, written map[string][]byte) ([]SnapshotFileEdit, error) {
	var edits []SnapshotFileEdit
	for _, p := range diff(before, after) {
		e := SnapshotFileEdit{Path: p}
		if hash, ok := before[p]; ok {
			data, ok := collected[p]
			if !ok {
				var err error
				data, err = r.mainFile(p, hash, true)
				if err != nil {
					return nil, err
				}
			} else if _, err := r.putBlob(data); err != nil {
				return nil, err
			}
			e.Before, e.ExpectedSHA256 = hash.String(), sha256Hex(data)
		}
		if hash, ok := after[p]; ok {
			data, ok := written[p]
			if !ok {
				var err error
				data, err = r.mainFile(p, hash, true)
				if err != nil {
					return nil, err
				}
			}
			limit := snapshotfiles.MaxBytes(p)
			if r.kind == store.MemoryKind {
				limit = memoryfmt.MaxFileBytes
			}
			if len(data) > limit {
				return nil, &LimitError{Message: fmt.Sprintf("%s exceeds the %d byte snapshot file limit after rewriting", p, limit)}
			}
			if ok {
				if _, err := r.putBlob(data); err != nil {
					return nil, err
				}
			}
			e.After, e.TargetSHA256, e.Bytes = hash.String(), sha256Hex(data), len(data)
		}
		edits = append(edits, e)
	}
	return edits, nil
}

// PlanSnapshotSync pins the main-line head and computes edits from the clean
// view. The device's guarded install detects writes after collection.
func (m *Manager) PlanSnapshotSync(ctx context.Context, projectID, base, view string) (RebasePlan, error) {
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return RebasePlan{}, err
	}
	defer func() {
		if l != nil {
			l.close()
		}
	}()
	if l.r == nil {
		return RebasePlan{}, store.ErrNotFound
	}
	r := l.r
	head, err := r.head()
	if err != nil {
		return RebasePlan{}, err
	}
	if commitID(head) == view {
		return RebasePlan{}, m.st.SetSnapshotMainHead(ctx, projectID, m.kind, view)
	}
	before, err := r.commitFiles(ctx, plumbing.NewHash(view), false)
	if err != nil {
		return RebasePlan{}, err
	}
	after, err := r.commitFiles(ctx, head, false)
	if err != nil {
		return RebasePlan{}, err
	}
	plan := RebasePlan{View: commitID(head), Target: commitID(head)}
	plan.Edits, err = r.snapshotEdits(before, after, nil, nil)
	if err != nil {
		return RebasePlan{}, err
	}
	if base != view {
		files, err := r.commitFiles(ctx, plumbing.NewHash(base), true)
		if err != nil {
			return RebasePlan{}, err
		}
		plan.Known, err = r.knownOf(files, before, nil)
		if err != nil {
			return RebasePlan{}, err
		}
	}
	plan.Changes, err = m.snapshotNoteEntries(r, before, after, nil, plan)
	if err != nil {
		return RebasePlan{}, err
	}
	l.close()
	l = nil
	plan.Changes, err = m.attributeSnapshotNotes(ctx, projectID, view, plan.View, plan.Changes)
	return plan, err
}

// CheckpointInstallation divides an installation into bounded requests and
// records the exact Git tree installed by each request. Each checkpoint
// parents the preceding one, retaining its objects through recovery.
func (m *Manager) CheckpointInstallation(ctx context.Context, projectID, sessionID, base string,
	plan RebasePlan, maxEdits, maxBytes int) (SnapshotInstallation, error) {
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return SnapshotInstallation{}, err
	}
	defer l.close()
	r := l.r
	if r == nil {
		return SnapshotInstallation{}, store.ErrNotFound
	}
	inst := SnapshotInstallation{View: plan.View, Target: plan.Target, Changes: plan.Changes}
	size := func(e SnapshotFileEdit) int {
		if m.kind == store.LedgerKind && e.Path == indexName {
			return 0
		}
		return e.Bytes
	}
	total := 0
	for _, e := range plan.Edits {
		if size(e) > maxBytes {
			return inst, fmt.Errorf("edit of %q exceeds rebase request size", e.Path)
		}
		total += size(e)
	}
	multiple := len(plan.Edits) > maxEdits || total > maxBytes
	if multiple && m.kind == store.MemoryKind {
		return inst, fmt.Errorf("memory installation exceeds rebase request bounds")
	}
	var files map[string]plumbing.Hash
	parent := plumbing.NewHash(plan.Target)
	if multiple {
		files, err = r.commitFiles(ctx, parent, true)
		if err != nil {
			return inst, err
		}
		for _, e := range plan.Edits {
			if e.Before == "" {
				delete(files, e.Path)
			} else {
				files[e.Path] = plumbing.NewHash(e.Before)
			}
		}
		// Complete deletions before creating new paths, including moves
		// across names that alias on a case-insensitive filesystem.
		slices.SortStableFunc(plan.Edits, func(a, b SnapshotFileEdit) int {
			if (a.After == "") == (b.After == "") {
				return 0
			}
			if a.After == "" {
				return -1
			}
			return 1
		})
	}
	step := SnapshotCheckpoint{Base: base, Known: plan.Known}
	for bytes, i := 0, 0; i < len(plan.Edits); i++ {
		e := plan.Edits[i]
		if len(step.Edits) == maxEdits || bytes+size(e) > maxBytes {
			checkpoint, err := m.putSessionCommit(ctx, r, sessionID, files, parent, m.now(), "Snapshot installation checkpoint")
			if err != nil {
				return inst, err
			}
			step.Target = checkpoint.String()
			inst.Steps = append(inst.Steps, step)
			step, parent, bytes = SnapshotCheckpoint{Base: step.Target}, checkpoint, 0
		}
		if multiple {
			if e.After == "" {
				delete(files, e.Path)
			} else {
				files[e.Path] = plumbing.NewHash(e.After)
			}
		}
		step.Edits = append(step.Edits, e)
		bytes += size(e)
	}
	step.Target = plan.Target
	inst.Steps = append(inst.Steps, step)
	return inst, nil
}

// ReadSnapshotEdits materializes only the next request's content.
func (m *Manager) ReadSnapshotEdits(ctx context.Context, projectID string, step SnapshotCheckpoint) ([]SnapshotEdit, error) {
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	defer l.close()
	if l.r == nil {
		return nil, store.ErrNotFound
	}
	var edits []SnapshotEdit
	for _, stored := range step.Edits {
		e := SnapshotEdit{Path: stored.Path, ExpectedSHA256: stored.ExpectedSHA256, Deleted: stored.After == ""}
		if !e.Deleted {
			e.Content, err = l.r.mainFile(stored.Path, plumbing.NewHash(stored.After), true)
			if err != nil {
				return nil, err
			}
		}
		edits = append(edits, e)
	}
	slices.SortFunc(edits, func(a, b SnapshotEdit) int { return strings.Compare(a.Path, b.Path) })
	return edits, nil
}

// RecoverSnapshotInstallation removes the installed portions of a stale plan
// before recollection. A path whose content differs from both recorded states
// is a local write and is left in place. If recovery itself went stale, finish
// only the recovery edits that still find their expected state.
func (m *Manager) RecoverSnapshotInstallation(ctx context.Context, projectID, sessionID, base string,
	inst SnapshotInstallation, changes []SnapshotChange) (RebasePlan, error) {
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return RebasePlan{}, err
	}
	defer l.close()
	r := l.r
	if r == nil {
		return RebasePlan{}, store.ErrNotFound
	}
	manifest, err := r.commitFiles(ctx, plumbing.NewHash(base), true)
	if err != nil {
		return RebasePlan{}, err
	}
	source := maps.Clone(manifest)
	if step, ok := inst.CheckpointFrom(base); ok {
		for _, e := range step.writtenEdits() {
			if e.After != "" {
				source[e.Path] = plumbing.NewHash(e.After)
			}
		}
	}
	files, contents, err := r.snapshotFiles(manifest, source, changes)
	if err != nil {
		return RebasePlan{}, err
	}
	desired := maps.Clone(files)
	active := false
	for _, step := range inst.Steps {
		active = active || step.Base == base
		if !inst.Rollback && active && step.Base != base {
			break
		}
		if inst.Rollback && !active {
			continue
		}
		edits := step.Edits
		if !inst.Rollback {
			edits = step.writtenEdits()
		}
		for _, e := range edits {
			match, replacement := e.After, e.Before
			if inst.Rollback {
				match, replacement = e.Before, e.After
			}
			if files[e.Path] != plumbing.NewHash(match) {
				continue
			}
			if replacement == "" {
				delete(desired, e.Path)
			} else {
				desired[e.Path] = plumbing.NewHash(replacement)
			}
		}
	}
	plan := RebasePlan{View: inst.View}
	plan.Edits, err = r.snapshotEdits(files, desired, contents, nil)
	if err != nil || len(plan.Edits) == 0 {
		return plan, err
	}
	plan.Known, err = r.knownOf(manifest, files, contents)
	if err != nil {
		return RebasePlan{}, err
	}
	for p, data := range contents {
		if desired[p] == files[p] {
			if _, err := r.putBlob(data); err != nil {
				return RebasePlan{}, err
			}
		}
	}
	target, err := m.putSessionCommit(ctx, r, sessionID, desired, plumbing.NewHash(inst.Target), m.now(), "Recover interrupted snapshot installation")
	plan.Target = commitID(target)
	return plan, err
}

// CheckpointFrom returns the step starting from the given manifest base.
func (inst SnapshotInstallation) CheckpointFrom(base string) (SnapshotCheckpoint, bool) {
	for _, step := range inst.Steps {
		if step.Base == base {
			return step, true
		}
	}
	return SnapshotCheckpoint{}, false
}

// RecoveryKnown allows the daemon to omit the bytes of an already-applied
// edit. Recovery has those bytes in the persisted installation's objects.
func (inst SnapshotInstallation) RecoveryKnown(base string) []store.LedgerKnownChange {
	step, ok := inst.CheckpointFrom(base)
	if !ok {
		return nil
	}
	var known []store.LedgerKnownChange
	for _, e := range step.writtenEdits() {
		known = append(known, store.LedgerKnownChange{Path: e.Path, SHA256: e.TargetSHA256, Deleted: e.After == ""})
	}
	return known
}

// Both ReadSnapshotEdits and the receipt use bytewise request path order.
func (step SnapshotCheckpoint) writtenEdits() []SnapshotFileEdit {
	if len(step.Written) == 0 {
		return nil
	}
	edits := slices.Clone(step.Edits)
	slices.SortFunc(edits, func(a, b SnapshotFileEdit) int { return strings.Compare(a.Path, b.Path) })
	written := make([]SnapshotFileEdit, 0, len(step.Written))
	for _, i := range step.Written {
		if i >= 0 && i < len(edits) {
			written = append(written, edits[i])
		}
	}
	return written
}
