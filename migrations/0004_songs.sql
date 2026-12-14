CREATE TABLE songs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id TEXT NOT NULL UNIQUE,
  people_id TEXT NOT NULL REFERENCES population(people_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  song_name TEXT NOT NULL,
  song_name_key TEXT NOT NULL,
  language TEXT NOT NULL,
  genre TEXT NOT NULL CHECK (json_valid(genre) AND json_type(genre) = 'array'),
  versions TEXT NOT NULL CHECK (json_valid(versions) AND json_type(versions) = 'array'),
  format TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL CHECK (typeof(duration_seconds) = 'integer' AND duration_seconds > 0),
  theme TEXT,
  mood TEXT NOT NULL CHECK (json_valid(mood) AND json_type(mood) = 'array'),
  rhythm TEXT NOT NULL CHECK (json_valid(rhythm) AND json_type(rhythm) = 'object'),
  lyrics TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE UNIQUE INDEX idx_songs_artist_name_active
ON songs (people_id, song_name_key) WHERE deleted_at IS NULL;
CREATE INDEX idx_songs_artist ON songs (people_id);
CREATE INDEX idx_songs_language_active ON songs (language) WHERE deleted_at IS NULL;
CREATE INDEX idx_songs_format_active ON songs (format) WHERE deleted_at IS NULL;
CREATE INDEX idx_songs_duration_active ON songs (duration_seconds) WHERE deleted_at IS NULL;
CREATE INDEX idx_songs_name_active ON songs (song_name_key) WHERE deleted_at IS NULL;
CREATE INDEX idx_songs_updated_at ON songs (updated_at);

-- An artist may be soft-deleted without changing existing songs. Subsequent
-- creates, edits and restores require an active artist at write time.
CREATE TRIGGER songs_active_artist_insert
BEFORE INSERT ON songs
WHEN NOT EXISTS (
  SELECT 1 FROM population WHERE people_id = NEW.people_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'SONG_ARTIST_NOT_ACTIVE');
END;

CREATE TRIGGER songs_active_artist_update
BEFORE UPDATE ON songs
WHEN NEW.deleted_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM population WHERE people_id = NEW.people_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'SONG_ARTIST_NOT_ACTIVE');
END;

CREATE TRIGGER songs_immutable_song_id
BEFORE UPDATE OF song_id ON songs
WHEN NEW.song_id <> OLD.song_id
BEGIN
  SELECT RAISE(ABORT, 'SONG_ID_IMMUTABLE');
END;

CREATE TABLE song_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete', 'restore')),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  previous_snapshot TEXT CHECK (previous_snapshot IS NULL OR json_valid(previous_snapshot)),
  changed_fields TEXT CHECK (changed_fields IS NULL OR json_valid(changed_fields)),
  created_at TEXT NOT NULL,
  UNIQUE (song_id, version)
);
CREATE INDEX idx_song_change_log_created_at ON song_change_log (created_at);
