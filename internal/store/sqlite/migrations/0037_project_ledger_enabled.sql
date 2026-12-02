ALTER TABLE projects ADD COLUMN ledger_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ledger_enabled IN (0, 1));
UPDATE projects SET ledger_enabled = 1;
