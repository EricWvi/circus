package sqlite

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

// ChangeIssueOwner walks the original parent links before changing anything.
// For a release, apply the accompanying patch after collecting descendants
// and before clearing their owners. The caller checks permission.
func (o *ops) ChangeIssueOwner(ctx context.Context, project string, number uint64, actor, owner store.Session, beforeRelease *store.IssuePatch, now int64) (uint32, error) {
	if err := issueKey(project, number); err != nil {
		return 0, err
	}
	var count uint32
	err := o.unit(ctx, func(tx *ops) error {
		issue, err := tx.issueRow(ctx, project, number, false)
		if err != nil || issue.OwnerID == owner.ID {
			return err
		}
		rows, err := tx.q.QueryContext(ctx, `WITH RECURSIVE subtree(number) AS (
			SELECT ?2 UNION ALL
			SELECT i.number FROM issues i JOIN subtree s ON i.parent = s.number WHERE i.project_id = ?1
		) SELECT i.number, i.owner_name FROM subtree s JOIN issues i USING (number)
		WHERE i.project_id = ?1 AND (i.number = ?2 OR (i.closed_at = 0 AND i.owner_id = ?3))
		ORDER BY i.number LIMIT ?4`, project, number, issue.OwnerID, store.MaxProjectIssues+1)
		if err != nil {
			return mapErr(err)
		}
		type descendant struct {
			number    uint64
			ownerName string
		}
		changed, err := collect(rows, func(row scanner) (d descendant, err error) {
			err = mapErr(row.Scan(&d.number, &d.ownerName))
			return
		})
		if err != nil {
			return err
		}
		if len(changed) > store.MaxProjectIssues {
			return &store.LimitError{What: store.LimitOwnershipChange, Max: store.MaxProjectIssues}
		}
		if beforeRelease != nil {
			if err := tx.UpdateIssue(ctx, project, number, *beforeRelease, now); err != nil {
				return err
			}
		}
		for _, d := range changed {
			seq, err := tx.nextIssueChange(ctx, project)
			if err != nil {
				return err
			}
			if _, err := tx.insertIssueTimeline(ctx, project, store.IssueComment{
				Number: d.number, Sequence: seq, AuthorID: actor.ID, AuthorName: actor.Name, CreatedAt: now,
				Kind: store.IssueCommentOwnerChange, OwnerChange: store.IssueOwnerChange{
					PreviousID: issue.OwnerID, PreviousName: d.ownerName, NewID: owner.ID, NewName: owner.Name,
				},
			}); err != nil {
				return err
			}
			if _, err := tx.exec(ctx, `UPDATE issues SET owner_id = ?, owner_name = ?, updated_at = ?
				WHERE project_id = ? AND number = ?`, owner.ID, owner.Name, now, project, d.number); err != nil {
				return err
			}
		}
		count = uint32(len(changed))
		return nil
	})
	return count, err
}

func (o *ops) ListIssueBriefUnowned(ctx context.Context, project, owner string) (issues []store.IssueRef, total, owned int, err error) {
	err = o.issueReadTx(ctx, func(ctx context.Context, tx *ops) error {
		var err error
		owned, err = tx.count(ctx, `SELECT COUNT(*) FROM issues WHERE project_id = ? AND owner_id = ? AND closed_at = 0`, project, owner)
		if err != nil {
			return err
		}
		rows, err := tx.q.QueryContext(ctx, `SELECT i.number, i.title, COUNT(*) OVER ()
			FROM issues i LEFT JOIN sessions s ON s.session_id = i.owner_id
			WHERE i.project_id = ? AND i.closed_at = 0
				AND (i.owner_id = '' OR s.session_id IS NULL OR s.archived_at <> 0 OR s.deleting <> 0)
			ORDER BY i.number LIMIT ?`, project, store.MaxBriefUnowned)
		if err != nil {
			return mapErr(err)
		}
		issues, err = collect(rows, func(row scanner) (store.IssueRef, error) {
			ref := store.IssueRef{Open: true}
			return ref, mapErr(row.Scan(&ref.Number, &ref.Title, &total))
		})
		return err
	})
	return
}
