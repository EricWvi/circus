-- Retain the order of each delivery and distinguish batches taken in the
-- same millisecond. Zero identifies inputs taken before this migration.
ALTER TABLE session_inputs ADD COLUMN take_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_inputs ADD COLUMN take_batch INTEGER NOT NULL DEFAULT 0;

CREATE INDEX session_inputs_delivery_order ON session_inputs (session_id, take_order)
    WHERE take_order > 0;
