package sqlite

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/EricWvi/circus/internal/store"
	"golang.org/x/text/cases"
	"golang.org/x/text/transform"
)

func (o *ops) issueReadTx(ctx context.Context, fn func(context.Context, *ops) error) error {
	if o.db == nil {
		return fn(ctx, o)
	}
	return o.db.ReadTx(ctx, func(ctx context.Context, tx store.Ops) error { return fn(ctx, tx.(*ops)) })
}

const issueColumns = `i.number, i.title, i.type, i.priority, COALESCE(i.parent, 0), i.author_id,
	i.author_name, i.owner_id, i.owner_name, i.created_at, i.updated_at, i.closed_at,
	(SELECT count(*) FROM issues c WHERE c.project_id = i.project_id AND c.parent = i.number),
	(SELECT count(*) FROM issues c WHERE c.project_id = i.project_id AND c.parent = i.number AND c.closed_at <> 0)`

func scanIssue(row scanner, project string, body bool) (store.Issue, error) {
	i := store.Issue{ProjectID: project}
	dest := []any{&i.Number, &i.Title, &i.Type, &i.Priority, &i.Parent, &i.AuthorID, &i.AuthorName, &i.OwnerID, &i.OwnerName,
		&i.CreatedAt, &i.UpdatedAt, &i.ClosedAt, &i.Children, &i.ClosedChildren}
	if body {
		dest = append(dest, &i.Body)
	}
	return i, mapErr(row.Scan(dest...))
}

func (o *ops) issueRow(ctx context.Context, project string, number uint64, body bool) (store.Issue, error) {
	columns := issueColumns
	if body {
		columns += ", i.body"
	}
	i, err := scanIssue(o.q.QueryRow(ctx, `SELECT `+columns+` FROM issues i WHERE i.project_id = ? AND i.number = ?`,
		project, number), project, body)
	if isNotFound(err) {
		return i, fmt.Errorf("%w: issue #%d", store.ErrNotFound, number)
	}
	return i, err
}

func (o *ops) issueRelationRefs(ctx context.Context, project string, number uint64, relation string) ([]store.IssueRef, error) {
	query := `SELECT number, title, closed_at = 0 FROM issues WHERE project_id = ?1 AND number = ?2`
	switch relation {
	case "children":
		query = `SELECT number, title, closed_at = 0 FROM issues WHERE project_id = ?1 AND parent = ?2 ORDER BY number`
	case "dependencies", "open dependencies":
		query = `SELECT i.number, i.title, i.closed_at = 0 FROM issue_dependencies d
			JOIN issues i ON i.project_id = d.project_id AND i.number = d.dependency
			WHERE d.project_id = ?1 AND d.number = ?2`
		if relation == "open dependencies" {
			query += ` AND i.closed_at = 0`
		}
		query += ` ORDER BY d.dependency`
	}
	rows, err := o.q.QueryContext(ctx, query, project, number)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var refs []store.IssueRef
	for rows.Next() {
		var r store.IssueRef
		if err := rows.Scan(&r.Number, &r.Title, &r.Open); err != nil {
			return nil, mapErr(err)
		}
		refs = append(refs, r)
	}
	return refs, mapErr(rows.Err())
}

func (o *ops) issueParticipants(ctx context.Context, project string, number uint64) ([]store.IssueParticipant, error) {
	rows, err := o.q.QueryContext(ctx, `SELECT p.session_id, s.name, p.joined_at, s.state, s.agent_preparing
		FROM issue_participants p JOIN sessions s ON s.session_id = p.session_id
		WHERE p.project_id = ? AND p.number = ? AND s.deleting = 0 ORDER BY p.sequence`, project, number)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var participants []store.IssueParticipant
	for rows.Next() {
		var p store.IssueParticipant
		if err := rows.Scan(&p.SessionID, &p.Name, &p.JoinedAt, &p.State, &p.Preparing); err != nil {
			return nil, mapErr(err)
		}
		participants = append(participants, p)
	}
	return participants, mapErr(rows.Err())
}

