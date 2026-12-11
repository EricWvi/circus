ALTER TABLE sessions ADD COLUMN initial_permission_mode TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN initial_fast INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_inputs ADD COLUMN permission_mode TEXT;
ALTER TABLE session_inputs ADD COLUMN fast INTEGER;
ALTER TABLE session_inputs ADD COLUMN pending_permission_mode TEXT;
ALTER TABLE session_inputs ADD COLUMN pending_fast INTEGER;
