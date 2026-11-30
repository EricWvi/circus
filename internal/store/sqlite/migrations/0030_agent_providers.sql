-- A worker's agent chooses its provider; a session chooses a model and an
-- effort, not a provider. There are no default providers.

-- The provider the user chose for this agent on this worker; NULL until
-- one is chosen. A provider in use is never deleted (DeleteProvider
-- refuses), so the action only matters when its user goes.
ALTER TABLE worker_agents ADD COLUMN provider_id TEXT REFERENCES providers (id) ON DELETE SET NULL;

-- A live worker assigned to exactly one provider keeps it as its Claude
-- Code provider; the other assignments are dropped.
INSERT INTO worker_agents (worker_id, agent, provider_id)
    SELECT pw.worker_id, 'claude_code', MIN(pw.provider_id) FROM provider_workers pw
    JOIN workers w ON w.id = pw.worker_id AND w.deleted_at IS NULL
    GROUP BY pw.worker_id HAVING COUNT(*) = 1
    ON CONFLICT (worker_id, agent) DO UPDATE SET provider_id = excluded.provider_id;
DROP TABLE provider_workers;

ALTER TABLE users DROP COLUMN default_provider_id;
ALTER TABLE projects DROP COLUMN default_provider_id;
DROP INDEX sessions_provider;
ALTER TABLE sessions DROP COLUMN provider_id;

-- The reasoning effort the CLI starts with; '' is the CLI's default.
ALTER TABLE sessions ADD COLUMN effort TEXT NOT NULL DEFAULT ''
    CHECK (effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max'));
