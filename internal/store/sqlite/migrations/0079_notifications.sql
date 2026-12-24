ALTER TABLE users ADD COLUMN notifications_seen_through TEXT NOT NULL DEFAULT '';

CREATE TABLE notifications (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    payload BLOB NOT NULL,
    PRIMARY KEY (user_id, id)
) WITHOUT ROWID;

CREATE INDEX notifications_expiry ON notifications(created_at);
