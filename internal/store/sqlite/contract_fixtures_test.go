package sqlite

import (
	"context"
	"fmt"
	"testing"

	"golang.org/x/text/cases"

	"github.com/EricWvi/circus/internal/store"
	"github.com/EricWvi/circus/internal/store/storetest"
)

func raceFixtures() *storetest.LargeFixtures {
	if !raceEnabled {
		return nil
	}
	return &storetest.LargeFixtures{
		LedgerReplacementRows:    4*ledgerInstallRows + 2,
		SessionFiles:             seedSessionFiles,
		SessionRecordJobs:        seedSessionRecordJobs,
		TranscriptRows:           seedTranscriptRows,
		AgentNotes:               seedAgentNotes,
		IssueChildrenAndComments: seedIssueChildrenAndComments,
		Issues:                   seedIssues,
		Projects:                 seedProjects,
		SessionCalls:             seedSessionCalls,
		SessionHistory:           seedSessionHistory,
		SessionJobs:              seedSessionJobs,
		TranscriptSubpaths:       seedTranscriptSubpaths,
	}
}

const fixtureRows = `WITH RECURSIVE fixture_rows(n) AS (
	SELECT 1 WHERE ?1 > 0 UNION ALL SELECT n + 1 FROM fixture_rows WHERE n < ?1
) `

func fixtureExec(t testing.TB, q querier, query string, args ...any) {
	t.Helper()
	if _, err := q.ExecContext(t.Context(), query, args...); err != nil {
		t.Fatal(err)
	}
}

func seedIssueChildrenAndComments(t testing.TB, tx store.Ops, issue store.Issue, root uint64, author store.Session) {
	t.Helper()
	child := issue
	child.Parent = root
	seedIssues(t, tx, child, root+store.MaxIssueChildren-1)
	q := tx.(*ops).q
	// The base32 digits keep the fixture comment IDs valid and distinct.
	const digits = "abcdefghijklmnopqrstuvwxyz234567"
	fixtureExec(t, q, fixtureRows+`INSERT INTO issue_comments
		(project_id, number, sequence, id, author_id, author_name, body, folded_body, created_at)
		SELECT ?2, ?3, last_change + n, 'seedx' || substr(?4, (n >> 10) + 1, 1)
			|| substr(?4, ((n >> 5) & 31) + 1, 1) || substr(?4, (n & 31) + 1, 1),
			?5, ?6, 'comment', 'comment', ?7
		FROM fixture_rows, issue_counters WHERE project_id = ?2`,
		store.MaxIssueComments-1, issue.ProjectID, root, digits, author.ID, author.Name, issue.CreatedAt)
	fixtureExec(t, q, `UPDATE issue_counters SET last_change = last_change + ? WHERE project_id = ?`,
		store.MaxIssueComments-1, issue.ProjectID)
}

func seedIssues(t testing.TB, tx store.Ops, issue store.Issue, through uint64) {
	t.Helper()
	q := tx.(*ops).q
	var last uint64
	if err := q.QueryRow(t.Context(), `SELECT last_number FROM issue_counters WHERE project_id = ?`, issue.ProjectID).Scan(&last); err != nil {
		t.Fatal(err)
	}
	if through < last {
		t.Fatalf("cannot seed issues through %d: last issue is %d", through, last)
	}
	count := through - last
	fold := cases.Fold()
	fixtureExec(t, q, fixtureRows+`INSERT INTO issues (project_id, number, title, body, folded_title, folded_body,
		type, priority, parent, author_id, author_name, created_at, updated_at, title_change, body_change, state_change, owner_id, owner_name)
		SELECT ?2, last_number + n, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12,
			last_change + n, last_change + n, last_change + n, ?10, ?11
		FROM fixture_rows, issue_counters WHERE project_id = ?2`,
		count, issue.ProjectID, issue.Title, issue.Body, fold.String(issue.Title), fold.String(issue.Body),
		issue.Type, issue.Priority, nint(int64(issue.Parent)),
		issue.AuthorID, issue.AuthorName, issue.CreatedAt)
	fixtureExec(t, q, `UPDATE issue_counters SET last_number = last_number + ?1, last_change = last_change + ?1 WHERE project_id = ?2`,
		count, issue.ProjectID)
}

