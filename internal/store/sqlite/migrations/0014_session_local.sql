-- Local sessions run on their default device's machine.
ALTER TABLE sessions ADD COLUMN local INTEGER NOT NULL DEFAULT 0 CHECK (local IN (0, 1));
