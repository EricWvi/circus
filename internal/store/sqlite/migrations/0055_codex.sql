-- Expand provider and agent kinds while preserving existing rows and indexes.

CREATE TABLE providers_new (
    id           TEXT    PRIMARY KEY,
    user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name         TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    name_key     TEXT    NOT NULL CHECK (length(name_key) = length(name)),
    kind         TEXT    NOT NULL CHECK (kind IN ('claude_code', 'codex')),
    base_url     TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(base_url AS BLOB)) <= 2048),
    opus_model   TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(opus_model AS BLOB)) <= 256),
    sonnet_model TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(sonnet_model AS BLOB)) <= 256),
    haiku_model  TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(haiku_model AS BLOB)) <= 256),
    max_sessions INTEGER NOT NULL DEFAULT 0 CHECK (max_sessions BETWEEN 0 AND 1024),
    -- Nonce, ciphertext and tag of the key and every variable value.
    secrets      BLOB    NOT NULL CHECK (length(secrets) <= 421888),
    key_last4    TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(key_last4 AS BLOB)) <= 16),
    env_names    TEXT    NOT NULL DEFAULT '[]',
    env_last4    TEXT    NOT NULL DEFAULT '[]',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    fable_model TEXT NOT NULL DEFAULT ''
    CHECK (length(CAST(fable_model AS BLOB)) <= 256),
    credential TEXT NOT NULL DEFAULT 'api' CHECK (credential IN ('api', 'oauth', 'codex_api_key', 'codex_chatgpt')),
    scheme TEXT NOT NULL DEFAULT 'x_api_key'
    CHECK ((credential = 'api' AND scheme IN ('x_api_key', 'bearer')) OR (credential <> 'api' AND scheme = '')),
    usage TEXT CHECK (length(CAST(usage AS BLOB)) <= 65536),
    resolved_models TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(resolved_models AS BLOB)) <= 65536),
    resolved_at INTEGER NOT NULL DEFAULT 0,
    codex_worker_id TEXT NOT NULL DEFAULT '',
    codex_catalog TEXT,
    codex_catalog_at INTEGER NOT NULL DEFAULT 0,
    codex_account TEXT,
    codex_account_conn_id TEXT NOT NULL DEFAULT '',
    UNIQUE (user_id, name_key),
    CHECK ((kind = 'codex') = (credential IN ('codex_api_key', 'codex_chatgpt'))),
    CHECK ((credential = 'codex_chatgpt') = (codex_worker_id <> '')),
    CHECK ((credential = 'codex_chatgpt') = (length(secrets) = 0))
) STRICT;

INSERT INTO providers_new (
    id, user_id, name, name_key, kind, base_url, opus_model, sonnet_model, haiku_model, max_sessions, secrets,
    key_last4, env_names, env_last4, created_at, updated_at, fable_model, credential, scheme, usage,
    resolved_models, resolved_at
)
SELECT
    id, user_id, name, name_key, kind, base_url, opus_model, sonnet_model, haiku_model, max_sessions, secrets,
    key_last4, env_names, env_last4, created_at, updated_at, fable_model, credential, scheme, usage,
    resolved_models, resolved_at
FROM providers;
DROP TABLE providers;
ALTER TABLE providers_new RENAME TO providers;

