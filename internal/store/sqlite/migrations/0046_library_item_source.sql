-- Keep provenance even after the source session has been deleted.
ALTER TABLE library_items ADD COLUMN source_session_id TEXT NOT NULL DEFAULT '';
