-- Replacing the virtual column updates the calculated value for existing rows.
ALTER TABLE drama_trailers DROP COLUMN data_path;
ALTER TABLE drama_trailers ADD COLUMN data_path TEXT GENERATED ALWAYS AS (
  json_object(
    'th', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/th.json',
    'en', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/en.json',
    'story', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/story.txt'
  )
) VIRTUAL;