CREATE TABLE worker_agents_new (
    worker_id         TEXT    NOT NULL REFERENCES workers (id),
    agent             TEXT    NOT NULL CHECK (agent IN ('claude_code', 'codex')),
    state             TEXT    CHECK (state IN ('not_installed', 'installing', 'installed', 'outdated', 'failed', 'uninstalling')),
    installed_version TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(installed_version AS BLOB)) <= 64),
    target_version    TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(target_version AS BLOB)) <= 64),
    error             TEXT    NOT NULL DEFAULT '' CHECK (length(CAST(error AS BLOB)) <= 1024),
    downloaded_bytes  INTEGER NOT NULL DEFAULT 0 CHECK (downloaded_bytes >= 0),
    total_bytes       INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
    reported_at       INTEGER,
    wanted            INTEGER CHECK (wanted IN (0, 1)),
    wanted_version    TEXT    CHECK (length(CAST(wanted_version AS BLOB)) <= 64),
    -- Counts the user's install requests for the agent (SetWorkerAgent),
    -- so the worker can tell a new request from the same wish sent again.
    wanted_attempt    INTEGER NOT NULL DEFAULT 0 CHECK (wanted_attempt >= 0),
    provider_id TEXT REFERENCES providers (id) ON DELETE SET NULL,
    CHECK ((state IS NULL) = (reported_at IS NULL)),
    CHECK ((wanted IS 1) = (wanted_version IS NOT NULL)),
    PRIMARY KEY (worker_id, agent)
) STRICT;

INSERT INTO worker_agents_new (
    worker_id, agent, state, installed_version, target_version, error, downloaded_bytes, total_bytes,
    reported_at, wanted, wanted_version, wanted_attempt, provider_id
)
SELECT
    worker_id, agent, state, installed_version, target_version, error, downloaded_bytes, total_bytes,
    reported_at, wanted, wanted_version, wanted_attempt, provider_id
