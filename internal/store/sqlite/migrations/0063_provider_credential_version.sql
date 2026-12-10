ALTER TABLE providers ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 0;
UPDATE providers SET credential_version = updated_at;

ALTER TABLE session_leases RENAME COLUMN provider_updated_at TO provider_credential_version;
