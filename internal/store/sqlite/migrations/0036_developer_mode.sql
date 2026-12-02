ALTER TABLE users ADD COLUMN developer_mode INTEGER NOT NULL DEFAULT 0 CHECK (developer_mode IN (0, 1));
