ALTER TABLE providers DROP COLUMN resolved_models;
ALTER TABLE providers DROP COLUMN resolved_at;
ALTER TABLE providers DROP COLUMN codex_catalog;
ALTER TABLE providers DROP COLUMN codex_catalog_at;

CREATE TABLE worker_provider_models (
    worker_id           TEXT    NOT NULL REFERENCES workers (id) ON DELETE CASCADE,
    provider_id         TEXT    NOT NULL REFERENCES providers (id) ON DELETE CASCADE,
    provider_updated_at INTEGER NOT NULL,
    agent_version       TEXT    NOT NULL CHECK (length(CAST(agent_version AS BLOB)) <= 64),
    models_json         TEXT    NOT NULL,
    reported_at         INTEGER NOT NULL,
    PRIMARY KEY (worker_id, provider_id)
) STRICT;

CREATE INDEX worker_provider_models_provider
    ON worker_provider_models (provider_id, provider_updated_at, worker_id);

CREATE TRIGGER worker_provider_models_delete_worker AFTER UPDATE OF deleted_at ON workers
WHEN NEW.deleted_at IS NOT NULL
BEGIN
    DELETE FROM worker_provider_models WHERE worker_id = NEW.id;
END;
