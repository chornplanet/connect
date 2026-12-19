-- D1 runs this migration in a transaction. Defer the old table's self-FK
-- during the swap and rebuild both tables that reference its trailer IDs.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE drama_trailers_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_trailer_id TEXT NOT NULL UNIQUE,
  title_th TEXT NOT NULL,
  title_en TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (typeof(year) = 'integer' AND year BETWEEN 1 AND 9999),
  month INTEGER NOT NULL CHECK (typeof(month) = 'integer' AND month BETWEEN 1 AND 12),
  original_news_source TEXT NOT NULL CHECK (json_valid(original_news_source) AND json_type(original_news_source) = 'object'),
  content_id TEXT REFERENCES content_categories(content_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  sub_category_id TEXT,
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
  deleted_at TEXT,
  lead_character_role TEXT CHECK (
    lead_character_role IS NULL OR (
      json_valid(lead_character_role)
      AND json_type(lead_character_role) = 'object'
      AND COALESCE(json_type(lead_character_role, '$.th'), '') = 'text'
      AND COALESCE(json_type(lead_character_role, '$.en'), '') = 'text'
      AND length(trim(json_extract(lead_character_role, '$.th'),
        char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) BETWEEN 1 AND 200
      AND length(trim(json_extract(lead_character_role, '$.en'),
        char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) BETWEEN 1 AND 200
      AND json_remove(lead_character_role, '$.th', '$.en') = '{}'
    )
  ),
  is_cdn_data INTEGER NOT NULL DEFAULT 0 CHECK (is_cdn_data IN (0, 1)),
  data_path TEXT GENERATED ALWAYS AS (
    json_object(
      'th', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/th.json',
      'en', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/en.json',
      'story', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/story.txt',
      'image', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/image.json',
      'video', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/video.json'
    )
  ) VIRTUAL,
  is_asset_image INTEGER NOT NULL DEFAULT 0 CHECK (is_asset_image IN (0, 1)),
  is_asset_video INTEGER NOT NULL DEFAULT 0 CHECK (is_asset_video IN (0, 1)),
  foundation_id TEXT,
  is_base_png INTEGER NOT NULL DEFAULT 0 CHECK (is_base_png IN (0, 1)),
  is_created_webp_open_graph INTEGER NOT NULL DEFAULT 0 CHECK (is_created_webp_open_graph IN (0, 1)),
  parent_id TEXT REFERENCES drama_trailers_next(drama_trailer_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ep INTEGER NOT NULL DEFAULT 1 CHECK (typeof(ep) = 'integer' AND ep >= 1),
  publish_date TEXT CHECK (publish_date IS NULL OR (
    publish_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(publish_date, '+0 days') IS publish_date
  )),
  FOREIGN KEY (content_id, sub_category_id)
    REFERENCES content_subcategories(content_id, sub_category_id) ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE drama_trailer_people_next (
  drama_trailer_id TEXT NOT NULL REFERENCES drama_trailers_next(drama_trailer_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  people_id TEXT NOT NULL REFERENCES population(people_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position >= 1),
  PRIMARY KEY (drama_trailer_id, people_id),
  UNIQUE (drama_trailer_id, position)
);

CREATE TABLE drama_webp_jobs_next (
  drama_trailer_id TEXT PRIMARY KEY REFERENCES drama_trailers_next(drama_trailer_id),
  year INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'failed', 'completed')),
  updated_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_until INTEGER,
  detail TEXT,
  hub_phase TEXT CHECK (hub_phase IN ('build', 'cleanup', 'standalone_cleanup')),
  hub_job_id TEXT,
  hub_dispatch_at INTEGER
);

-- The LEFT JOIN copies all trailers, including soft-deleted records. Fail
-- rather than silently dropping rows or storing null IDs for unknown pairs.
CREATE TRIGGER drama_trailers_require_mapped_taxonomy
BEFORE INSERT ON drama_trailers_next
WHEN NEW.content_id IS NULL OR NEW.sub_category_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_LEGACY_TAXONOMY_UNMAPPED');
END;

WITH mapping(category, sub_category, content_id, sub_category_id) AS (VALUES
  ('natural-disaster', 'flood-recovery', 'life', 'disaster-and-recovery'),
  ('life-stories', 'ผู้สูงอายุและครอบครัว', 'life', 'family-and-care'),
  ('life-stories', 'ความรักและความรับผิดชอบในครอบครัว', 'life', 'family-and-care'),
  ('Inspirational Drama', 'Career · Self-worth · New Beginning', 'life', 'career-and-skills'),
  ('Environment', 'air-quality-and-gig-work', 'life', 'environment-and-livelihoods'),
  ('Education', 'digital-education-access', 'life', 'education-and-access'),
  ('Society', 'household-debt-and-civic-life', 'life', 'civic-life'),
  ('Technology', 'green-manufacturing-reskilling', 'life', 'career-and-skills'),
  ('Economy', 'fuel-cost-and-livelihood', 'life', 'economy-and-livelihoods'),
  ('Family', 'returning-migrant-workers', 'life', 'family-and-care'),
  ('Family', 'holiday-road-safety', 'life', 'family-and-care'),
  ('Business', 'small-business-market-access', 'life', 'business-and-entrepreneurship'),
  ('Career', 'skills-certification', 'life', 'career-and-skills'),
  ('Agriculture', 'farm-quality-and-traceability', 'life', 'agriculture-and-livelihoods'),
  ('Career', 'technology-and-reskilling', 'life', 'career-and-skills'),
  ('Agriculture', 'live-commerce-for-growers', 'life', 'agriculture-and-livelihoods'),
  ('Culture', 'living-cultural-heritage', 'life', 'community-and-heritage'),
  ('Tourism', 'tourism-and-local-livelihoods', 'life', 'tourism-and-livelihoods'),
  ('Education', 'cost-of-access-to-education', 'life', 'education-and-access'),
  ('Family', 'food-access-and-dignity', 'life', 'social-welfare'),
  ('Disaster', 'flood-preparedness-and-access', 'life', 'disaster-and-recovery'),
  ('Disaster', 'urban-flood-coordination', 'life', 'disaster-and-recovery'),
  ('Agriculture', 'flood-disrupted-farm-supply', 'life', 'agriculture-and-livelihoods'),
  ('Economy', 'post-flood-cash-flow', 'life', 'economy-and-livelihoods'),
  ('Technology', 'technology-industry-opportunity', 'life', 'career-and-skills'),
  ('Education', 'adult-digital-literacy', 'life', 'education-and-access'),
  ('Environment', 'river-pollution-and-farm-trust', 'life', 'environment-and-livelihoods'),
  ('Tourism', 'domestic-tourism-and-small-lodging', 'life', 'tourism-and-livelihoods'),
  ('Social Drama', 'Digital Safety · Family · Empathy', 'life', 'digital-safety'),
  ('life-stories', 'love-stories', 'love', 'first-love')
)
INSERT INTO drama_trailers_next (
  id, drama_trailer_id, title_th, title_en, year, month, original_news_source, content_id, sub_category_id,
  genre, inspiration, plot, storyboard, concluding_remarks, soundtrack, status, is_youtube, is_tiktok, is_web,
  title_th_key, title_en_key, search_key, version, created_at, updated_at, deleted_at, lead_character_role,
  is_cdn_data, is_asset_image, is_asset_video, foundation_id, is_base_png, is_created_webp_open_graph, parent_id, ep
)
SELECT
  t.id, t.drama_trailer_id, t.title_th, t.title_en, t.year, t.month, t.original_news_source, c.content_id, s.sub_category_id,
  t.genre, t.inspiration, t.plot, t.storyboard, t.concluding_remarks, t.soundtrack, t.status, t.is_youtube, t.is_tiktok, t.is_web,
  t.title_th_key, t.title_en_key, t.search_key, t.version, t.created_at, t.updated_at, t.deleted_at, t.lead_character_role,
  t.is_cdn_data, t.is_asset_image, t.is_asset_video, t.foundation_id, t.is_base_png, t.is_created_webp_open_graph, t.parent_id, t.ep
FROM drama_trailers AS t
LEFT JOIN mapping AS m ON m.category = t.category AND m.sub_category = t.sub_category
LEFT JOIN content_categories AS c ON c.content_id = m.content_id
LEFT JOIN content_subcategories AS s ON s.content_id = m.content_id AND s.sub_category_id = m.sub_category_id
  AND (t.deleted_at IS NOT NULL OR (c.deleted_at IS NULL AND s.deleted_at IS NULL));

DROP TRIGGER drama_trailers_require_mapped_taxonomy;

INSERT INTO drama_trailer_people_next (drama_trailer_id, people_id, position)
SELECT drama_trailer_id, people_id, position FROM drama_trailer_people;

INSERT INTO drama_webp_jobs_next (
  drama_trailer_id, year, status, updated_at, lease_id, lease_until, detail, hub_phase, hub_job_id, hub_dispatch_at
)
SELECT drama_trailer_id, year, status, updated_at, lease_id, lease_until, detail, hub_phase, hub_job_id, hub_dispatch_at
FROM drama_webp_jobs;

-- Retain the high-water mark even when the last assigned ID was removed.
DELETE FROM sqlite_sequence WHERE name = 'drama_trailers_next'
  AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'drama_trailers');
UPDATE sqlite_sequence SET name = 'drama_trailers_next' WHERE name = 'drama_trailers';

DROP TABLE drama_trailer_people;
DROP TABLE drama_webp_jobs;
DROP TABLE drama_trailers;
ALTER TABLE drama_trailers_next RENAME TO drama_trailers;
ALTER TABLE drama_trailer_people_next RENAME TO drama_trailer_people;
ALTER TABLE drama_webp_jobs_next RENAME TO drama_webp_jobs;

CREATE INDEX idx_drama_trailers_category ON drama_trailers (content_id, sub_category_id);
CREATE INDEX idx_drama_trailers_sub_category ON drama_trailers (sub_category_id);
CREATE INDEX idx_drama_trailers_deleted ON drama_trailers (deleted_at);
CREATE INDEX idx_drama_trailers_month ON drama_trailers (month);
CREATE INDEX idx_drama_trailers_period ON drama_trailers (year, month);
CREATE INDEX idx_drama_trailers_song ON drama_trailers (soundtrack_song_id);
CREATE INDEX idx_drama_trailers_status ON drama_trailers (status);
CREATE INDEX idx_drama_trailers_updated ON drama_trailers (updated_at);
CREATE INDEX idx_drama_trailers_tiktok ON drama_trailers (is_tiktok) WHERE deleted_at IS NULL;
CREATE INDEX idx_drama_trailers_web ON drama_trailers (is_web) WHERE deleted_at IS NULL;
CREATE INDEX idx_drama_trailers_youtube ON drama_trailers (is_youtube) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX idx_drama_trailers_foundation_id ON drama_trailers (foundation_id) WHERE foundation_id IS NOT NULL;
CREATE UNIQUE INDEX idx_drama_trailers_parent_ep ON drama_trailers (parent_id, ep) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_drama_trailer_people_person ON drama_trailer_people (people_id);
CREATE INDEX idx_drama_webp_jobs_claim ON drama_webp_jobs (status, updated_at);
CREATE INDEX idx_drama_hub_jobs_dispatch ON drama_webp_jobs (hub_dispatch_at)
  WHERE hub_phase IS NOT NULL AND status = 'running';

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

CREATE TRIGGER drama_trailers_active_references_update
BEFORE UPDATE OF version, soundtrack, deleted_at ON drama_trailers
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_SONG_INACTIVE')
  WHERE NEW.soundtrack_song_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM songs WHERE song_id = NEW.soundtrack_song_id AND deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'DRAMA_CAST_INELIGIBLE')
  WHERE EXISTS (
    SELECT 1 FROM drama_trailer_people AS cp
    JOIN population AS p ON p.people_id = cp.people_id
    WHERE cp.drama_trailer_id = OLD.drama_trailer_id AND (p.deleted_at IS NOT NULL OR p.is_drama <> 1)
  );
END;

CREATE TRIGGER drama_trailers_active_song_insert
BEFORE INSERT ON drama_trailers
WHEN json_extract(NEW.soundtrack, '$.song_id') IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM songs WHERE song_id = json_extract(NEW.soundtrack, '$.song_id') AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_SONG_INACTIVE');
END;

CREATE TRIGGER drama_trailers_immutable_ids
BEFORE UPDATE ON drama_trailers
WHEN NEW.drama_trailer_id <> OLD.drama_trailer_id OR NEW.id <> OLD.id
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_ID_IMMUTABLE');
END;

CREATE TRIGGER drama_trailers_lead_character_role_insert
BEFORE INSERT ON drama_trailers
WHEN NEW.lead_character_role IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_LEAD_ROLE_REQUIRED');
END;

CREATE TRIGGER drama_trailers_lead_character_role_update
BEFORE UPDATE OF lead_character_role ON drama_trailers
WHEN NEW.lead_character_role IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_LEAD_ROLE_REQUIRED');
END;

CREATE TRIGGER drama_trailers_parent_active_insert
BEFORE INSERT ON drama_trailers
WHEN NEW.parent_id IS NULL OR (
  NEW.parent_id <> NEW.drama_trailer_id
  AND NOT EXISTS (
    SELECT 1 FROM drama_trailers
    WHERE drama_trailer_id = NEW.parent_id AND deleted_at IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PARENT_INACTIVE');
END;

CREATE TRIGGER drama_trailers_validate_episode_correction
BEFORE UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PARENT_INACTIVE') WHERE NEW.parent_id IS NULL OR (
    NEW.parent_id <> OLD.drama_trailer_id AND NOT EXISTS (
      SELECT 1 FROM drama_trailers WHERE drama_trailer_id = NEW.parent_id AND deleted_at IS NULL
    )
  );
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_IMMUTABLE') WHERE NEW.parent_id = OLD.parent_id;
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_CORRECTION_REQUIRES_ACTIVE_LEAF')
  WHERE OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM drama_trailers WHERE parent_id = OLD.drama_trailer_id AND id <> OLD.id
  );
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_NOT_NEXT')
  WHERE typeof(NEW.ep) <> 'integer' OR NEW.ep <> CASE
    WHEN NEW.parent_id = OLD.drama_trailer_id THEN 1
    ELSE (SELECT MAX(ep) + 1 FROM drama_trailers
      WHERE parent_id = NEW.parent_id OR drama_trailer_id = NEW.parent_id)
  END;
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_CORRECTION_REQUIRES_AUDIT')
  WHERE NEW.version <> OLD.version OR NOT EXISTS (
    SELECT 1 FROM drama_trailer_change_log WHERE drama_trailer_id = OLD.drama_trailer_id AND version = OLD.version
  );
END;

CREATE TRIGGER drama_trailers_audit_episode_correction
AFTER UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  INSERT INTO drama_trailer_change_log
    (drama_trailer_id, operation, version, snapshot, previous_snapshot, changed_fields, created_at)
  SELECT OLD.drama_trailer_id, 'update', OLD.version + 1,
    json_set(snapshot, '$.parent_id', NEW.parent_id, '$.ep', NEW.ep),
    json_set(snapshot, '$.parent_id', OLD.parent_id, '$.ep', OLD.ep),
    CASE WHEN OLD.ep = NEW.ep THEN json_array('parent_id') ELSE json_array('parent_id', 'ep') END,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM drama_trailer_change_log WHERE drama_trailer_id = OLD.drama_trailer_id AND version = OLD.version;

  UPDATE drama_trailers SET version = OLD.version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = OLD.id;
END;

CREATE TRIGGER drama_trailers_active_taxonomy_insert
BEFORE INSERT ON drama_trailers
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CONTENT_CATEGORY') WHERE NOT EXISTS (
    SELECT 1 FROM content_categories WHERE content_id = NEW.content_id AND deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'INVALID_CONTENT_SUBCATEGORY') WHERE NOT EXISTS (
    SELECT 1 FROM content_subcategories
    WHERE content_id = NEW.content_id AND sub_category_id = NEW.sub_category_id AND deleted_at IS NULL
  );
