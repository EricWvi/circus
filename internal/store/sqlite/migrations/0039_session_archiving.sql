ALTER TABLE sessions ADD COLUMN archived_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN unarchived_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX sessions_project_unarchived_keyset
    ON sessions (project_id, last_activity_at DESC, session_id DESC) WHERE archived_at = 0;
CREATE INDEX sessions_user_unarchived_keyset
    ON sessions (user_id, last_activity_at DESC, session_id DESC) WHERE archived_at = 0;
