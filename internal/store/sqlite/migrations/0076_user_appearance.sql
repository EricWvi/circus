-- Enum columns use the concrete values from auth.proto.
ALTER TABLE users ADD COLUMN theme INTEGER NOT NULL DEFAULT 1 CHECK (theme IN (1, 2, 3));
ALTER TABLE users ADD COLUMN language INTEGER NOT NULL DEFAULT 1 CHECK (language IN (1, 2, 3));
ALTER TABLE users ADD COLUMN code_font_family TEXT NOT NULL DEFAULT '' CHECK (length(code_font_family) <= 128);
ALTER TABLE users ADD COLUMN code_font_size INTEGER NOT NULL DEFAULT 14 CHECK (code_font_size BETWEEN 10 AND 24);
ALTER TABLE users ADD COLUMN ui_size INTEGER NOT NULL DEFAULT 2 CHECK (ui_size IN (1, 2, 3));
ALTER TABLE users ADD COLUMN content_size INTEGER NOT NULL DEFAULT 2 CHECK (content_size IN (1, 2, 3));
