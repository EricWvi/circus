-- Rebuild the session root with foreign keys temporarily disabled on the
-- migration connection. Dependent rows keep their original session IDs.
CREATE TEMP TABLE migrated_session_states AS
SELECT session_id, reason = 'TRANSCRIPT_FULL' AS read_only
FROM sessions WHERE state = 'stopped';

CREATE TABLE sessions_new (
    session_id          TEXT    PRIMARY KEY,
    user_id             TEXT    NOT NULL REFERENCES users (id),
    project_id          TEXT    NOT NULL REFERENCES projects (id),
    title               TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(title AS BLOB)) <= 1024),
    last_activity_at    INTEGER NOT NULL,
    claude_session_id   TEXT    NOT NULL UNIQUE,
    state               TEXT    NOT NULL CHECK (state IN ('idle', 'queued', 'running', 'read_only', 'broken')),
    default_device_id   TEXT    NOT NULL,
    model               TEXT,
    permission_mode     TEXT,
    pinned_worker_id    TEXT,
    turn_count          INTEGER NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
    last_turn_outcome   TEXT    CHECK (last_turn_outcome IN ('completed', 'interrupted', 'error', 'stopped')),
    -- The highest turn number the user asked to interrupt; 0 if never.
    interrupt_turn_no   INTEGER NOT NULL DEFAULT 0,
    -- The most recent turn was closed without its ENDED report (lease loss,
    -- or a successor's STARTED) and no turn has started since.
    previous_turn_interrupted INTEGER NOT NULL DEFAULT 0 CHECK (previous_turn_interrupted IN (0, 1)),
    -- The turn whose incomplete transcript made the session broken; 0 when
    -- not broken.
    broken_turn_no      INTEGER NOT NULL DEFAULT 0,
    -- A gap the user accepted (RecoverSession) and the model has not been
    -- told of: the turn that broke; 0 if none.
    transcript_gap_turn_no INTEGER NOT NULL DEFAULT 0,
    -- Usage totals over every ended turn; old turn rows are deleted.
    input_tokens        INTEGER NOT NULL DEFAULT 0,
    output_tokens       INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
    cache_create_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micro_usd      INTEGER NOT NULL DEFAULT 0,
    duration_ms         INTEGER NOT NULL DEFAULT 0,
    transcript_bytes    INTEGER NOT NULL DEFAULT 0 CHECK (transcript_bytes >= 0),
    view_bytes          INTEGER NOT NULL DEFAULT 0 CHECK (view_bytes >= 0),
    view_truncated      INTEGER NOT NULL DEFAULT 0 CHECK (view_truncated IN (0, 1)),
    last_event_seq      INTEGER NOT NULL DEFAULT 0,
    event_count         INTEGER NOT NULL DEFAULT 0 CHECK (event_count >= 0),
    -- PublishEvents batches: the last sequence consumed in event_batch_epoch,
    -- and the batches dropped for an invalid event.
    event_batch_epoch   INTEGER NOT NULL DEFAULT 0,
    event_batch_seq     INTEGER NOT NULL DEFAULT 0,
    dropped_event_batches INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    client_request_id   TEXT,
    location_index      INTEGER NOT NULL DEFAULT 0,
    workspace           INTEGER NOT NULL DEFAULT 0 CHECK (workspace IN (0, 1)),
    local               INTEGER NOT NULL DEFAULT 0 CHECK (local IN (0, 1)),
    pin_derived         INTEGER NOT NULL DEFAULT 0 CHECK (pin_derived IN (0, 1)),
    agent               TEXT NOT NULL DEFAULT 'claude_code' CHECK (agent IN ('claude_code')),
    effort              TEXT NOT NULL DEFAULT '' CHECK (effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max')),
    initial_model       TEXT NOT NULL DEFAULT '',
    initial_effort      TEXT NOT NULL DEFAULT '',
    deleting            INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1)),
    deletion_deadline   INTEGER,
    FOREIGN KEY (default_device_id, user_id) REFERENCES devices (id, user_id),
    FOREIGN KEY (pinned_worker_id, user_id) REFERENCES workers (id, user_id)
) STRICT;
INSERT INTO sessions_new (
    session_id, user_id, project_id, title, last_activity_at,
    claude_session_id, state, default_device_id, model, permission_mode,
    pinned_worker_id, turn_count, last_turn_outcome, interrupt_turn_no, previous_turn_interrupted,
    broken_turn_no, transcript_gap_turn_no, input_tokens, output_tokens, cache_read_tokens,
    cache_create_tokens, cost_micro_usd, duration_ms, transcript_bytes, view_bytes,
    view_truncated, last_event_seq, event_count, event_batch_epoch, event_batch_seq,
    dropped_event_batches, created_at, updated_at, client_request_id, location_index,
    workspace, local, pin_derived, agent, effort,
    initial_model, initial_effort)
