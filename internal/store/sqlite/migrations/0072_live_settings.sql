ALTER TABLE sessions ADD COLUMN effective_permission_mode TEXT;
ALTER TABLE sessions ADD COLUMN effective_fast INTEGER;
UPDATE sessions SET effective_permission_mode = coalesce(permission_mode, ''), effective_fast = fast
WHERE parent_session_id IS NULL;

ALTER TABLE session_inputs DROP COLUMN permission_mode;
ALTER TABLE session_inputs DROP COLUMN fast;
ALTER TABLE session_inputs DROP COLUMN pending_permission_mode;
ALTER TABLE session_inputs DROP COLUMN pending_fast;