END;

CREATE TRIGGER drama_trailers_active_taxonomy_update
BEFORE UPDATE OF content_id, sub_category_id, deleted_at, version ON drama_trailers
WHEN NEW.deleted_at IS NULL OR NEW.content_id IS NOT OLD.content_id OR NEW.sub_category_id IS NOT OLD.sub_category_id
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CONTENT_CATEGORY') WHERE NOT EXISTS (
    SELECT 1 FROM content_categories WHERE content_id = NEW.content_id AND deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'INVALID_CONTENT_SUBCATEGORY') WHERE NOT EXISTS (
    SELECT 1 FROM content_subcategories
    WHERE content_id = NEW.content_id AND sub_category_id = NEW.sub_category_id AND deleted_at IS NULL
  );
END;

DROP TRIGGER content_categories_in_use;
CREATE TRIGGER content_categories_in_use
BEFORE UPDATE OF deleted_at ON content_categories
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND (
  EXISTS (SELECT 1 FROM content_subcategories WHERE content_id = OLD.content_id AND deleted_at IS NULL)
  OR EXISTS (SELECT 1 FROM content_schedule WHERE content_id = OLD.content_id)
  OR EXISTS (SELECT 1 FROM drama_trailers WHERE content_id = OLD.content_id AND deleted_at IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'CONTENT_CATEGORY_IN_USE');
END;

CREATE TRIGGER content_subcategories_in_use
BEFORE UPDATE OF deleted_at ON content_subcategories
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM drama_trailers
  WHERE content_id = OLD.content_id AND sub_category_id = OLD.sub_category_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'CONTENT_SUBCATEGORY_IN_USE');
END;
