ALTER TABLE sessions ADD COLUMN initial_model TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN initial_effort TEXT NOT NULL DEFAULT '';
UPDATE sessions SET initial_model = coalesce(model, ''), initial_effort = effort;