FROM worker_agents;
DROP TABLE worker_agents;
ALTER TABLE worker_agents_new RENAME TO worker_agents;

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
    agent               TEXT NOT NULL DEFAULT 'claude_code' CHECK (agent IN ('claude_code', 'codex')),
    effort              TEXT NOT NULL DEFAULT '' CHECK (effort IN ('', 'low', 'medium', 'high', 'xhigh', 'max', 'none', 'minimal', 'ultra')),
    initial_model       TEXT NOT NULL DEFAULT '',
    initial_effort      TEXT NOT NULL DEFAULT '',
    deleting            INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1)),
    deletion_deadline   INTEGER,
    archived_at INTEGER NOT NULL DEFAULT 0,
    unarchived_at INTEGER NOT NULL DEFAULT 0,
    storage_stage TEXT NOT NULL DEFAULT 'active'
    CHECK (storage_stage IN ('active', 'packed', 'cleared')),
    transcript_pack TEXT NOT NULL DEFAULT ''
    CHECK ((storage_stage = 'active' AND transcript_pack = '') OR
           (storage_stage <> 'active' AND length(transcript_pack) = 64)),
    cold_pruning INTEGER NOT NULL DEFAULT 0 CHECK (cold_pruning IN (0, 1)),
    cold_restoring INTEGER NOT NULL DEFAULT 0 CHECK (cold_restoring IN (0, 1)),
    cold_corrupt INTEGER NOT NULL DEFAULT 0 CHECK (cold_corrupt IN (0, 1)),
    restore_after INTEGER NOT NULL DEFAULT 0,
    restore_delay INTEGER NOT NULL DEFAULT 0,
    cold_daily_retry_at INTEGER NOT NULL DEFAULT 0
    CHECK (cold_daily_retry_at >= 0),
    unread INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
    read_seq INTEGER NOT NULL DEFAULT 0,
    keepalive INTEGER NOT NULL DEFAULT 0,
    cache_expires_at INTEGER NOT NULL DEFAULT 0,
    cache_ttl TEXT NOT NULL DEFAULT '',
    cache_prefix_stable INTEGER NOT NULL DEFAULT 0,
    cache_context_tokens TEXT NOT NULL DEFAULT '0',
    cache_provider_id TEXT NOT NULL DEFAULT '',
    keepalive_state TEXT NOT NULL DEFAULT '',
    keepalive_stop TEXT NOT NULL DEFAULT '',
    keepalive_next_at INTEGER NOT NULL DEFAULT 0,
    keepalive_until INTEGER NOT NULL DEFAULT 0,
    keepalive_on_at INTEGER NOT NULL DEFAULT 0,
    cache_turn_ended_at INTEGER NOT NULL DEFAULT 0,
    keepalive_check_at INTEGER NOT NULL DEFAULT 0,
    keepalive_eager INTEGER NOT NULL DEFAULT 0,
    keepalive_reported_epoch INTEGER NOT NULL DEFAULT 0,
    keepalive_had_worker INTEGER NOT NULL DEFAULT 0,
    keepalive_attempt_id TEXT NOT NULL DEFAULT '',
    keepalive_attempt_epoch INTEGER NOT NULL DEFAULT 0,
    keepalive_attempt_conn TEXT NOT NULL DEFAULT '',
    keepalive_attempt_at INTEGER NOT NULL DEFAULT 0,
    keepalive_attempt_ttl TEXT NOT NULL DEFAULT '',
    keepalive_attempt_context TEXT NOT NULL DEFAULT '0',
    keepalive_attempt_obsolete INTEGER NOT NULL DEFAULT 0,
    cache_started_at INTEGER NOT NULL DEFAULT 0,
    cache_model TEXT NOT NULL DEFAULT '',
    keepalive_attempt_count INTEGER NOT NULL DEFAULT 0,
    keepalive_retry_at INTEGER NOT NULL DEFAULT 0,
    keepalive_attempt_deadline INTEGER NOT NULL DEFAULT 0,
    keepalive_cancel_pending INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT REFERENCES sessions(session_id),
    agent_provider_id TEXT NOT NULL DEFAULT '',
    agent_path TEXT NOT NULL DEFAULT '',
    agent_branch TEXT NOT NULL DEFAULT '',
    agent_base_commit TEXT NOT NULL DEFAULT '',
    agent_shared_directory INTEGER NOT NULL DEFAULT 0,
    agent_preparing INTEGER NOT NULL DEFAULT 0,
    agent_shutdown_at INTEGER NOT NULL DEFAULT 0,
    agent_silent_turn INTEGER NOT NULL DEFAULT 0,
    agent_turn_result TEXT NOT NULL DEFAULT '',
    agent_turn_error TEXT NOT NULL DEFAULT '',
    start_directory TEXT NOT NULL DEFAULT '',
    peer_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (peer_turn_count >= 0),
    fast INTEGER NOT NULL DEFAULT 0,
    agent_fast_state INTEGER,
    agent_fast_reason TEXT,
    codex_thread_id TEXT NOT NULL DEFAULT '' CHECK (length(CAST(codex_thread_id AS BLOB)) <= 128),
    codex_thread_lost INTEGER NOT NULL DEFAULT 0 CHECK (codex_thread_lost IN (0, 1)),
    FOREIGN KEY (default_device_id, user_id) REFERENCES devices (id, user_id),
    FOREIGN KEY (pinned_worker_id, user_id) REFERENCES workers (id, user_id)
) STRICT;

