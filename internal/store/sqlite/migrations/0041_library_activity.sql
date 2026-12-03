-- expires_at is the effective deadline. The hard deadline never moves.
ALTER TABLE library_uploads ADD COLUMN hard_expires_at INTEGER NOT NULL DEFAULT 0;

UPDATE library_uploads SET hard_expires_at = expires_at,
    expires_at = MIN(expires_at, CAST(unixepoch('subsec') * 1000 AS INTEGER) + 3600000)
    WHERE item_id IS NULL;
