ALTER TABLE sessions ADD COLUMN unread INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1));
ALTER TABLE sessions ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0;
UPDATE sessions SET read_seq = last_event_seq;

CREATE INDEX session_events_turn_started ON session_events (session_id, seq DESC) WHERE kind = 'TURN_STARTED';

ALTER TABLE users ADD COLUMN auto_archive_days INTEGER NOT NULL DEFAULT 14
    CHECK (auto_archive_days IN (0, 7, 14, 30, 90));
