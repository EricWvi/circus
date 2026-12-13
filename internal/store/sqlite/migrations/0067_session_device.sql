ALTER TABLE sessions RENAME COLUMN default_device_id TO device_id;

CREATE TABLE session_cwds_new (
    session_id TEXT    NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    agent_id   TEXT    NOT NULL,
    cwd        TEXT    NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, agent_id)
) STRICT, WITHOUT ROWID;

INSERT INTO session_cwds_new (session_id, agent_id, cwd, updated_at)
SELECT c.session_id, c.agent_id, c.cwd, c.updated_at
FROM session_cwds c JOIN sessions s USING (session_id, device_id);

DROP TABLE session_cwds;
ALTER TABLE session_cwds_new RENAME TO session_cwds;
