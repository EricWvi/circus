ALTER TABLE projects ADD COLUMN auto_memory INTEGER CHECK (auto_memory IN (0, 1));

ALTER TABLE ledger_changesets ADD COLUMN kind INTEGER NOT NULL DEFAULT 1 CHECK (kind IN (1, 2));
ALTER TABLE ledger_changesets ADD COLUMN conflict_files TEXT NOT NULL DEFAULT '[]';
DROP INDEX ledger_changesets_session_open;
CREATE UNIQUE INDEX ledger_changesets_session_open ON ledger_changesets (session_id, kind)
    WHERE session_id <> '' AND state = 'open';
CREATE INDEX ledger_changesets_kind_list ON ledger_changesets (project_id, kind, created_at, id);
CREATE INDEX ledger_changesets_kind_state ON ledger_changesets (project_id, kind, state, created_at, id);
DROP INDEX ledger_changesets_repair;
CREATE INDEX ledger_changesets_repair ON ledger_changesets (project_id, kind, id)
    WHERE (state = 'open' AND merge_commit <> '') OR archived = 0;

-- Old device snapshots have no locator. Keep their changesets and Git refs.
DROP TABLE session_ledgers;
DROP TABLE ledger_snapshot_removals;

CREATE TABLE session_ledgers (
    session_id        TEXT    NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    kind              INTEGER NOT NULL CHECK (kind IN (1, 2)),
    work_root         TEXT    NOT NULL DEFAULT '',
    session_name      TEXT    NOT NULL DEFAULT '',
    user_id           TEXT    NOT NULL,
    project_id        TEXT    NOT NULL,
    device_id         TEXT    NOT NULL,
    state             TEXT    NOT NULL CHECK (state IN ('pending', 'preparing', 'ready', 'failed')),
    path              TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(path AS BLOB)) <= 4160),
    error_code        INTEGER NOT NULL DEFAULT 0 CHECK (error_code >= 0),
    error_detail      TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(error_detail AS BLOB)) <= 1024),
    -- The commit the snapshot's manifest holds ('' for an empty ledger),
    -- and the base of the session's next changeset. They differ only when
    -- a rebase kept changes the agent made after the merge it applied.
    base_commit       TEXT    NOT NULL DEFAULT '',
    view_commit       TEXT    NOT NULL DEFAULT '',
    collected_at      INTEGER NOT NULL DEFAULT 0,
    -- The latest turn end that no successful collection has seen yet; 0
    -- when none.
    due_at            INTEGER NOT NULL DEFAULT 0 CHECK (due_at >= 0),
    -- The last collection's complete change set relative to base_commit
    -- (JSON: path, sha256 or deleted), its problems and warnings (JSON,
    -- bounded) and counts.
    known             TEXT    NOT NULL DEFAULT '[]',
    problems          TEXT    NOT NULL DEFAULT '[]',
    warnings          TEXT    NOT NULL DEFAULT '[]',
    change_count      INTEGER NOT NULL DEFAULT 0 CHECK (change_count >= 0),
    problem_count     INTEGER NOT NULL DEFAULT 0 CHECK (problem_count >= 0),
    -- Hash of the last problem set the agent was told of; '' when none.
    noted_hash        TEXT    NOT NULL DEFAULT '',
    -- Work the snapshot owes after a merge ('rebase') or a discard
    -- ('reset') of the changeset named, with the discard's reason.
    pending           TEXT    NOT NULL DEFAULT '' CHECK (pending IN ('', 'rebase', 'reset')),
    pending_changeset TEXT    NOT NULL DEFAULT '',
    pending_reason    TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(pending_reason AS BLOB)) <= 1024),
    -- The base commit of the last rebase sent whose outcome is not known:
    -- the device's manifest may record it.
    rebase_target     TEXT    NOT NULL DEFAULT '',
    attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    retry_at          INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    CHECK ((pending = '') = (pending_changeset = '')),
    CHECK (state = 'ready' OR path = ''),
    PRIMARY KEY (session_id, kind),
    FOREIGN KEY (device_id, user_id) REFERENCES devices (id, user_id)
) STRICT;

-- Rows with work: preparation, a due collection, a rebase or a reset.
CREATE INDEX session_ledgers_work ON session_ledgers (kind, device_id, session_id)
    WHERE state IN ('pending', 'preparing') OR (state = 'ready' AND (due_at > 0 OR pending <> ''));

-- Snapshots of deleted sessions still to remove from their devices.
CREATE TABLE ledger_snapshot_removals (
    session_id TEXT    NOT NULL,
    kind       INTEGER NOT NULL CHECK (kind IN (1, 2)),
    work_root  TEXT    NOT NULL,
    session_name TEXT  NOT NULL,
    user_id    TEXT    NOT NULL,
    device_id  TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, kind)
) STRICT;
CREATE INDEX ledger_snapshot_removals_device ON ledger_snapshot_removals (kind, device_id, session_id);
CREATE INDEX ledger_snapshot_removals_age ON ledger_snapshot_removals (created_at);

ALTER TABLE ledger_session_ref_removals RENAME TO old_ledger_session_ref_removals;
CREATE TABLE ledger_session_ref_removals (
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    kind INTEGER NOT NULL CHECK (kind IN (1, 2)),
    PRIMARY KEY (session_id, kind)
) STRICT;
INSERT INTO ledger_session_ref_removals SELECT session_id, project_id, 1 FROM old_ledger_session_ref_removals;
DROP TABLE old_ledger_session_ref_removals;
CREATE INDEX ledger_session_ref_removals_project ON ledger_session_ref_removals (project_id);

-- These are assigned to the current lease and refreshed before a CLI start.
ALTER TABLE session_leases ADD COLUMN ledger_path TEXT NOT NULL DEFAULT '';
ALTER TABLE session_leases ADD COLUMN memory_path TEXT NOT NULL DEFAULT '';
