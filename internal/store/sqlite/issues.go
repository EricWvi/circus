package sqlite

import (
	"context"
	"crypto/rand"
	"encoding/base32"
	"fmt"
	"maps"
	"strconv"
	"strings"

	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/text/cases"
)

func issueKey(project string, number uint64) error {
	if err := store.CheckID("project id", project); err != nil {
		return err
	}
	if number == 0 {
		return invalid("issue number is required")
	}
	if number > store.MaxProjectIssues {
		return fmt.Errorf("%w: issue #%d", store.ErrNotFound, number)
	}
	return nil
}

func issueLimit(rule string, limit int) error {
	return fmt.Errorf("%w: at most %d %s", store.ErrLimit, limit, rule)
}

func issueNumbers(numbers []uint64) (map[uint64]bool, error) {
	if len(numbers) > store.MaxIssueDependencies {
		return nil, issueLimit("dependencies per list", store.MaxIssueDependencies)
	}
	set := make(map[uint64]bool, len(numbers))
	for _, n := range numbers {
		if n == 0 || set[n] {
			return nil, invalid("dependency numbers must be distinct and nonzero")
		}
		set[n] = true
	}
	return set, nil
}

func (o *ops) issueExists(ctx context.Context, project string, number uint64) error {
	if err := issueKey(project, number); err != nil {
		return err
	}
	var one int
	err := mapErr(o.q.QueryRow(ctx, `SELECT 1 FROM issues WHERE project_id = ? AND number = ?`, project, number).Scan(&one))
	if isNotFound(err) {
		return fmt.Errorf("%w: issue #%d", store.ErrNotFound, number)
	}
	return err
}

func (o *ops) nextIssueChange(ctx context.Context, project string) (int64, error) {
	var seq int64
	err := o.q.QueryRow(ctx, `UPDATE issue_counters SET last_change = last_change + 1
		WHERE project_id = ? RETURNING last_change`, project).Scan(&seq)
	return seq, mapErr(err)
}

