ALTER TABLE drama_trailers ADD COLUMN data_path TEXT GENERATED ALWAYS AS (
  json_object(
    'th', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/th.json',
    'en', '/drama/life-story-' || (year + 543) || '/' || drama_trailer_id || '/en.json'
  )
) VIRTUAL;
