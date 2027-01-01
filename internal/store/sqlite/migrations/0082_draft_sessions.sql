ALTER TABLE sessions ADD COLUMN draft INTEGER NOT NULL DEFAULT 0
    CHECK (draft IN (0, 1) AND (draft = 0 OR parent_session_id IS NULL));

CREATE UNIQUE INDEX sessions_draft ON sessions (user_id, project_id)
    WHERE draft = 1 AND deleting = 0;
