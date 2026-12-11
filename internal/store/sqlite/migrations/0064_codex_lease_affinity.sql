ALTER TABLE sessions DROP COLUMN pinned_provider_id;
ALTER TABLE session_leases ADD COLUMN released_provider_id TEXT;
