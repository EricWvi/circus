-- Preserve the merge origin and rebase edit status through recovery.
ALTER TABLE ledger_changesets ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0, 1));
ALTER TABLE session_ledgers ADD COLUMN rebase_had_edits INTEGER NOT NULL DEFAULT 0 CHECK (rebase_had_edits IN (0, 1));
