CREATE TABLE drama_contents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_trailer_id TEXT NOT NULL
    REFERENCES drama_trailers(drama_trailer_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  language TEXT NOT NULL CHECK (
    length(language) BETWEEN 2 AND 35 AND language NOT GLOB '*[^a-z0-9-]*'
  ),
  quote TEXT NOT NULL,
  long_story TEXT NOT NULL,
  short_story TEXT NOT NULL,
  pinned_comment TEXT NOT NULL,
  tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  tags_short TEXT NOT NULL CHECK (json_valid(tags_short) AND json_type(tags_short) = 'array'),
  tags_mandatory TEXT NOT NULL CHECK (json_valid(tags_mandatory) AND json_type(tags_mandatory) = 'array'),
  search_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE (drama_trailer_id, language)
);

CREATE INDEX idx_drama_contents_language ON drama_contents (language);
CREATE INDEX idx_drama_contents_updated ON drama_contents (updated_at);

CREATE TRIGGER drama_contents_immutable_identity
BEFORE UPDATE ON drama_contents
WHEN NEW.id <> OLD.id OR NEW.drama_trailer_id <> OLD.drama_trailer_id OR NEW.language <> OLD.language
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_CONTENT_IDENTITY_IMMUTABLE');
END;

CREATE TRIGGER drama_contents_active_parent_insert
BEFORE INSERT ON drama_contents
WHEN NOT EXISTS (
  SELECT 1 FROM drama_trailers WHERE drama_trailer_id = NEW.drama_trailer_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_CONTENT_PARENT_NOT_ACTIVE');
END;

CREATE TRIGGER drama_contents_active_parent_update
BEFORE UPDATE ON drama_contents
WHEN NEW.deleted_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM drama_trailers WHERE drama_trailer_id = NEW.drama_trailer_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_CONTENT_PARENT_NOT_ACTIVE');
END;

CREATE TABLE drama_content_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_content_id INTEGER NOT NULL REFERENCES drama_contents(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete', 'restore')),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  previous_snapshot TEXT CHECK (previous_snapshot IS NULL OR json_valid(previous_snapshot)),
  changed_fields TEXT CHECK (changed_fields IS NULL OR json_valid(changed_fields)),
  created_at TEXT NOT NULL,
  UNIQUE (drama_content_id, version)
);
