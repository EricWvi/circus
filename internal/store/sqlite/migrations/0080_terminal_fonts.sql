ALTER TABLE users ADD COLUMN terminal_font_family TEXT NOT NULL DEFAULT '' CHECK (length(terminal_font_family) <= 128);
ALTER TABLE users ADD COLUMN terminal_font_size INTEGER NOT NULL DEFAULT 0 CHECK (terminal_font_size = 0 OR terminal_font_size BETWEEN 10 AND 24);