func (o *ops) GetIssue(ctx context.Context, project string, number uint64, previews bool) (store.IssueDetails, error) {
	var out store.IssueDetails
	if err := issueKey(project, number); err != nil {
		return out, err
	}
	err := o.issueReadTx(ctx, func(ctx context.Context, tx *ops) error {
		var err error
		out.Issue, err = tx.issueRow(ctx, project, number, true)
		if err != nil {
			return err
		}
		if out.Parent != 0 {
			refs, err := tx.issueRelationRefs(ctx, project, out.Parent, "parent")
			if err != nil {
				return err
			}
			if len(refs) != 0 {
				out.ParentRef = &refs[0]
			}
		}
		out.ChildRefs, err = tx.issueRelationRefs(ctx, project, number, "children")
		if err != nil {
			return err
		}
		out.DependsRefs, err = tx.issueRelationRefs(ctx, project, number, "dependencies")
		if err != nil {
			return err
		}
		for _, dep := range out.DependsRefs {
			out.Dependencies = append(out.Dependencies, dep.Number)
		}
		out.Participants, err = tx.issueParticipants(ctx, project, number)
		if err != nil || !previews {
			return err
		}
		out.Comments, err = tx.issueCommentsAfter(ctx, project, number, 0, store.MaxIssueTimelinePreviews, store.IssuePreviewBytes+1)
		return err
	})
	return out, err
}

func (o *ops) ListIssues(ctx context.Context, f store.IssueFilter) ([]store.Issue, error) {
	if err := store.CheckID("project id", f.ProjectID); err != nil {
		return nil, err
	}
	if f.Limit < 1 || f.Limit > 101 || f.State < store.IssueOpen || f.State > store.IssueAll ||
		(f.Type != 0 && !f.Type.Valid()) || (f.Priority != 0 && !f.Priority.Valid()) {
		return nil, invalid("invalid issue filters or limit")
	}
	var out []store.Issue
	err := o.issueReadTx(ctx, func(ctx context.Context, tx *ops) error {
		var err error
		out, err = tx.listIssues(ctx, f)
		if err != nil {
			return err
		}
		for idx := range out {
			i := &out[idx]
			refs, err := tx.issueRelationRefs(ctx, f.ProjectID, i.Number, "dependencies")
			if err != nil {
				return err
			}
			for _, ref := range refs {
				i.Dependencies = append(i.Dependencies, ref.Number)
			}
		}
		return nil
	})
	return out, err
}

