package store

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

const SnapshotSourceLimit = 1000
const MaxSnapshotNoteEntries = 1000
const SeveralSnapshotSources = "several sessions"

// SnapshotChanges describes an installation before its contents are written.
type SnapshotChanges struct {
	Commits int
	Dropped int
	Files   []SnapshotFileChange
}

type SnapshotFileChange struct {
	Path, Number, Title, Action string
	Sources                     []string
}

// Key identifies a changed file or decision across consecutive notes.
func (e SnapshotFileChange) Key(kind RepositoryKind) string {
	if kind == LedgerKind && e.Number != "" {
		if n, err := strconv.ParseUint(strings.TrimPrefix(e.Number, "D"), 10, 32); err == nil {
			return fmt.Sprintf("D%010d", n)
		}
		return e.Number
	}
	return e.Path
}

// Bound sorts and retains a bounded prefix while tracking omitted entries.
func (c *SnapshotChanges) Bound(kind RepositoryKind) {
	slices.SortFunc(c.Files, func(a, b SnapshotFileChange) int { return strings.Compare(a.Key(kind), b.Key(kind)) })
	if len(c.Files) > MaxSnapshotNoteEntries {
		c.Dropped += len(c.Files) - MaxSnapshotNoteEntries
		clear(c.Files[MaxSnapshotNoteEntries:])
		c.Files = c.Files[:MaxSnapshotNoteEntries]
	}
}

type SnapshotNote struct {
	InputID  string
	Category string
	Changes  SnapshotChanges
}

type SnapshotNoteOps interface {
	ListPendingSnapshotNotes(ctx context.Context, sessionID string, kind RepositoryKind) ([]SnapshotNote, error)
	RecordSnapshotNote(ctx context.Context, input Input, kind RepositoryKind, changes SnapshotChanges, replaces []string) (bool, error)
}
