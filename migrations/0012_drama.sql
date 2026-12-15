CREATE TABLE drama (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id TEXT NOT NULL UNIQUE CHECK (
    length(drama_id) BETWEEN 3 AND 120
    AND drama_id NOT GLOB '*[^a-z0-9-]*'
    AND drama_id NOT GLOB '-*' AND drama_id NOT GLOB '*-' AND drama_id NOT GLOB '*--*'
    AND drama_id NOT GLOB 'life-story-*'
    AND drama_id NOT IN ('contents', 'trailers', 'drama_contents', 'restore', 'search', 'statistics', 'check-duplicate')
  ),
  data_path TEXT GENERATED ALWAYS AS (
    json_object('th', '/drama/' || drama_id || '/th.json', 'en', '/drama/' || drama_id || '/en.json')
  ) VIRTUAL,
  is_cdn INTEGER NOT NULL DEFAULT 0 CHECK (is_cdn IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  CHECK (deleted_at IS NULL OR is_cdn = 0)
);

CREATE INDEX idx_drama_deleted ON drama (deleted_at);
CREATE INDEX idx_drama_active_cdn ON drama (is_cdn) WHERE deleted_at IS NULL;

CREATE TRIGGER drama_immutable_ids
BEFORE UPDATE ON drama
WHEN NEW.id <> OLD.id OR NEW.drama_id <> OLD.drama_id
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PAGE_ID_IMMUTABLE');
END;

CREATE TABLE drama_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id TEXT NOT NULL REFERENCES drama(drama_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'delete', 'restore')),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  created_at TEXT NOT NULL,
  UNIQUE (drama_id, version)
);