func (o *ops) CreateIssue(ctx context.Context, i store.Issue) (uint64, error) {
	if err := store.CheckID("project id", i.ProjectID); err != nil {
		return 0, err
	}
	if err := store.CheckIssueTitle(i.Title); err != nil {
		return 0, err
	}
	if err := store.CheckIssueBody(i.Body, false); err != nil {
		return 0, err
	}
	if !i.Type.Valid() || !i.Priority.Valid() {
		return 0, invalid("type and priority must be recognized, nonzero values")
	}
	if _, err := issueNumbers(i.Dependencies); err != nil {
		return 0, err
	}
	var number uint64
	err := o.unit(ctx, func(tx *ops) error {
		var seq int64
		err := mapErr(tx.q.QueryRow(ctx, `INSERT INTO issue_counters (project_id, last_number, last_change)
			SELECT id, 1, 1 FROM projects WHERE id = ? AND deleting = 0
			ON CONFLICT (project_id) DO UPDATE SET last_number = last_number + 1, last_change = last_change + 1
			RETURNING last_number, last_change`, i.ProjectID).Scan(&number, &seq))
		if err != nil {
			return err
		}
		if number > store.MaxProjectIssues {
			return issueLimit("issues per project", store.MaxProjectIssues)
		}
		if err := tx.checkIssueParent(ctx, i.ProjectID, number, i.Parent); err != nil {
			return err
		}
		if err := tx.checkIssueChildCapacity(ctx, i.ProjectID, i.Parent); err != nil {
			return err
		}
		for _, dep := range i.Dependencies {
			if dep == number {
				return issueCycle("dependency", []uint64{number, number})
			}
			if err := tx.issueExists(ctx, i.ProjectID, dep); err != nil {
				return err
			}
		}
		fold := cases.Fold()
		if _, err := tx.exec(ctx, `INSERT INTO issues (project_id, number, title, body, folded_title, folded_body, type,
			priority, parent, author_id, author_name, created_at, updated_at, title_change, body_change, state_change, owner_id, owner_name)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, i.ProjectID, number, i.Title, i.Body,
			fold.String(i.Title), fold.String(i.Body), i.Type, i.Priority, nint(int64(i.Parent)), i.AuthorID, i.AuthorName,
			i.CreatedAt, i.CreatedAt, seq, seq, seq, i.AuthorID, i.AuthorName); err != nil {
			return err
		}
		for _, dep := range i.Dependencies {
			if err := tx.addIssueDependency(ctx, i.ProjectID, number, dep); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return number, nil
}

func issueCycle(graph string, path []uint64) error {
	parts := make([]string, len(path))
	for i, n := range path {
		parts[i] = "#" + strconv.FormatUint(n, 10)
	}
	return fmt.Errorf("%w: %s graph: %s", store.ErrIssueCycle, graph, strings.Join(parts, " -> "))
}

func (o *ops) checkIssueParent(ctx context.Context, project string, number, parent uint64) error {
	if parent == 0 {
		return nil
	}
	if parent == number {
		return issueCycle("parent", []uint64{number, number})
	}
	if err := o.issueExists(ctx, project, parent); err != nil {
		return err
	}
	rows, err := o.q.QueryContext(ctx, `WITH RECURSIVE parents(number, parent) AS (
		SELECT number, parent FROM issues WHERE project_id = ?1 AND number = ?2
		UNION ALL SELECT i.number, i.parent FROM issues i JOIN parents p ON i.number = p.parent
		WHERE i.project_id = ?1 AND p.number <> ?3
	) SELECT number FROM parents`, project, parent, number)
	if err != nil {
		return mapErr(err)
	}
	defer rows.Close()
	path := []uint64{number}
	for rows.Next() {
		var n uint64
		if err := rows.Scan(&n); err != nil {
			return mapErr(err)
		}
		path = append(path, n)
		if n == number {
			return issueCycle("parent", path)
		}
	}
	return mapErr(rows.Err())
}

func (o *ops) addIssueDependency(ctx context.Context, project string, number, dep uint64) error {
	_, err := o.exec(ctx, `INSERT INTO issue_dependencies VALUES (?, ?, ?)`, project, number, dep)
	return err
}

// Find paths towards number in the existing graph. A simple path ending at
// number cannot use an outgoing edge of number, so removals from that issue
// cannot invalidate the paths found here.
func (o *ops) checkIssueDependencyCycles(ctx context.Context, project string, number uint64, adds []uint64) error {
	if len(adds) == 0 {
		return nil
	}
	rows, err := o.q.QueryContext(ctx, `WITH RECURSIVE ancestors(n) AS (
		VALUES (?2) UNION SELECT d.number FROM ancestors a JOIN issue_dependencies d ON d.dependency = a.n
		WHERE d.project_id = ?1
	) SELECT d.number, d.dependency FROM ancestors a JOIN issue_dependencies d ON d.dependency = a.n
	WHERE d.project_id = ?1 ORDER BY d.number, d.dependency`, project, number)
	if err != nil {
		return mapErr(err)
	}
	defer rows.Close()
	edges := make(map[uint64][]uint64)
	for rows.Next() {
		var from, to uint64
		if err := rows.Scan(&from, &to); err != nil {
			return mapErr(err)
		}
		edges[to] = append(edges[to], from)
	}
	if err := rows.Err(); err != nil {
		return mapErr(err)
	}
	next := map[uint64]uint64{number: 0}
	queue := []uint64{number}
	for len(queue) != 0 {
		to := queue[0]
		queue = queue[1:]
		for _, from := range edges[to] {
			if _, seen := next[from]; !seen {
				next[from] = to
				queue = append(queue, from)
			}
		}
	}
	for _, dep := range adds {
		if _, cycle := next[dep]; cycle {
			path := []uint64{number}
			for n := dep; n != 0; n = next[n] {
				path = append(path, n)
			}
			return issueCycle("dependency", path)
		}
	}
	return nil
}

func (o *ops) checkIssueChildCapacity(ctx context.Context, project string, parent uint64) error {
	if parent == 0 {
		return nil
	}
	n, err := o.count(ctx, `SELECT count(*) FROM issues WHERE project_id = ? AND parent = ?`, project, parent)
	if err == nil && n >= store.MaxIssueChildren {
		return issueLimit("direct children per issue", store.MaxIssueChildren)
	}
	return err
}

func checkIssuePatch(p store.IssuePatch) error {
	if p.Title != nil {
		if err := store.CheckIssueTitle(*p.Title); err != nil {
			return err
		}
	}
	if p.Body != nil {
		if err := store.CheckIssueBody(*p.Body, false); err != nil {
			return err
		}
	}
	if (p.Type != nil && !p.Type.Valid()) || (p.Priority != nil && !p.Priority.Valid()) {
		return invalid("type and priority must be recognized, nonzero values")
	}
	adds, err := issueNumbers(p.AddDependencies)
	if err != nil {
		return err
	}
	if _, err := issueNumbers(p.RemoveDependencies); err != nil {
		return err
	}
	for _, dep := range p.RemoveDependencies {
		if adds[dep] {
			return invalid("dependency add and remove lists must be disjoint")
		}
	}
	return nil
}

func (o *ops) UpdateIssue(ctx context.Context, project string, number uint64, patch store.IssuePatch, now int64) error {
	if err := issueKey(project, number); err != nil {
		return err
	}
	if err := checkIssuePatch(patch); err != nil {
		return err
	}
	return o.unit(ctx, func(tx *ops) error {
		i, err := tx.issueRow(ctx, project, number, true)
		if err != nil {
			return err
		}
		if patch.Parent != nil && *patch.Parent != i.Parent {
			if err := tx.checkIssueParent(ctx, project, number, *patch.Parent); err != nil {
				return err
			}
			if err := tx.checkIssueChildCapacity(ctx, project, *patch.Parent); err != nil {
				return err
			}
		}
		changeDeps, err := tx.patchIssueDependencies(ctx, project, number, patch)
		if err != nil {
			return err
		}
		return tx.patchIssueFields(ctx, i, patch, now, changeDeps)
	})
}

func (o *ops) patchIssueDependencies(ctx context.Context, project string, number uint64, p store.IssuePatch) (bool, error) {
	if len(p.AddDependencies)+len(p.RemoveDependencies) == 0 {
		return false, nil
	}
	deps, err := o.issueRelationRefs(ctx, project, number, "dependencies")
	if err != nil {
		return false, err
	}
	existing := make(map[uint64]bool, len(deps))
	for _, dep := range deps {
		existing[dep.Number] = true
	}
	final := maps.Clone(existing)
	for _, dep := range p.RemoveDependencies {
		if err := o.issueExists(ctx, project, dep); err != nil {
			return false, err
		}
		delete(final, dep)
	}
	var adds []uint64
	for _, dep := range p.AddDependencies {
		if err := o.issueExists(ctx, project, dep); err != nil {
			return false, err
		}
		if !existing[dep] {
			adds = append(adds, dep)
			final[dep] = true
		}
	}
	if len(final) > store.MaxIssueDependencies {
		return false, issueLimit("direct dependencies per issue", store.MaxIssueDependencies)
	}
	if err := o.checkIssueDependencyCycles(ctx, project, number, adds); err != nil {
		return false, err
	}
	for _, dep := range p.RemoveDependencies {
		if existing[dep] {
			if _, err := o.exec(ctx, `DELETE FROM issue_dependencies WHERE project_id = ? AND number = ? AND dependency = ?`,
				project, number, dep); err != nil {
				return false, err
			}
		}
	}
	for _, dep := range adds {
		if err := o.addIssueDependency(ctx, project, number, dep); err != nil {
			return false, err
		}
	}
	return len(adds) != 0 || len(final) != len(existing), nil
}

func patched[T any](old T, value *T) T {
	if value != nil {
		return *value
	}
	return old
}

func (o *ops) patchIssueFields(ctx context.Context, i store.Issue, p store.IssuePatch, now int64, changeDeps bool) error {
	title, body := patched(i.Title, p.Title), patched(i.Body, p.Body)
	typ, priority, parent := patched(i.Type, p.Type), patched(i.Priority, p.Priority), patched(i.Parent, p.Parent)
	changeTitle, changeBody := title != i.Title, body != i.Body
	if !changeTitle && !changeBody && !changeDeps && typ == i.Type && priority == i.Priority && parent == i.Parent {
		return nil
	}
	var seq int64
	if changeTitle || changeBody {
		var err error
		seq, err = o.nextIssueChange(ctx, i.ProjectID)
		if err != nil {
			return err
		}
	}
	fold := cases.Fold()
	_, err := o.exec(ctx, `UPDATE issues SET title = ?, body = ?, folded_title = ?, folded_body = ?,
		type = ?, priority = ?, parent = ?, updated_at = ?,
		title_change = CASE WHEN ? THEN ? ELSE title_change END,
		body_change = CASE WHEN ? THEN ? ELSE body_change END WHERE project_id = ? AND number = ?`,
		title, body, fold.String(title), fold.String(body), typ, priority, nint(int64(parent)), now, changeTitle, seq, changeBody, seq,
		i.ProjectID, i.Number)
	return err
}

func issueHasSummary(body string) bool {
	for {
		line, rest, newline := strings.Cut(body, "\n")
		if newline {
			line = strings.TrimSuffix(line, "\r")
		}
		if strings.Trim(line, " \t") != "" {
			return line == "## 总结" || line == "## Summary"
		}
		if !newline {
			return false
		}
		body = rest
	}
}

func (o *ops) SetIssueClosed(ctx context.Context, project string, number uint64, closed bool, now int64) error {
	if err := issueKey(project, number); err != nil {
		return err
	}
	return o.unit(ctx, func(tx *ops) error {
		i, err := tx.issueRow(ctx, project, number, closed)
		if err != nil {
			return err
		}
		if closed {
			children, err := tx.issueRelationRefs(ctx, project, number, "children")
			if err != nil {
				return err
			}
			var open []string
			for _, child := range children {
				if child.Open {
					open = append(open, "#"+strconv.FormatUint(child.Number, 10))
				}
			}
			if len(open) > 0 {
				return fmt.Errorf("%w: close these direct children first: %s", store.ErrIssueChildrenOpen, strings.Join(open, ", "))
			}
			if !issueHasSummary(i.Body) {
				return store.ErrIssueSummaryMissing
			}
		}
		if (i.ClosedAt != 0) == closed {
			return nil
		}
		seq, err := tx.nextIssueChange(ctx, project)
		if err != nil {
			return err
		}
		var closedAt int64
		if closed {
			closedAt = now
		}
		_, err = tx.exec(ctx, `UPDATE issues SET closed_at = ?, updated_at = ?, state_change = ?
			WHERE project_id = ? AND number = ?`, closedAt, now, seq, project, number)
		return err
	})
}

func (o *ops) RegisterIssueParticipant(ctx context.Context, project string, number uint64, agentID string, now int64) error {
	return o.unit(ctx, func(tx *ops) error {
		if err := tx.issueExists(ctx, project, number); err != nil {
			return err
		}
		var one int
		err := mapErr(tx.q.QueryRow(ctx, `SELECT 1 FROM sessions WHERE session_id = ? AND project_id = ?
			AND parent_session_id IS NOT NULL AND deleting = 0`, agentID, project).Scan(&one))
		if err != nil {
			return err
		}
		seq, err := tx.nextIssueChange(ctx, project)
		if err != nil {
			return err
		}
		return tx.registerIssueParticipant(ctx, project, number, agentID, now, seq)
	})
}

func (o *ops) registerIssueParticipant(ctx context.Context, project string, number uint64, agentID string, now, seq int64) error {
	_, err := o.exec(ctx, `INSERT INTO issue_participants VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (project_id, number, session_id) DO NOTHING`, project, number, agentID, now, seq)
	return err
}

var issueCommentEncoding = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567")

func (o *ops) AddIssueComment(ctx context.Context, project string, number uint64, author store.Session, body string, now int64) (string, error) {
	if err := issueKey(project, number); err != nil {
		return "", err
	}
	if err := store.CheckIssueBody(body, true); err != nil {
		return "", err
	}
	var id string
	err := o.unit(ctx, func(tx *ops) error {
		if err := tx.issueExists(ctx, project, number); err != nil {
			return err
		}
		n, err := tx.count(ctx, `SELECT count(*) FROM issue_comments WHERE project_id = ? AND number = ? AND kind = 1`, project, number)
		if err != nil {
			return err
		}
		if n >= store.MaxIssueComments {
			return issueLimit("comments per issue", store.MaxIssueComments)
		}
		seq, err := tx.nextIssueChange(ctx, project)
		if err != nil {
			return err
		}
		id, err = tx.insertIssueTimeline(ctx, project, store.IssueComment{
			Number: number, Sequence: seq, AuthorID: author.ID, AuthorName: author.Name,
			Body: body, CreatedAt: now, Kind: store.IssueCommentUser,
		})
		if err != nil {
			return err
		}
		if author.ParentSessionID != "" {
			if err := tx.registerIssueParticipant(ctx, project, number, author.ID, now, seq); err != nil {
				return err
			}
		}
		_, err = tx.exec(ctx, `UPDATE issues SET updated_at = ? WHERE project_id = ? AND number = ?`, now, project, number)
		return err
	})
	if err != nil {
		return "", err
	}
	return id, nil
}

func (o *ops) insertIssueTimeline(ctx context.Context, project string, c store.IssueComment) (string, error) {
	folded := cases.Fold().String(c.Body)
	for {
		var random [5]byte
		if _, err := rand.Read(random[:]); err != nil {
			return "", err
		}
		id := issueCommentEncoding.EncodeToString(random[:])
		n, err := o.exec(ctx, `INSERT INTO issue_comments
			(project_id, number, sequence, id, author_id, author_name, body, folded_body, created_at,
			 kind, previous_owner_id, previous_owner_name, new_owner_id, new_owner_name)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (project_id, number, id) DO NOTHING`,
			project, c.Number, c.Sequence, id, c.AuthorID, c.AuthorName, c.Body, folded, c.CreatedAt, c.Kind,
			c.OwnerChange.PreviousID, c.OwnerChange.PreviousName, c.OwnerChange.NewID, c.OwnerChange.NewName)
		if err != nil {
			return "", err
		}
		if n != 0 {
			return id, nil
		}
	}
}
