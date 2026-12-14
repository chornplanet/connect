-- Chorn Planet People API schema.
--
-- The existing population rows keep their ids, people_id, gendercide, and JSON
-- payloads. New API-visible metadata is additive. SQLite cannot add a column
-- with a dynamic default, so timestamps use a constant default and are
-- backfilled for existing rows below.

ALTER TABLE population ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE population ADD COLUMN created_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';
ALTER TABLE population ADD COLUMN updated_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';
ALTER TABLE population ADD COLUMN deleted_at TEXT;

UPDATE population
SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE created_at = '1970-01-01T00:00:00.000Z';

-- Duplicate names are detected using the full localized name. The source data
-- already contains repeated individual nicknames and firstnames, but no
-- repeated full names.
CREATE UNIQUE INDEX idx_population_th_name_active
ON population (
  lower(trim(json_extract(th_info, '$.nickname'))) || ' ' ||
  lower(trim(json_extract(th_info, '$.firstname')))
)
WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX idx_population_en_name_active
ON population (
  lower(trim(json_extract(en_info, '$.nickname'))) || ' ' ||
  lower(trim(json_extract(en_info, '$.firstname')))
)
WHERE deleted_at IS NULL;

CREATE INDEX idx_population_role_active
ON population (role)
WHERE deleted_at IS NULL;

CREATE INDEX idx_population_en_gender_active
ON population (json_extract(en_info, '$.gender'))
WHERE deleted_at IS NULL;

CREATE INDEX idx_population_updated_at
ON population (updated_at);

CREATE INDEX idx_population_gendercide_prefix
ON population (substr(gendercide, 1, 1), CAST(substr(gendercide, 2) AS INTEGER));

CREATE TABLE change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  people_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete')),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  previous_snapshot TEXT CHECK (previous_snapshot IS NULL OR json_valid(previous_snapshot)),
  changed_fields TEXT CHECK (changed_fields IS NULL OR json_valid(changed_fields)),
  operation_id TEXT UNIQUE,
  source TEXT NOT NULL DEFAULT 'api' CHECK (source IN ('api', 'sync', 'migration')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_change_log_people_id
ON change_log (people_id, id);

CREATE INDEX idx_change_log_created_at
ON change_log (created_at);

CREATE TABLE sync_operations (
  operation_id TEXT PRIMARY KEY,
  people_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('upsert', 'delete')),
  status TEXT NOT NULL CHECK (status IN ('applied', 'conflict', 'not_found', 'validation_error')),
  version INTEGER,
  change_id INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_sync_operations_created_at
ON sync_operations (created_at);

-- Seed the change feed so a client starting at cursor 0 receives the complete
-- existing population as its initial snapshot.
INSERT INTO change_log (people_id, operation, version, snapshot, source, created_at)
SELECT
  people_id,
  'create',
  version,
  json_object(
    'id', id,
    'people_id', people_id,
    'gendercide', gendercide,
    'age', age,
    'is_web', json(CASE WHEN is_web = 1 THEN 'true' ELSE 'false' END),
    'is_warrior', json(CASE WHEN is_warrior = 1 THEN 'true' ELSE 'false' END),
    'is_multiverse', json(CASE WHEN is_multiverse = 1 THEN 'true' ELSE 'false' END),
    'role', role,
    'is_style', json(CASE WHEN is_style = 1 THEN 'true' ELSE 'false' END),
    'is_drama', json(CASE WHEN is_drama = 1 THEN 'true' ELSE 'false' END),
    'th_info', json(th_info),
    'en_info', json(en_info)
  ),
  'migration',
  created_at
FROM population
ORDER BY id;
