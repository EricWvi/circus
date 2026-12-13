ALTER TABLE projects RENAME COLUMN ledger_enabled TO ledger_and_issues;
ALTER TABLE sessions ADD COLUMN orchestrator INTEGER NOT NULL DEFAULT 0 CHECK (orchestrator IN (0, 1) AND (orchestrator = 0 OR parent_session_id IS NULL));
ALTER TABLE sessions ADD COLUMN issues INTEGER NOT NULL DEFAULT 0 CHECK (issues IN (0, 1));

UPDATE projects SET ledger_and_issues = 1
WHERE ledger_and_issues = 0 AND EXISTS (SELECT 1 FROM issues WHERE project_id = projects.id);

UPDATE sessions
SET orchestrator = (parent_session_id IS NULL),
    issues = (SELECT ledger_and_issues FROM projects WHERE projects.id = sessions.project_id);
