CREATE TABLE reader_files (
    session_id TEXT    NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    device_id  TEXT    NOT NULL,
    agent_id   TEXT    NOT NULL,
    path       TEXT    NOT NULL,
    sha256     BLOB    NOT NULL CHECK (length(sha256) = 32),
    visibility INTEGER NOT NULL CHECK (visibility BETWEEN 0 AND 2),
    mtime_ms   INTEGER NOT NULL,
    touched_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, device_id, agent_id, path)
) STRICT;

-- The old digest alone cannot establish what the reader saw.
INSERT INTO reader_files
    SELECT session_id, device_id, '', path, sha256, 0, mtime_ms, touched_at FROM session_files;
DROP TABLE session_files;
ALTER TABLE reader_files RENAME TO session_files;
CREATE INDEX session_files_touched ON session_files (session_id, touched_at, device_id, agent_id, path);
