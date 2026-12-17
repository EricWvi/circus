ALTER TABLE users ADD COLUMN attachment_bytes INTEGER NOT NULL DEFAULT 0 CHECK(attachment_bytes >= 0);
ALTER TABLE sessions ADD COLUMN attachment_bytes INTEGER NOT NULL DEFAULT 0 CHECK(attachment_bytes >= 0);
ALTER TABLE session_inputs ADD COLUMN attachment_ids TEXT NOT NULL DEFAULT '';
ALTER TABLE library_uploads ADD COLUMN attachment_session_id TEXT;
DROP INDEX sessions_storage_page;
CREATE INDEX sessions_storage_page ON sessions(user_id, (transcript_bytes + attachment_bytes) DESC, session_id DESC) WHERE deleting = 0;

CREATE TABLE session_attachments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('file','folder')),
    source TEXT NOT NULL CHECK(source IN ('user','model')),
    created_at INTEGER NOT NULL,
    latest INTEGER NOT NULL CHECK(latest BETWEEN 1 AND 100),
    cleared_at INTEGER,
    expires_at INTEGER,
    CHECK((session_id IS NULL) = (expires_at IS NOT NULL))
) STRICT;
CREATE INDEX attachments_page ON session_attachments(session_id, created_at DESC, id DESC);
CREATE INDEX attachments_pending ON session_attachments(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE attachment_versions (
    id TEXT PRIMARY KEY,
    attachment_id TEXT NOT NULL REFERENCES session_attachments(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    sha256 TEXT,
    size INTEGER NOT NULL CHECK(size >= 0),
    file_count INTEGER NOT NULL CHECK(file_count BETWEEN 1 AND 10000),
    created_at INTEGER NOT NULL,
    upload_id TEXT UNIQUE,
    UNIQUE(attachment_id, version)
) STRICT;

CREATE TABLE attachment_entries (
    item_id TEXT NOT NULL REFERENCES attachment_versions(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    sort_path BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    file_number INTEGER NOT NULL,
    bytes_through INTEGER NOT NULL,
    PRIMARY KEY(item_id, sort_path),
    UNIQUE(item_id, path)
) STRICT, WITHOUT ROWID;

CREATE VIEW content_entries AS
    SELECT * FROM library_entries UNION ALL SELECT * FROM attachment_entries;
