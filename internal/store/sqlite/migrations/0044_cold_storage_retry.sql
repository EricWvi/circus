ALTER TABLE sessions ADD COLUMN cold_daily_retry_at INTEGER NOT NULL DEFAULT 0
    CHECK (cold_daily_retry_at >= 0);
