ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN setup_script TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(session_id);
ALTER TABLE sessions ADD COLUMN agent_provider_id TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN agent_path TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN agent_branch TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN agent_base_commit TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN agent_shared_directory INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN agent_preparing INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN agent_shutdown_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN agent_silent_turn INTEGER NOT NULL DEFAULT 0;

CREATE TABLE session_names (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    PRIMARY KEY (project_id, name)
) WITHOUT ROWID, STRICT;

CREATE INDEX sessions_parent_activity ON sessions (parent_session_id, last_activity_at DESC, session_id DESC)
    WHERE parent_session_id IS NOT NULL;

CREATE INDEX sessions_agent_preparing ON sessions (last_activity_at, session_id)
    WHERE agent_preparing = 1 AND deleting = 0;

CREATE TABLE agent_preparations (
    session_id      TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    dir             TEXT NOT NULL,
    base            TEXT NOT NULL,
    setup_script    TEXT NOT NULL,
    call_id         TEXT NOT NULL,
    resume_job_id   TEXT NOT NULL DEFAULT '',
    lost_attempts   INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    retry_delay_ms  INTEGER NOT NULL DEFAULT 0,
    slot_held       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID, STRICT;

CREATE INDEX agent_preparations_due ON agent_preparations (slot_held, next_attempt_at);

ALTER TABLE session_leases ADD COLUMN user_display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN agent_turn_result TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN agent_turn_error TEXT NOT NULL DEFAULT '';
ALTER TABLE session_turns ADD COLUMN agent_first_event_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_turns ADD COLUMN agent_last_event_seq INTEGER NOT NULL DEFAULT 0;

ALTER TABLE sessions ADD COLUMN start_directory TEXT NOT NULL DEFAULT '';
UPDATE sessions
SET start_directory = COALESCE(
    CASE WHEN workspace THEN (SELECT w.path FROM workspaces w
        WHERE w.project_id = sessions.project_id AND w.device_id = sessions.default_device_id AND w.state = 'ready') END,
    (SELECT NULLIF(p.path, '') FROM project_locations p WHERE p.project_id = sessions.project_id
        AND p.position = sessions.location_index AND p.device_id = sessions.default_device_id),
    (SELECT c.cwd FROM session_cwds c
        WHERE c.session_id = sessions.session_id AND c.device_id = sessions.default_device_id AND c.agent_id = ''),
    '');
