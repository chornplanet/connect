ALTER TABLE drama_trailers ADD COLUMN is_cdn_data INTEGER NOT NULL DEFAULT 0
  CHECK (is_cdn_data IN (0, 1));

ALTER TABLE drama_trailers DROP COLUMN data_path;
ALTER TABLE drama_trailers ADD COLUMN data_path TEXT GENERATED ALWAYS AS (
  json_object(
    'th', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/th.json',
    'en', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/en.json',
    'story', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/story.txt',
    'image', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/image.json',
    'video', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/video.json'
  )
) VIRTUAL;

-- Derived readiness updates must also work for historical trailers whose
-- People or Songs references have since become inactive.
DROP TRIGGER drama_trailers_active_references_update;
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