INSERT INTO sessions_new (
    session_id, user_id, project_id, title, last_activity_at, claude_session_id, state, default_device_id,
    model, permission_mode, pinned_worker_id, turn_count, last_turn_outcome, interrupt_turn_no,
    previous_turn_interrupted, broken_turn_no, transcript_gap_turn_no, input_tokens, output_tokens,
    cache_read_tokens, cache_create_tokens, cost_micro_usd, duration_ms, transcript_bytes, view_bytes,
    view_truncated, last_event_seq, event_count, event_batch_epoch, event_batch_seq, dropped_event_batches,
    created_at, updated_at, client_request_id, location_index, workspace, local, pin_derived, agent, effort,
    initial_model, initial_effort, deleting, deletion_deadline, archived_at, unarchived_at, storage_stage,
    transcript_pack, cold_pruning, cold_restoring, cold_corrupt, restore_after, restore_delay,
    cold_daily_retry_at, unread, read_seq, keepalive, cache_expires_at, cache_ttl, cache_prefix_stable,
    cache_context_tokens, cache_provider_id, keepalive_state, keepalive_stop, keepalive_next_at,
    keepalive_until, keepalive_on_at, cache_turn_ended_at, keepalive_check_at, keepalive_eager,
    keepalive_reported_epoch, keepalive_had_worker, keepalive_attempt_id, keepalive_attempt_epoch,
    keepalive_attempt_conn, keepalive_attempt_at, keepalive_attempt_ttl, keepalive_attempt_context,
    keepalive_attempt_obsolete, cache_started_at, cache_model, keepalive_attempt_count, keepalive_retry_at,
    keepalive_attempt_deadline, keepalive_cancel_pending, name, parent_session_id, agent_provider_id,
    agent_path, agent_branch, agent_base_commit, agent_shared_directory, agent_preparing, agent_shutdown_at,
    agent_silent_turn, agent_turn_result, agent_turn_error, start_directory, peer_turn_count, fast,
    agent_fast_state, agent_fast_reason
)
SELECT
    session_id, user_id, project_id, title, last_activity_at, claude_session_id, state, default_device_id,
    model, permission_mode, pinned_worker_id, turn_count, last_turn_outcome, interrupt_turn_no,
    previous_turn_interrupted, broken_turn_no, transcript_gap_turn_no, input_tokens, output_tokens,
    cache_read_tokens, cache_create_tokens, cost_micro_usd, duration_ms, transcript_bytes, view_bytes,
    view_truncated, last_event_seq, event_count, event_batch_epoch, event_batch_seq, dropped_event_batches,
    created_at, updated_at, client_request_id, location_index, workspace, local, pin_derived, agent, effort,
    initial_model, initial_effort, deleting, deletion_deadline, archived_at, unarchived_at, storage_stage,
    transcript_pack, cold_pruning, cold_restoring, cold_corrupt, restore_after, restore_delay,
    cold_daily_retry_at, unread, read_seq, keepalive, cache_expires_at, cache_ttl, cache_prefix_stable,
    cache_context_tokens, cache_provider_id, keepalive_state, keepalive_stop, keepalive_next_at,
    keepalive_until, keepalive_on_at, cache_turn_ended_at, keepalive_check_at, keepalive_eager,
    keepalive_reported_epoch, keepalive_had_worker, keepalive_attempt_id, keepalive_attempt_epoch,
    keepalive_attempt_conn, keepalive_attempt_at, keepalive_attempt_ttl, keepalive_attempt_context,
    keepalive_attempt_obsolete, cache_started_at, cache_model, keepalive_attempt_count, keepalive_retry_at,
    keepalive_attempt_deadline, keepalive_cancel_pending, name, parent_session_id, agent_provider_id,
    agent_path, agent_branch, agent_base_commit, agent_shared_directory, agent_preparing, agent_shutdown_at,
    agent_silent_turn, agent_turn_result, agent_turn_error, start_directory, peer_turn_count, fast,
    agent_fast_state, agent_fast_reason
FROM sessions;
DROP TRIGGER cold_job_insert;
DROP TRIGGER cold_job_end;
DROP TRIGGER cold_job_register;
DROP TRIGGER cold_job_reregister;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;

CREATE INDEX sessions_keyset ON sessions (last_activity_at DESC, session_id DESC);

CREATE INDEX sessions_user_keyset ON sessions (user_id, last_activity_at DESC, session_id DESC);

CREATE INDEX sessions_project_keyset ON sessions (project_id, last_activity_at DESC, session_id DESC);

CREATE INDEX sessions_queued ON sessions (created_at, session_id) WHERE state = 'queued';

CREATE INDEX sessions_deleting ON sessions (session_id) WHERE deleting = 1;

CREATE UNIQUE INDEX sessions_project_client_request_id
    ON sessions (project_id, client_request_id) WHERE client_request_id IS NOT NULL AND deleting = 0;

CREATE INDEX sessions_project_unarchived_keyset
    ON sessions (project_id, last_activity_at DESC, session_id DESC) WHERE archived_at = 0;

