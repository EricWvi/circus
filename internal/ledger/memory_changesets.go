package ledger

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/EricWvi/circus/internal/memoryfmt"
	"github.com/EricWvi/circus/internal/store"
	"github.com/go-git/go-git/v5/plumbing"
)

type OpenMemoryChangeset struct {
	ID, SessionID, SessionName string
	OpenedAt, CollectedAt      int64
	ChangeCount, ProblemCount  uint32
	FastForward                bool
}

// ListOpenMemoryChangesets reads the open rows and main/branch trees under
// the same project lock. Session metadata comes from one store snapshot.
func (m *Manager) ListOpenMemoryChangesets(ctx context.Context, projectID string, st store.Store) ([]OpenMemoryChangeset, error) {
	if m.kind != store.MemoryKind {
		return nil, store.ErrInvalid
	}
	l, err := m.lockProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	defer l.close()
	type listedChangeset struct {
		changeset store.LedgerChangeset
		row       OpenMemoryChangeset
	}
	var listed []listedChangeset
	err = st.ReadTx(ctx, func(ctx context.Context, tx store.Ops) error {
		changesets, _, err := tx.ListLedgerChangesets(ctx, store.LedgerChangesetFilter{
			ProjectID: projectID, Kind: store.MemoryKind, State: store.LedgerChangesetOpen, Limit: store.MaxOpenLedgerChangesets,
		})
		if err != nil {
			return err
		}
		ids := make([]string, 0, len(changesets))
		for _, c := range changesets {
			if c.SessionID != "" {
				ids = append(ids, c.SessionID)
			}
		}
		names := make(map[string]string, len(ids))
		if len(ids) != 0 {
			sessions, err := tx.GetSessions(ctx, ids, m.now().UnixMilli())
			if err != nil {
				return err
			}
			for _, session := range sessions {
				names[session.ID] = session.Name
			}
		}
		for _, c := range changesets {
			row := OpenMemoryChangeset{ID: c.ID, SessionID: c.SessionID, OpenedAt: c.CreatedAt}
			if c.SessionID != "" {
				session, err := tx.GetSessionLedger(ctx, c.SessionID, store.MemoryKind)
				if err != nil && !errors.Is(err, store.ErrNotFound) {
					return err
				}
				row.SessionName = names[c.SessionID]
				row.CollectedAt = session.CollectedAt
				row.ProblemCount = session.ProblemCount
			}
			listed = append(listed, listedChangeset{changeset: c, row: row})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Git counts and fast-forward share the repository lock. A collection
	// publishes its session metadata separately, so its time and problem
	// count can come from an adjacent collection.
	var head plumbing.Hash
	if l.r != nil {
		head, err = l.r.head()
		if err != nil {
			return nil, err
		}
	}
	result := make([]OpenMemoryChangeset, 0, len(listed))
	for _, entry := range listed {
		if err := l.readMemoryChangesetCounts(ctx, entry.changeset, head, &entry.row); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			m.logger.Warn("skipping unusable memory changeset", "project_id", projectID, "changeset_id", entry.changeset.ID, "error", err)
			continue
		}
		result = append(result, entry.row)
	}
	slices.SortFunc(result, func(a, b OpenMemoryChangeset) int {
		if order := cmp.Compare(b.OpenedAt, a.OpenedAt); order != 0 {
			return order
		}
		return strings.Compare(a.ID, b.ID)
	})
	return result, nil
}

func (l *locked) readMemoryChangesetCounts(ctx context.Context, c store.LedgerChangeset, head plumbing.Hash, row *OpenMemoryChangeset) error {
	if err := l.usable(c.ID); err != nil {
		return err
	}
	base := plumbing.NewHash(c.BaseCommit)
	r := l.r
	if r == nil && !base.IsZero() {
		return errors.New("memory: missing repository for changeset base")
	}
	var err error
	row.FastForward, err = r.sameTree(base, head)
	if r == nil || err != nil {
		return err
	}
	branch, err := r.readRef(branchRef(c.ID))
	if err != nil || branch.IsZero() {
		return err
	}
	baseFiles, err := r.commitFiles(ctx, base, true)
	if err != nil {
		return err
	}
	branchFiles, _, err := r.changesetFiles(ctx, branch)
	if err != nil {
		return err
	}
	row.ChangeCount = uint32(len(diff(baseFiles, branchFiles)))
	if c.SessionID == "" {
		// Worker checks store the proposed tree, including invalid files.
		// Reproduce its content validation to count the latest problems.
		files := make([]memoryfmt.File, 0, len(branchFiles))
		for path, hash := range branchFiles {
			if err := ctx.Err(); err != nil {
				return err
			}
			content, err := r.blob(hash, MaxChangesetBytes, nil)
			if err != nil {
				return err
			}
			files = append(files, memoryfmt.File{Name: path, Content: content})
		}
		row.ProblemCount = uint32(len(memoryfmt.CheckTree(files)))
	}
	return nil
}