SELECT
    session_id, user_id, project_id, title, last_activity_at,
    claude_session_id,
    CASE
        WHEN state = 'stopped' AND reason = 'TRANSCRIPT_FULL' THEN 'read_only'
        WHEN state = 'stopped' AND EXISTS (SELECT 1 FROM session_inputs i
            WHERE i.session_id = sessions.session_id AND i.state = 'pending' AND i.deferred = 0) THEN 'queued'
        WHEN state = 'stopped' THEN 'idle'
        ELSE state
    END,
    default_device_id, model, permission_mode,
    pinned_worker_id, turn_count, last_turn_outcome, interrupt_turn_no, previous_turn_interrupted,
    broken_turn_no, transcript_gap_turn_no, input_tokens, output_tokens, cache_read_tokens,
    cache_create_tokens, cost_micro_usd, duration_ms, transcript_bytes, view_bytes,
    view_truncated, last_event_seq, event_count, event_batch_epoch, event_batch_seq,
    dropped_event_batches, created_at, updated_at, client_request_id, location_index,
    workspace, local, pin_derived, agent, effort,
    initial_model, initial_effort
FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;

CREATE INDEX sessions_keyset ON sessions (last_activity_at DESC, session_id DESC);
CREATE INDEX sessions_user_keyset ON sessions (user_id, last_activity_at DESC, session_id DESC);
CREATE INDEX sessions_project_keyset ON sessions (project_id, last_activity_at DESC, session_id DESC);
CREATE INDEX sessions_queued ON sessions (created_at, session_id) WHERE state = 'queued';
CREATE INDEX sessions_deleting ON sessions (session_id) WHERE deleting = 1;
CREATE UNIQUE INDEX sessions_project_client_request_id
    ON sessions (project_id, client_request_id) WHERE client_request_id IS NOT NULL AND deleting = 0;

-- Move the inline project name constraint to a partial unique index.
CREATE TABLE projects_new (
    id                 TEXT    PRIMARY KEY,
    user_id            TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name               TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    name_key           TEXT    NOT NULL CHECK (length(name_key) = length(name)),
    repo_url           TEXT    CHECK (length(CAST(repo_url AS BLOB)) BETWEEN 1 AND 2048),
    last_used_location INTEGER NOT NULL DEFAULT 0 CHECK (last_used_location BETWEEN 0 AND 15),
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    ledger_enabled     INTEGER NOT NULL DEFAULT 0 CHECK (ledger_enabled IN (0, 1)),
    deleting           INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1))
) STRICT;
INSERT INTO projects_new (id, user_id, name, name_key, repo_url, last_used_location, created_at, updated_at, ledger_enabled)
SELECT id, user_id, name, name_key, repo_url, last_used_location, created_at, updated_at, ledger_enabled FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;
CREATE UNIQUE INDEX projects_live_name ON projects (user_id, name_key) WHERE deleting = 0;
CREATE INDEX projects_deleting ON projects (id) WHERE deleting = 1;

CREATE TABLE deleted_sessions (
    session_id TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    deleted_at INTEGER NOT NULL
) STRICT;
CREATE INDEX deleted_sessions_age ON deleted_sessions (deleted_at, session_id);

CREATE TABLE ledger_session_ref_removals (
    session_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE
) STRICT;
CREATE INDEX ledger_session_ref_removals_project ON ledger_session_ref_removals (project_id);


-- Keep event sequence numbers stable, including those stored by SendMessage.
-- A view can already have gaps where old events were evicted.
DELETE FROM session_events
WHERE kind = 'SESSION_STATE' AND session_id IN (
    SELECT session_id FROM migrated_session_states WHERE read_only IS NOT 1
);
UPDATE session_events
SET payload = CAST('{"state":"read_only","reason":"transcript_full"}' AS BLOB),
    payload_bytes = length('{"state":"read_only","reason":"transcript_full"}')
WHERE kind = 'SESSION_STATE' AND truncated = 0 AND session_id IN (
    SELECT session_id FROM migrated_session_states WHERE read_only = 1
);
UPDATE sessions
SET event_count = (SELECT COUNT(*) FROM session_events WHERE session_id = sessions.session_id),
    view_bytes = (SELECT COALESCE(SUM(length(payload)), 0) FROM session_events WHERE session_id = sessions.session_id)
WHERE session_id IN (SELECT session_id FROM migrated_session_states);
DROP TABLE migrated_session_states;