CREATE INDEX sessions_user_unarchived_keyset
    ON sessions (user_id, last_activity_at DESC, session_id DESC) WHERE archived_at = 0;

CREATE INDEX sessions_storage_page ON sessions (user_id, transcript_bytes DESC, session_id DESC)
    WHERE deleting = 0;

CREATE INDEX sessions_cold_candidates ON sessions (storage_stage, last_activity_at, session_id)
    WHERE deleting = 0 AND state NOT IN ('running', 'queued') AND cold_corrupt = 0;

CREATE INDEX sessions_restore_due ON sessions (last_activity_at, session_id, restore_after)
    WHERE storage_stage <> 'active' AND state = 'queued' AND deleting = 0;

CREATE INDEX sessions_cold_pruning ON sessions (session_id)
    WHERE (cold_pruning = 1 OR (cold_restoring = 1 AND state <> 'queued')) AND deleting = 0;

CREATE INDEX session_keepalive_due ON sessions(keepalive_check_at, session_id) WHERE keepalive_check_at <> 0;

CREATE INDEX sessions_parent_activity ON sessions (parent_session_id, last_activity_at DESC, session_id DESC)
    WHERE parent_session_id IS NOT NULL;

CREATE INDEX sessions_agent_preparing ON sessions (last_activity_at, session_id)
    WHERE agent_preparing = 1 AND deleting = 0;

CREATE INDEX sessions_project_agent_name ON sessions (project_id, name)
    WHERE parent_session_id IS NOT NULL AND deleting = 0;

CREATE TRIGGER cold_job_insert AFTER INSERT ON jobs WHEN NEW.state <> 'running'
BEGIN
    UPDATE sessions SET state = 'queued', updated_at = max(updated_at, COALESCE(NEW.updated_at, updated_at))
    WHERE state = 'idle' AND storage_stage <> 'active' AND deleting = 0 AND user_id = NEW.user_id
      AND session_id = (SELECT session_id FROM session_jobs WHERE notice = 'no'
          AND (device_id, boot_id, job_id) = (NEW.device_id, NEW.boot_id, NEW.job_id));
END;

CREATE TRIGGER cold_job_end AFTER UPDATE OF state ON jobs WHEN OLD.state = 'running' AND NEW.state <> 'running'
BEGIN
    UPDATE sessions SET state = 'queued', updated_at = max(updated_at, COALESCE(NEW.updated_at, updated_at))
    WHERE state = 'idle' AND storage_stage <> 'active' AND deleting = 0 AND user_id = NEW.user_id
      AND session_id = (SELECT session_id FROM session_jobs WHERE notice = 'no'
          AND (device_id, boot_id, job_id) = (NEW.device_id, NEW.boot_id, NEW.job_id));
END;

CREATE TRIGGER cold_job_register AFTER INSERT ON session_jobs WHEN NEW.notice = 'no'
BEGIN
    UPDATE sessions SET state = 'queued', updated_at = max(updated_at, NEW.created_at)
    WHERE state = 'idle' AND storage_stage <> 'active' AND deleting = 0 AND session_id = NEW.session_id
      AND EXISTS (SELECT 1 FROM jobs WHERE state <> 'running' AND user_id = sessions.user_id
          AND (device_id, boot_id, job_id) = (NEW.device_id, NEW.boot_id, NEW.job_id));
END;

CREATE TRIGGER cold_job_reregister AFTER UPDATE OF job_id ON session_jobs WHEN NEW.notice = 'no' AND NEW.job_id <> OLD.job_id
BEGIN
    UPDATE sessions SET state = 'queued', updated_at = max(updated_at, NEW.created_at)
    WHERE state = 'idle' AND storage_stage <> 'active' AND deleting = 0 AND session_id = NEW.session_id
      AND EXISTS (SELECT 1 FROM jobs WHERE state <> 'running' AND user_id = sessions.user_id
          AND (device_id, boot_id, job_id) = (NEW.device_id, NEW.boot_id, NEW.job_id));
END;
