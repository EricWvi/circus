ALTER TABLE users ADD COLUMN library_bytes INTEGER NOT NULL DEFAULT 0 CHECK (library_bytes >= 0);

CREATE TABLE library_objects (
    user_id TEXT NOT NULL REFERENCES users(id),
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    stored_size INTEGER NOT NULL CHECK (stored_size >= 0),
    encoding TEXT NOT NULL CHECK (encoding IN ('raw', 'zstd')),
    ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
    ref_count INTEGER NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
    created_at INTEGER NOT NULL,
    unused_since INTEGER,
    CHECK ((ref_count = 0) = (unused_since IS NOT NULL)),
    CHECK (ref_count = 0 OR ready = 1),
    PRIMARY KEY (user_id, sha256)
) STRICT, WITHOUT ROWID;
CREATE INDEX library_objects_unused ON library_objects (unused_since, user_id, sha256)
    WHERE unused_since IS NOT NULL;

CREATE TABLE library_items (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('file', 'folder')),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    file_count INTEGER NOT NULL CHECK (file_count BETWEEN 1 AND 10000),
    sha256 TEXT,
    created_at INTEGER NOT NULL,
    deleting INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1)),
    CHECK ((kind = 'file') = (sha256 IS NOT NULL)),
    CHECK (kind <> 'file' OR file_count = 1)
) STRICT;
CREATE INDEX library_items_page ON library_items (user_id, created_at DESC, id DESC) WHERE deleting = 0;
CREATE INDEX library_items_deleting ON library_items (id) WHERE deleting = 1;

CREATE TABLE library_entries (
    item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    sort_path BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    file_number INTEGER NOT NULL,
    bytes_through INTEGER NOT NULL,
    PRIMARY KEY (item_id, sort_path)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX library_entries_path ON library_entries (item_id, path);

CREATE TABLE library_uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL DEFAULT 'folder' CHECK (kind = 'folder'),
    name TEXT NOT NULL,
    declared_size INTEGER NOT NULL CHECK (declared_size >= 0),
    file_count INTEGER NOT NULL CHECK (file_count BETWEEN 1 AND 10000),
    expires_at INTEGER NOT NULL,
    item_id TEXT REFERENCES library_items(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX library_uploads_user ON library_uploads (user_id, expires_at) WHERE item_id IS NULL;
CREATE INDEX library_uploads_expiry ON library_uploads (expires_at, id) WHERE item_id IS NULL;
CREATE UNIQUE INDEX library_uploads_commit ON library_uploads (item_id) WHERE item_id IS NOT NULL;

CREATE TABLE library_upload_files (
    upload_id TEXT NOT NULL REFERENCES library_uploads(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    sort_path BLOB NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    sha256 TEXT,
    PRIMARY KEY (upload_id, path)
) STRICT, WITHOUT ROWID;

-- A row survives failed or interrupted physical deletes. Publishing a new
-- reference stages its object and removes any deletion record atomically.
CREATE TABLE library_object_deletions (
    user_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, sha256)
) STRICT, WITHOUT ROWID;
CREATE INDEX library_object_deletions_retry ON library_object_deletions (retry_at, user_id, sha256);

CREATE INDEX sessions_storage_page ON sessions (user_id, transcript_bytes DESC, session_id DESC)
    WHERE deleting = 0;
