-- A read-only or deleting session can no longer resolve or expire a
-- pending tool approval: close it like the old timer would have.
UPDATE session_approvals SET state = 'expired', resolved_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE kind = 'tool' AND state = 'pending' AND session_id IN (
    SELECT session_id FROM sessions WHERE state = 'read_only' OR deleting = 1);

-- The old timer could close a card without a terminal view event.
-- Append in resolution order and preserve the session event cursor and budget.
CREATE TEMP TABLE displaced_events AS
SELECT a.session_id, s.last_event_seq + row_number() OVER (
           PARTITION BY a.session_id ORDER BY a.resolved_at, a.approval_id) AS seq,
       a.resolved_at AS at,
       CAST(json_object('approval_id', a.approval_id, 'kind', 'tool', 'state', 'superseded') AS BLOB) AS payload
FROM session_approvals a JOIN sessions s USING (session_id)
WHERE a.kind = 'tool' AND a.state = 'expired';

CREATE INDEX displaced_session ON displaced_events (session_id);

INSERT INTO session_events (session_id, seq, at, kind, payload, payload_bytes, truncated)
SELECT session_id, seq, at, 'APPROVAL_RESOLVED', payload, length(payload), 0 FROM displaced_events;

-- Keep the newest 10,000 events as in storeEvents.
DELETE FROM session_events WHERE (session_id, seq) IN (
    SELECT e.session_id, e.seq FROM session_events e
    JOIN (SELECT session_id, max(seq) AS last_seq FROM displaced_events GROUP BY session_id) d USING (session_id)
    WHERE e.seq <= d.last_seq - 10000
);
UPDATE sessions SET (last_event_seq, event_count, view_bytes, last_activity_at) = (
    SELECT max(seq), count(*), coalesce(sum(length(payload)), 0),
           max(sessions.last_activity_at, (SELECT max(at) FROM displaced_events d WHERE d.session_id = sessions.session_id))
    FROM session_events e WHERE e.session_id = sessions.session_id
) WHERE session_id IN (SELECT session_id FROM displaced_events);
DROP TABLE displaced_events;

CREATE TABLE session_approvals_new (
    approval_id TEXT    PRIMARY KEY,
    session_id  TEXT    NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    user_id     TEXT    NOT NULL, -- the session's, for the per-user list
    kind        TEXT    NOT NULL CHECK (kind IN ('tool', 'question')),
    tool_use_id TEXT,
    agent_id    TEXT,
    tool        TEXT    NOT NULL,
    device_id   TEXT,
    -- SHA-256 of the command or path, 64 lowercase hex digits.
    match_key   TEXT    CHECK (length(match_key) = 64 AND match_key NOT GLOB '*[^0-9a-f]*'),
    display     TEXT    CHECK (length(CAST(display AS BLOB)) <= 1024),
    reason      TEXT    CHECK (length(CAST(reason AS BLOB)) <= 1024),
    input_json  TEXT    CHECK (length(CAST(input_json AS BLOB)) <= 32768),
    state       TEXT    NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'expired', 'answered', 'dismissed', 'superseded')),
    created_at  INTEGER NOT NULL,
    resolved_at INTEGER,
    CHECK ((state = 'pending') = (resolved_at IS NULL)),
    CHECK ((kind = 'tool') = (device_id IS NOT NULL)),
    CHECK ((kind = 'tool') = (match_key IS NOT NULL)),
    -- The input is dropped once the question is resolved.
    CHECK ((kind = 'question' AND state = 'pending') = (input_json IS NOT NULL)),
    CHECK (kind = 'tool' OR tool_use_id IS NOT NULL),
    CHECK (kind = 'question' OR state IN ('pending', 'approved', 'denied', 'superseded', 'expired')),
    CHECK (kind = 'tool' OR state IN ('pending', 'answered', 'dismissed', 'superseded', 'expired'))
) STRICT;
INSERT INTO session_approvals_new SELECT approval_id, session_id, user_id, kind, tool_use_id, agent_id,
    tool, device_id, match_key, display, reason, input_json,
    CASE WHEN kind = 'tool' AND state = 'expired' THEN 'superseded' ELSE state END,
    created_at, resolved_at FROM session_approvals;
DROP TABLE session_approvals;
ALTER TABLE session_approvals_new RENAME TO session_approvals;
-- One pending tool approval per key.
CREATE UNIQUE INDEX session_approvals_pending_key ON session_approvals (session_id, tool, device_id, match_key)
    WHERE state = 'pending' AND kind = 'tool';
-- One pending synchronous question per session.
CREATE UNIQUE INDEX session_approvals_pending_question ON session_approvals (session_id)
    WHERE state = 'pending' AND kind = 'question' AND tool <> 'request_user_input_async';
CREATE UNIQUE INDEX session_approvals_question_use ON session_approvals (session_id, tool_use_id)
    WHERE kind = 'question';
CREATE INDEX session_approvals_session_keyset ON session_approvals (session_id, created_at, approval_id);
CREATE INDEX session_approvals_user_keyset ON session_approvals (user_id, created_at, approval_id);
-- Trimming resolved approvals to the newest ones.
CREATE INDEX session_approvals_resolved ON session_approvals (session_id, resolved_at, approval_id) WHERE state <> 'pending';

-- Old grants lack a delivery boundary. Discard them on upgrade.
DELETE FROM session_grants;
DROP INDEX session_grants_expiry;
DROP INDEX session_grants_key;
ALTER TABLE session_grants DROP COLUMN expires_at;
ALTER TABLE session_grants ADD COLUMN input_id TEXT NOT NULL;
ALTER TABLE session_grants ADD COLUMN turn_no INTEGER;
CREATE UNIQUE INDEX session_grants_input ON session_grants (session_id, input_id);

-- Every closure path, including implicit interruption and lease loss.
CREATE TRIGGER end_turn_grants AFTER UPDATE OF ended_at ON session_turns
WHEN NEW.ended_at IS NOT NULL BEGIN
    -- A retry may be returned to pending after STARTED. Never reissue
    -- a consumed grant. Persistence reported later retires an unbound one.
    DELETE FROM session_grants WHERE session_id = NEW.session_id AND turn_no = NEW.turn_no
      AND (consumed_tool_use_id IS NOT NULL OR input_id NOT IN (
          SELECT input_id FROM session_inputs WHERE session_id = NEW.session_id AND state <> 'persisted'
      ));
    UPDATE session_grants SET turn_no = NULL WHERE session_id = NEW.session_id AND turn_no = NEW.turn_no;
END;

CREATE TRIGGER end_session_grants AFTER UPDATE OF state, deleting ON sessions
WHEN NEW.state = 'read_only' OR NEW.deleting = 1 BEGIN
    DELETE FROM session_grants WHERE session_id = NEW.session_id;
END;

-- Reconciliation may find a retry in the transcript before delivery was reported.
CREATE TRIGGER retire_recovered_grant AFTER UPDATE OF state ON session_inputs
WHEN NEW.state = 'persisted' AND NEW.kind = 'approval' BEGIN
    DELETE FROM session_grants WHERE session_id = NEW.session_id AND input_id = NEW.input_id AND turn_no IS NULL;
END;
