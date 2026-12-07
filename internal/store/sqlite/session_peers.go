package sqlite

import (
	"context"

	"github.com/EricWvi/circus/internal/store"
)

// session_leases contains just the current epoch. A released or revoked
// lease retains the epoch and clears its holder.
func (o *ops) SessionCLIAlive(ctx context.Context, id string, now int64) (bool, error) {
	var alive bool
	err := o.q.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM sessions s JOIN session_leases l USING (session_id)
		WHERE s.session_id = ? AND s.archived_at = 0 AND s.deleting = 0
		AND l.holder_worker_id IS NOT NULL AND l.expires_at > ?)`, id, now).Scan(&alive)
	return alive, mapErr(err)
}

func (o *ops) ListTeamSessions(ctx context.Context, project, caller string, archived bool, limit int) ([]string, int, error) {
	rows, err := o.q.QueryContext(ctx, `SELECT session_id, COUNT(*) OVER () FROM sessions
		WHERE project_id = ?1 AND parent_session_id IS NULL AND deleting = 0
		AND (?3 OR archived_at = 0 OR session_id = ?2)
		ORDER BY (session_id = ?2) DESC, last_activity_at DESC, name ASC LIMIT ?4`, project, caller, archived, limit)
	if err != nil {
		return nil, 0, mapErr(err)
	}
	defer rows.Close()
	var ids []string
	var total int
	for rows.Next() {
		var id string
		if err := rows.Scan(&id, &total); err != nil {
			return nil, 0, mapErr(err)
		}
		ids = append(ids, id)
	}
	return ids, total, mapErr(rows.Err())
}

func (o *ops) ListTeamBusyAgents(ctx context.Context, parent string) ([]store.TeamBusyAgent, error) {
	rows, err := o.q.QueryContext(ctx, `SELECT session_id, name, state, agent_preparing FROM sessions
		WHERE parent_session_id = ? AND deleting = 0 AND (state IN ('running', 'queued') OR agent_preparing)
		ORDER BY name LIMIT ?`, parent, store.MaxBusyAgents)
	if err != nil {
		return nil, mapErr(err)
	}
	agents, err := collect(rows, func(row scanner) (a store.TeamBusyAgent, err error) {
		err = mapErr(row.Scan(&a.ID, &a.Name, &a.State, &a.Preparing))
		return
	})
	if err != nil {
		return nil, err
	}
	for i := range agents {
		agent := &agents[i]
		rows, err := o.q.QueryContext(ctx, `SELECT i.number, COUNT(*) OVER ()
			FROM issue_participants p JOIN issues i USING (project_id, number)
			WHERE p.session_id = ? AND i.closed_at = 0 ORDER BY i.number LIMIT 16`, agent.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		var total uint32
		agent.IssueNumbers, err = collect(rows, func(row scanner) (number uint64, err error) {
			err = mapErr(row.Scan(&number, &total))
			return
		})
		if err != nil {
			return nil, err
		}
		agent.MoreIssues = total - uint32(len(agent.IssueNumbers))
	}
	return agents, nil
}
