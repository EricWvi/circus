UPDATE sessions SET effort = 'medium' WHERE effort = '';
UPDATE sessions SET initial_effort = 'medium' WHERE initial_effort = '';

-- NULL means no selection. Only explicit resets need a concrete value.
UPDATE session_inputs SET effort = 'medium' WHERE effort = '';
UPDATE session_inputs SET pending_effort = 'medium' WHERE pending_effort = '';

-- Enforce the new constraints without rebuilding the two tables.
-- A later migration that rebuilds sessions or session_inputs by creating
-- a replacement, copying rows, dropping the original and renaming the
-- replacement must recreate the triggers for that table.
CREATE TRIGGER sessions_effort_insert BEFORE INSERT ON sessions
    WHEN NEW.effort = '' OR NEW.initial_effort = ''
    BEGIN SELECT RAISE(ABORT, 'session effort must not be empty'); END;
CREATE TRIGGER sessions_effort_update BEFORE UPDATE OF effort, initial_effort ON sessions
    WHEN NEW.effort = '' OR NEW.initial_effort = ''
    BEGIN SELECT RAISE(ABORT, 'session effort must not be empty'); END;
CREATE TRIGGER session_inputs_effort_insert BEFORE INSERT ON session_inputs
    WHEN NEW.effort = '' OR NEW.pending_effort = ''
    BEGIN SELECT RAISE(ABORT, 'input effort must not be empty'); END;
CREATE TRIGGER session_inputs_effort_update BEFORE UPDATE OF effort, pending_effort ON session_inputs
    WHEN NEW.effort = '' OR NEW.pending_effort = ''
    BEGIN SELECT RAISE(ABORT, 'input effort must not be empty'); END;
