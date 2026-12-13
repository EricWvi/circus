package ledgersnaps

import (
	"context"
	"slices"

	"github.com/EricWvi/circus/internal/prompts"
	"github.com/EricWvi/circus/internal/store"
)

// Categories of the notes the agent gets (Inputs.Input.note, published as
// the view event's circus_note); their texts are in internal/prompts. A
// problems note starts a turn; a merged or discarded one is deferred.
const (
	noteProblems  = "ledger_problems"
	noteMerged    = "ledger_merged"
	noteDiscarded = "ledger_discarded"
)

// noteMarker starts the text of every note about a snapshot of kind.
func noteMarker(kind store.RepositoryKind) string {
	if kind == store.MemoryKind {
		return prompts.MemoryMarker
	}
	return prompts.LedgerMarker
}

// problemsText lists the problems of a collection of a snapshot of kind at
// path for the agent.
func problemsText(kind store.RepositoryKind, path string, problems []store.LedgerProblem) string {
	ps := make([]prompts.Problem, len(problems))
	for i, p := range problems {
		ps[i] = prompts.Problem{Path: p.Path, Message: p.Message}
	}
	if kind == store.MemoryKind {
		return prompts.MemoryProblems(path, ps)
	}
	return prompts.LedgerProblems(path, ps)
}

func combineSnapshotNotes(ctx context.Context, tx store.Ops, l store.SessionLedger, n *note) (string, store.SnapshotChanges, []string, error) {
	pending, err := tx.ListPendingSnapshotNotes(ctx, l.SessionID, l.Kind)
	if err != nil {
		return "", store.SnapshotChanges{}, nil, err
	}
	var ids []string
	changesOnly := pending[:0]
	for _, older := range pending {
		if older.Category != noteProblems {
			ids = append(ids, older.InputID)
			changesOnly = append(changesOnly, older)
		}
	}
	pending = append(changesOnly, store.SnapshotNote{Category: n.category, Changes: *n.changes})
	category := n.category
	var changes store.SnapshotChanges
	files := make(map[string]store.SnapshotFileChange)
	for _, note := range pending {
		if note.Category == noteMerged {
			category = noteMerged
		}
		changes.Commits = min(store.SnapshotSourceLimit+1, changes.Commits+note.Changes.Commits)
		changes.Dropped += note.Changes.Dropped
		for _, entry := range note.Changes.Files {
			key := entry.Key(l.Kind)
			if changes.Commits <= store.SnapshotSourceLimit {
				sources := slices.Clone(entry.Sources)
				for _, source := range files[key].Sources {
					if !slices.Contains(sources, source) {
						sources = append(sources, source)
					}
				}
				entry.Sources = sources
			}
			files[key] = entry
		}
	}
	for _, entry := range files {
		if changes.Commits > store.SnapshotSourceLimit {
			entry.Sources = []string{store.SeveralSnapshotSources}
		}
		changes.Files = append(changes.Files, entry)
	}
	changes.Bound(l.Kind)
	return category, changes, ids, nil
}

func snapshotChangesText(l store.SessionLedger, changes store.SnapshotChanges) string {
	files := make([]prompts.SnapshotChange, len(changes.Files))
	for i, f := range changes.Files {
		files[i] = prompts.SnapshotChange{Path: f.Path, Number: f.Number, Title: f.Title, Action: f.Action, Sources: f.Sources}
	}
	if l.Kind == store.MemoryKind {
		return prompts.MemorySnapshotChanged(l.Path, files, changes.Dropped, store.MaxInputTextBytes)
	}
	return prompts.LedgerSnapshotChanged(l.Path, files, changes.Dropped, store.MaxInputTextBytes)
}
