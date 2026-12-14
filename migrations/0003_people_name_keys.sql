-- Add the new lookup keys without changing legacy writers until the cutover.
ALTER TABLE population ADD COLUMN th_name_key TEXT;
ALTER TABLE population ADD COLUMN en_name_key TEXT;
ALTER TABLE population ADD COLUMN name_key_version INTEGER;

CREATE UNIQUE INDEX idx_population_th_name_key_active
ON population(th_name_key) WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX idx_population_en_name_key_active
ON population(en_name_key) WHERE deleted_at IS NULL;

CREATE TABLE population_name_key_schema (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ready INTEGER NOT NULL CHECK (ready IN (0, 1))
);
INSERT INTO population_name_key_schema (id, ready) VALUES (1, 0);

-- After activation, old writers must not insert a row without keys or
-- increment an active row's version without maintaining its keys.
CREATE TRIGGER population_name_keys_on_insert
BEFORE INSERT ON population
WHEN (SELECT ready FROM population_name_key_schema WHERE id = 1) IS NOT 0
  AND NEW.deleted_at IS NULL
  AND (NEW.th_name_key IS NULL OR NEW.th_name_key = ''
       OR NEW.en_name_key IS NULL OR NEW.en_name_key = ''
       OR NEW.name_key_version IS NOT NEW.version)
BEGIN
  SELECT RAISE(ABORT, 'Active population rows require current normalized name keys');
END;

CREATE TRIGGER population_name_keys_on_update
BEFORE UPDATE ON population
WHEN (SELECT ready FROM population_name_key_schema WHERE id = 1) IS NOT 0
  AND NEW.deleted_at IS NULL
  AND (NEW.th_name_key IS NULL OR NEW.th_name_key = ''
       OR NEW.en_name_key IS NULL OR NEW.en_name_key = ''
       OR NEW.name_key_version IS NOT NEW.version
       OR (NEW.version = OLD.version AND (NEW.th_info IS NOT OLD.th_info OR NEW.en_info IS NOT OLD.en_info)))
BEGIN
  SELECT RAISE(ABORT, 'Active population rows require current normalized name keys');
END;
