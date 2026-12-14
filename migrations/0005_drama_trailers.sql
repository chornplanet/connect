CREATE TABLE drama_trailers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_trailer_id TEXT NOT NULL UNIQUE,
  title_th TEXT NOT NULL,
  title_en TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (typeof(year) = 'integer' AND year BETWEEN 1 AND 9999),
  month INTEGER NOT NULL CHECK (typeof(month) = 'integer' AND month BETWEEN 1 AND 12),
  original_news_source TEXT NOT NULL CHECK (json_valid(original_news_source) AND json_type(original_news_source) = 'object'),
  category TEXT NOT NULL,
  sub_category TEXT NOT NULL,
  genre TEXT NOT NULL CHECK (json_valid(genre) AND json_type(genre) = 'array'),
  inspiration TEXT NOT NULL,
  plot TEXT NOT NULL,
  storyboard TEXT NOT NULL CHECK (json_valid(storyboard) AND json_type(storyboard) = 'array' AND json_array_length(storyboard) >= 1),
  concluding_remarks TEXT NOT NULL,
  soundtrack TEXT NOT NULL CHECK (json_valid(soundtrack) AND json_type(soundtrack) = 'object'
    AND COALESCE(json_type(soundtrack, '$.song_id'), '') IN ('null', 'text')),
  soundtrack_song_id TEXT GENERATED ALWAYS AS (json_extract(soundtrack, '$.song_id')) STORED
    REFERENCES songs(song_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'planned', 'in-production', 'produced', 'published', 'archived')),
  is_youtube INTEGER NOT NULL DEFAULT 0 CHECK (is_youtube IN (0, 1)),
  is_tiktok INTEGER NOT NULL DEFAULT 0 CHECK (is_tiktok IN (0, 1)),
  is_web INTEGER NOT NULL DEFAULT 0 CHECK (is_web IN (0, 1)),
  title_th_key TEXT NOT NULL,
  title_en_key TEXT NOT NULL,
  search_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX idx_drama_trailers_period ON drama_trailers (year, month);
CREATE INDEX idx_drama_trailers_month ON drama_trailers (month);
CREATE INDEX idx_drama_trailers_category ON drama_trailers (category, sub_category);
CREATE INDEX idx_drama_trailers_sub_category ON drama_trailers (sub_category);
CREATE INDEX idx_drama_trailers_status ON drama_trailers (status);
CREATE INDEX idx_drama_trailers_deleted ON drama_trailers (deleted_at);
CREATE INDEX idx_drama_trailers_song ON drama_trailers (soundtrack_song_id);
CREATE INDEX idx_drama_trailers_updated ON drama_trailers (updated_at);
CREATE INDEX idx_drama_trailers_youtube ON drama_trailers (is_youtube) WHERE deleted_at IS NULL;
CREATE INDEX idx_drama_trailers_tiktok ON drama_trailers (is_tiktok) WHERE deleted_at IS NULL;
CREATE INDEX idx_drama_trailers_web ON drama_trailers (is_web) WHERE deleted_at IS NULL;

CREATE TABLE drama_trailer_people (
  drama_trailer_id TEXT NOT NULL REFERENCES drama_trailers(drama_trailer_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  people_id TEXT NOT NULL REFERENCES population(people_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position >= 1),
  PRIMARY KEY (drama_trailer_id, people_id),
  UNIQUE (drama_trailer_id, position)
);
CREATE INDEX idx_drama_trailer_people_person ON drama_trailer_people (people_id);

CREATE TRIGGER drama_trailer_people_eligible_insert
BEFORE INSERT ON drama_trailer_people
WHEN NOT EXISTS (
  SELECT 1 FROM population WHERE people_id = NEW.people_id AND deleted_at IS NULL AND is_drama = 1
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_CAST_INELIGIBLE');
END;

CREATE TRIGGER drama_trailer_people_eligible_update
BEFORE UPDATE ON drama_trailer_people
WHEN NOT EXISTS (
  SELECT 1 FROM population WHERE people_id = NEW.people_id AND deleted_at IS NULL AND is_drama = 1
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_CAST_INELIGIBLE');
END;

CREATE TRIGGER drama_trailers_immutable_ids
BEFORE UPDATE ON drama_trailers
WHEN NEW.drama_trailer_id <> OLD.drama_trailer_id OR NEW.id <> OLD.id
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_ID_IMMUTABLE');
END;

CREATE TRIGGER drama_trailers_active_song_insert
BEFORE INSERT ON drama_trailers
WHEN json_extract(NEW.soundtrack, '$.song_id') IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM songs WHERE song_id = json_extract(NEW.soundtrack, '$.song_id') AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_SONG_INACTIVE');
END;

-- Parent records may be soft-deleted independently. Recheck references on
-- trailer edit and restore; deletion remains possible with historical links.
CREATE TRIGGER drama_trailers_active_references_update
BEFORE UPDATE ON drama_trailers
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_SONG_INACTIVE')
  WHERE json_extract(NEW.soundtrack, '$.song_id') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM songs WHERE song_id = json_extract(NEW.soundtrack, '$.song_id') AND deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'DRAMA_CAST_INELIGIBLE')
  WHERE EXISTS (
    SELECT 1 FROM drama_trailer_people AS cp
    JOIN population AS p ON p.people_id = cp.people_id
    WHERE cp.drama_trailer_id = OLD.drama_trailer_id AND (p.deleted_at IS NOT NULL OR p.is_drama <> 1)
  );
END;

CREATE TABLE drama_trailer_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_trailer_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update', 'delete', 'restore')),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  previous_snapshot TEXT CHECK (previous_snapshot IS NULL OR json_valid(previous_snapshot)),
  changed_fields TEXT CHECK (changed_fields IS NULL OR json_valid(changed_fields)),
  created_at TEXT NOT NULL,
  UNIQUE (drama_trailer_id, version)
);
