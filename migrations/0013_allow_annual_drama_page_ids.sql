-- SQLite cannot drop a CHECK constraint in place. Rebuild the registry and its
-- referencing audit table in one migration, retaining both sets of IDs.
CREATE TABLE drama_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id TEXT NOT NULL UNIQUE CHECK (
    length(drama_id) BETWEEN 3 AND 120
    AND drama_id NOT GLOB '*[^a-z0-9-]*'
    AND drama_id NOT GLOB '-*' AND drama_id NOT GLOB '*-' AND drama_id NOT GLOB '*--*'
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

CREATE TABLE drama_change_log_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id TEXT NOT NULL REFERENCES drama_next(drama_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'delete', 'restore')),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  created_at TEXT NOT NULL,
  UNIQUE (drama_id, version)
);

INSERT INTO drama_next (id, drama_id, is_cdn, version, created_at, updated_at, deleted_at)
SELECT id, drama_id, is_cdn, version, created_at, updated_at, deleted_at FROM drama;

INSERT INTO drama_change_log_next (id, drama_id, operation, version, snapshot, created_at)
SELECT id, drama_id, operation, version, snapshot, created_at FROM drama_change_log;

-- Keep the high-water marks even if the highest assigned IDs were removed.
DELETE FROM sqlite_sequence WHERE name IN (
  SELECT name || '_next' FROM sqlite_sequence WHERE name IN ('drama', 'drama_change_log')
);
UPDATE sqlite_sequence SET name = name || '_next' WHERE name IN ('drama', 'drama_change_log');

DROP TABLE drama_change_log;
DROP TABLE drama;
ALTER TABLE drama_next RENAME TO drama;
ALTER TABLE drama_change_log_next RENAME TO drama_change_log;

CREATE INDEX idx_drama_deleted ON drama (deleted_at);
CREATE INDEX idx_drama_active_cdn ON drama (is_cdn) WHERE deleted_at IS NULL;

CREATE TRIGGER drama_immutable_ids
BEFORE UPDATE ON drama
WHEN NEW.id <> OLD.id OR NEW.drama_id <> OLD.drama_id
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PAGE_ID_IMMUTABLE');
END;
