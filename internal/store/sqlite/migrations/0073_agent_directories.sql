-- A pending preparation never obtained a usable directory. Release its
-- name before deleting the session and cascading to its inputs and lease.
DELETE FROM session_names WHERE (project_id, name) IN (
    SELECT project_id, name FROM sessions WHERE agent_preparing = 1 AND parent_session_id IS NOT NULL
);
DELETE FROM sessions WHERE agent_preparing = 1 AND parent_session_id IS NOT NULL;

DROP TABLE agent_preparations;
DROP INDEX sessions_agent_preparing;
ALTER TABLE sessions DROP COLUMN agent_branch;
ALTER TABLE sessions DROP COLUMN agent_base_commit;
ALTER TABLE sessions DROP COLUMN agent_shared_directory;
ALTER TABLE sessions DROP COLUMN agent_preparing;
ALTER TABLE sessions ADD COLUMN agent_start_failure_notified INTEGER NOT NULL DEFAULT 0;