func (o *ops) listIssues(ctx context.Context, f store.IssueFilter) ([]store.Issue, error) {
	query := `SELECT ` + issueColumns + ` FROM issues i WHERE i.project_id = ?`
	args := []any{f.ProjectID}
	if f.State != store.IssueAll {
		query += ` AND (i.closed_at = 0) = ?`
		args = append(args, f.State == store.IssueOpen)
	}
	if f.Type != 0 {
		query += ` AND i.type = ?`
		args = append(args, f.Type)
	}
	if f.Priority != 0 {
		query += ` AND i.priority = ?`
		args = append(args, f.Priority)
	}
	if f.After != nil {
		query += ` AND (i.updated_at, i.number) < (?, ?)`
		args = append(args, f.After.UpdatedAt, f.After.Number)
	}
	rows, err := o.q.QueryContext(ctx, query+` ORDER BY i.updated_at DESC, i.number DESC LIMIT ?`, append(args, f.Limit)...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var issues []store.Issue
	for rows.Next() {
		i, err := scanIssue(rows, f.ProjectID, false)
		if err != nil {
			return nil, err
		}
		issues = append(issues, i)
	}
	return issues, mapErr(rows.Err())
}

const issueCommentColumns = `id, number, author_id, author_name, created_at, sequence, kind, previous_owner_id, previous_owner_name, new_owner_id, new_owner_name, `

func scanIssueComment(row scanner) (store.IssueComment, error) {
	var c store.IssueComment
	change := &c.OwnerChange
	err := row.Scan(&c.ID, &c.Number, &c.AuthorID, &c.AuthorName, &c.CreatedAt, &c.Sequence, &c.Kind,
		&change.PreviousID, &change.PreviousName, &change.NewID, &change.NewName, nullStr{&c.Body})
	return c, mapErr(err)
}

func (o *ops) issueCommentsAfter(ctx context.Context, project string, number uint64, after int64, limit, prefix int) ([]store.IssueComment, error) {
	body := "body"
	args := []any{project, number, after, limit}
	if prefix > 0 {
		body = "substr(CAST(body AS BLOB), 1, ?5)"
		args = append(args, prefix)
	}
	rows, err := o.q.QueryContext(ctx, `SELECT `+issueCommentColumns+body+` FROM issue_comments
		WHERE project_id = ?1 AND number = ?2 AND sequence > ?3 ORDER BY sequence LIMIT ?4`, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var comments []store.IssueComment
	for rows.Next() {
		c, err := scanIssueComment(rows)
		if err != nil {
			return nil, err
		}
		comments = append(comments, c)
	}
	return comments, mapErr(rows.Err())
}

func (o *ops) ListIssueComments(ctx context.Context, project string, number uint64, after int64, limit int) ([]store.IssueComment, error) {
	if err := issueKey(project, number); err != nil {
		return nil, err
	}
	if after < 0 || limit < 1 || limit > 101 {
		return nil, invalid("invalid issue comment cursor or limit")
	}
	var comments []store.IssueComment
	err := o.issueReadTx(ctx, func(ctx context.Context, tx *ops) error {
		if err := tx.issueExists(ctx, project, number); err != nil {
			return err
		}
		var err error
		comments, err = tx.issueCommentsAfter(ctx, project, number, after, limit, 0)
		return err
	})
	return comments, err
}

func (o *ops) GetIssueComments(ctx context.Context, project string, number uint64, ids []string) ([]store.IssueComment, error) {
	if err := issueKey(project, number); err != nil {
		return nil, err
	}
	if len(ids) < 1 || len(ids) > store.MaxIssueCommentRead {
		return nil, invalid("give 1 to 50 distinct comment ids")
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !store.ValidIssueCommentID(id) || seen[id] {
			return nil, invalid("comment ids must be distinct and each match [a-z2-7]{8}")
		}
		seen[id] = true
	}
	var comments []store.IssueComment
	err := o.issueReadTx(ctx, func(ctx context.Context, tx *ops) error {
		if err := tx.issueExists(ctx, project, number); err != nil {
			return err
		}
		for _, id := range ids {
			c, err := scanIssueComment(tx.q.QueryRow(ctx, `SELECT `+issueCommentColumns+`body FROM issue_comments
				WHERE project_id = ? AND number = ? AND id = ? AND kind = 1`, project, number, id))
			if isNotFound(err) {
				return fmt.Errorf("%w: comment %s on issue #%d", store.ErrNotFound, id, number)
			}
			if err != nil {
				return err
			}
			comments = append(comments, c)
		}
		return nil
	})
	return comments, err
}

type issueUpdateBound struct {
	number uint64
	seq    int64
}

func (o *ops) issueUpdateBounds(ctx context.Context, project, agentID string, number, after uint64) ([]issueUpdateBound, error) {
	query := `SELECT p.number, COALESCE((SELECT MAX(c.sequence) FROM issue_comments c
		WHERE c.project_id = p.project_id AND c.number = p.number AND c.author_id = p.session_id AND c.kind = 1), p.sequence)
		FROM issue_participants p WHERE p.project_id = ? AND p.session_id = ?`
	args := []any{project, agentID}
	if number != 0 {
		query += ` AND p.number = ?`
		args = append(args, number)
	} else {
		query += ` AND p.number > ? ORDER BY p.number`
		args = append(args, after)
	}
	rows, err := o.q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var bounds []issueUpdateBound
	for rows.Next() {
		var b issueUpdateBound
		if err := rows.Scan(&b.number, &b.seq); err != nil {
			return nil, mapErr(err)
		}
		bounds = append(bounds, b)
	}
	return bounds, mapErr(rows.Err())
}

func (o *ops) VisitIssueUpdates(ctx context.Context, project, agentID string, number, after uint64, visit func(store.IssueUpdate) bool) error {
	if err := store.CheckID("project id", project); err != nil {
		return err
	}
	if after > store.MaxProjectIssues || visit == nil {
		return invalid("invalid issue updates cursor or visitor")
	}
	return o.issueReadTx(ctx, func(ctx context.Context, tx *ops) error {
		if number != 0 {
			if err := tx.issueExists(ctx, project, number); err != nil {
				return err
			}
		}
		bounds, err := tx.issueUpdateBounds(ctx, project, agentID, number, after)
		if err != nil {
			return err
		}
		if number != 0 && len(bounds) == 0 {
			return store.ErrIssueNotParticipant
		}
		for _, b := range bounds {
			update := store.IssueUpdate{Number: b.number}
			err := tx.q.QueryRow(ctx, `SELECT CASE WHEN title_change > ?3 THEN title END,
				CASE WHEN body_change > ?3 THEN body END, CASE WHEN state_change > ?3 THEN closed_at = 0 END
				FROM issues WHERE project_id = ?1 AND number = ?2`, project, b.number, b.seq).
				Scan(&update.Title, &update.Body, &update.Open)
			if err != nil {
				return mapErr(err)
			}
			update.Comments, err = tx.issueCommentsAfter(ctx, project, b.number, b.seq, store.MaxIssueTimelinePreviews, store.IssuePreviewBytes+1)
			if err != nil {
				return err
			}
			if (update.Title != nil || update.Body != nil || update.Open != nil || len(update.Comments) != 0) && !visit(update) {
				break
			}
		}
		return nil
	})
}

func (o *ops) issueBriefForest(ctx context.Context, project, ownerID string) (map[uint64][]store.IssueBriefEntry, int, error) {
	rows, err := o.q.QueryContext(ctx, `SELECT i.number, i.title, i.type, i.priority, COALESCE(p.number, 0),
		(SELECT count(*) FROM issues c WHERE c.project_id = i.project_id AND c.parent = i.number),
		(SELECT count(*) FROM issues c WHERE c.project_id = i.project_id AND c.parent = i.number AND c.closed_at <> 0)
		FROM issues i LEFT JOIN issues p ON p.project_id = i.project_id AND p.number = i.parent
			AND p.owner_id = i.owner_id AND p.closed_at = 0
		WHERE i.project_id = ? AND i.owner_id = ? AND i.closed_at = 0 ORDER BY i.number`, project, ownerID)
	if err != nil {
		return nil, 0, mapErr(err)
	}
	defer rows.Close()
	children := make(map[uint64][]store.IssueBriefEntry)
	var count int
	for rows.Next() {
		var e store.IssueBriefEntry
		if err := rows.Scan(&e.Number, &e.Title, &e.Type, &e.Priority, &e.Parent, &e.Children, &e.ClosedChildren); err != nil {
			return nil, 0, mapErr(err)
		}
		children[e.Parent] = append(children[e.Parent], e)
		count++
	}
	return children, count, mapErr(rows.Err())
}

func (o *ops) issueBriefDetails(ctx context.Context, project string, e *store.IssueBriefEntry, mark int64) error {
	var err error
	e.OpenDependencies, err = o.issueRelationRefs(ctx, project, e.Number, "open dependencies")
	if err != nil {
		return err
	}
	e.Participants, err = o.issueParticipants(ctx, project, e.Number)
	if err != nil {
		return err
	}
	n, err := o.count(ctx, `SELECT count(*) FROM issue_comments WHERE project_id = ? AND number = ? AND sequence > ? AND kind = 1`,
		project, e.Number, mark)
	if err != nil {
		return err
	}
	e.NewComments = uint32(n)
	newest, err := scanIssueComment(o.q.QueryRow(ctx, `SELECT `+issueCommentColumns+`substr(CAST(body AS BLOB), 1, ?)
		FROM issue_comments WHERE project_id = ? AND number = ? AND kind = 1 ORDER BY sequence DESC LIMIT 1`,
		store.IssueBriefTextBytes+1, project, e.Number))
	if isNotFound(err) {
		return nil
	}
	e.NewestComment = &newest
	return err
}

func (o *ops) VisitIssueBrief(ctx context.Context, project, ownerID string, visit func(store.IssueBriefEntry, int) (bool, error)) error {
	if err := store.CheckID("project id", project); err != nil {
		return err
	}
	if visit == nil {
		return invalid("issue brief requires a visitor")
	}
	return o.unit(ctx, func(tx *ops) error {
		var mark, highWater int64
		if err := tx.q.QueryRow(ctx, `SELECT COALESCE((SELECT sequence FROM issue_brief_marks WHERE session_id = ?1 AND project_id = ?2), 0),
			COALESCE((SELECT sequence FROM issue_comments WHERE project_id = ?2 AND kind = 1 ORDER BY sequence DESC LIMIT 1), 0)`,
			ownerID, project).Scan(&mark, &highWater); err != nil {
			return mapErr(err)
		}
		children, total, err := tx.issueBriefForest(ctx, project, ownerID)
		if err != nil {
			return err
		}
		stack := [][]store.IssueBriefEntry{children[0]}
		for len(stack) != 0 {
			last := len(stack) - 1
			if len(stack[last]) == 0 {
				stack = stack[:last]
				continue
			}
			entry := stack[last][0]
			stack[last] = stack[last][1:]
			if err := tx.issueBriefDetails(ctx, project, &entry, mark); err != nil {
				return err
			}
			more, err := visit(entry, total)
			if err != nil {
				return err
			}
			if !more {
				break
			}
			stack = append(stack, children[entry.Number])
		}
		_, err = tx.exec(ctx, `INSERT INTO issue_brief_marks VALUES (?, ?, ?)
			ON CONFLICT (session_id) DO UPDATE SET sequence = excluded.sequence`, ownerID, project, highWater)
		return err
	})
}

var issueLikeEscaper = strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`)

// SQLite LIKE stops at NUL. Use its length-aware literal search for strings
// containing NUL so a valid UTF-8 query can still find text on either side.
const issueLike = `(CASE WHEN instr(k.needle, char(0)) OR instr(%[1]s, char(0))
	THEN instr(%[1]s, k.needle) > 0 ELSE %[1]s LIKE k.pattern ESCAPE '\' END)`

func issueMatch(column string) string {
	return fmt.Sprintf(issueLike, column)
}

func (o *ops) SearchIssues(ctx context.Context, project string, queries []string, includeClosed bool) ([]store.IssueSearchHit, error) {
	if err := store.CheckID("project id", project); err != nil {
		return nil, err
	}
	if len(queries) < 1 || len(queries) > 8 {
		return nil, invalid("give 1 to 8 search queries")
	}
	fold := cases.Fold()
	seen := make(map[string]struct{}, len(queries))
	var needles [][]byte
	var values []string
	var args []any
	for i, query := range queries {
		if len(query) == 0 || len(query) > 256 || !utf8.ValidString(query) {
			return nil, invalid("search query must be valid UTF-8, 1 to 256 bytes")
		}
		needle := fold.String(query)
		if _, duplicate := seen[needle]; duplicate {
			return nil, invalid("search queries must be distinct after case folding")
		}
		seen[needle] = struct{}{}
		needles = append(needles, []byte(needle))
		values = append(values, "(?, ?, ?)")
		args = append(args, 1<<i, needle, "%"+issueLikeEscaper.Replace(needle)+"%")
	}

	// Each issue/keyword pair contributes at most one bit. The minimum
	// source picks the title (-1), body (0), or earliest comment (positive
	// sequence). Materialize only these small values, not the issue bodies.
	q := `WITH keywords(bit, needle, pattern) AS (VALUES ` + strings.Join(values, ",") + `),
		matches AS MATERIALIZED (
			SELECT i.number, k.bit, CASE
				WHEN ` + issueMatch("i.folded_title") + ` THEN -1
				WHEN ` + issueMatch("i.folded_body") + ` THEN 0
				ELSE (SELECT c.sequence FROM issue_comments c
					WHERE c.project_id = i.project_id AND c.number = i.number AND c.kind = 1
					AND ` + issueMatch("c.folded_body") + ` ORDER BY c.sequence LIMIT 1)
			END AS source
			FROM issues i CROSS JOIN keywords k
			WHERE i.project_id = ? AND (? OR i.closed_at = 0)
		), hits AS (
			SELECT number, sum(bit) AS mask, count(*) AS score, min(source) AS source
			FROM matches WHERE source IS NOT NULL GROUP BY number
		)
		SELECT i.number, i.title, i.closed_at = 0, h.mask,
			CASE h.source WHEN -1 THEN i.title WHEN 0 THEN i.body ELSE c.body END
		FROM hits h JOIN issues i ON i.project_id = ? AND i.number = h.number
		LEFT JOIN issue_comments c ON c.project_id = i.project_id AND c.number = i.number AND c.sequence = h.source
		ORDER BY h.score DESC, (h.source = -1) DESC, i.updated_at DESC, i.number DESC LIMIT ?`
	args = append(args, project, includeClosed, project, store.MaxIssueSearchHits)
	rows, err := o.q.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, mapErr(err)
	}
	defer rows.Close()
	var hits []store.IssueSearchHit
	snippets := issueSnippetSearch{fold: fold, needles: needles}
	for rows.Next() {
		var h store.IssueSearchHit
		var mask int
		var text string
		if err := rows.Scan(&h.Number, &h.Title, &h.Open, &mask, &text); err != nil {
			return nil, mapErr(err)
		}
		for i, query := range queries {
			if mask&(1<<i) != 0 {
				h.Matched = append(h.Matched, query)
			}
		}
		h.Snippet = snippets.snippet(text)
		hits = append(hits, h)
	}
	return hits, mapErr(rows.Err())
}

type issueSnippetSearch struct {
	fold           cases.Caser
	needles        [][]byte
	source, folded []byte
}

func (s *issueSnippetSearch) snippet(text string) string {
	s.source = append(s.source[:0], text...)
	s.folded, _, _ = transform.Append(s.fold, s.folded[:0], s.source)
	offset := -1
	for _, needle := range s.needles {
		if pos := bytes.Index(s.folded, needle); pos >= 0 && (offset < 0 || pos < offset) {
			offset = pos
		}
	}
	if offset < 0 {
		return ""
	}
	// Fold into the prefix up to the match. The transformer consumes
	// complete source runes, so a match inside an expansion such as ß → ss
	// starts at the original rune.
	_, start, _ := s.fold.Transform(s.folded[:offset], s.source, true)
	end := min(start+256, len(text))
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end--
	}
	return strings.Clone(text[start:end])
}
