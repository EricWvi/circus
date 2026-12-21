ALTER TABLE sessions ADD COLUMN speed TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE sessions ADD COLUMN initial_speed TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE sessions ADD COLUMN effective_speed TEXT;
ALTER TABLE sessions ADD COLUMN agent_speed TEXT;
UPDATE sessions SET
    speed = CASE fast WHEN 1 THEN 'fast' ELSE 'standard' END,
    initial_speed = CASE WHEN initial_fast = 1 OR (parent_session_id IS NOT NULL AND fast = 1) THEN 'fast' ELSE 'standard' END,
    effective_speed = CASE effective_fast WHEN 1 THEN 'fast' WHEN 0 THEN 'standard' END,
    agent_speed = CASE agent_fast_state WHEN 1 THEN 'fast' WHEN 2 THEN 'standard' WHEN 3 THEN 'standard' END,
    agent_fast_reason = CASE WHEN agent_fast_state = 3 THEN coalesce(nullif(agent_fast_reason, ''), 'cooldown') ELSE agent_fast_reason END;
ALTER TABLE sessions RENAME COLUMN agent_fast_reason TO agent_speed_reason;
ALTER TABLE sessions DROP COLUMN fast;
ALTER TABLE sessions DROP COLUMN initial_fast;
ALTER TABLE sessions DROP COLUMN effective_fast;
ALTER TABLE sessions DROP COLUMN agent_fast_state;
ALTER TABLE session_inputs ADD COLUMN speed TEXT;

-- A matching CLI version would suppress rediscovery of the new capabilities.
DELETE FROM worker_provider_models;
