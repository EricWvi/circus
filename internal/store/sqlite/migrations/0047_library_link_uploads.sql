ALTER TABLE library_uploads ADD COLUMN link_session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE library_uploads ADD COLUMN link_epoch INTEGER NOT NULL DEFAULT 0;

CREATE INDEX library_link_uploads_pending ON library_uploads (expires_at, id)
    WHERE link_session_id <> '' AND item_id IS NULL;
