ALTER TABLE sessions ADD COLUMN keepalive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cache_expires_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cache_ttl TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN cache_prefix_stable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cache_context_tokens TEXT NOT NULL DEFAULT '0';
ALTER TABLE sessions ADD COLUMN cache_provider_id TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_state TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_stop TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_next_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_on_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cache_turn_ended_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_check_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_eager INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_reported_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_had_worker INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_attempt_id TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_attempt_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_attempt_conn TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_attempt_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN keepalive_attempt_ttl TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN keepalive_attempt_context TEXT NOT NULL DEFAULT '0';
ALTER TABLE sessions ADD COLUMN keepalive_attempt_obsolete INTEGER NOT NULL DEFAULT 0;

CREATE INDEX session_keepalive_due ON sessions(keepalive_check_at, session_id) WHERE keepalive_check_at <> 0 AND deleting = 0;

ALTER TABLE session_leases ADD COLUMN keepalive_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_leases ADD COLUMN work_epoch INTEGER NOT NULL DEFAULT 0;
UPDATE session_leases SET work_epoch = epoch WHERE epoch <> 0;
