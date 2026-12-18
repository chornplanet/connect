ALTER TABLE drama_trailers ADD COLUMN parent_id TEXT
  REFERENCES drama_trailers(drama_trailer_id) ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE drama_trailers ADD COLUMN ep INTEGER NOT NULL DEFAULT 1
  CHECK (typeof(ep) = 'integer' AND ep >= 1);

CREATE TRIGGER drama_trailers_parent_active_insert
BEFORE INSERT ON drama_trailers
WHEN NEW.parent_id IS NOT NULL AND (
  NEW.parent_id = NEW.drama_trailer_id
  OR NOT EXISTS (
    SELECT 1 FROM drama_trailers
    WHERE drama_trailer_id = NEW.parent_id AND deleted_at IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PARENT_INACTIVE');
END;

CREATE TRIGGER drama_trailers_immutable_episode
BEFORE UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_IMMUTABLE');
END;

CREATE UNIQUE INDEX idx_drama_trailers_parent_ep
  ON drama_trailers (parent_id, ep)
  WHERE parent_id IS NOT NULL;
