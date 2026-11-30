-- A provider's credential is an API endpoint (base URL, scheme, key, alias
-- models) or a Claude subscription's OAuth token, sealed in secrets like
-- the key, its last four characters in key_last4. An OAuth token provider
-- has no scheme: the column is rebuilt so that an API endpoint's scheme is
-- x_api_key or bearer and an OAuth token's is ''.
ALTER TABLE providers ADD COLUMN credential TEXT NOT NULL DEFAULT 'api' CHECK (credential IN ('api', 'oauth'));
ALTER TABLE providers ADD COLUMN api_scheme TEXT NOT NULL DEFAULT 'x_api_key'
    CHECK ((credential = 'api' AND api_scheme IN ('x_api_key', 'bearer')) OR (credential = 'oauth' AND api_scheme = ''));
UPDATE providers SET api_scheme = scheme;
ALTER TABLE providers DROP COLUMN scheme;
ALTER TABLE providers RENAME COLUMN api_scheme TO scheme;

-- What CLIs running with the provider last reported: the usage windows
-- (JSON of store.ProviderUsage, NULL until reported), and what its model
-- values resolved to (JSON array of store.ResolvedModel) with the time of
-- that report (0 until then). Not part of the provider's version.
ALTER TABLE providers ADD COLUMN usage TEXT CHECK (length(CAST(usage AS BLOB)) <= 65536);
ALTER TABLE providers ADD COLUMN resolved_models TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(resolved_models AS BLOB)) <= 65536);
ALTER TABLE providers ADD COLUMN resolved_at INTEGER NOT NULL DEFAULT 0;
