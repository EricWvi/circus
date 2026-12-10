ALTER TABLE sessions ADD COLUMN pinned_provider_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_leases ADD COLUMN provider_updated_at INTEGER NOT NULL DEFAULT 0;