func seedProjects(t testing.TB, tx store.Ops, user store.User, location store.ProjectLocation, count int) {
	t.Helper()
	q := tx.(*ops).q
	fixtureExec(t, q, fixtureRows+`INSERT INTO projects (id, user_id, name, name_key, created_at, updated_at)
		SELECT 'p' || (n - 1), ?2, 'n' || (n - 1), 'n' || (n - 1), ?3, ?3 FROM fixture_rows`,
		count, user.ID, user.CreatedAt)
	fixtureExec(t, q, fixtureRows+`INSERT INTO project_locations (project_id, position, device_id, path)
		SELECT 'p' || (n - 1), 0, ?2, ?3 FROM fixture_rows`, count, location.DeviceID, location.Path)
}

func seedSessionHistory(t testing.TB, s store.Store, fence store.Fence, through int) {
	t.Helper()
	// Two turns already went through ReportTurn. Fill the intervening history
	// so the next turn still exercises pruning of both turns and inputs.
	err := s.Tx(t.Context(), func(_ context.Context, tx store.Ops) error {
		q := tx.(*ops).q
		fixtureExec(t, q, fixtureRows+`INSERT INTO session_turns
			(session_id, turn_no, epoch, local_seq, origin, started_at, ended_at, outcome, ended_reported)
			SELECT ?2, n + 2, ?3, n + 2, 'input', ?4 + n + 12, ?4 + n + 12, 'completed', 1 FROM fixture_rows`,
			through-2, fence.SessionID, fence.Epoch, fence.Now)
		fixtureExec(t, q, fixtureRows+`INSERT INTO session_inputs
			(input_id, session_id, client_msg_id, kind, priority, state, taken_epoch, created_at, taken_at, persisted_at)
			SELECT ?2 || '-in' || (n + 2), ?2, 'cm' || (n + 2), 'user', 'normal', 'persisted',
				?3, ?4 + n + 2, ?4, ?4 + n + 12 FROM fixture_rows`,
			through-2, fence.SessionID, fence.Epoch, fence.Now)
		fixtureExec(t, q, `UPDATE sessions SET turn_count = ?1, updated_at = ?2, cache_turn_ended_at = ?2 WHERE session_id = ?3`,
			through, fence.Now+10+int64(through), fence.SessionID)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func seedSessionJobs(t testing.TB, s store.Store, fence store.Fence, device store.Identity, count int) {
	t.Helper()
	err := s.Tx(t.Context(), func(_ context.Context, tx store.Ops) error {
		seedSessionCalls(t, tx, fence, device, "cap", count)
		fixtureExec(t, tx.(*ops).q, fixtureRows+`INSERT INTO session_jobs (session_id, call_id, device_id, boot_id, job_id, created_at)
			SELECT ?2, 'cap' || (n - 1), ?3, ?4, 'k' || (n - 1), 0 FROM fixture_rows`,
			count, fence.SessionID, device.ID, fence.BootID)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func seedSessionCalls(t testing.TB, tx store.Ops, fence store.Fence, device store.Identity, prefix string, count int) {
	t.Helper()
	fixtureExec(t, tx.(*ops).q, fixtureRows+`INSERT INTO calls (call_id, user_id, device_id, session_id,
		tool, request_hash, request_bytes, state, dispatched_boot_id, submitted_at, tool_use_id)
		SELECT ?2 || (n - 1), ?3, ?4, ?5, 'bash', zeroblob(32), 42, 'completed', ?6, ?7, 'tu-' || ?2 || (n - 1)
		FROM fixture_rows`, count, prefix, device.UserID, device.ID, fence.SessionID, fence.BootID, fence.Now)
}

func seedTranscriptSubpaths(t testing.TB, tx store.Ops, fence store.Fence, userID string, count int) {
	t.Helper()
	o := tx.(*ops)
	body := []byte("{}")
	charge := store.TranscriptCharge(store.TranscriptEntry{JSON: body})
	fixtureExec(t, o.q, fixtureRows+`INSERT INTO transcript_subpaths
		(session_id, subpath, last_seq, bytes, batch_epoch, last_batch_seq)
		SELECT ?2, 'p' || (n - 1), 1, ?3, ?4, 1 FROM fixture_rows`, count, fence.SessionID, charge, fence.Epoch)
	fixtureExec(t, o.q, fixtureRows+`INSERT INTO transcript_entries (session_id, subpath, seq, entry, bytes, epoch)
		SELECT ?2, 'p' || (n - 1), 1, ?3, ?4, ?5 FROM fixture_rows`, count, fence.SessionID, body, charge, fence.Epoch)
	if err := o.chargeTranscript(t.Context(), fence.SessionID, userID, int64(count)*charge); err != nil {
		t.Fatal(err)
	}
}

func seedSessionFiles(t testing.TB, tx store.Ops, fence store.Fence, count int) {
	t.Helper()
	fixtureExec(t, tx.(*ops).q, fixtureRows+`INSERT INTO session_files
		(session_id, device_id, agent_id, visibility, path, sha256, mtime_ms, touched_at)
		SELECT ?2, 'd1', '', 0, printf('/f%05d', n - 1), zeroblob(32), 1, ?3 + n - 1 FROM fixture_rows`,
		count, fence.SessionID, fence.Now)
}

func seedSessionRecordJobs(t testing.TB, tx store.Ops, fence store.Fence, first, end int) {
	t.Helper()
	fixtureExec(t, tx.(*ops).q, fixtureRows+`INSERT INTO session_jobs
		(session_id, call_id, device_id, boot_id, job_id, description, created_at)
		SELECT ?2, 'c' || (n + ?3 - 1), 'd1', ?4, 'j' || (n + ?3 - 1), 'd', ?5 FROM fixture_rows`,
		end-first, fence.SessionID, first, fence.BootID, fence.Now)
}

func seedTranscriptRows(t testing.TB, tx store.Ops, fence store.Fence, userID, subpath string, body []byte, count int) {
	t.Helper()
	o := tx.(*ops)
	charge := store.TranscriptCharge(store.TranscriptEntry{JSON: body})
	total := int64(count) * charge
	fixtureExec(t, o.q, `INSERT INTO transcript_subpaths
		(session_id, subpath, last_seq, bytes, batch_epoch, last_batch_seq)
		VALUES (?, ?, ?, ?, ?, ?)`, fence.SessionID, subpath, count, total, fence.Epoch, (count+499)/500)
	fixtureExec(t, o.q, fixtureRows+`INSERT INTO transcript_entries (session_id, subpath, seq, entry, bytes, epoch)
		SELECT ?2, ?3, n, ?4, ?5, ?6 FROM fixture_rows`, count, fence.SessionID, subpath, body, charge, fence.Epoch)
	if err := o.chargeTranscript(t.Context(), fence.SessionID, userID, total); err != nil {
		t.Fatal(err)
	}
}

func seedAgentNotes(t testing.TB, s store.Store, parent string, at int64, first, end int) {
	t.Helper()
	err := s.Tx(t.Context(), func(_ context.Context, tx store.Ops) error {
		q := tx.(*ops).q
		for i := first; i < end; i++ {
			name := fmt.Sprintf("agent-%d", i)
			id := agentNoteID(name, 0)
			fixtureExec(t, q, `INSERT INTO session_inputs (input_id, session_id, client_msg_id, kind, note, priority, state, text, created_at)
				VALUES (?, ?, ?, 'note', 'agent_stopped', 'normal', 'pending', ?, ?)`,
				id, parent, id, agentNotification(name, "start_failed", "failed", "standard", nil), at+int64(i))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
