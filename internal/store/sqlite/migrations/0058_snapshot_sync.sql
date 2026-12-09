ALTER TABLE session_ledgers DROP COLUMN rebase_target;
ALTER TABLE session_ledgers DROP COLUMN rebase_had_edits;
ALTER TABLE ledger_versions ADD COLUMN session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_ledgers ADD COLUMN sync_requested INTEGER NOT NULL DEFAULT 0 CHECK (sync_requested IN (0, 1));
ALTER TABLE session_ledgers ADD COLUMN collection_current INTEGER NOT NULL DEFAULT 0 CHECK (collection_current IN (0, 1));
CREATE INDEX session_ledgers_project ON session_ledgers (project_id, kind, session_id) WHERE state = 'ready';
DROP INDEX session_ledgers_work;
CREATE INDEX session_ledgers_work ON session_ledgers (kind, device_id, session_id)
    WHERE state IN ('pending', 'preparing') OR (state = 'ready' AND (due_at > 0 OR pending <> '' OR sync_requested = 1));

CREATE TABLE snapshot_notes (
    input_id TEXT PRIMARY KEY REFERENCES session_inputs (input_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    kind INTEGER NOT NULL CHECK (kind IN (1, 2)),
    changes TEXT NOT NULL
) STRICT;
CREATE INDEX snapshot_notes_session ON snapshot_notes (session_id, kind);

CREATE TRIGGER snapshot_notes_delivered AFTER UPDATE OF state ON session_inputs
    WHEN NEW.state = 'persisted'
    BEGIN
        DELETE FROM snapshot_notes WHERE input_id = NEW.input_id;
    END;

CREATE TABLE snapshot_main_heads (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind INTEGER NOT NULL CHECK (kind IN (1, 2)),
    head TEXT NOT NULL,
    PRIMARY KEY (project_id, kind)
) STRICT;

CREATE TABLE snapshot_installations (
    session_id TEXT NOT NULL,
    kind INTEGER NOT NULL,
    dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1)),
    plan TEXT NOT NULL CHECK (length(CAST(plan AS BLOB)) BETWEEN 1 AND 67108864),
    PRIMARY KEY (session_id, kind),
    FOREIGN KEY (session_id, kind) REFERENCES session_ledgers(session_id, kind) ON DELETE CASCADE
) STRICT;
