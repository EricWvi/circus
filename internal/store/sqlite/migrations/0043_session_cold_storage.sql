ALTER TABLE sessions ADD COLUMN storage_stage TEXT NOT NULL DEFAULT 'active'
    CHECK (storage_stage IN ('active', 'packed', 'cleared'));
ALTER TABLE sessions ADD COLUMN transcript_pack TEXT NOT NULL DEFAULT ''
    CHECK ((storage_stage = 'active' AND transcript_pack = '') OR
           (storage_stage <> 'active' AND length(transcript_pack) = 64));
ALTER TABLE sessions ADD COLUMN cold_pruning INTEGER NOT NULL DEFAULT 0 CHECK (cold_pruning IN (0, 1));
ALTER TABLE sessions ADD COLUMN cold_restoring INTEGER NOT NULL DEFAULT 0 CHECK (cold_restoring IN (0, 1));
ALTER TABLE sessions ADD COLUMN cold_corrupt INTEGER NOT NULL DEFAULT 0 CHECK (cold_corrupt IN (0, 1));
ALTER TABLE sessions ADD COLUMN restore_after INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN restore_delay INTEGER NOT NULL DEFAULT 0;

CREATE INDEX sessions_cold_candidates ON sessions (storage_stage, last_activity_at, session_id)
    WHERE deleting = 0 AND state NOT IN ('running', 'queued') AND cold_corrupt = 0;
CREATE INDEX sessions_restore_due ON sessions (last_activity_at, session_id, restore_after)
    WHERE storage_stage <> 'active' AND state = 'queued' AND deleting = 0;
CREATE INDEX sessions_cold_pruning ON sessions (session_id)
    WHERE (cold_pruning = 1 OR (cold_restoring = 1 AND state <> 'queued')) AND deleting = 0;

CREATE TABLE cold_storage_job (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    finished_at INTEGER NOT NULL,
    in_progress INTEGER NOT NULL CHECK (in_progress IN (0, 1))
) STRICT;

-- Job notices can become pending without a user request. Queue a cold
-- session in the write that creates the pending notice, even if the
-- post-commit scheduler wake is lost. Either side of the join may arrive first.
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
