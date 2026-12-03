ALTER TABLE sessions ADD COLUMN cache_started_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cache_model TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_attempt_deadline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_cancel_pending INTEGER NOT NULL DEFAULT 0;

UPDATE sessions SET cache_started_at = max(1, cache_expires_at - CASE cache_ttl WHEN '1h' THEN 3600000 ELSE 300000 END)
WHERE cache_expires_at <> 0;
-- An existing attempt had at most one tier window to start. Keep its
-- reservation for that whole window, timeout and exit grace.
UPDATE sessions SET keepalive_attempt_deadline = keepalive_attempt_at +
        CASE keepalive_attempt_ttl WHEN '1h' THEN 810000 ELSE 195000 END,
    keepalive_attempt_count = 1, keepalive_check_at = 1
WHERE keepalive_attempt_id <> '';

DROP INDEX session_keepalive_due;
CREATE INDEX session_keepalive_due ON sessions(keepalive_check_at, session_id) WHERE keepalive_check_at <> 0;
