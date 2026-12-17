DROP VIEW content_entries;

-- A cleared version is inaccessible immediately. Its remaining manifest
-- rows are the durable queue of object references still to release.
ALTER TABLE attachment_versions ADD COLUMN purging INTEGER NOT NULL DEFAULT 0 CHECK(purging IN (0, 1));
CREATE INDEX attachment_purging ON attachment_versions(id) WHERE purging = 1;
CREATE INDEX attachment_pending_user ON session_attachments(user_id, expires_at) WHERE session_id IS NULL;
CREATE INDEX attachment_live ON session_attachments(session_id, created_at) WHERE cleared_at IS NULL;
CREATE INDEX attachment_reservations ON library_uploads(attachment_session_id) WHERE attachment_session_id IS NOT NULL;
