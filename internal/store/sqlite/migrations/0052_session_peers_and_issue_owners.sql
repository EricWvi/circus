ALTER TABLE issues ADD COLUMN owner_id TEXT NOT NULL DEFAULT '';
ALTER TABLE issues ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';
UPDATE issues SET owner_id = author_id, owner_name = author_name;
DROP INDEX issues_open_by_author;
CREATE INDEX issues_open_by_owner ON issues (project_id, owner_id, number) WHERE closed_at = 0;

ALTER TABLE issue_comments ADD COLUMN kind INTEGER NOT NULL DEFAULT 1 CHECK (kind IN (1, 2));
ALTER TABLE issue_comments ADD COLUMN previous_owner_id TEXT NOT NULL DEFAULT '';
ALTER TABLE issue_comments ADD COLUMN previous_owner_name TEXT NOT NULL DEFAULT '';
ALTER TABLE issue_comments ADD COLUMN new_owner_id TEXT NOT NULL DEFAULT '';
ALTER TABLE issue_comments ADD COLUMN new_owner_name TEXT NOT NULL DEFAULT '';
DROP INDEX issue_comments_by_project_sequence;
CREATE INDEX issue_comments_by_project_sequence ON issue_comments (project_id, sequence DESC) WHERE kind = 1;
DROP INDEX issue_comments_by_author;
CREATE INDEX issue_comments_by_author ON issue_comments (project_id, number, author_id, sequence DESC) WHERE kind = 1;

ALTER TABLE sessions ADD COLUMN peer_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (peer_turn_count >= 0);

-- Peer notes need room for the sender and the enclosing notification.
CREATE TABLE session_inputs_new (
    input_id      TEXT    PRIMARY KEY,
    session_id    TEXT    NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    client_msg_id TEXT    NOT NULL,
    kind          TEXT    NOT NULL CHECK (kind IN ('user', 'approval', 'note', 'answer')),
    text          TEXT,
    priority      TEXT    NOT NULL CHECK (priority IN ('normal', 'now')),
    state         TEXT    NOT NULL CHECK (state IN ('pending', 'taken', 'persisted')),
    taken_epoch   INTEGER,
    created_at    INTEGER NOT NULL,
    taken_at      INTEGER,
    persisted_at  INTEGER,
    event_seq     INTEGER NOT NULL DEFAULT 0 CHECK (event_seq >= 0),
    note          TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(note AS BLOB)) <= 64),
    deferred      INTEGER NOT NULL DEFAULT 0 CHECK (deferred IN (0, 1)),
    model         TEXT,
    effort        TEXT,
    pending_model TEXT,
    pending_effort TEXT,
    UNIQUE (session_id, client_msg_id),
    CHECK (state <> 'taken' OR taken_epoch IS NOT NULL),
    CHECK (state <> 'pending' OR taken_epoch IS NULL),
    CHECK ((state = 'persisted') = (persisted_at IS NOT NULL)),
    -- The text is dropped once the transcript holds it.
    CHECK ((state = 'persisted') = (text IS NULL)),
    CHECK ((kind = 'note') = (note <> '')),
    CHECK (length(CAST(text AS BLOB)) <= CASE WHEN note = 'peer_message' THEN 263168 ELSE 262144 END)
) STRICT;
INSERT INTO session_inputs_new (input_id, session_id, client_msg_id, kind, text, priority, state, taken_epoch,
    created_at, taken_at, persisted_at, event_seq, note, deferred, model, effort, pending_model, pending_effort)
SELECT input_id, session_id, client_msg_id, kind, text, priority, state, taken_epoch,
    created_at, taken_at, persisted_at, event_seq, note, deferred, model, effort, pending_model, pending_effort FROM session_inputs;
DROP TABLE session_inputs;
ALTER TABLE session_inputs_new RENAME TO session_inputs;
CREATE INDEX session_inputs_open ON session_inputs (session_id, created_at, input_id) WHERE state <> 'persisted';
CREATE INDEX session_inputs_persisted ON session_inputs (session_id, persisted_at, input_id) WHERE state = 'persisted';
