-- When the user asked to stop a running background task
-- (StopBackgroundTask); NULL when never. The request lasts as long as the
-- row: the task's end (bgtasks_ended, or its loss notice persisted)
-- deletes both.
ALTER TABLE session_bgtasks ADD COLUMN stop_requested_at INTEGER;
